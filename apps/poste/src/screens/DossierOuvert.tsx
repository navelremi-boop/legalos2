import { useEffect, useState } from "react";
import type { LigneAgenda } from "@/agenda/lireAgenda";
import { useAgenda } from "@/agenda/useAgenda";
import { EtiquetteDossier } from "@/coque/EtiquetteDossier";
import { InfosDossier } from "@/coque/InfosDossier";
import { JaugeEcheance } from "@/coque/JaugeEcheance";
import { Feuille } from "@/coque/Feuille";
import {
  Intercalaires,
  INTERCALAIRES_STANDARDS,
  estIntercalaireStandard,
  type IntercalaireId,
  type IntercalaireItem,
} from "@/coque/Intercalaires";
import { BarreActions } from "@/coque/BarreActions";
import { chargerChrono } from "@/coque/chrono/chargerChrono";
import { VueScindee } from "@/coque/chrono/VueScindee";
import type { ChronoItem } from "@/coque/chrono/types";
import { LectureEnEchec } from "@/coque/LectureEnEchec";
import { creerIntercalaire, renommerIntercalaire, retirerIntercalaire } from "@/dossiers/ecrireIntercalaire";
import { ElementsIntercalaire } from "@/dossiers/ElementsIntercalaire";
import type { LienIntercalaire } from "@/dossiers/elementsChrono";
import { compterElementsDossier, type CompteursDossier } from "@/dossiers/lireElementsDossier";
import { ClasseurDocuments } from "@/documents/ClasseurDocuments";
import { PanneauConvention } from "@/conventions/PanneauConvention";
import { CompleterDossier } from "@/dossiers/CompleterDossier";
import { IntervenantsDossier } from "@/dossiers/IntervenantsDossier";
import { IntercalaireDiligences } from "@/diligences/IntercalaireDiligences";
import type { IntervenantAffiche } from "@/contacts/intervenants";
import type { ChemiseId } from "@/lib/chemise";
import { fr } from "@/lib/fr";
import { annoncerEchec } from "@/session/annonces";
import { getPowerSyncDatabase } from "@/sync/database";

export type DossierVue = {
  id: string;
  reference: string;
  nom: string;
  chemise: ChemiseId;
  juridiction: string;
  numeroRg: string;
  client: string;
  adversaire: string;
  confrere?: string;
  typeDossier?: string;
  etape?: string;
  lies?: string;
};

type IntercalaireLocal = {
  id: string;
  nom: string;
};

type ConflitLocal = {
  champ: string;
  valeur_remplacee: string | null;
  valeur_appliquee: string | null;
};

/** Intercalaire demandé par une commande (« Facturer », « À facturer »). Chaque demande est un objet neuf, traité une fois. */
export type OuvertureDossier = { intercalaire: IntercalaireId; preparerFacture: boolean };

const preparationDe = (ouverture: OuvertureDossier | null) => (ouverture?.preparerFacture === true ? ouverture : null);

type DossierOuvertProps = {
  dossier: DossierVue;
  ouverture?: OuvertureDossier | null;
  onNouveauMail: () => void;
  onSaisirTemps: () => void;
  /** Montre les diligences du dossier, préparation de facture ouverte. */
  onFacturer: () => void;
  onBrouillonCree: () => void;
  onCalculerDelai: () => void;
  /** Jeu de démonstration : galerie et captures seulement, jamais un dossier réel. */
  elementsChrono?: ChronoItem[];
  /**
   * Charge et écrit les intercalaires personnalisés (SQLite).
   * Désactivé pour la galerie démo (identifiants hors base).
   */
  intercalairesSync?: boolean;
  /** Jeu figé de la galerie. Sans cela, les intervenants sont lus dans la base locale. */
  intervenantsFixes?: readonly IntervenantAffiche[];
  /** Agenda figé de la galerie. Sans cela, la jauge lit la base locale. */
  agendaFixe?: LigneAgenda[];
};

