import { useState } from "react";
import { IconPlus } from "@tabler/icons-react";
import { fr } from "@/lib/fr";
import { estOrganisme, type ContactListe } from "@/contacts/listeContacts";

export type InstanceLue = {
  id: string;
  dossierId: string;
  ordre: number;
  degre: string;
  juridictionContactId: string | null;
  chambre: string | null;
  numeroRg: string | null;
  aRapprocher: boolean;
  texteOrigine: string | null;
};

const DEGRES_LIBELLE: Record<string, string> = {
  premiere_instance: "Première instance",
  appel: "Appel",
  cassation: "Cassation",
  renvoi_apres_cassation: "Renvoi après cassation",
  refere: "Référé",
  autre: "Autre",
};

type Props = {
  dossierId: string;
  instances: readonly InstanceLue[];
  contacts: readonly ContactListe[];
  /** Appel API pour créer une instance (en ligne). */
  onCreer?: (corps: {
    id: string;
    ordre: number;
    degre: string;
    juridictionContactId: string | null;
    chambre: string;
    numeroRg: string;
  }) => Promise<void>;
};

export function derniereInstance(instances: readonly InstanceLue[]): InstanceLue | null {
  if (instances.length === 0) return null;
  return [...instances].sort((a, b) => a.ordre - b.ordre).at(-1) ?? null;
}

export function BlocInstances({ dossierId, instances: toutes, contacts, onCreer }: Props) {
  const instances = toutes
    .filter((inst) => inst.dossierId === dossierId)
    .sort((a, b) => a.ordre - b.ordre);
  const [form, setForm] = useState(false);
  const [q, setQ] = useState("");
  const [juridictionId, setJuridictionId] = useState<string | null>(null);
  const [chambre, setChambre] = useState("");
  const [rg, setRg] = useState("");
  const [degre, setDegre] = useState("premiere_instance");
  const [message, setMessage] = useState("");

  const juridictions = contacts.filter(
    (c) => estOrganisme(c) && c.organismeGenre === "juridiction",
  );
  const suggestions =
    q.trim() === ""
      ? []
      : juridictions
          .filter((c) => c.nom.toLocaleLowerCase("fr").includes(q.trim().toLocaleLowerCase("fr")))
          .slice(0, 8);
  const choisie =
    juridictionId === null ? null : (juridictions.find((c) => c.id === juridictionId) ?? null);

  return (
    <section className="mt-4" data-testid="dossier-instances" id="instances">
      <div className="sec-t flex items-center justify-between gap-2">
        <span>{fr("Instances")}</span>
        <button
          type="button"
          className="act"
          data-testid="dossier-instances-ajouter"
          onClick={() => {
            setForm((v) => !v);
            setMessage("");
          }}
        >
          <IconPlus size={14} stroke={1.7} aria-hidden />
          {fr("Ajouter une instance")}
        </button>
      </div>
      {instances.length === 0 ? (
        <p className="text-sm text-encre-muette">{fr("Aucune instance enregistrée.")}</p>
      ) : (
        <ul className="inst-liste space-y-2 text-sm">
          {instances.map((inst) => {
            const jur = inst.juridictionContactId
              ? contacts.find((c) => c.id === inst.juridictionContactId)
              : null;
            return (
              <li key={inst.id} data-testid="dossier-instance-ligne">
                <strong>{fr(DEGRES_LIBELLE[inst.degre] ?? inst.degre)}</strong>
                {" — "}
                {jur
                  ? fr(jur.nom)
                  : inst.texteOrigine
                    ? fr(inst.texteOrigine)
                    : fr("Juridiction à préciser")}
                {inst.chambre ? fr(`, ${inst.chambre}`) : ""}
                {inst.numeroRg ? fr(`, RG ${inst.numeroRg}`) : ""}
                {inst.aRapprocher ? (
                  <span className="ml-2 text-echeance">{fr("à rapprocher")}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {form ? (
        <div className="mt-3 space-y-2 border border-filet p-3" data-testid="dossier-instances-form">
          <div className="f">
            <label htmlFor="i-deg">{fr("Degré")}</label>
            <select
              id="i-deg"
              className="champ"
              value={degre}
              onChange={(e) => {
                setDegre(e.target.value);
              }}
            >
              {Object.entries(DEGRES_LIBELLE).map(([id, lab]) => (
                <option key={id} value={id}>
                  {fr(lab)}
                </option>
              ))}
            </select>
          </div>
          <div className="f">
            <label htmlFor="i-jur">{fr("Juridiction")}</label>
            <input
              id="i-jur"
              className="champ w-full"
              data-testid="instance-selecteur-juridiction"
              value={choisie?.nom ?? q}
              onChange={(e) => {
                setJuridictionId(null);
                setQ(e.target.value);
              }}
              placeholder={fr("Rechercher dans l'annuaire du cabinet")}
            />
            {suggestions.length > 0 && juridictionId === null ? (
              <div className="sugg mt-1" data-testid="instance-suggestions">
                {suggestions.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="block w-full text-left text-sm"
                    onClick={() => {
                      setJuridictionId(c.id);
                      setQ(c.nom);
                    }}
                  >
                    {fr(c.nom)}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            <div className="f">
              <label htmlFor="i-ch">{fr("Chambre")}</label>
              <input
                id="i-ch"
                className="champ w-full"
                value={chambre}
                onChange={(e) => {
                  setChambre(e.target.value);
                }}
              />
            </div>
            <div className="f">
              <label htmlFor="i-rg">{fr("Numéro RG")}</label>
              <input
                id="i-rg"
                className="champ w-full"
                value={rg}
                onChange={(e) => {
                  setRg(e.target.value);
                }}
              />
            </div>
          </div>
          {message !== "" ? <p className="text-sm text-echeance">{fr(message)}</p> : null}
          <div className="flex gap-2">
            <button
              type="button"
              className="creer"
              onClick={() => {
                void (async () => {
                  if (onCreer === undefined) {
                    setMessage("Création indisponible hors ligne pour l'instant.");
                    return;
                  }
                  try {
                    await onCreer({
                      id: crypto.randomUUID(),
                      ordre: instances.length + 1,
                      degre,
                      juridictionContactId: juridictionId,
                      chambre,
                      numeroRg: rg,
                    });
                    setForm(false);
                    setQ("");
                    setJuridictionId(null);
                    setChambre("");
                    setRg("");
                  } catch (e) {
                    setMessage(e instanceof Error ? e.message : "Enregistrement refusé");
                  }
                })();
              }}
            >
              {fr("Enregistrer l'instance")}
            </button>
            <button
              type="button"
              className="bt-f"
              onClick={() => {
                setForm(false);
              }}
            >
              {fr("Annuler")}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
