import { useEffect, useMemo, useState } from "react";
import { IconPlus } from "@tabler/icons-react";
import { fr } from "@/lib/fr";
import { estOrganisme, type ContactListe } from "@/contacts/listeContacts";
import {
  rechercherOrganismesReferentiel,
  retenirOrganismeReferentiel,
  type FicheReferentielLue,
} from "@/dossiers/ecrireInstance";

export type InstanceLue = {
  id: string;
  dossierId: string;
  ordre: number;
  degre: string;
  juridictionContactId: string | null;
  chambre: string | null;
  numeroRg: string | null;
  dateSaisine: string | null;
  acteSaisine: string | null;
  dateDecision: string | null;
  natureDecision: string | null;
  sensDecision: string | null;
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
  instanceUrl?: string;
  horsLigne?: boolean;
  /** Appel API pour créer une instance (en ligne). */
  onCreer?: (corps: {
    id: string;
    ordre: number;
    degre: string;
    juridictionContactId: string | null;
    chambre: string;
    numeroRg: string;
    dateSaisine: string;
    acteSaisine: string;
    dateDecision: string;
    natureDecision: string;
    sensDecision: string;
  }) => Promise<void>;
};

export function derniereInstance(instances: readonly InstanceLue[]): InstanceLue | null {
  if (instances.length === 0) return null;
  return [...instances].sort((a, b) => a.ordre - b.ordre).at(-1) ?? null;
}

