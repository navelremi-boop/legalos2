import { useEffect, useRef, useState } from "react";
import { choisirDensite, lireDensite, type Densite } from "@/coque/densite";
import { BarreActions } from "@/coque/BarreActions";
import { Feuille } from "@/coque/Feuille";
import { fr } from "@/lib/fr";
import {
  analyserPour,
  blocsDepuisTexte,
  estErreurModele,
  MODELE_PAR_DEFAUT,
  type RemiseAZero,
} from "@/lib/modeleReference";
import {
  apercuHorsLigne,
  chargerReferenceCabinet,
  enregistrerReferenceCabinet,
  type ApercuReference,
} from "@/lib/referenceCabinet";
import { clearSession } from "@/lib/session/storage";
import { PanneauIdentiteCabinet } from "@/identite/PanneauIdentiteCabinet";
import { PanneauUtilisateurs } from "@/identite/PanneauUtilisateurs";
import { lireMonProfil } from "@/identite/profilApi";
import type { ProfilMembre } from "@/identite/profilMembre";
import { ReglagesMessagerie, type DemonstrationMessagerie } from "@/messagerie/ReglagesMessagerie";
import { PanneauModeles } from "@/modeles/PanneauModeles";
import { ConstructeurReference } from "@/screens/ConstructeurReference";
import { PanneauQualites, type QualiteReglage } from "@/screens/PanneauQualites";
import { sectionsVisibles } from "@/screens/sectionsReglages";
import { DEMO_CABINET_ID } from "@/sync/demoCabinet";
import { getPowerSyncDatabase } from "@/sync/database";

export type ThemeMode = "light" | "dark" | "system";

type ReglagesProps = {
  themeMode: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  onResetSession?: () => void;
  onReconnect?: () => void;
  instanceUrl: string;
  horsLigne: boolean;
  onNouveauDossier?: () => void;
  onNouveauMail?: () => void;
  onSaisirTemps?: () => void;
  /** Galerie seulement : la rubrique Messagerie s'affiche avec ces données, sans appeler l'API. */
  messagerieDemo?: DemonstrationMessagerie;
  /** Galerie : qualités livrées, modifications locales. */
  qualitesDemo?: readonly QualiteReglage[];
  /** Galerie : membres du cabinet figés pour la rubrique Utilisateurs. */
  utilisateursDemo?: readonly ProfilMembre[];
};

function estRemise(valeur: string): valeur is RemiseAZero {
  return valeur === "annuelle" || valeur === "jamais";
}

