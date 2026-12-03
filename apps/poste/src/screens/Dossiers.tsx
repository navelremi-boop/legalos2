import { useEffect, useMemo, useState } from "react";
import { composantesAffichees } from "@/agenda/fuseauParis";
import { LignesFantomes } from "@/coque/LignesFantomes";
import { BarreActions } from "@/coque/BarreActions";
import { Feuille } from "@/coque/Feuille";
import { FormulaireDossier } from "@/dossiers/FormulaireDossier";
import { BlocInstances, type InstanceLue } from "@/dossiers/BlocInstances";
import { creerInstanceDossier } from "@/dossiers/ecrireInstance";
import { lireAnnuaireLocal } from "@/contacts/lireAnnuaire";
import type { ContactListe } from "@/contacts/listeContacts";
import { partAnneau } from "@/screens/assemblerJournee";
import {
  derniersElements,
  etapesProcedure,
  libelleJoursRestants,
  nomsParties,
  nonLusParDossier,
  resumeFacturation,
  texteEncaisses,
  type ElementRecent,
} from "@/dossiers/apercuDossier";
import { libelleEtapeDossier, libelleTypeDossier } from "@/dossiers/libellesDossier";
import {
  compteurs,
  filtrer,
  grouper,
  panneauDroit,
  vueDossier,
  type DossierBrut,
  type FiltreDossier,
  type TriDossier,
} from "@/dossiers/listeDossiers";
import { fr } from "@/lib/fr";
import { aujourdhuiParis } from "@/lib/jourParis";
import { formatDateCourte, formatDuree, formatMontant } from "@/lib/format";
import { libelleReferenceDossier } from "@/lib/referenceDossier";
import { getPowerSyncDatabase } from "@/sync/database";

type LigneDossier = {
  id: string;
  nom: string;
  chemise: string;
  reference: string | null;
  type_dossier?: string | null;
  etape?: string | null;
  juridiction?: string | null;
  numero_rg?: string | null;
  restreint?: number | null;
  cree_le?: string | null;
  echeance_debut?: string | null;
  echeance_titre?: string | null;
  non_lus?: number;
  parties?: { role: string; nom: string }[];
};

type EcheanceLocale = {
  dossier_id: string;
  titre: string | null;
  debut: string | null;
};

type PartieLocale = {
  dossier_id: string;
  nom: string | null;
  role: string | null;
};

type DossiersProps = {
  onOuvrirDossier?: (id: string, nom: string, chemise: string, reference?: string | null) => void;
  onNouveauDossier?: () => void;
  onNouveauMail?: () => void;
  onSaisirTemps?: () => void;
  instanceUrl?: string;
  horsLigne?: boolean;
  /** Galerie : liste fixe, sans PowerSync. */
  lignesFixes?: LigneDossier[];
};

function AnneauEcheance({ jours }: { jours: number }) {
  const rayon = 15;
  const tour = 2 * Math.PI * rayon;
  const part = partAnneau(jours);
  return (
    <svg width="38" height="38" viewBox="0 0 38 38" aria-hidden data-testid="dossier-anneau" data-jours={jours}>
      <circle cx="19" cy="19" r={rayon} fill="none" stroke="var(--arc-piste)" strokeWidth="4" />
      <circle
        cx="19"
        cy="19"
        r={rayon}
        fill="none"
        stroke="var(--encre)"
        strokeWidth="4"
        strokeLinecap="round"
        strokeDasharray={`${String(tour * part)} ${String(tour)}`}
        transform="rotate(-90 19 19)"
      />
      <text x="19" y="23" textAnchor="middle" fontSize="12" fontWeight="800" fill="var(--encre)">
        {String(jours)}
      </text>
    </svg>
  );
}

const FILTRES: { id: FiltreDossier; label: string }[] = [
  { id: "actifs", label: "Actifs" },
  { id: "proche", label: "Échéance proche" },
  { id: "restreints", label: "Restreints" },
  { id: "clos", label: "Clos" },
];

