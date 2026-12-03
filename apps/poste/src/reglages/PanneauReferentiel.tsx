import { useState } from "react";
import { fr } from "@/lib/fr";
import { assurerJetonAcces } from "@/lib/session/rafraichir";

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

  async function charger(): Promise<void> {
    if (horsLigne || instanceUrl === undefined) {
      setMessage("Lecture indisponible hors ligne.");
      return;
    }
    const jeton = await assurerJetonAcces();
    if (jeton === null) {
      setMessage("La session a expiré. Reconnectez-vous.");
      return;
    }
    const base = instanceUrl.replace(/\/$/, "");
    const reponse = await fetch(`${base}/api/cabinet/referentiel/prefs`, {
      headers: { authorization: `Bearer ${jeton}` },
    });
    if (!reponse.ok) {
      setMessage((await reponse.text()).slice(0, 200) || "Lecture refusée");
      return;
    }
    const corps = (await reponse.json()) as Prefs;
    setPrefs(corps);
    setTypes(corps.types_administration);
    setDepartements(corps.departements.join(", "));
    setMessage("");
  }

  async function enregistrer(): Promise<void> {
    if (horsLigne || instanceUrl === undefined) {
      setMessage("Enregistrement indisponible hors ligne.");
      return;
    }
    const jeton = await assurerJetonAcces();
    if (jeton === null) {
      setMessage("La session a expiré. Reconnectez-vous.");
      return;
    }
    const deps = departements
      .split(/[,\s]+/)
      .map((d) => d.trim())
      .filter((d) => d !== "");
    const base = instanceUrl.replace(/\/$/, "");
    const reponse = await fetch(`${base}/api/cabinet/referentiel/prefs`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
      body: JSON.stringify({
        types_administration: types,
        departements: deps,
      }),
    });
    if (!reponse.ok) {
      setMessage((await reponse.text()).slice(0, 200) || "Enregistrement refusé");
      return;
    }
    const corps = (await reponse.json()) as Prefs;
    setPrefs(corps);
    setMessage("Préférences enregistrées.");
  }

  async function synchroniser(): Promise<void> {
    if (horsLigne || instanceUrl === undefined) {
      setSyncMsg("Synchronisation indisponible hors ligne.");
      return;
    }
    const jeton = await assurerJetonAcces();
    if (jeton === null) {
      setSyncMsg("La session a expiré. Reconnectez-vous.");
      return;
    }
    setSyncMsg("Synchronisation en cours…");
    const base = instanceUrl.replace(/\/$/, "");
    const reponse = await fetch(`${base}/api/cabinet/referentiel/synchroniser`, {
      method: "POST",
      headers: { authorization: `Bearer ${jeton}` },
    });
    const texte = await reponse.text();
    if (!reponse.ok) {
      setSyncMsg(texte.slice(0, 240) || "Synchronisation refusée");
      return;
    }
    try {
      const corps = JSON.parse(texte) as { crees: number; mis_a_jour: number; retires: number };
      setSyncMsg(
        `Terminé : ${String(corps.crees)} créé(s), ${String(corps.mis_a_jour)} mis à jour, ${String(corps.retires)} retiré(s).`,
      );
    } catch {
      setSyncMsg("Synchronisation terminée.");
    }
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
    </div>
  );
}