export function DossierOuvert({
  dossier,
  ouverture = null,
  onNouveauMail,
  onSaisirTemps,
  onFacturer,
  onBrouillonCree,
  onCalculerDelai,
  elementsChrono,
  intercalairesSync = true,
  intervenantsFixes,
  agendaFixe,
}: DossierOuvertProps) {
  const [intercalaire, setIntercalaire] = useState<IntercalaireId>(ouverture?.intercalaire ?? "chrono");
  const [ouvertureTraitee, setOuvertureTraitee] = useState(ouverture);
  /** Préparation de facture à ouvrir dans les diligences ; oubliée dès que l'utilisateur change d'intercalaire. */
  const [preparation, setPreparation] = useState(() => preparationDe(ouverture));
  const [dossierCourantId, setDossierCourantId] = useState(dossier.id);
  const [personnalises, setPersonnalises] = useState<IntercalaireLocal[]>([]);
  /** `null` : pas lus. */
  const [elements, setElements] = useState<LienIntercalaire[] | null>(null);
  const [conflits, setConflits] = useState<ConflitLocal[]>([]);
  const [conflitDossier, setConflitDossier] = useState<ConflitLocal | null>(null);
  const [conflitContact, setConflitContact] = useState<ConflitLocal | null>(null);
  const [historique, setHistorique] = useState<ConflitLocal[]>([]);
  const [brouillonNom, setBrouillonNom] = useState<Record<string, string>>({});
  /** `undefined` : pas encore lu ; `null` : lecture en échec. */
  const [chronoSync, setChronoSync] = useState<ChronoItem[] | null | undefined>(undefined);
  const [tourChrono, setTourChrono] = useState(0);
  const [compteurs, setCompteurs] = useState<CompteursDossier>({});
  const [infosCompletes, setInfosCompletes] = useState(false);
  const { lignes: agenda, relire: relireAgenda } = useAgenda({ dossierId: dossier.id, fixes: agendaFixe });

  // Changement de dossier ou nouvelle demande : ajustement pendant le rendu.
  if (dossier.id !== dossierCourantId) {
    setDossierCourantId(dossier.id);
    setOuvertureTraitee(ouverture);
    setPreparation(preparationDe(ouverture));
    setIntercalaire(ouverture?.intercalaire ?? "chrono");
    setPersonnalises([]);
    setElements(null);
    setChronoSync(undefined);
    setCompteurs({});
  } else if (ouverture !== ouvertureTraitee) {
    setOuvertureTraitee(ouverture);
    setPreparation(preparationDe(ouverture));
    if (ouverture !== null) setIntercalaire(ouverture.intercalaire);
  }

  const chronoActif = intercalaire === "chrono";
  const persoActif =
    !estIntercalaireStandard(intercalaire) &&
    personnalises.some((p) => p.id === intercalaire);
  const nomEdition =
    brouillonNom[String(intercalaire)] ??
    personnalises.find((p) => p.id === intercalaire)?.nom ??
    "";

  useEffect(() => {
    if (!intercalairesSync) {
      return;
    }
    let stop = false;
    const tick = () => {
      void getPowerSyncDatabase()
        .then(async (database) => {
          const rows = await database.getAll<IntercalaireLocal>(
            `SELECT id, nom FROM intercalaires_personnalises
             WHERE dossier_id = ? ORDER BY cree_le ASC, nom ASC`,
            [dossier.id],
          );
          const liens = await database.getAll<LienIntercalaire>(
            `SELECT id, intercalaire_id, type_element, element_id
             FROM intercalaire_elements WHERE dossier_id = ? ORDER BY cree_le, id`,
            [dossier.id],
          );
          let journaux: ConflitLocal[] = [];
          if (!estIntercalaireStandard(intercalaire)) {
            journaux = await database.getAll<ConflitLocal>(
              `SELECT champ, valeur_remplacee, valeur_appliquee
               FROM journal_modifications
               WHERE table_cible = 'intercalaires_personnalises'
                 AND conflit = 1
                 AND enregistrement_id = ?
               ORDER BY cree_le DESC`,
              [intercalaire],
            );
          }
          const dossierConflits = await database.getAll<ConflitLocal>(
            `SELECT champ, valeur_remplacee, valeur_appliquee
             FROM journal_modifications
             WHERE table_cible = 'dossiers' AND conflit = 1 AND enregistrement_id = ?
             ORDER BY cree_le DESC LIMIT 1`,
            [dossier.id],
          );
          const contactConflits = await database.getAll<ConflitLocal>(
            `SELECT champ, valeur_remplacee, valeur_appliquee
             FROM journal_modifications
             WHERE table_cible = 'contacts' AND conflit = 1
               AND enregistrement_id IN (
                 SELECT contact_id FROM parties WHERE dossier_id = ? AND contact_id IS NOT NULL
               )
             ORDER BY cree_le DESC LIMIT 1`,
            [dossier.id],
          );
          const lignes = await database.getAll<ConflitLocal>(
            `SELECT champ, valeur_remplacee, valeur_appliquee
             FROM journal_modifications
             WHERE table_cible = 'parties'
               AND enregistrement_id IN (SELECT id FROM parties WHERE dossier_id = ?)
             ORDER BY cree_le ASC`,
            [dossier.id],
          );
          return {
            rows,
            liens,
            journaux,
            dossierConflit: dossierConflits[0] ?? null,
            contactConflit: contactConflits[0] ?? null,
            historique: lignes,
          };
        })
        .then(({ rows, liens, journaux, dossierConflit, contactConflit, historique: lignes }) => {
          if (stop) return;
          setPersonnalises(rows);
          setElements(liens);
          setConflits(journaux);
          setConflitDossier(dossierConflit);
          setConflitContact(contactConflit);
          setHistorique(lignes);
        })
        .catch(() => {
          if (stop) return;
          setElements(null);
          setConflits([]);
          setConflitDossier(null);
          setConflitContact(null);
          setHistorique([]);
        });
    };
    tick();
    const timer = window.setInterval(tick, 1_500);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [dossier.id, intercalaire, intercalairesSync]);

  useEffect(() => {
    if (elementsChrono !== undefined) return;
    let stop = false;
    const tick = () => {
      void chargerChrono(dossier.id)
        .then((items) => {
          if (!stop) setChronoSync(items);
        })
        .catch(() => {
          if (!stop) setChronoSync(null);
        });
    };
    tick();
    const timer = window.setInterval(tick, 1_500);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [dossier.id, elementsChrono, tourChrono]);

  const chronoItems = elementsChrono ?? chronoSync;

  useEffect(() => {
    if (!intercalairesSync) return;
    let stop = false;
    const tick = () => {
      void compterElementsDossier(dossier.id).then((lus) => {
        if (!stop) setCompteurs(lus);
      });
    };
    tick();
    const timer = window.setInterval(tick, 1_500);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [dossier.id, intercalairesSync]);

  const onglets: IntercalaireItem[] = [
    ...INTERCALAIRES_STANDARDS.map((s) => ({
      ...s,
      compteur: s.id === "chrono" ? chronoItems?.length : compteurs[s.id as keyof CompteursDossier],
    })),
    ...personnalises.map((p) => ({
      id: p.id,
      label: p.nom,
      compteur: elements?.filter((e) => e.intercalaire_id === p.id).length,
      personnalise: true as const,
    })),
  ];

  const titreStandard =
    intercalaire === "procedure"
      ? "Procédure"
      : intercalaire === "documents"
        ? "Documents"
        : intercalaire === "mails"
          ? "Mails"
          : intercalaire === "diligences"
            ? "Diligences"
            : intercalaire === "factures"
              ? "Factures"
              : "Chrono";

  return (
    <div
      className="fond-chemise ecran-dossier relative flex h-full min-h-0 flex-col pt-[28px]"
      data-chemise={dossier.chemise}
      data-testid="ecran-dossier"
      data-dossier-id={dossier.id}
    >
      <div className="dossier-tete">
        <div className="dossier-tete__haut">
          <EtiquetteDossier reference={dossier.reference} nom={dossier.nom} />
          <InfosDossier
            juridiction={dossier.juridiction}
            numeroRg={dossier.numeroRg}
            client={dossier.client}
            adversaire={dossier.adversaire}
            confrere={dossier.confrere}
            typeDossier={dossier.typeDossier}
            etape={dossier.etape}
            lies={dossier.lies}
            plus={infosCompletes}
          />
          <JaugeEcheance lignes={agenda} onReessayer={relireAgenda} />
        </div>
        <div className="dossier-tete__actions">
          <PanneauConvention dossierId={dossier.id} />
          {intercalairesSync ? <CompleterDossier dossierId={dossier.id} /> : null}
          <button
            type="button"
            className="bouton-chemise bouton-chemise--discret"
            aria-expanded={infosCompletes}
            data-testid="infos-dossier-plus"
            onClick={() => {
              setInfosCompletes((actuel) => !actuel);
            }}
          >
            {fr(infosCompletes ? "Moins d'informations" : "Plus d'informations")}
          </button>
        </div>
        {conflitDossier ? (
          <p className="message-info mt-3 max-w-[var(--lecture-max)]" data-testid="dossier-conflit" role="status">
            {fr(
              `Conflit sur ${conflitDossier.champ} : « ${conflitDossier.valeur_remplacee ?? ""} » remplacé par « ${conflitDossier.valeur_appliquee ?? ""} ».`,
            )}
          </p>
        ) : null}
        {conflitContact ? (
          <p className="message-info mt-2 max-w-[var(--lecture-max)]" data-testid="contact-conflit" role="status">
            {fr(
              `Conflit de contact sur ${conflitContact.champ} : « ${conflitContact.valeur_remplacee ?? ""} » remplacé par « ${conflitContact.valeur_appliquee ?? ""} ».`,
            )}
          </p>
        ) : null}
        <ul className="mt-2 text-[length:var(--font-size-dense)] text-sur-chemise empty:hidden" data-testid="contact-historique">
          {historique.map((ligne, index) => (
            <li key={`${ligne.champ}-${String(index)}`}>
              {fr(`${ligne.champ} : ${ligne.valeur_appliquee ?? ""}`)}
            </li>
          ))}
        </ul>
        <IntervenantsDossier dossierId={dossier.id} lignesFixes={intervenantsFixes} />
      </div>

      <div className="tenue-cadre relative mt-5 flex min-h-0 flex-1 flex-col">
        <Feuille uneColonne={!chronoActif} className="min-h-[360px]">
          {chronoActif && chronoItems === null ? (
            <div className="p-[22px]">
              <LectureEnEchec
                texte="Chrono non lu"
                onReessayer={() => {
                  setTourChrono((n) => n + 1);
                }}
              />
            </div>
          ) : chronoActif ? (
            <VueScindee items={chronoItems ?? []} />
          ) : persoActif ? (
            <div className="p-[22px] pb-24" data-testid="vue-intercalaire-perso">
              {conflits.length > 0 ? (
                <div
                  className="message-info mb-4"
                  data-testid="intercalaire-conflit"
                  role="status"
                >
                  {fr(
                    `Conflit de synchronisation sur le nom : « ${conflits[0]?.valeur_remplacee ?? ""} » remplacé par « ${conflits[0]?.valeur_appliquee ?? ""} ».`,
                  )}
                </div>
              ) : null}
              <label className="etiquette-champ" htmlFor="intercalaire-renommer">
                {fr("Nom de l'intercalaire")}
              </label>
              <input
                id="intercalaire-renommer"
                data-rien-a-perdre
                className="champ mb-4 max-w-md"
                data-testid="intercalaire-renommer"
                value={nomEdition}
                maxLength={24}
                onChange={(event) => {
                  const valeur = event.target.value;
                  setBrouillonNom((prev) => ({
                    ...prev,
                    [String(intercalaire)]: valeur,
                  }));
                }}
                onBlur={() => {
                  const actuel = personnalises.find((p) => p.id === intercalaire)?.nom ?? "";
                  if (nomEdition.trim() !== "" && nomEdition.trim() !== actuel) {
                    annoncerEchec(
                      renommerIntercalaire(String(intercalaire), nomEdition),
                      "Le nom de l'intercalaire n'a pas pu être enregistré.",
                    );
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    (event.target as HTMLInputElement).blur();
                  }
                }}
              />
              <p className="mb-4 max-w-[var(--lecture-max)] text-graphite">
                {fr(
                  "Intercalaire créé pour ce dossier. Rattachez-y des éléments du chrono : ils resteront aussi visibles dans le chrono.",
                )}
              </p>
              <ElementsIntercalaire
                key={intercalaire}
                intercalaireId={intercalaire}
                dossierId={dossier.id}
                liens={elements?.filter((e) => e.intercalaire_id === intercalaire) ?? null}
              />
            </div>
          ) : intercalaire === "documents" ? (
            <ClasseurDocuments key={dossier.id} dossierId={dossier.id} />
          ) : intercalaire === "diligences" ? (
            <IntercalaireDiligences
              key={dossier.id}
              dossierId={dossier.id}
              onSaisirTemps={onSaisirTemps}
              preparation={preparation}
              onBrouillonCree={onBrouillonCree}
            />
          ) : (
            <div className="p-[22px] pb-24">
              <h3 className="feuille-titre mb-2">
                {fr(titreStandard)}
              </h3>
              <p className="etat-vide">
                {fr("Vue non détaillée dans cette version.")}
              </p>
            </div>
          )}
        </Feuille>
        <Intercalaires
          items={onglets}
          actif={intercalaire}
          onChanger={(id) => {
            setPreparation(null);
            setIntercalaire(id);
          }}
          onCreer={
            intercalairesSync
              ? async (nom) => {
                  const id = await creerIntercalaire(dossier.id, nom);
                  setIntercalaire(id);
                }
              : undefined
          }
          onRetirer={
            intercalairesSync
              ? async (id) => {
                  if (estIntercalaireStandard(id)) return;
                  await retirerIntercalaire(String(id));
                  if (intercalaire === id) setIntercalaire("chrono");
                }
              : undefined
          }
        />
      </div>

      {/* Ces deux intercalaires ont leur propre barre, à la même place : celle-ci recevrait les clics à sa place. */}
      {intercalaire === "documents" || intercalaire === "diligences" ? null : (
        <BarreActions
          actions={[
            { id: "nouveau-mail", label: "Nouveau mail", primaire: true, onClick: onNouveauMail },
            { id: "saisir-temps", label: "Saisir du temps", raccourci: "T", onClick: onSaisirTemps },
            { id: "facturer", label: "Facturer", onClick: onFacturer },
            {
              id: "calculer-delai",
              label: "Calculer un délai",
              onClick: onCalculerDelai,
            },
          ]}
        />
      )}
    </div>
  );
}

/** Jeu de démonstration pour la galerie et les captures (trois chemises du prototype). */
export type DossierDemo = DossierVue;

export const DOSSIERS_DEMO: DossierDemo[] = [
  {
    id: "demo-kraft",
    reference: "2026-042",
    nom: "Ferrand Métal",
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Nanterre",
    numeroRg: "24/03812",
    client: "SAS Ferrand Métal",
    adversaire: "SARL Dupuis Outillage",
    confrere: "Me Clément Vasseur",
    typeDossier: "contentieux",
    etape: "instruction",
    lies: "2026-019, recouvrement Ferrand Métal",
  },
  {
    id: "demo-bleu",
    reference: "2026-031",
    nom: "Martin c/ Assurances Loire",
    chemise: "bleu-classeur",
    juridiction: "Cour d'appel de Lyon",
    numeroRg: "25/00441",
    client: "M. Paul Martin",
    adversaire: "SA Assurances Loire",
    confrere: "Me Anne Perrin",
    typeDossier: "contentieux",
    etape: "plaidoirie",
  },
  {
    id: "demo-amande",
    reference: "2026-038",
    nom: "SCI des Lilas",
    chemise: "vert-amande",
    juridiction: "Tribunal judiciaire de Lyon",
    numeroRg: "23/01990",
    client: "SCI des Lilas",
    adversaire: "M. Henri Durand",
    confrere: "Me Sophie Roche",
    typeDossier: "conseil",
    etape: "ouverture",
  },
  {
    id: "demo-lilas",
    reference: "2026-057",
    nom: "Succession Moreau",
    chemise: "lilas",
    juridiction: "Tribunal judiciaire de Lyon",
    numeroRg: "26/00718",
    client: "Mme Claire Moreau",
    adversaire: "M. Julien Moreau",
    confrere: "Me Lucas Garnier",
    typeDossier: "conseil",
    etape: "instruction",
  },
];
