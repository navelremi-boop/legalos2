import { useState } from "react";
import { saisieEnregistree } from "@/coque/saisiesEnCours";
import { fr } from "@/lib/fr";
import { appeler, type MethodeApi } from "@/messagerie/appelApi";

const TYPES_ADMIN = [
  { id: "sie", label: "SIE" },
  { id: "tresorerie", label: "Service de gestion comptable" },
  { id: "urssaf", label: "URSSAF" },
  { id: "cpam", label: "CPAM" },
  { id: "prefecture", label: "Préfecture" },
] as const;

type Prefs = {
  types_administration: string[];
  departements: string[];
  revision: number;
};

type InstanceARapprocher = {
  instance_id: string;
  dossier_id: string;
  texte_origine_juridiction?: string | null;
  numero_rg?: string | null;
};

/** Une synchronisation lit tout le référentiel national : elle peut durer. */
const DELAI_MS = 300_000;

type Props = {
  instanceUrl?: string;
  horsLigne?: boolean;
};

/** Réglages du référentiel DILA (administrateurs) : types et départements synchronisés. */
export function PanneauReferentiel({ instanceUrl, horsLigne = false }: Props) {
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [departements, setDepartements] = useState("69");
  const [types, setTypes] = useState<string[]>(TYPES_ADMIN.map((t) => t.id));
  const [message, setMessage] = useState("");
  const [syncMsg, setSyncMsg] = useState("");
  const [aRapprocher, setARapprocher] = useState<InstanceARapprocher[]>([]);
  const [repriseMsg, setRepriseMsg] = useState("");

  /** Appel de l'instance ; `null` : l'échec est dit par `dire`. */
  async function demander<T>(methode: MethodeApi, chemin: string, dire: (texte: string) => void, corps?: unknown): Promise<T | null> {
    if (horsLigne || instanceUrl === undefined) {
      dire("Indisponible hors ligne.");
      return null;
    }
    const resultat = await appeler(instanceUrl, methode, `/cabinet/referentiel${chemin}`, {
      ...(corps === undefined ? {} : { corps: JSON.stringify(corps), typeContenu: "application/json" }),
      delaiMs: DELAI_MS,
      lire: (json) => json as T,
    });
    if (resultat.ok) return resultat.valeur;
    dire(resultat.message);
    return null;
  }

  async function charger(): Promise<void> {
    const lues = await demander<Prefs>("GET", "/prefs", setMessage);
    if (lues === null) return;
    setPrefs(lues);
    saisieEnregistree(document.getElementById("reglages-referentiel"));
    setTypes(lues.types_administration);
    setDepartements(lues.departements.join(", "));
    setMessage("");
  }

  async function enregistrer(): Promise<void> {
    const deps = departements
      .split(/[,\s]+/)
      .map((d) => d.trim())
      .filter((d) => d !== "");
    const ecrites = await demander<Prefs>("PATCH", "/prefs", setMessage, { types_administration: types, departements: deps });
    if (ecrites === null) return;
    setPrefs(ecrites);
    saisieEnregistree(document.getElementById("reglages-referentiel"));
    setMessage("Préférences enregistrées.");
  }

  async function synchroniser(): Promise<void> {
    setSyncMsg("Synchronisation en cours…");
    const bilan = await demander<{ crees: number; mis_a_jour: number; retires: number }>("POST", "/synchroniser", setSyncMsg);
    if (bilan === null) return;
    setSyncMsg(
      `Terminé : ${String(bilan.crees)} créé(s), ${String(bilan.mis_a_jour)} mis à jour, ${String(bilan.retires)} retiré(s).`,
    );
  }

  async function chargerARapprocher(): Promise<void> {
    const lues = await demander<InstanceARapprocher[]>("GET", "/a-rapprocher", setRepriseMsg);
    if (lues === null) return;
    setARapprocher(lues);
  }

  async function lancerReprise(): Promise<void> {
    setRepriseMsg("Reprise en cours…");
    const bilan = await demander<{ traitees: number; rapprochees: number; a_rapprocher: number }>("POST", "/reprise-instances", setRepriseMsg);
    if (bilan === null) return;
    setRepriseMsg(
      `Reprise : ${String(bilan.traitees)} traitée(s), ${String(bilan.rapprochees)} rapprochée(s), ${String(bilan.a_rapprocher)} à rapprocher.`,
    );
    await chargerARapprocher();
  }

  return (
    <div id="reglages-referentiel" data-testid="reglages-referentiel" className="space-y-4">
      <h2 className="feuille-titre">{fr("Juridictions et administrations")}</h2>
      <p className="text-sm text-encre-muette">
        {fr(
          "Les juridictions de l'ordre judiciaire et administratif sont toujours synchronisées. Choisissez les types d'administrations et les départements à charger hors ligne.",
        )}
      </p>
      <fieldset className="space-y-2">
        <legend className="etiquette-champ">{fr("Administrations synchronisées")}</legend>
        {TYPES_ADMIN.map((t) => (
          <label key={t.id} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={types.includes(t.id)}
              data-testid={`referentiel-type-${t.id}`}
              onChange={(e) => {
                setTypes((prev) =>
                  e.target.checked ? [...prev, t.id] : prev.filter((x) => x !== t.id),
                );
              }}
            />
            {fr(t.label)}
          </label>
        ))}
      </fieldset>
      <div>
        <label className="etiquette-champ" htmlFor="referentiel-deps">
          {fr("Départements (codes, séparés par une virgule)")}
        </label>
        <input
          id="referentiel-deps"
          className="champ max-w-md"
          data-testid="referentiel-departements"
          value={departements}
          onChange={(e) => {
            setDepartements(e.target.value);
          }}
        />
      </div>
      {prefs !== null ? (
        <p className="text-sm text-encre-muette" data-testid="referentiel-revision">
          {fr(`Révision ${String(prefs.revision)}`)}
        </p>
      ) : null}
      {message !== "" ? (
        <p className="text-sm" role="status" data-testid="referentiel-message">
          {fr(message)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="act"
          data-testid="referentiel-charger"
          disabled={horsLigne}
          onClick={() => {
            void charger();
          }}
        >
          {fr("Charger depuis l'instance")}
        </button>
        <button
          type="button"
          className="creer"
          data-testid="referentiel-enregistrer"
          disabled={horsLigne}
          onClick={() => {
            void enregistrer();
          }}
        >
          {fr("Enregistrer")}
        </button>
        <button
          type="button"
          className="act"
          data-testid="referentiel-synchroniser"
          disabled={horsLigne}
          onClick={() => {
            void synchroniser();
          }}
        >
          {fr("Synchroniser maintenant")}
        </button>
      </div>
      {syncMsg !== "" ? (
        <p className="text-sm" role="status" data-testid="referentiel-sync-message">
          {fr(syncMsg)}
        </p>
      ) : null}

      <section className="space-y-2 border-t border-filet pt-4" data-testid="referentiel-a-rapprocher">
        <h3 className="feuille-sous-titre">{fr("Instances à rapprocher")}</h3>
        <p className="text-sm text-encre-muette">
          {fr(
            "Après reprise, les dossiers dont la juridiction n'a pas trouvé de correspondance exacte dans le référentiel apparaissent ici.",
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="act"
            data-testid="referentiel-charger-a-rapprocher"
            disabled={horsLigne}
            onClick={() => {
              setRepriseMsg("");
              void chargerARapprocher();
            }}
          >
            {fr("Charger la liste")}
          </button>
          <button
            type="button"
            className="creer"
            data-testid="referentiel-reprise-instances"
            disabled={horsLigne}
            onClick={() => {
              void lancerReprise();
            }}
          >
            {fr("Relancer la reprise")}
          </button>
        </div>
        {repriseMsg !== "" ? (
          <p className="text-sm" role="status" data-testid="referentiel-reprise-message">
            {fr(repriseMsg)}
          </p>
        ) : null}
        {aRapprocher.length === 0 ? (
          <p className="text-sm text-encre-muette" data-testid="referentiel-a-rapprocher-vide">
            {fr("Aucune instance à rapprocher.")}
          </p>
        ) : (
          <ul className="space-y-1 text-sm" data-testid="referentiel-a-rapprocher-liste">
            {aRapprocher.map((ligne) => (
              <li key={ligne.instance_id} data-testid="referentiel-a-rapprocher-ligne">
                {fr(ligne.texte_origine_juridiction ?? "Juridiction inconnue")}
                {ligne.numero_rg ? fr(` — RG ${ligne.numero_rg}`) : ""}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