export function BlocInstances({
  dossierId,
  instances: toutes,
  contacts,
  instanceUrl,
  horsLigne = false,
  onCreer,
}: Props) {
  const instances = toutes
    .filter((inst) => inst.dossierId === dossierId)
    .sort((a, b) => a.ordre - b.ordre);
  const [form, setForm] = useState(false);
  const [q, setQ] = useState("");
  const [juridictionId, setJuridictionId] = useState<string | null>(null);
  const [chambre, setChambre] = useState("");
  const [rg, setRg] = useState("");
  const [dateSaisine, setDateSaisine] = useState("");
  const [acteSaisine, setActeSaisine] = useState("");
  const [dateDecision, setDateDecision] = useState("");
  const [natureDecision, setNatureDecision] = useState("");
  const [sensDecision, setSensDecision] = useState("");
  const [degre, setDegre] = useState("premiere_instance");
  const [message, setMessage] = useState("");
  const [enLigne, setEnLigne] = useState<FicheReferentielLue[]>([]);
  const [rechercheMsg, setRechercheMsg] = useState("");

  const juridictions = useMemo(
    () => contacts.filter((c) => estOrganisme(c) && c.organismeGenre === "juridiction"),
    [contacts],
  );
  const refsLocales = useMemo(
    () =>
      new Set(juridictions.map((c) => c.referentielId).filter((id): id is string => id !== null)),
    [juridictions],
  );
  const suggestionsLocales =
    q.trim() === ""
      ? []
      : juridictions
          .filter((c) => c.nom.toLocaleLowerCase("fr").includes(q.trim().toLocaleLowerCase("fr")))
          .slice(0, 8);
  const choisie =
    juridictionId === null ? null : (juridictions.find((c) => c.id === juridictionId) ?? null);

  const termeRecherche = q.trim();
  const baseRecherche =
    form && !horsLigne && juridictionId === null && termeRecherche.length >= 2 ? instanceUrl : undefined;

  useEffect(() => {
    if (baseRecherche === undefined) return;
    let annule = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const fiches = await rechercherOrganismesReferentiel(baseRecherche, termeRecherche);
          if (annule) return;
          setEnLigne(
            fiches
              .filter((f) => f.genre === "juridiction" && !refsLocales.has(f.referentiel_id))
              .slice(0, 8),
          );
          setRechercheMsg("");
        } catch (e) {
          if (annule) return;
          setEnLigne([]);
          setRechercheMsg(e instanceof Error ? e.message : "Recherche indisponible");
        }
      })();
    }, 300);
    return () => {
      annule = true;
      window.clearTimeout(timer);
    };
  }, [baseRecherche, termeRecherche, refsLocales]);

  const suggestionsReferentiel = baseRecherche === undefined ? [] : enLigne;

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
            setRechercheMsg("");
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
                {inst.dateSaisine || inst.acteSaisine
                  ? fr(
                      ` — saisine${inst.acteSaisine ? ` ${inst.acteSaisine}` : ""}${inst.dateSaisine ? ` du ${inst.dateSaisine}` : ""}`,
                    )
                  : ""}
                {inst.natureDecision || inst.dateDecision
                  ? fr(
                      ` — ${inst.natureDecision?.trim() || "décision"}${inst.dateDecision ? ` du ${inst.dateDecision}` : ""}${inst.sensDecision ? ` (${inst.sensDecision})` : ""}`,
                    )
                  : ""}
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
              placeholder={fr("Annuaire du cabinet, puis référentiel en ligne")}
            />
            {(suggestionsLocales.length > 0 || suggestionsReferentiel.length > 0) &&
            juridictionId === null ? (
              <div className="sugg mt-1" data-testid="instance-suggestions">
                {suggestionsLocales.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="block w-full text-left text-sm"
                    data-testid="instance-suggestion-locale"
                    onClick={() => {
                      setJuridictionId(c.id);
                      setQ(c.nom);
                    }}
                  >
                    {fr(c.nom)}
                  </button>
                ))}
                {suggestionsReferentiel.map((f) => (
                  <button
                    key={f.referentiel_id}
                    type="button"
                    className="block w-full text-left text-sm text-encre-muette"
                    data-testid="instance-suggestion-referentiel"
                    onClick={() => {
                      void (async () => {
                        if (instanceUrl === undefined) {
                          setMessage("Instance indisponible.");
                          return;
                        }
                        try {
                          setRechercheMsg("Retenue dans l'annuaire…");
                          const retenu = await retenirOrganismeReferentiel(
                            instanceUrl,
                            f.referentiel_id,
                          );
                          setJuridictionId(retenu.id);
                          setQ(retenu.nom);
                          setEnLigne([]);
                          setRechercheMsg("");
                        } catch (e) {
                          setMessage(e instanceof Error ? e.message : "Retenue refusée");
                          setRechercheMsg("");
                        }
                      })();
                    }}
                  >
                    {fr(`${f.nom} (référentiel)`)}
                  </button>
                ))}
              </div>
            ) : null}
            {baseRecherche !== undefined && rechercheMsg !== "" ? (
              <p className="text-sm text-encre-muette" data-testid="instance-recherche-message">
                {fr(rechercheMsg)}
              </p>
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
          <div className="grid gap-2 md:grid-cols-2">
            <div className="f">
              <label htmlFor="i-date-sai">{fr("Date de saisine")}</label>
              <input
                id="i-date-sai"
                type="date"
                className="champ w-full"
                data-testid="instance-date-saisine"
                value={dateSaisine}
                onChange={(e) => {
                  setDateSaisine(e.target.value);
                }}
              />
            </div>
            <div className="f">
              <label htmlFor="i-acte-sai">{fr("Acte de saisine")}</label>
              <input
                id="i-acte-sai"
                className="champ w-full"
                data-testid="instance-acte-saisine"
                value={acteSaisine}
                onChange={(e) => {
                  setActeSaisine(e.target.value);
                }}
                placeholder={fr("Assignation, requête…")}
              />
            </div>
          </div>
          <div className="grid gap-2 md:grid-cols-3">
            <div className="f">
              <label htmlFor="i-date-dec">{fr("Date de la décision")}</label>
              <input
                id="i-date-dec"
                type="date"
                className="champ w-full"
                data-testid="instance-date-decision"
                value={dateDecision}
                onChange={(e) => {
                  setDateDecision(e.target.value);
                }}
              />
            </div>
            <div className="f">
              <label htmlFor="i-nat-dec">{fr("Nature")}</label>
              <input
                id="i-nat-dec"
                className="champ w-full"
                data-testid="instance-nature-decision"
                value={natureDecision}
                onChange={(e) => {
                  setNatureDecision(e.target.value);
                }}
                placeholder={fr("jugement, arrêt…")}
              />
            </div>
            <div className="f">
              <label htmlFor="i-sens-dec">{fr("Sens")}</label>
              <input
                id="i-sens-dec"
                className="champ w-full"
                data-testid="instance-sens-decision"
                value={sensDecision}
                onChange={(e) => {
                  setSensDecision(e.target.value);
                }}
                placeholder={fr("confirmation, infirmation…")}
              />
            </div>
          </div>
          {message !== "" ? <p className="text-sm text-echeance">{fr(message)}</p> : null}
          <div className="flex gap-2">
            <button
              type="button"
              className="creer"
              data-testid="dossier-instances-enregistrer"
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
                      dateSaisine,
                      acteSaisine,
                      dateDecision,
                      natureDecision,
                      sensDecision,
                    });
                    setForm(false);
                    setQ("");
                    setJuridictionId(null);
                    setChambre("");
                    setRg("");
                    setDateSaisine("");
                    setActeSaisine("");
                    setDateDecision("");
                    setNatureDecision("");
                    setSensDecision("");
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