function versBrut(
  ligne: LigneDossier,
  echeances: Map<string, { debut: string; titre: string | null }>,
  parties: Map<string, string>,
  derniereInstance?: { juridictionNom: string | null; numeroRg: string | null } | null,
  rgsInstances: string[] = [],
): DossierBrut {
  const echeance = echeances.get(ligne.id);
  return {
    id: ligne.id,
    nom: ligne.nom,
    chemise: ligne.chemise,
    reference: ligne.reference,
    typeDossier: ligne.type_dossier ?? null,
    etape: ligne.etape ?? null,
    juridiction: derniereInstance?.juridictionNom ?? ligne.juridiction ?? null,
    numeroRg: derniereInstance?.numeroRg ?? ligne.numero_rg ?? null,
    rgsInstances,
    restreint: ligne.restreint === 1,
    creeLe: ligne.cree_le ?? null,
    echeance: echeance?.debut ?? ligne.echeance_debut ?? null,
    echeanceTitre: echeance?.titre ?? ligne.echeance_titre ?? null,
    parties: parties.get(ligne.id) ?? "",
  };
}

export function Dossiers({
  onOuvrirDossier,
  onNouveauMail,
  onSaisirTemps,
  instanceUrl,
  horsLigne = false,
  lignesFixes,
}: DossiersProps) {
  const [lignesSync, setLignesSync] = useState<LigneDossier[] | null>(null);
  const [echeances, setEcheances] = useState<Map<string, { debut: string; titre: string | null }>>(
    () => new Map(),
  );
  const [parties, setParties] = useState<Map<string, string>>(() => new Map());
  const [rolesParties, setRolesParties] = useState<Map<string, { client: string; adversaire: string }>>(
    () => new Map(),
  );
  const [recents, setRecents] = useState<Map<string, ElementRecent[]>>(() => new Map());
  const [facturation, setFacturation] = useState<
    Map<string, { nonFactureMinutes: number; factureCentimes: number; encaiseCentimes: number | null }>
  >(() => new Map());
  const [nonLus, setNonLus] = useState<Map<string, number>>(() => new Map());
  const [filtre, setFiltre] = useState<FiltreDossier>("actifs");
  const [tri, setTri] = useState<TriDossier>("echeance");
  const [recherche, setRecherche] = useState("");
  const [creation, setCreation] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  const [contacts, setContacts] = useState<ContactListe[]>([]);
  const [instancesSync, setInstancesSync] = useState<InstanceLue[]>([]);
  const jour = aujourdhuiParis();

  useEffect(() => {
    if (lignesFixes) return;
    void lireAnnuaireLocal().then((annuaire) => {
      setContacts(annuaire.contacts);
    });
  }, [lignesFixes]);

  useEffect(() => {
    if (lignesFixes) return;
    let stop = false;
    const tick = () => {
      void getPowerSyncDatabase()
        .then(async (database) => {
          const [dossiers, agendas, roles, mails, pieces, temps, factures, instances] =
            await Promise.all([
            database.getAll<LigneDossier>(
              `SELECT id, nom, chemise, reference, type_dossier, etape, juridiction, numero_rg, restreint, cree_le
               FROM dossiers`,
            ),
            database.getAll<EcheanceLocale>(
              "SELECT dossier_id, titre, debut FROM agenda_elements WHERE debut IS NOT NULL",
            ),
            database.getAll<PartieLocale>("SELECT dossier_id, nom, role FROM parties"),
            database.getAll<{
              id: string;
              dossier_id: string;
              objet: string | null;
              cree_le: string | null;
              lu: number | null;
            }>(
              "SELECT id, dossier_id, objet, cree_le, lu FROM messages WHERE dossier_id IS NOT NULL",
            ),
            database.getAll<{ id: string; dossier_id: string; nom: string | null; cree_le: string | null }>(
              "SELECT id, dossier_id, nom, cree_le FROM documents WHERE dossier_id IS NOT NULL",
            ),
            database.getAll<{ id: string; dossier_id: string; minutes: number; ht_centimes: number }>(
              "SELECT id, dossier_id, minutes, ht_centimes FROM temps_saisis",
            ),
            database.getAll<{ temps_id: string | null }>(
              "SELECT temps_id FROM brouillons_facture WHERE numero IS NOT NULL",
            ),
            database.getAll<{
              id: string;
              dossier_id: string;
              ordre: number;
              degre: string;
              juridiction_contact_id: string | null;
              chambre: string | null;
              numero_rg: string | null;
              date_saisine: string | null;
              acte_saisine: string | null;
              date_decision: string | null;
              nature_decision: string | null;
              sens_decision: string | null;
              a_rapprocher: number | null;
              texte_origine_juridiction: string | null;
            }>(
              `SELECT id, dossier_id, ordre, degre, juridiction_contact_id, chambre, numero_rg,
                      date_saisine, acte_saisine, date_decision, nature_decision, sens_decision,
                      a_rapprocher, texte_origine_juridiction FROM dossier_instances`,
            ),
          ]);
          return { dossiers, agendas, roles, mails, pieces, temps, factures, instances };
        })
        .then(({ dossiers, agendas, roles, mails, pieces, temps, factures, instances }) => {
          if (stop) return;
          const prochaines = new Map<string, { debut: string; titre: string | null }>();
          for (const ligne of agendas) {
            if (!ligne.debut || (composantesAffichees(ligne.debut)?.jour ?? ligne.debut.slice(0, 10)) < jour) continue;
            const deja = prochaines.get(ligne.dossier_id);
            if (!deja || ligne.debut < deja.debut) {
              prochaines.set(ligne.dossier_id, { debut: ligne.debut, titre: ligne.titre });
            }
          }
          const noms = new Map<string, string[]>();
          for (const role of roles) {
            const nom = role.nom?.trim() ?? "";
            if (nom === "") continue;
            const liste = noms.get(role.dossier_id) ?? [];
            liste.push(role.role ? `${role.role} ${nom}` : nom);
            noms.set(role.dossier_id, liste);
          }
          const texte = new Map<string, string>();
          for (const [id, liste] of noms) texte.set(id, liste.join(" "));
          const parRole = new Map<string, { role: string | null; nom: string | null }[]>();
          for (const role of roles) {
            const liste = parRole.get(role.dossier_id) ?? [];
            liste.push(role);
            parRole.set(role.dossier_id, liste);
          }
          const cartes = new Map<string, { client: string; adversaire: string }>();
          for (const [id, liste] of parRole) cartes.set(id, nomsParties(liste));
          const parDossier = new Map<string, ElementRecent[]>();
          const ajouter = (dossierId: string, element: ElementRecent) => {
            const liste = parDossier.get(dossierId) ?? [];
            liste.push(element);
            parDossier.set(dossierId, liste);
          };
          for (const mail of mails) {
            ajouter(mail.dossier_id, {
              id: mail.id,
              genre: "mail",
              titre: mail.objet ?? "",
              quand: mail.cree_le ?? "",
            });
          }
          for (const piece of pieces) {
            ajouter(piece.dossier_id, {
              id: piece.id,
              genre: "piece",
              titre: piece.nom ?? "",
              quand: piece.cree_le ?? "",
            });
          }
          const facturesIds = new Set(factures.map((ligne) => ligne.temps_id).filter((id): id is string => id !== null));
          const parFacturation = new Map<string, { minutes: number; htCentimes: number; facture: boolean }[]>();
          for (const ligne of temps) {
            const liste = parFacturation.get(ligne.dossier_id) ?? [];
            liste.push({
              minutes: ligne.minutes,
              htCentimes: ligne.ht_centimes,
              facture: facturesIds.has(ligne.id),
            });
            parFacturation.set(ligne.dossier_id, liste);
          }
          const resumes = new Map<
            string,
            { nonFactureMinutes: number; factureCentimes: number; encaiseCentimes: number | null }
          >();
          for (const [id, liste] of parFacturation) resumes.set(id, resumeFacturation(liste));
          const recentsTries = new Map<string, ElementRecent[]>();
          for (const [id, liste] of parDossier) recentsTries.set(id, derniersElements(liste));
          setLignesSync(dossiers);
          setEcheances(prochaines);
          setParties(texte);
          setRolesParties(cartes);
          setRecents(recentsTries);
          setFacturation(resumes);
          setNonLus(nonLusParDossier(mails));
          setInstancesSync(
            instances.map((ligne) => ({
              id: ligne.id,
              dossierId: ligne.dossier_id,
              ordre: ligne.ordre,
              degre: ligne.degre,
              juridictionContactId: ligne.juridiction_contact_id,
              chambre: ligne.chambre,
              numeroRg: ligne.numero_rg,
              dateSaisine: ligne.date_saisine,
              acteSaisine: ligne.acte_saisine,
              dateDecision: ligne.date_decision,
              natureDecision: ligne.nature_decision,
              sensDecision: ligne.sens_decision,
              aRapprocher: ligne.a_rapprocher === 1,
              texteOrigine: ligne.texte_origine_juridiction,
            })),
          );
        })
        .catch(() => {
          if (!stop) setLignesSync([]);
        });
    };
    tick();
    const timer = window.setInterval(tick, 2_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [lignesFixes, jour]);

  const instancesParDossier = useMemo(() => {
    const parDossier = new Map<string, InstanceLue[]>();
    for (const inst of instancesSync) {
      const liste = parDossier.get(inst.dossierId) ?? [];
      liste.push(inst);
      parDossier.set(inst.dossierId, liste);
    }
    return parDossier;
  }, [instancesSync]);

  const dernieresInstances = useMemo(() => {
    const out = new Map<string, { juridictionNom: string | null; numeroRg: string | null }>();
    for (const [dossierId, liste] of instancesParDossier) {
      const derniere = [...liste].sort((a, b) => a.ordre - b.ordre).at(-1);
      if (derniere === undefined) continue;
      const nom =
        derniere.juridictionContactId === null
          ? derniere.texteOrigine
          : (contacts.find((c) => c.id === derniere.juridictionContactId)?.nom ??
            derniere.texteOrigine);
      out.set(dossierId, { juridictionNom: nom, numeroRg: derniere.numeroRg });
    }
    return out;
  }, [instancesParDossier, contacts]);

  const vues = useMemo(() => {
    const source = lignesFixes ?? lignesSync ?? [];
    return source
      .map((ligne) => {
        const rgs = (instancesParDossier.get(ligne.id) ?? [])
          .map((i) => i.numeroRg)
          .filter((rg): rg is string => rg !== null && rg.trim() !== "");
        return versBrut(ligne, echeances, parties, dernieresInstances.get(ligne.id), rgs);
      })
      .map((brut) => vueDossier(brut, jour));
  }, [lignesFixes, lignesSync, echeances, parties, jour, dernieresInstances, instancesParDossier]);

  const cartesParties = useMemo(() => {
    if (!lignesFixes) return rolesParties;
    const cartes = new Map(rolesParties);
    for (const ligne of lignesFixes) {
      if (ligne.parties) cartes.set(ligne.id, nomsParties(ligne.parties));
    }
    return cartes;
  }, [lignesFixes, rolesParties]);
  const comptesNonLus = useMemo(() => {
    if (!lignesFixes) return nonLus;
    const comptes = new Map(nonLus);
    for (const ligne of lignesFixes) {
      if (ligne.non_lus !== undefined) comptes.set(ligne.id, ligne.non_lus);
    }
    return comptes;
  }, [lignesFixes, nonLus]);
  const nombres = useMemo(() => compteurs(vues), [vues]);
  const visibles = useMemo(() => filtrer(vues, filtre, recherche), [vues, filtre, recherche]);
  const groupes = useMemo(() => grouper(visibles, tri), [visibles, tri]);
  const choisi = visibles.find((dossier) => dossier.id === selection) ?? visibles[0] ?? null;
  const panneau = panneauDroit(creation);

  return (
    <div
      className="fond-neutre relative flex h-full min-h-0 flex-col ecran"
      data-testid="ecran-dossiers"
      data-fond="neutre"
    >
      <header className="ecran-tete">
        <div>
          <h1 className="ecran-tete__titre">{fr("Dossiers")}</h1>
          <p className="ecran-tete__sous-titre">
            {fr(
              `${String(nombres.actifs)} dossiers actifs, ${String(vues.filter((d) => !d.clos && d.jours !== null && d.jours <= 7).length)} échéances cette semaine`,
            )}
          </p>
        </div>
        <p className="ecran-tete__aside">
          {fr(`${String(nombres.restreints)} dossiers restreints accessibles`)}
        </p>
      </header>
      <Feuille className="min-h-0 flex-1">
        <div className="flex min-h-0 flex-col overflow-hidden px-[22px] pt-[22px]">
          <label className="mb-3 block">
            <span className="sr-only">{fr("Rechercher un dossier")}</span>
            <input
              type="search"
              className="champ w-full"
              placeholder={fr("Rechercher un dossier : nom, référence, numéro RG, client, adversaire")}
              aria-label={fr("Rechercher un dossier")}
              data-testid="dossiers-recherche"
              value={recherche}
              onChange={(event) => {
                setRecherche(event.target.value);
              }}
            />
          </label>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
            <div className="filtres" role="group" aria-label={fr("Filtrer les dossiers")}>
              {FILTRES.map((entree) => {
                const presse = recherche.trim() === "" && filtre === entree.id;
                const compte =
                  entree.id === "actifs"
                    ? nombres.actifs
                    : entree.id === "proche"
                      ? nombres.proche
                      : entree.id === "restreints"
                        ? nombres.restreints
                        : nombres.clos;
                return (
                  <button
                    key={entree.id}
                    type="button"
                    className="filtre"
                    aria-pressed={presse}
                    data-testid={`dossiers-filtre-${entree.id}`}
                    onClick={() => {
                      setFiltre(entree.id);
                      setRecherche("");
                    }}
                  >
                    {fr(entree.label)} <span className="filtre__compte">{compte}</span>
                  </button>
                );
              })}
            </div>
            <label className="flex items-center gap-2 text-[length:var(--font-size-dense)] text-graphite">
              {fr("Trier par")}
              <select
                className="champ champ--court"
                aria-label={fr("Trier les dossiers")}
                data-testid="dossiers-tri"
                value={tri}
                onChange={(event) => {
                  const valeur = event.target.value;
                  if (valeur === "echeance" || valeur === "activite" || valeur === "reference") setTri(valeur);
                }}
              >
                <option value="echeance">{fr("Prochaine échéance")}</option>
                <option value="activite">{fr("Dernière activité")}</option>
                <option value="reference">{fr("Référence")}</option>
              </select>
            </label>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto pb-24" data-testid="dossiers-liste">
            {!lignesFixes && lignesSync === null ? (
              <LignesFantomes nombre={6} />
            ) : visibles.length === 0 ? (
              <p className="etat-vide">
                {recherche.trim() !== ""
                  ? fr("Aucun dossier ne correspond. Essayez un nom, une référence, un numéro RG ou un adversaire.")
                  : fr("Aucun dossier ici. Changez de filtre, ou créez un dossier avec « Nouveau dossier ».")}
              </p>
            ) : (
              groupes.map((groupe) => (
                <section key={groupe.titre || "tous"}>
                  {groupe.titre !== "" ? (
                    <h2 className="dossiers-groupe">
                      {fr(groupe.titre)} <span className="text-graphite">{groupe.dossiers.length}</span>
                    </h2>
                  ) : null}
                  <ul className="dossiers-lignes">
                    {groupe.dossiers.map((ligne) => {
                      const reference = libelleReferenceDossier(ligne.reference);
                      const lus = comptesNonLus.get(ligne.id) ?? 0;
                      return (
                        <li key={ligne.id}>
                          <button
                            type="button"
                            className="dossiers-ligne"
                            data-chemise={ligne.chemise}
                            data-reference={reference}
                            data-testid="liste-dossier"
                            data-dossier-id={ligne.id}
                            data-selected={choisi?.id === ligne.id ? "true" : "false"}
                            onMouseEnter={() => {
                              setSelection(ligne.id);
                            }}
                            onClick={() => {
                              setSelection(ligne.id);
                              onOuvrirDossier?.(ligne.id, ligne.nom, ligne.chemise, ligne.reference);
                            }}
                          >
                            <span
                              className="h-[13px] w-[9px] shrink-0 rounded-[2px] bg-chemise-bande"
                              aria-hidden
                            />
                            <span className="chiffres-reference dossiers-ligne__ref">
                              {fr(reference)}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
                                <span className="font-bold" data-testid="dossier-nom-ligne">{fr(ligne.nom)}</span>
                                {ligne.jours !== null && ligne.echeance ? (
                                  <span className="flex shrink-0 items-center gap-2" data-testid="dossier-echeance">
                                    <AnneauEcheance jours={ligne.jours} />
                                    <span className="text-[length:var(--font-size-meta)]">
                                      <span className="block font-bold">{fr(ligne.echeanceTitre ?? "Échéance")}</span>
                                      <span className="block text-graphite">
                                        {fr(`${formatDateCourte(ligne.echeance)}, ${libelleJoursRestants(ligne.jours)}`)}
                                      </span>
                                    </span>
                                  </span>
                                ) : ligne.clos ? null : (
                                  <span className="shrink-0 text-[length:var(--font-size-meta)] text-graphite" data-testid="dossier-echeance">
                                    {fr("Aucune échéance")}
                                  </span>
                                )}
                              </span>
                              <span className="block text-[length:var(--font-size-meta)] text-graphite">
                                <span data-testid="dossier-libelle-type">
                                  {fr(libelleTypeDossier(ligne.typeDossier))}
                                </span>
                                {", "}
                                <span data-testid="dossier-libelle-etape">
                                  {fr(libelleEtapeDossier(ligne.etape))}
                                </span>
                                {ligne.numeroRg ? fr(`, RG ${ligne.numeroRg}`) : ""}
                              </span>
                            </span>
                            {lus > 0 ? (
                              <span
                                className="dossiers-ligne__non-lus"
                                data-testid="dossier-non-lus"
                                title={fr(lus > 1 ? `${String(lus)} mails non lus` : "1 mail non lu")}
                              >
                                {String(lus)}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))
            )}
          </div>
        </div>
        <aside className="dossiers-apercu min-h-0 overflow-y-auto border-l border-filet p-[22px] pb-24" aria-live="polite">
          {panneau === "creation" ? (
            <div data-testid="dossiers-creation">
              <button
                type="button"
                className="bouton bouton--discret bouton--petit mb-3"
                data-testid="dossiers-annuler"
                onClick={() => {
                  setCreation(false);
                }}
              >
                {fr("Annuler")}
              </button>
              <FormulaireDossier
                onCree={({ id }) => {
                  setSelection(id);
                }}
              />
            </div>
          ) : choisi ? (
            <div data-testid="dossiers-apercu" data-dossier-id={choisi.id}>
              <p className="chiffres-reference text-[length:var(--font-size-meta)] font-bold text-graphite">
                {fr(libelleReferenceDossier(choisi.reference))}
              </p>
              <h2 className="feuille-titre mb-4">{fr(choisi.nom)}</h2>
              <dl className="fiche-infos mb-4">
                <div>
                  <dt>{fr("Type")}</dt>
                  <dd>{fr(libelleTypeDossier(choisi.typeDossier))}</dd>
                </div>
                <div>
                  <dt>{fr("Étape")}</dt>
                  <dd>{fr(libelleEtapeDossier(choisi.etape))}</dd>
                </div>
                {choisi.juridiction ? (
                  <div>
                    <dt>{fr("Juridiction")}</dt>
                    <dd>{fr(choisi.juridiction)}</dd>
                  </div>
                ) : null}
                {choisi.numeroRg ? (
                  <div>
                    <dt>{fr("N° RG")}</dt>
                    <dd>{fr(choisi.numeroRg)}</dd>
                  </div>
                ) : null}
                {(cartesParties.get(choisi.id)?.client ?? "") !== "" ? (
                  <div>
                    <dt>{fr("Client")}</dt>
                    <dd>{fr(cartesParties.get(choisi.id)?.client ?? "")}</dd>
                  </div>
                ) : null}
                {(cartesParties.get(choisi.id)?.adversaire ?? "") !== "" ? (
                  <div>
                    <dt>{fr("Adversaire")}</dt>
                    <dd>{fr(cartesParties.get(choisi.id)?.adversaire ?? "")}</dd>
                  </div>
                ) : null}
                {choisi.parties !== "" &&
                (cartesParties.get(choisi.id)?.client ?? "") === "" &&
                (cartesParties.get(choisi.id)?.adversaire ?? "") === "" ? (
                  <div>
                    <dt>{fr("Parties")}</dt>
                    <dd>{fr(choisi.parties)}</dd>
                  </div>
                ) : null}
              </dl>
              {choisi.restreint ? <p className="mb-3 font-bold">{fr("Dossier restreint")}</p> : null}
              <BlocInstances
                dossierId={choisi.id}
                instances={instancesSync}
                contacts={contacts}
                instanceUrl={instanceUrl}
                horsLigne={horsLigne}
                onCreer={
                  horsLigne || instanceUrl === undefined
                    ? undefined
                    : async (corps) => {
                        await creerInstanceDossier(instanceUrl, choisi.id, corps);
                        const annuaire = await lireAnnuaireLocal();
                        setContacts(annuaire.contacts);
                      }
                }
              />
              {choisi.jours !== null && choisi.echeance ? (
                <p className="mb-4">
                  {fr(choisi.echeanceTitre ?? "Échéance")}
                  {", "}
                  {formatDateCourte(choisi.echeance)}
                </p>
              ) : choisi.clos ? (
                <p className="mb-4 text-graphite">
                  {fr("Dossier clos. Les pièces, mails et factures restent consultables.")}
                </p>
              ) : (
                <p className="mb-4 text-graphite">{fr("Aucune échéance")}</p>
              )}
              <h3 className="feuille-sous-titre mb-2">{fr("Procédure")}</h3>
              <ol className="fiche-procedure mb-5" data-testid="dossier-procedure">
                {etapesProcedure(choisi.typeDossier, choisi.etape).map((etape) => (
                  <li
                    key={etape.code}
                    data-etat={etape.etat}
                    className="fiche-procedure__etape"
                  >
                    <span className="sr-only">{etape.etat === "fait" ? fr("Fait, ") : etape.etat === "cours" ? fr("En cours, ") : null}</span>
                    {fr(etape.libelle)}
                  </li>
                ))}
              </ol>
              <h3 className="feuille-sous-titre mb-2">{fr("Derniers éléments")}</h3>
              <ul className="mb-5 text-[length:var(--font-size-dense)]" data-testid="dossier-recents">
                {(recents.get(choisi.id) ?? []).length === 0 ? (
                  <li className="text-graphite">{fr("Aucun élément récent.")}</li>
                ) : (
                  (recents.get(choisi.id) ?? []).map((element) => (
                    <li key={element.id}>{fr(element.titre)}</li>
                  ))
                )}
              </ul>
              <h3 className="feuille-sous-titre mb-2">{fr("Temps et facturation")}</h3>
              <p className="mb-5 text-[length:var(--font-size-dense)]" data-testid="dossier-temps">
                {fr(
                  `${formatDuree((facturation.get(choisi.id)?.nonFactureMinutes ?? 0) * 60)} non facturées, ${formatMontant(facturation.get(choisi.id)?.factureCentimes ?? 0)} facturés, ${texteEncaisses(facturation.get(choisi.id)?.encaiseCentimes)}`,
                )}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="bouton bouton--prim"
                  data-testid="dossier-ouvrir"
                  onClick={() => {
                    onOuvrirDossier?.(choisi.id, choisi.nom, choisi.chemise, choisi.reference);
                  }}
                >
                  {fr("Ouvrir le dossier")}
                </button>
                <button
                  type="button"
                  className="bouton"
                  onClick={() => {
                    onNouveauMail?.();
                  }}
                >
                  {fr("Nouveau mail")}
                </button>
                <button
                  type="button"
                  className="bouton"
                  onClick={() => {
                    onSaisirTemps?.();
                  }}
                >
                  {fr("Saisir du temps")}
                </button>
              </div>
            </div>
          ) : (
            <p className="text-graphite">{fr("Aucun dossier à afficher.")}</p>
          )}
        </aside>
      </Feuille>
      {creation ? null : (
        <BarreActions
          actions={[
            {
              id: "nouveau-dossier",
              primaire: true,
              label: "Nouveau dossier",
              testId: "dossiers-nouveau",
              onClick: () => {
                setCreation(true);
              },
            },
            {
              id: "nouveau-mail",
              label: "Nouveau mail",
              onClick: () => {
                onNouveauMail?.();
              },
            },
            {
              id: "saisir-temps",
              label: "Saisir du temps",
              raccourci: "T",
              onClick: () => {
                onSaisirTemps?.();
              },
            },
          ]}
        />
      )}
    </div>
  );
}
