import { useCallback, useEffect, useMemo, useState } from "react";
import { BarreActions } from "@/coque/BarreActions";
import { Feuille } from "@/coque/Feuille";
import { TexteReferences } from "@/coque/TexteReferences";
import { IconeCadenas } from "@/coque/chrono/icones";
import { totalHtAFacturer, type LigneAFacturer } from "@/facturation/aFacturer";
import { encaisserFacture, ouvrirSaisieEncaissement, type SaisieEncaissement } from "@/facturation/encaisserFacture";
import { libelleStatutFacture, phrasesPlateforme } from "@/facturation/factureAffichage";
import { lireAFacturerLocal } from "@/facturation/lireAFacturer";
import { lireFacturesCabinet, type FactureCabinet } from "@/facturation/lireFacturesCabinet";
import { leverIrrecouvrable, poserIrrecouvrable } from "@/facturation/irrecouvrableFacture";
import {
  apercuRelance,
  envoyerRelance,
  type ApercuRelance,
} from "@/facturation/relancerFacture";
import { encoursParAnciennete } from "@/facturation/encours";
import { resteDuCentimes } from "@/facturation/resteDu";
import { centimesDepuisEuros, eurosDepuisCentimes } from "@/facturation/ecrireTemps";
import { lireTableauDeBord, type LectureTableauDeBord } from "@/facturation/lireTableauDeBord";
import {
  factureCorrespondFiltre,
  factureCorrespondRecherche,
  periodeMoisCourant,
  periodeMoisPrecedent,
  type FiltreFactures,
} from "@/facturation/tableauDeBord";
import { formatMontant } from "@/lib/format";
import { fr } from "@/lib/fr";
import { aujourdhuiParis } from "@/lib/jourParis";
import { libelleReferenceDossier } from "@/lib/referenceDossier";

function formatHeuresMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h)} h ${String(m).padStart(2, "0")}`;
}

export type LigneFactureDemo = {
  id: string;
  libelle: string;
  statut: string;
  montant: string;
};

export type OngletFacturation = "tableau" | "factures" | "a-facturer";

type EcranFacturationProps = {
  onNouveauDossier: () => void;
  onNouveauMail: () => void;
  onSaisirTemps: () => void;
  /** URL de l'instance pour l'encaissement en ligne ; absente en galerie. */
  instanceUrl?: string;
  /** Ouvre le dossier sur l'intercalaire Diligences. */
  onOuvrirDossierDiligences: (
    id: string,
    nom: string,
    chemise: string,
    reference?: string | null,
  ) => void;
  /** Galerie : jeu de démonstration Factures, pas d'appel API. */
  lignesFixes?: LigneFactureDemo[];
  /** Galerie : lignes « À facturer » figées. */
  aFacturerFixes?: readonly LigneAFacturer[];
  /** Onglet montré à l'ouverture ; sans lui, le tableau de bord. */
  ongletInitial?: OngletFacturation;
};

const ONGLETS: { id: OngletFacturation; label: string }[] = [
  { id: "tableau", label: "Tableau de bord" },
  { id: "factures", label: "Factures" },
  { id: "a-facturer", label: "À facturer" },
];

/** Feuille unique hors dossier (§ 7.6). Onglets d'après la maquette prototype-facturation. */
export function EcranFacturation({
  onNouveauDossier,
  onNouveauMail,
  onSaisirTemps,
  instanceUrl,
  onOuvrirDossierDiligences,
  lignesFixes,
  aFacturerFixes,
  ongletInitial = "tableau",
}: EcranFacturationProps) {
  const [onglet, setOnglet] = useState<OngletFacturation>(ongletInitial);
  const [factures, setFactures] = useState<FactureCabinet[]>([]);
  const [aFacturer, setAFacturer] = useState<LigneAFacturer[]>([]);
  const [factureId, setFactureId] = useState<string | null>(null);
  const [modeEncais, setModeEncais] = useState(false);
  const [modeRelance, setModeRelance] = useState(false);
  const [modeIrrec, setModeIrrec] = useState(false);
  const [motifIrrec, setMotifIrrec] = useState("");
  const [apercuRelanceEtat, setApercuRelanceEtat] = useState<ApercuRelance | null>(null);
  const [montantEncais, setMontantEncais] = useState("");
  const [saisieEncais, setSaisieEncais] = useState<SaisieEncaissement | null>(null);
  const [messageAction, setMessageAction] = useState("");
  const [filtre, setFiltre] = useState<FiltreFactures>("tous");
  const [recherche, setRecherche] = useState("");
  const [periodeCle, setPeriodeCle] = useState<"courant" | "precedent">("courant");
  const [rentabiliteVue, setRentabiliteVue] = useState<"dos" | "cli">("dos");
  const [tableau, setTableau] = useState<LectureTableauDeBord | null>(null);
  const demo = lignesFixes !== undefined;

  const jour = aujourdhuiParis();
  const periode = useMemo(
    () => (periodeCle === "precedent" ? periodeMoisPrecedent(jour) : periodeMoisCourant(jour)),
    [periodeCle, jour],
  );

  const recharger = useCallback(() => {
    if (demo) return;
    void lireFacturesCabinet()
      .then((liste) => {
        setFactures(liste);
        setFactureId((actuel) => {
          if (actuel && liste.some((f) => f.id === actuel)) return actuel;
          return liste[0]?.id ?? null;
        });
      })
      .catch(() => {
        setFactures([]);
      });
    void lireAFacturerLocal()
      .then(setAFacturer)
      .catch(() => {
        setAFacturer([]);
      });
    void lireTableauDeBord(periode, jour)
      .then(setTableau)
      .catch(() => {
        setTableau(null);
      });
  }, [demo, periode, jour]);

  useEffect(() => {
    recharger();
    if (demo) return;
    const timer = window.setInterval(recharger, 4_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [demo, recharger]);

  const lignesAFacturer = aFacturerFixes ?? aFacturer;
  const factureChoisie = useMemo(
    () => factures.find((f) => f.id === factureId) ?? null,
    [factures, factureId],
  );

  const facturesFiltrees = useMemo(() => {
    const jour = aujourdhuiParis();
    return factures.filter(
      (f) =>
        factureCorrespondFiltre(f, filtre, jour) &&
        factureCorrespondRecherche(f, recherche),
    );
  }, [factures, filtre, recherche]);

  const sousTitre = useMemo(() => {
    if (demo) {
      return lignesFixes.length === 0
        ? "Aucune facture pour l'instant"
        : `${String(lignesFixes.length)} pièces de facturation`;
    }
    const aEncaisser = factures.filter((f) => resteDuCentimes(f) > 0).length;
    const brouillons = factures.filter((f) => libelleStatutFacture(f) === "Brouillon").length;
    return `${String(aEncaisser)} factures à encaisser, ${String(brouillons)} brouillons, ${String(lignesAFacturer.length)} dossiers à facturer`;
  }, [demo, lignesFixes, factures, lignesAFacturer.length]);

  const encours = useMemo(() => encoursParAnciennete(factures, aujourdhuiParis()), [factures]);

  async function confirmerEncaissement() {
    if (!factureChoisie || !instanceUrl || saisieEncais === null) return;
    const centimes = centimesDepuisEuros(montantEncais);
    if (centimes === null) {
      setMessageAction(fr("Indiquez un montant reçu valide."));
      return;
    }
    setMessageAction(fr("Enregistrement de l'encaissement…"));
    const resultat = await encaisserFacture({
      instanceUrl,
      factureId: factureChoisie.id,
      montantCentimes: centimes,
      saisie: saisieEncais,
    });
    if (!resultat.ok) {
      setMessageAction(fr(resultat.message));
      return;
    }
    setModeEncais(false);
    setMessageAction(fr("Encaissement enregistré."));
    recharger();
  }

  async function confirmerIrrecouvrable() {
    if (!factureChoisie || !instanceUrl) return;
    setMessageAction(fr("Enregistrement de la créance irrécouvrable…"));
    const resultat = await poserIrrecouvrable({
      instanceUrl,
      factureId: factureChoisie.id,
      motif: motifIrrec,
      date: aujourdhuiParis(),
    });
    if (!resultat.ok) {
      setMessageAction(fr(resultat.message));
      return;
    }
    setModeIrrec(false);
    setMotifIrrec("");
    setMessageAction(fr("Créance posée irrécouvrable."));
    recharger();
  }

  async function confirmerLeveeIrrecouvrable() {
    if (!factureChoisie || !instanceUrl) return;
    setMessageAction(fr("Levée de la créance irrécouvrable…"));
    const resultat = await leverIrrecouvrable({
      instanceUrl,
      factureId: factureChoisie.id,
    });
    if (!resultat.ok) {
      setMessageAction(fr(resultat.message));
      return;
    }
    setMessageAction(fr("Créance irrécouvrable levée."));
    recharger();
  }

  async function ouvrirRelance() {
    if (!factureChoisie || !instanceUrl) return;
    setModeEncais(false);
    setModeIrrec(false);
    setModeRelance(true);
    setApercuRelanceEtat(null);
    setMessageAction(fr("Préparation de la relance…"));
    const resultat = await apercuRelance({
      instanceUrl,
      factureId: factureChoisie.id,
    });
    if (!resultat.ok) {
      setMessageAction(fr(resultat.message));
      setModeRelance(false);
      return;
    }
    setApercuRelanceEtat(resultat.apercu);
    setMessageAction("");
  }

  async function confirmerRelance() {
    if (!factureChoisie || !instanceUrl || !apercuRelanceEtat) return;
    setMessageAction(fr("Mise en file d'envoi…"));
    const resultat = await envoyerRelance({
      instanceUrl,
      factureId: factureChoisie.id,
      dossierId: factureChoisie.dossierId,
      apercu: apercuRelanceEtat,
    });
    if (!resultat.ok) {
      setMessageAction(fr(resultat.message));
      return;
    }
    setModeRelance(false);
    setApercuRelanceEtat(null);
    setMessageAction(fr(`Relance de niveau ${String(resultat.niveau)} mise en file d'envoi.`));
  }

  return (
    <div
      className="fond-neutre relative flex h-full min-h-0 flex-col ecran"
      data-testid="ecran-facturation"
      data-fond="neutre"
      data-onglet={onglet}
    >
      <header className="ecran-tete">
        <div>
          <h1 className="ecran-tete__titre">{fr("Facturation")}</h1>
          <p className="ecran-tete__sous-titre">{fr(sousTitre)}</p>
        </div>
      </header>
      <Feuille uneColonne className="min-h-[360px]">
        <div className="facturation-feuille">
          <div
            className="facturation-onglets"
            role="tablist"
            aria-label={fr("Sections de la facturation")}
            data-testid="facturation-onglets"
          >
            {ONGLETS.map((entree) => {
              const compteur =
                entree.id === "factures"
                  ? demo
                    ? lignesFixes.length
                    : factures.length
                  : entree.id === "a-facturer"
                    ? lignesAFacturer.length
                    : null;
              return (
                <button
                  key={entree.id}
                  type="button"
                  role="tab"
                  id={`facturation-tab-${entree.id}`}
                  aria-selected={onglet === entree.id}
                  aria-controls={`facturation-panel-${entree.id}`}
                  data-testid={`facturation-onglet-${entree.id}`}
                  className="facturation-onglet"
                  onClick={() => {
                    setOnglet(entree.id);
                    setModeEncais(false);
                    setModeRelance(false);
                    setMessageAction("");
                  }}
                >
                  {fr(entree.label)}
                  {compteur !== null ? <b>{String(compteur)}</b> : null}
                </button>
              );
            })}
          </div>

          {onglet === "tableau" ? (
            <div
              className="facturation-corps facturation-scroll"
              role="tabpanel"
              id="facturation-panel-tableau"
              aria-labelledby="facturation-tab-tableau"
              data-testid="facturation-panel-tableau"
            >
              <div className="facturation-tdb" data-testid="facturation-tableau-attente">
                <div className="facturation-tdb-tete">
                  <h3>{fr("Tableau de bord")}</h3>
                  <div className="seg" role="group" aria-label={fr("Période")}>
                    <button
                      type="button"
                      aria-pressed={periodeCle === "precedent"}
                      data-testid="facturation-periode-precedent"
                      onClick={() => {
                        setPeriodeCle("precedent");
                      }}
                    >
                      {fr("Mois précédent")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={periodeCle === "courant"}
                      data-testid="facturation-periode-courant"
                      onClick={() => {
                        setPeriodeCle("courant");
                      }}
                    >
                      {fr("Mois en cours")}
                    </button>
                  </div>
                </div>
                <div className="facturation-kpis" data-testid="facturation-kpis">
                  <div className="facturation-kpi" data-testid="facturation-kpi-facture">
                    <h4>{fr("Facturé, hors taxes")}</h4>
                    <div className="facturation-kpi-v">
                      {formatMontant(tableau?.factureHtCentimes ?? 0)}
                    </div>
                    <p>
                      {fr(
                        `${String(tableau?.nombreFacturesHorsAvoirs ?? 0)} factures, avoirs déduits`,
                      )}
                    </p>
                  </div>
                  <div className="facturation-kpi" data-testid="facturation-kpi-encaisse">
                    <h4>{fr("Encaissé, toutes taxes comprises")}</h4>
                    <div className="facturation-kpi-v">
                      {formatMontant(tableau?.encaisseCentimes ?? 0)}
                    </div>
                    <p>{fr("Sur les factures de la période")}</p>
                  </div>
                  <div className="facturation-kpi" data-testid="facturation-encours-total">
                    <h4>{fr("Encours à ce jour, toutes taxes comprises")}</h4>
                    <div className="facturation-kpi-v">
                      {formatMontant((tableau?.encours ?? encours).totalCentimes)}
                    </div>
                    <ul className="facturation-af-liste" data-testid="facturation-encours-buckets">
                      {(tableau?.encours ?? encours).buckets.map((bucket) => (
                        <li key={bucket.tranche} data-testid="facturation-encours-tranche">
                          {fr(
                            `${bucket.tranche} jours : ${formatMontant(bucket.montantCentimes)} (${String(bucket.nombre)})`,
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="facturation-kpi" data-testid="facturation-kpi-diligences">
                    <h4>{fr("Diligences non facturées")}</h4>
                    <div className="facturation-kpi-v">
                      {fr(formatHeuresMinutes(tableau?.diligences.minutesTemps ?? 0))}
                    </div>
                    <p>
                      {fr(
                        `Valeur estimée ${formatMontant(tableau?.diligences.valeurHtCentimes ?? 0)} hors taxes, sur ${String(tableau?.diligences.nombreDossiers ?? 0)} dossiers`,
                      )}
                    </p>
                    <button
                      type="button"
                      className="lien-facturation"
                      data-testid="facturation-voir-a-facturer"
                      onClick={() => {
                        setOnglet("a-facturer");
                      }}
                    >
                      {fr("Voir ce qui reste à facturer")}
                    </button>
                  </div>
                  <div className="facturation-kpi" data-testid="facturation-kpi-pa">
                    <h4>{fr("Plateforme agréée")}</h4>
                    <div className="facturation-kpi-v">
                      {fr(`${String(tableau?.plateformeARegarder ?? 0)} à regarder`)}
                    </div>
                    <p>{fr("Factures rejetées, en attente d'envoi ou jamais déposées")}</p>
                  </div>
                  <div className="facturation-kpi" data-testid="facturation-kpi-mails">
                    <h4>{fr("Mails à classer")}</h4>
                    <div className="facturation-kpi-v">{String(tableau?.mailsAClasser ?? 0)}</div>
                    <p>{fr("Dans la boîte de réception, avec ou sans suggestion de dossier")}</p>
                  </div>
                </div>
                <div className="facturation-rent" data-testid="facturation-rentabilite">
                  <div className="facturation-tdb-tete">
                    <h3>{fr("Rentabilité")}</h3>
                    <div className="seg" role="group" aria-label={fr("Regrouper par")}>
                      <button
                        type="button"
                        aria-pressed={rentabiliteVue === "dos"}
                        data-testid="facturation-rent-dossier"
                        onClick={() => {
                          setRentabiliteVue("dos");
                        }}
                      >
                        {fr("Par dossier")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={rentabiliteVue === "cli"}
                        data-testid="facturation-rent-client"
                        onClick={() => {
                          setRentabiliteVue("cli");
                        }}
                      >
                        {fr("Par client")}
                      </button>
                    </div>
                  </div>
                  {rentabiliteVue === "dos" ? (
                    <ul className="facturation-af-liste" data-testid="facturation-rent-dossiers">
                      {(tableau?.rentabiliteDossiers ?? []).map((ligne) => (
                        <li key={ligne.dossierId}>
                          {fr(
                            `${libelleReferenceDossier(ligne.dossierReference)} — ${ligne.dossierNom} : ${formatMontant(ligne.factureHtCentimes)} / ${formatMontant(ligne.valeurTempsCentimes)} (${String(ligne.pourcentage)} %)`,
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <ul className="facturation-af-liste" data-testid="facturation-encours-clients">
                      {(tableau?.rentabiliteClients ?? encours.parClient.map((c) => ({
                        clientNom: c.clientNom,
                        factureHtCentimes: 0,
                        encaisseCentimes: 0,
                        encoursCentimes: c.montantCentimes,
                      }))).map((ligne) => (
                        <li key={ligne.clientNom} data-testid="facturation-encours-client">
                          {fr(
                            `${ligne.clientNom} : facturé ${formatMontant(ligne.factureHtCentimes)}, encaissé ${formatMontant(ligne.encaisseCentimes)}, encours ${formatMontant(ligne.encoursCentimes)}`,
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <p className="facturation-hint" data-testid="facturation-tdb-mention">
                  {fr(
                    "Comment lire ces chiffres. Chiffres calculés sur les dossiers auxquels vous avez accès. Facturé : factures validées, hors taxes, avoirs déduits. Encaissé : sommes reçues sur les factures émises pendant la période. Encours : factures validées moins encaissements, provisions imputées et avoirs, ancienneté depuis l'émission. Rentabilité : facturé hors taxes rapporté à la valeur du temps passé au taux retenu.",
                  )}
                </p>
              </div>
            </div>
          ) : null}

          {onglet === "factures" ? (
            <div
              className="facturation-corps facturation-factures"
              role="tabpanel"
              id="facturation-panel-factures"
              aria-labelledby="facturation-tab-factures"
              data-testid="facturation-panel-factures"
            >
              {demo ? (
                <ListeFacturesDemo lignes={lignesFixes} />
              ) : (
                <>
                  <div className="facturation-liste-col">
                    <div className="facturation-liste-tete">
                      <label className="facturation-rech">
                        <input
                          type="search"
                          value={recherche}
                          data-testid="facturation-recherche"
                          aria-label={fr("Rechercher une facture")}
                          placeholder={fr("Rechercher : numéro, client, dossier")}
                          onChange={(e) => {
                            setRecherche(e.target.value);
                          }}
                        />
                      </label>
                      <div className="seg" role="group" aria-label={fr("Filtrer les factures")}>
                        {(
                          [
                            ["tous", "Toutes"],
                            ["brouillons", "Brouillons"],
                            ["a-encaisser", "À encaisser"],
                            ["en-retard", "En retard"],
                            ["encaissees", "Encaissées"],
                            ["avoirs", "Avoirs"],
                          ] as const
                        ).map(([id, label]) => (
                          <button
                            key={id}
                            type="button"
                            aria-pressed={filtre === id}
                            data-testid={`facturation-filtre-${id}`}
                            onClick={() => {
                              setFiltre(id);
                              setModeEncais(false);
                              setModeRelance(false);
                            }}
                          >
                            {fr(label)}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="facturation-liste-corps">
                      {facturesFiltrees.length === 0 ? (
                        <p className="etat-vide" data-testid="facturation-vide">
                          {fr("Aucune facture à afficher pour l'instant.")}
                        </p>
                      ) : (
                        <ul data-testid="facturation-liste">
                          {facturesFiltrees.map((facture) => {
                            const libelle = libelleStatutFacture(facture);
                            const selectionnee = facture.id === factureId;
                            return (
                              <li key={facture.id}>
                                <button
                                  type="button"
                                  className={`facturation-fl${selectionnee ? " facturation-fl--sel" : ""}`}
                                  data-testid="facture-ligne"
                                  data-statut={libelle}
                                  data-chemise={facture.dossierChemise ?? undefined}
                                  aria-pressed={selectionnee}
                                  onClick={() => {
                                    setFactureId(facture.id);
                                    setModeEncais(false);
                                    setModeRelance(false);
                                    setModeIrrec(false);
                                    setMessageAction("");
                                  }}
                                >
                                  <span className="facturation-fl__num">
                                    {facture.dossierReference ? (
                                      <span className="mails-dos" data-chemise={facture.dossierChemise ?? undefined}>
                                        <i aria-hidden />
                                        {fr(libelleReferenceDossier(facture.dossierReference))}
                                      </span>
                                    ) : null}
                                    <span>
                                      {facture.numero ? (
                                        fr(facture.numero)
                                      ) : (
                                        <span className="facturation-fl__sn">{fr("Sans numéro")}</span>
                                      )}
                                    </span>
                                  </span>
                                  <span className="facturation-fl__tx">
                                    <b>{fr(facture.clientNom ?? facture.dossierNom ?? "Client inconnu")}</b>
                                    <span>
                                      <TexteReferences texte={facture.objet ?? "Sans objet"} />
                                    </span>
                                  </span>
                                  <span className="facturation-fl__mt">
                                    {formatMontant(facture.montantTtcCentimes)}
                                    {libelle === "Payée en partie" ? (
                                      <small>{fr(`reste ${formatMontant(resteDuCentimes(facture))}`)}</small>
                                    ) : null}
                                  </span>
                                  <span className="facturation-fl__st">
                                    <StatutBadge libelle={libelle} />
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  </div>
                  <ApercuFacture
                    facture={factureChoisie}
                    modeEncais={modeEncais}
                    modeRelance={modeRelance}
                    modeIrrec={modeIrrec}
                    motifIrrec={motifIrrec}
                    montantEncais={montantEncais}
                    messageAction={messageAction}
                    peutAgir={Boolean(instanceUrl)}
                    onMontantEncais={setMontantEncais}
                    onMotifIrrec={setMotifIrrec}
                    onOuvrirEncais={() => {
                      if (!factureChoisie) return;
                      setModeRelance(false);
                      setModeIrrec(false);
                      setModeEncais(true);
                      setMontantEncais(eurosDepuisCentimes(resteDuCentimes(factureChoisie)));
                      setSaisieEncais(ouvrirSaisieEncaissement());
                      setMessageAction("");
                    }}
                    onAnnulerEncais={() => {
                      setModeEncais(false);
                    }}
                    onConfirmerEncais={() => {
                      void confirmerEncaissement();
                    }}
                    apercuRelance={apercuRelanceEtat}
                    onOuvrirRelance={() => {
                      void ouvrirRelance();
                    }}
                    onAnnulerRelance={() => {
                      setModeRelance(false);
                      setApercuRelanceEtat(null);
                    }}
                    onConfirmerRelance={() => {
                      void confirmerRelance();
                    }}
                    onOuvrirIrrec={() => {
                      setModeEncais(false);
                      setModeRelance(false);
                      setModeIrrec(true);
                      setMotifIrrec("");
                      setMessageAction("");
                    }}
                    onAnnulerIrrec={() => {
                      setModeIrrec(false);
                    }}
                    onConfirmerIrrec={() => {
                      void confirmerIrrecouvrable();
                    }}
                    onLeverIrrec={() => {
                      void confirmerLeveeIrrecouvrable();
                    }}
                  />
                </>
              )}
            </div>
          ) : null}

          {onglet === "a-facturer" ? (
            <div
              className="facturation-corps facturation-scroll"
              role="tabpanel"
              id="facturation-panel-a-facturer"
              aria-labelledby="facturation-tab-a-facturer"
              data-testid="facturation-panel-a-facturer"
            >
              <OngletAFacturer
                lignes={lignesAFacturer}
                onOuvrir={onOuvrirDossierDiligences}
              />
            </div>
          ) : null}
        </div>
      </Feuille>
      <BarreActions
        actions={[
          { id: "nouveau-dossier", label: "Nouveau dossier", onClick: onNouveauDossier },
          { id: "nouveau-mail", label: "Nouveau mail", onClick: onNouveauMail },
          { id: "saisir-temps", label: "Saisir du temps", onClick: onSaisirTemps },
        ]}
      />
    </div>
  );
}

function ListeFacturesDemo({ lignes }: { lignes: readonly LigneFactureDemo[] }) {
  if (lignes.length === 0) {
    return (
      <div className="p-[22px] pb-24">
        <p className="etat-vide" data-testid="facturation-vide">
          {fr("Aucune facture à afficher pour l'instant. Saisissez du temps pour préparer un brouillon.")}
        </p>
      </div>
    );
  }
  return (
    <div className="p-[22px] pb-24" data-testid="facturation-liste-demo">
      <div className="factures">
        <p className="factures__entete" aria-hidden="true">
          <span>{fr("État")}</span>
          <span>{fr("Pièce")}</span>
          <span className="montant">{fr("Montant")}</span>
        </p>
        <ul data-testid="facturation-liste">
          {lignes.map((ligne) => (
            <li key={ligne.id} className="factures__ligne" data-testid="facture-ligne" data-statut={ligne.statut}>
              <span>
                {ligne.statut === "Brouillon" ? (
                  <span className="etat-brouillon">{fr(ligne.statut)}</span>
                ) : (
                  <span className="badge-definitif">
                    <IconeCadenas />
                    {fr(ligne.statut)}
                  </span>
                )}
              </span>
              <span className="min-w-0 truncate">
                <TexteReferences texte={ligne.libelle} />
              </span>
              <span className="montant font-bold">{fr(ligne.montant)}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function StatutBadge({ libelle }: { libelle: string }) {
  if (libelle === "Brouillon") {
    return <span className="etat-brouillon">{fr(libelle)}</span>;
  }
  if (libelle === "Encaissée") {
    return <span className="facturation-st facturation-st--ok">{fr(libelle)}</span>;
  }
  if (libelle === "Avoir") {
    return (
      <span className="badge-definitif">
        <IconeCadenas />
        {fr(libelle)}
      </span>
    );
  }
  if (libelle === "Irrécouvrable") {
    return <span className="facturation-st facturation-st--warn">{fr(libelle)}</span>;
  }
  if (libelle === "Payée en partie" || libelle === "À encaisser") {
    return <span className="facturation-st facturation-st--warn">{fr(libelle)}</span>;
  }
  return <span className="facturation-st">{fr(libelle)}</span>;
}

function ApercuFacture({
  facture,
  modeEncais,
  modeRelance,
  modeIrrec,
  motifIrrec,
  apercuRelance,
  montantEncais,
  messageAction,
  peutAgir,
  onMontantEncais,
  onMotifIrrec,
  onOuvrirEncais,
  onAnnulerEncais,
  onConfirmerEncais,
  onOuvrirRelance,
  onAnnulerRelance,
  onConfirmerRelance,
  onOuvrirIrrec,
  onAnnulerIrrec,
  onConfirmerIrrec,
  onLeverIrrec,
}: {
  facture: FactureCabinet | null;
  modeEncais: boolean;
  modeRelance: boolean;
  modeIrrec: boolean;
  motifIrrec: string;
  apercuRelance: ApercuRelance | null;
  montantEncais: string;
  messageAction: string;
  peutAgir: boolean;
  onMontantEncais: (valeur: string) => void;
  onMotifIrrec: (valeur: string) => void;
  onOuvrirEncais: () => void;
  onAnnulerEncais: () => void;
  onConfirmerEncais: () => void;
  onOuvrirRelance: () => void;
  onAnnulerRelance: () => void;
  onConfirmerRelance: () => void;
  onOuvrirIrrec: () => void;
  onAnnulerIrrec: () => void;
  onConfirmerIrrec: () => void;
  onLeverIrrec: () => void;
}) {
  if (!facture) {
    return (
      <section className="facturation-apercu" data-testid="facturation-apercu-vide">
        <div className="vide-facturation">
          <b>{fr("Aucune facture sélectionnée")}</b>
          <span>{fr("Choisissez une facture dans la liste.")}</span>
        </div>
      </section>
    );
  }
  const libelle = libelleStatutFacture(facture);
  const reste = resteDuCentimes(facture);
  const enRetard =
    reste > 0 && facture.dateEcheance !== null && facture.dateEcheance < aujourdhuiParis();
  const actionsLibres = !modeEncais && !modeRelance && !modeIrrec;

  return (
    <section
      className="facturation-apercu"
      data-testid="facturation-apercu"
      data-chemise={facture.dossierChemise ?? undefined}
    >
      <div className="facturation-apercu__h">
        {facture.dossierReference ? (
          <span className="mails-dos" data-chemise={facture.dossierChemise ?? undefined}>
            <i aria-hidden />
            {fr(libelleReferenceDossier(facture.dossierReference))}
          </span>
        ) : null}
        <StatutBadge libelle={libelle} />
      </div>
      <h3>{fr(facture.numero ? `${libelle === "Avoir" ? "Avoir" : "Facture"} ${facture.numero}` : "Brouillon de facture")}</h3>
      <p className="facturation-apercu__sous">
        {fr(
          [facture.clientNom, facture.objet].filter((part) => part && part.trim() !== "").join(", ") ||
            "Sans objet",
        )}
      </p>
      <div className="facturation-mt">
        <div>
          <span>{fr("Total TTC")}</span>
          <span>{formatMontant(facture.montantTtcCentimes)}</span>
        </div>
        {libelle !== "Brouillon" && libelle !== "Avoir" ? (
          <>
            {facture.imputeCentimes > 0 ? (
              <div>
                <span>{fr("Provisions imputées")}</span>
                <span>{formatMontant(facture.imputeCentimes)}</span>
              </div>
            ) : null}
            {facture.annuleCentimes > 0 ? (
              <div>
                <span>{fr("Avoir")}</span>
                <span>{formatMontant(facture.annuleCentimes)}</span>
              </div>
            ) : null}
            <div>
              <span>{fr("Encaissé")}</span>
              <span>{formatMontant(facture.encaisseCentimes)}</span>
            </div>
            <div className="facturation-mt__tot">
              <span>{fr("Reste dû")}</span>
              <span>{formatMontant(reste)}</span>
            </div>
          </>
        ) : null}
      </div>
      {phrasesPlateforme(facture).map((phrase) => (
        <p key={phrase} className="facturation-hint" data-testid="facturation-plateforme">
          {fr(phrase)}
        </p>
      ))}
      {libelle === "Irrécouvrable" && facture.irrecouvrableMotif ? (
        <p className="facturation-hint" data-testid="facturation-irrec-motif">
          {fr(
            facture.irrecouvrableLe
              ? `Irrécouvrable depuis le ${facture.irrecouvrableLe} — ${facture.irrecouvrableMotif}`
              : facture.irrecouvrableMotif,
          )}
        </p>
      ) : null}

      {modeRelance ? (
        <div className="facturation-carte" data-testid="facturation-relance" id="facturation-relance">
          <b>
            {fr(
              apercuRelance
                ? `${apercuRelance.modele_nom}, à valider avant l'envoi`
                : "Relance, à valider avant l'envoi",
            )}
          </b>
          <p>
            {fr(
              apercuRelance
                ? `Destinataire : ${apercuRelance.destinataire}. Rien ne part sans votre accord ; le message est mis en file d'envoi.`
                : "Préparation de l'aperçu…",
            )}
          </p>
          <div className="facturation-msg" data-testid="facturation-relance-apercu">
            {fr(
              apercuRelance
                ? `${apercuRelance.objet}\n\n${apercuRelance.corps_html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}`
                : "Chargement…",
            )}
          </div>
          <div className="facturation-actions">
            <button
              type="button"
              className="btn-facturation btn-facturation--fort"
              disabled={!peutAgir || !apercuRelance}
              data-testid="facturation-relance-envoyer"
              onClick={onConfirmerRelance}
            >
              {fr("Envoyer la relance")}
            </button>
            <button
              type="button"
              className="btn-facturation"
              data-testid="facturation-relance-annuler"
              onClick={onAnnulerRelance}
            >
              {fr("Annuler")}
            </button>
          </div>
        </div>
      ) : null}

      {modeEncais ? (
        <div className="facturation-encais" data-testid="facturation-encaissement">
          <p className="sec-t">{fr("Enregistrer un encaissement")}</p>
          <label className="etiquette-champ" htmlFor="facturation-encais-montant">
            {fr("Montant reçu")}
          </label>
          <input
            id="facturation-encais-montant"
            data-testid="facturation-encais-montant"
            type="text"
            inputMode="decimal"
            value={montantEncais}
            onChange={(e) => {
              onMontantEncais(e.target.value);
            }}
          />
          <div className="facturation-actions">
            <button
              type="button"
              className="btn-facturation btn-facturation--fort"
              data-testid="facturation-encais-confirmer"
              disabled={!peutAgir}
              onClick={onConfirmerEncais}
            >
              {fr("Enregistrer")}
            </button>
            <button
              type="button"
              className="btn-facturation"
              data-testid="facturation-encais-annuler"
              onClick={onAnnulerEncais}
            >
              {fr("Annuler")}
            </button>
          </div>
          {!peutAgir ? (
            <p className="facturation-hint">{fr("Connexion à l'instance requise pour enregistrer.")}</p>
          ) : null}
        </div>
      ) : null}

      {modeIrrec ? (
        <div className="facturation-encais" data-testid="facturation-irrecouvrable">
          <p className="sec-t">{fr("Créance irrécouvrable")}</p>
          <label className="etiquette-champ" htmlFor="facturation-irrec-motif">
            {fr("Motif")}
          </label>
          <input
            id="facturation-irrec-motif"
            data-testid="facturation-irrec-motif-saisie"
            type="text"
            value={motifIrrec}
            onChange={(e) => {
              onMotifIrrec(e.target.value);
            }}
          />
          <div className="facturation-actions">
            <button
              type="button"
              className="btn-facturation btn-facturation--fort"
              data-testid="facturation-irrec-confirmer"
              disabled={!peutAgir}
              onClick={onConfirmerIrrec}
            >
              {fr("Poser irrécouvrable")}
            </button>
            <button
              type="button"
              className="btn-facturation"
              data-testid="facturation-irrec-annuler"
              onClick={onAnnulerIrrec}
            >
              {fr("Annuler")}
            </button>
          </div>
        </div>
      ) : null}

      {actionsLibres ? (
        <div className="facturation-actions">
          {reste > 0 ? (
            <button
              type="button"
              className="btn-facturation btn-facturation--fort"
              data-testid="facturation-ouvrir-encaissement"
              onClick={onOuvrirEncais}
            >
              {fr("Enregistrer un encaissement")}
            </button>
          ) : null}
          {enRetard ? (
            <button
              type="button"
              className="btn-facturation"
              data-testid="facturation-ouvrir-relance"
              onClick={onOuvrirRelance}
            >
              {fr("Relancer")}
            </button>
          ) : null}
          {reste > 0 && libelle !== "Irrécouvrable" ? (
            <button
              type="button"
              className="btn-facturation"
              data-testid="facturation-ouvrir-irrecouvrable"
              onClick={onOuvrirIrrec}
            >
              {fr("Créance irrécouvrable")}
            </button>
          ) : null}
          {libelle === "Irrécouvrable" ? (
            <button
              type="button"
              className="btn-facturation btn-facturation--fort"
              data-testid="facturation-lever-irrecouvrable"
              disabled={!peutAgir}
              onClick={onLeverIrrec}
            >
              {fr("Lever l'irrécouvrable")}
            </button>
          ) : null}
        </div>
      ) : null}

      {messageAction ? (
        <p className="facturation-hint" data-testid="facturation-message" role="status">
          {messageAction}
        </p>
      ) : null}
    </section>
  );
}

function OngletAFacturer({
  lignes,
  onOuvrir,
}: {
  lignes: readonly LigneAFacturer[];
  onOuvrir: (id: string, nom: string, chemise: string, reference?: string | null) => void;
}) {
  const total = totalHtAFacturer(lignes);
  return (
    <div data-testid="facturation-a-facturer">
      <div className="facturation-af-tot" data-testid="facturation-af-totaux">
        <div>
          <b>{String(lignes.length)}</b>
          <span>{fr(lignes.length === 1 ? "dossier à facturer" : "dossiers à facturer")}</span>
        </div>
        <div>
          <b>{formatMontant(total)}</b>
          <span>{fr("hors taxes, diligences libres")}</span>
        </div>
        <p className="facturation-af-note">
          {fr("Chaque ligne ouvre l'intercalaire Diligences du dossier.")}
        </p>
      </div>
      {lignes.length === 0 ? (
        <div className="vide-facturation" data-testid="facturation-af-vide">
          <b>{fr("Rien à facturer")}</b>
          <span>{fr("Aucun dossier n'a de diligences libres et facturables.")}</span>
        </div>
      ) : (
        <>
          <div className="facturation-af-r facturation-af-r--th" aria-hidden="true">
            <span>{fr("Dossier")}</span>
            <span>{fr("Client")}</span>
            <span className="r">{fr("Montant estimé HT")}</span>
            <span />
          </div>
          <ul className="facturation-af-liste" data-testid="facturation-af-liste">
            {lignes.map((ligne) => (
              <li key={ligne.dossierId} data-testid="facturation-af-ligne" data-chemise={ligne.chemise ?? undefined}>
                <button
                  type="button"
                  className="facturation-af-r facturation-af-ligne"
                  data-testid="facturation-af-ouvrir"
                  onClick={() => {
                    onOuvrir(ligne.dossierId, ligne.nom, ligne.chemise ?? "kraft", ligne.reference);
                  }}
                >
                  <span>
                    <span className="mails-dos" data-chemise={ligne.chemise ?? undefined}>
                      <i aria-hidden />
                      {fr(libelleReferenceDossier(ligne.reference))}
                    </span>
                  </span>
                  <span className="facturation-af-tx">
                    <b>{fr(ligne.nom)}</b>
                    <small>{fr(ligne.client ?? "Client non désigné")}</small>
                  </span>
                  <span className="r facturation-af-mt">{formatMontant(ligne.montantHtCentimes)}</span>
                  <span className="facturation-af-droite">
                    {ligne.conventionManquante ? (
                      <span
                        className="facturation-st facturation-st--warn"
                        data-testid="facturation-af-alerte-convention"
                        role="status"
                      >
                        {fr("Aucune convention signée")}
                      </span>
                    ) : (
                      <span className="facturation-st facturation-st--ok" data-testid="facturation-af-convention-ok">
                        {fr("Convention signée")}
                      </span>
                    )}
                  </span>
                </button>
                {ligne.conventionManquante ? (
                  <div className="facturation-af-alerte" data-testid="facturation-af-bandeau-convention">
                    <b>{fr("Aucune convention d'honoraires signée dans ce dossier")}</b>
                    <span>
                      {fr(
                        "Produisez la convention depuis le dossier, ou continuez en indiquant un motif. Ouvrez les diligences pour préparer la facture.",
                      )}
                    </span>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