export function Reglages({
  themeMode,
  onThemeChange,
  onResetSession,
  onReconnect,
  instanceUrl,
  horsLigne,
  onNouveauDossier,
  onNouveauMail,
  onSaisirTemps,
  messagerieDemo,
  qualitesDemo,
  utilisateursDemo,
}: ReglagesProps) {
  const [nom, setNom] = useState("");
  const [slug, setSlug] = useState("");
  const [baseNom, setBaseNom] = useState("");
  const [baseSlug, setBaseSlug] = useState("");
  const [conflits, setConflits] = useState(0);
  const [refusMessage, setRefusMessage] = useState<string | null>(null);
  const [modeleReference, setModeleReference] = useState(MODELE_PAR_DEFAUT);
  const [remiseAZero, setRemiseAZero] = useState<RemiseAZero>("annuelle");
  const [numeroDepart, setNumeroDepart] = useState("");
  const [apercuValeurs, setApercuValeurs] = useState<ApercuReference>(apercuHorsLigne);
  const [messageReference, setMessageReference] = useState("");
  const [sectionOuverte, setSectionOuverte] = useState("cabinet");
  const [densite, setDensite] = useState<Densite>(lireDensite);
  const [numeroDepartMinimal, setNumeroDepartMinimal] = useState<number | null>(null);
  /** Rôle de l'utilisateur, connu après une lecture de son profil en ligne ; `null` tant qu'il ne l'est pas. */
  const [administrateur, setAdministrateur] = useState<boolean | null>(
    utilisateursDemo === undefined ? null : true,
  );
  const baseNomRef = useRef("");
  const baseSlugRef = useRef("");

  useEffect(() => {
    let stop = false;
    const tick = () => {
      void getPowerSyncDatabase()
        .then((database) =>
          Promise.all([
            database.getAll<{ n: number }>(
              "SELECT COUNT(*) AS n FROM journal_modifications WHERE conflit = 1",
            ),
            database.getAll<{ nom: string; slug: string }>(
              "SELECT nom, slug FROM cabinets WHERE id = ? LIMIT 1",
              [DEMO_CABINET_ID],
            ),
            database.getAll<{ message: string }>(
              "SELECT message FROM refus_sync ORDER BY cree_le DESC LIMIT 1",
            ),
          ]),
        )
        .then(([conflitRows, cabinetRows, refusRows]) => {
          if (stop) return;
          setConflits(conflitRows[0]?.n ?? 0);
          setRefusMessage(refusRows[0]?.message ?? null);
          const cabinet = cabinetRows[0];
          if (!cabinet) return;
          const nomBase = baseNomRef.current;
          const slugBase = baseSlugRef.current;
          setNom((courant) => (courant === nomBase ? cabinet.nom : courant));
          setSlug((courant) => (courant === slugBase ? cabinet.slug : courant));
          baseNomRef.current = cabinet.nom;
          baseSlugRef.current = cabinet.slug;
          setBaseNom(cabinet.nom);
          setBaseSlug(cabinet.slug);
        })
        .catch(() => {
          if (!stop) {
            setConflits(0);
            setRefusMessage(null);
          }
        });
    };
    tick();
    const timer = window.setInterval(tick, 2_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let stop = false;
    void getPowerSyncDatabase()
      .then((database) =>
        database.getAll<{
          nom: string;
          slug: string;
          reference_modele: string | null;
          reference_remise_a_zero: string | null;
        }>(
          "SELECT nom, slug, reference_modele, reference_remise_a_zero FROM cabinets WHERE id = ? LIMIT 1",
          [DEMO_CABINET_ID],
        ),
      )
      .then((rows) => {
        if (stop || rows.length === 0) return;
        const nomLu = rows[0]?.nom ?? "";
        const slugLu = rows[0]?.slug ?? "";
        setNom(nomLu);
        setSlug(slugLu);
        baseNomRef.current = nomLu;
        baseSlugRef.current = slugLu;
        setBaseNom(nomLu);
        setBaseSlug(slugLu);
        const modeleLu = rows[0]?.reference_modele?.trim() ?? "";
        if (modeleLu.length > 0) setModeleReference(modeleLu);
        const remiseLue = rows[0]?.reference_remise_a_zero ?? "";
        if (estRemise(remiseLue)) setRemiseAZero(remiseLue);
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, []);

  useEffect(() => {
    if (horsLigne) return;
    let stop = false;
    void chargerReferenceCabinet(instanceUrl, DEMO_CABINET_ID).then((resultat) => {
      if (stop) return;
      if (resultat.ok) {
        setModeleReference(resultat.etat.modele);
        setRemiseAZero(resultat.etat.remise_a_zero);
        setNumeroDepart(
          resultat.etat.numero_depart === null ? "" : String(resultat.etat.numero_depart),
        );
        setApercuValeurs(resultat.etat.apercu);
        setMessageReference("");
      }
    });
    return () => {
      stop = true;
    };
  }, [horsLigne, instanceUrl]);

  useEffect(() => {
    if (horsLigne || utilisateursDemo !== undefined) return;
    let stop = false;
    void lireMonProfil(instanceUrl).then((resultat) => {
      if (!stop && resultat.ok) setAdministrateur(resultat.profil.role === "administrateur");
    });
    return () => {
      stop = true;
    };
  }, [horsLigne, instanceUrl, utilisateursDemo]);

  const apercuActif = horsLigne ? apercuHorsLigne() : apercuValeurs;
  let apercuTexte = "";
  let erreurModele = "";
  try {
    const modele = analyserPour(modeleReference, remiseAZero);
    apercuTexte = modele.produire(
      apercuActif.annee,
      apercuActif.prochain,
      apercuActif.initiales,
    );
  } catch (err) {
    erreurModele = estErreurModele(err) ? err.message : fr("Modèle invalide.");
  }

  async function enregistrerReference() {
    if (horsLigne) {
      setMessageReference(fr("Modification possible en ligne seulement."));
      setNumeroDepartMinimal(null);
      return;
    }
    const depart = numeroDepart.trim();
    const numero = depart === "" ? null : Number(depart);
    if (depart !== "" && (!Number.isInteger(numero) || (numero ?? 0) < 1)) {
      setMessageReference(fr("Le numéro de départ doit être un entier supérieur ou égal à 1."));
      setNumeroDepartMinimal(null);
      return;
    }
    const resultat = await enregistrerReferenceCabinet(instanceUrl, DEMO_CABINET_ID, {
      modele: modeleReference,
      remise_a_zero: remiseAZero,
      numero_depart: numero,
    });
    if (resultat.ok) {
      setModeleReference(resultat.etat.modele);
      setRemiseAZero(resultat.etat.remise_a_zero);
      setNumeroDepart(
        resultat.etat.numero_depart === null ? "" : String(resultat.etat.numero_depart),
      );
      setApercuValeurs(resultat.etat.apercu);
      setMessageReference(fr("Modèle enregistré."));
      setNumeroDepartMinimal(null);
      return;
    }
    setMessageReference(resultat.message);
    setNumeroDepartMinimal(resultat.numero_depart_minimal);
  }

  return (
    <div
      className="fond-neutre relative flex h-full min-h-0 flex-col ecran"
      data-testid="ecran-reglages"
      data-fond="neutre"
    >
      <header className="ecran-tete">
        <div>
          <h1 className="ecran-tete__titre">{fr("Réglages")}</h1>
          <p className="ecran-tete__sous-titre">{fr("Cabinet, messagerie, modèles et apparence")}</p>
        </div>
        <p className="ecran-tete__aside font-bold" data-testid="reglages-administrateurs">
          {fr("Réservé aux administrateurs")}
        </p>
      </header>
      <Feuille uneColonne className="min-h-[360px]">
        <div className="flex h-full min-h-[360px]">
          <nav
            aria-label={fr("Sections des réglages")}
            data-testid="reglages-nav"
            className="reglages-nav flex w-60 shrink-0 flex-col gap-1 border-r border-filet"
          >
            <h2 className="feuille-sous-titre mb-2 px-3">
              {fr("Réglages du cabinet")}
            </h2>
            {sectionsVisibles(administrateur).map((section) => (
              <button
                key={section.id}
                type="button"
                aria-pressed={sectionOuverte === section.id}
                className="reglages-nav__lien"
                data-testid={`reglages-section-${section.id}`}
                onClick={() => {
                  setSectionOuverte(section.id);
                }}
              >
                {fr(section.titre)}
              </button>
            ))}
          </nav>
          <div className="reglages-contenu min-w-0 flex-1 space-y-6 overflow-auto">
          <div id="reglages-utilisateurs" hidden={sectionOuverte !== "utilisateurs"}>
            <PanneauUtilisateurs instanceUrl={instanceUrl} horsLigne={horsLigne} demo={utilisateursDemo} />
          </div>
          {sectionOuverte === "identite-cabinet" ? (
            <div id="reglages-identite-cabinet">
              <PanneauIdentiteCabinet instanceUrl={instanceUrl} horsLigne={horsLigne} />
            </div>
          ) : null}
          <div id="reglages-qualites" hidden={sectionOuverte !== "qualites"}>
            <PanneauQualites
              demo={qualitesDemo}
              instanceUrl={instanceUrl}
              horsLigne={horsLigne}
            />
          </div>
          <div id="reglages-apparence" hidden={sectionOuverte !== "apparence"}>
            <h2 className="feuille-titre mb-3">
              {fr("Apparence")}
            </h2>
            <label className="etiquette-champ" htmlFor="theme">
              {fr("Thème")}
            </label>
            <select
              id="theme"
              className="champ max-w-xs"
              value={themeMode}
              onChange={(event) => {
                onThemeChange(event.target.value as ThemeMode);
              }}
            >
              <option value="system">{fr("Système")}</option>
              <option value="light">{fr("Jour")}</option>
              <option value="dark">{fr("Nuit")}</option>
            </select>
            <label className="etiquette-champ mt-5" htmlFor="densite">
              {fr("Densité des listes")}
            </label>
            <select
              id="densite"
              className="champ max-w-xs"
              data-testid="reglages-densite"
              value={densite}
              onChange={(event) => {
                const valeur = event.target.value === "compacte" ? "compacte" : "confortable";
                setDensite(valeur);
                choisirDensite(valeur);
              }}
            >
              <option value="confortable">{fr("Confortable")}</option>
              <option value="compacte">{fr("Compacte : plus de lignes à l'écran")}</option>
            </select>
          </div>

          <form
            id="reglages-cabinet"
            hidden={sectionOuverte !== "cabinet"}
            onSubmit={(event) => {
              event.preventDefault();
              const formulaire = new FormData(event.currentTarget);
              const nomBrut = formulaire.get("nom");
              const slugBrut = formulaire.get("slug");
              const nomSaisi = typeof nomBrut === "string" ? nomBrut : nom;
              const slugSaisi = typeof slugBrut === "string" ? slugBrut : slug;
              const colonnes: string[] = [];
              const valeurs: string[] = [];
              if (nomSaisi !== baseNom) {
                colonnes.push("nom = ?");
                valeurs.push(nomSaisi);
              }
              if (slugSaisi !== baseSlug) {
                colonnes.push("slug = ?");
                valeurs.push(slugSaisi);
              }
              if (colonnes.length === 0) return;
              void (async () => {
                const database = await getPowerSyncDatabase();
                const actuels = await database.getAll<{ revision: number | null }>(
                  "SELECT revision FROM cabinets WHERE id = ?",
                  [DEMO_CABINET_ID],
                );
                const revision = actuels[0]?.revision ?? 1;
                await database.execute(
                  "CREATE TABLE IF NOT EXISTS revision_edition (id TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
                );
                await database.execute(
                  "INSERT INTO revision_edition (id, revision) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision",
                  [DEMO_CABINET_ID, revision],
                );
                await database.execute(`UPDATE cabinets SET ${colonnes.join(", ")} WHERE id = ?`, [
                  ...valeurs,
                  DEMO_CABINET_ID,
                ]);
              })();
              setNom(nomSaisi);
              setSlug(slugSaisi);
              baseNomRef.current = nomSaisi;
              baseSlugRef.current = slugSaisi;
              setBaseNom(nomSaisi);
              setBaseSlug(slugSaisi);
            }}
          >
            <h2 className="feuille-titre mb-1">
              {fr("Cabinet")}
            </h2>
            <p className="mb-5 max-w-[var(--lecture-max)] text-[length:var(--font-size-dense)] text-graphite">
              {fr("Le nom du cabinet et son nom court, utilisé dans les adresses du serveur.")}
            </p>
            <label className="etiquette-champ" htmlFor="cabinet-nom">
              {fr("Nom du cabinet")}
            </label>
            <input
              id="cabinet-nom"
              name="nom"
              className="champ mb-4 max-w-md"
              value={nom}
              onChange={(event) => {
                setNom(event.target.value);
              }}
            />
            <label className="etiquette-champ" htmlFor="cabinet-slug">
              {fr("Nom court du cabinet")}
            </label>
            <input
              id="cabinet-slug"
              name="slug"
              className="champ mb-4 max-w-md"
              value={slug}
              onChange={(event) => {
                setSlug(event.target.value);
              }}
            />
            <button
              type="submit"
              className="bouton bouton--prim"
            >
              {fr("Enregistrer")}
            </button>
          </form>

          {sectionOuverte === "modeles" ? <PanneauModeles /> : null}
          <section id="reglages-reference" className="space-y-3" hidden={sectionOuverte !== "reference"}>
            <h2 className="feuille-titre">
              {fr("Référence des dossiers")}
            </h2>
            {horsLigne ? (
              <p
                className="message-info"
                role="status"
                data-testid="reglages-reference-hors-ligne"
              >
                {fr("Modification possible en ligne seulement.")}
              </p>
            ) : null}
            <label className="etiquette-champ" htmlFor="reference-modele">
              {fr("Modèle")}
            </label>
            <input
              id="reference-modele"
              data-testid="reglages-reference-modele"
              className="champ mb-4 max-w-md"
              value={modeleReference}
              onChange={(event) => {
                setModeleReference(event.target.value);
              }}
            />
            <ConstructeurReference
              blocs={blocsDepuisTexte(modeleReference)}
              onChange={setModeleReference}
            />
            <label className="etiquette-champ" htmlFor="reference-politique">
              {fr("Remise à zéro")}
            </label>
            <select
              id="reference-politique"
              data-testid="reglages-reference-politique"
              className="champ mb-4 max-w-xs"
              value={remiseAZero}
              onChange={(event) => {
                const valeur = event.target.value;
                if (estRemise(valeur)) setRemiseAZero(valeur);
              }}
            >
              <option value="annuelle">{fr("Chaque année")}</option>
              <option value="jamais">{fr("Jamais")}</option>
            </select>
            <label className="etiquette-champ" htmlFor="reference-numero-depart">
              {fr("Numéro de départ")}
            </label>
            <input
              id="reference-numero-depart"
              data-testid="reglages-reference-numero-depart"
              type="number"
              min={1}
              className="champ mb-4 max-w-xs"
              value={numeroDepart}
              onChange={(event) => {
                setNumeroDepart(event.target.value);
              }}
            />
            <p
              className="text-[length:var(--font-size-meta)] font-bold text-encre"
              data-testid="reglages-reference-apercu"
            >
              {erreurModele.length > 0 ? fr(erreurModele) : fr(`Aperçu : ${apercuTexte}`)}
            </p>
            <button
              type="button"
              data-testid="reglages-reference-enregistrer"
              className="bouton bouton--prim"
              disabled={horsLigne}
              onClick={() => {
                void enregistrerReference();
              }}
            >
              {fr("Enregistrer le modèle")}
            </button>
            {messageReference !== "" ? (
              <p className="text-[length:var(--font-size-dense)] text-encre" role="status">
                {fr(messageReference)}
              </p>
            ) : null}
            {numeroDepartMinimal !== null ? (
              <p
                className="text-[length:var(--font-size-dense)] text-encre"
                data-testid="reglages-reference-numero-minimal"
                role="status"
              >
                {String(numeroDepartMinimal)}
              </p>
            ) : null}
          </section>

          <div id="reglages-messagerie" hidden={sectionOuverte !== "messagerie"}>
            <ReglagesMessagerie instanceUrl={instanceUrl} horsLigne={horsLigne} demonstration={messagerieDemo} />
          </div>

          {refusMessage !== null ? (
            <p
              className="message-info"
              role="status"
              data-testid="refus-sync"
            >
              {fr(refusMessage)}
            </p>
          ) : null}

          {conflits > 0 ? (
            <p
              className="message-info"
              role="status"
              data-testid="conflit-sync"
            >
              {fr(
                `Conflit de synchronisation : ${String(conflits)} champ(s). La dernière écriture a été conservée ; la valeur remplacée est dans le journal.`,
              )}
            </p>
          ) : null}

          <div className="flex flex-wrap gap-3">
            {onReconnect !== undefined ? (
              <button
                type="button"
                className="bouton text-graphite"
                data-testid="se-reconnecter"
                onClick={onReconnect}
              >
                {fr("Se reconnecter")}
              </button>
            ) : null}
            {onResetSession !== undefined ? (
              <button
                type="button"
                className="bouton"
                onClick={() => {
                  void clearSession().then(() => {
                    onResetSession();
                  });
                }}
              >
                {fr("Se déconnecter (test)")}
              </button>
            ) : null}
          </div>
          </div>
        </div>
      </Feuille>
      <BarreActions
        actions={[
          {
            id: "nouveau-dossier",
            label: "Nouveau dossier",
            onClick: () => {
              onNouveauDossier?.();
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
            onClick: () => {
              onSaisirTemps?.();
            },
          },
        ]}
      />
    </div>
  );
}
