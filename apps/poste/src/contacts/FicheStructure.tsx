import { useMemo, useState } from "react";
import {
  type EtatCapital,
  type GroupeParticipation,
  type Participation,
  controlerExcedent,
  etatADate,
  formaterPourcentage,
  messageExcedent,
  mouvementsCapital,
  repartir,
  valeurNominaleCentimes,
} from "@/contacts/capital";
import { formatDateActe } from "@/lib/format";
import { ecrireEtatCapitalLocal, envoyerEtatCapital } from "@/contacts/ecrireCapital";
import type { ContactListe } from "@/contacts/listeContacts";
import { formatMontantRond } from "@/lib/format";

const COULEURS = [
  "var(--part-1)",
  "var(--part-2)",
  "var(--part-3)",
  "var(--part-4)",
  "var(--part-5)",
  "var(--part-6)",
];

type Props = {
  societeId: string;
  contacts: ContactListe[];
  etats: EtatCapital[];
  groupes: GroupeParticipation[];
  participations: Participation[];
  aujourdhui: string;
  onOuvrir?: (contactId: string) => void;
  instanceUrl?: string;
  horsLigne?: boolean;
  onChange?: () => void;
};

/** Onglet Structure : répartition du capital à une date, donut et légende. */
export function FicheStructure({
  societeId,
  contacts,
  etats,
  groupes,
  participations,
  aujourdhui,
  onOuvrir,
  instanceUrl,
  horsLigne = false,
  onChange,
}: Props) {
  const etatsSociete = useMemo(
    () => etats.filter((e) => e.societeId === societeId).sort((a, b) => a.dateEffet.localeCompare(b.dateEffet)),
    [etats, societeId],
  );
  const [dateChoisie, setDateChoisie] = useState(
    () => etatsSociete.at(-1)?.dateEffet ?? aujourdhui,
  );
  const [vue, setVue] = useState<"capital" | "vote">("capital");

  const etat = etatADate(etatsSociete, dateChoisie);
  const repartition = etat
    ? repartir({ etat, participations, groupes, aDate: dateChoisie })
    : null;
  const excedents = etat
    ? controlerExcedent({ etat, participations, groupes, aDate: dateChoisie })
    : [];

  const noms = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of contacts) map.set(c.id, c.nom);
    return map;
  }, [contacts]);

  const voixDiffèrent =
    repartition !== null &&
    repartition.parts.some((p) => p.voix !== p.titres);

  const mouvements = useMemo(
    () =>
      mouvementsCapital({
        societeId,
        etats: etatsSociete,
        participations,
        noms,
      }),
    [societeId, etatsSociete, participations, noms],
  );

  if (etatsSociete.length === 0) {
    return (
      <div className="vide-f" data-testid="structure-vide">
        <b>Aucun associé renseigné</b>
        Les associés et la répartition du capital ne figurent pas dans les registres publics.
        Saisissez-les d&apos;après les statuts, un procès-verbal ou un ordre de mouvement.
        <FormulairePremierEtat
          societeId={societeId}
          aujourdhui={aujourdhui}
          horsLigne={horsLigne}
          instanceUrl={instanceUrl}
          onChange={onChange}
        />
      </div>
    );
  }

  if (!etat || !repartition) {
    return (
      <div className="vide-f" data-testid="structure-sans-etat">
        <b>Pas d&apos;état de capital à cette date</b>
      </div>
    );
  }

  const nominal = valeurNominaleCentimes(etat);
  const centre =
    vue === "capital"
      ? formatMontantRond(etat.montantCentimes, etat.monnaie)
      : `${String(repartition.totalVoix)} voix`;

  const datesAffichees = [
    ...etatsSociete.map((e) => e.dateEffet),
    ...(etatsSociete.some((e) => e.dateEffet === aujourdhui) ? [] : [aujourdhui]),
  ].sort();

  return (
    <div className="st-cap" data-testid="fiche-structure">
      <div className="st-entete flex flex-wrap items-end gap-3">
        <div>
          <span className="lbl">Répartition</span>
          <div className="segment" role="group" aria-label="Date de la répartition">
            {datesAffichees.map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={d === dateChoisie}
                onClick={() => {
                  setDateChoisie(d);
                }}
              >
                {d === aujourdhui ? "Aujourd'hui" : d}
              </button>
            ))}
          </div>
        </div>
        {voixDiffèrent ? (
          <div>
            <span className="lbl">Vue</span>
            <div className="segment" role="group" aria-label="Vue capital ou vote">
              <button
                type="button"
                aria-pressed={vue === "capital"}
                onClick={() => {
                  setVue("capital");
                }}
              >
                Capital
              </button>
              <button
                type="button"
                aria-pressed={vue === "vote"}
                onClick={() => {
                  setVue("vote");
                }}
              >
                Droits de vote
              </button>
            </div>
          </div>
        ) : null}
        {excedents[0] !== undefined ? (
          <p className="texte-erreur" data-testid="structure-excedent" role="alert">
            {messageExcedent(excedents[0])}
          </p>
        ) : null}
      </div>

      <div className="st-corps mt-4 flex flex-wrap gap-6">
        <Donut
          lignes={[
            ...repartition.parts.map((l, i) => ({
              id: l.detenteurId,
              valeur: vue === "capital" ? l.titres : l.voix,
              couleur: COULEURS[i % COULEURS.length] ?? "var(--encre)",
              demembree: l.demembree,
            })),
            ...(repartition.titresNonRenseignes > 0
              ? [
                  {
                    id: "__non_renseigne",
                    valeur:
                      vue === "capital"
                        ? repartition.titresNonRenseignes
                        : repartition.voixNonRenseignees,
                    couleur: "var(--gris-pale)",
                    demembree: false,
                  },
                ]
              : []),
          ]}
          total={vue === "capital" ? repartition.totalTitres : repartition.totalVoix}
          centre={centre}
          sousTitre={vue === "capital" ? "capital" : "droits de vote"}
          onPart={onOuvrir}
        />
        <table className="leg" data-testid="structure-legende">
          <thead>
            <tr>
              <th>Détenteur</th>
              <th>Titres</th>
              {vue === "capital" ? (
                <>
                  <th>Nominal</th>
                  <th>Capital</th>
                </>
              ) : (
                <>
                  <th>Voix</th>
                  <th>Votes</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {repartition.parts.map((l, i) => (
              <tr
                key={l.detenteurId}
                className={onOuvrir ? "cursor-pointer" : undefined}
                onClick={() => onOuvrir?.(l.detenteurId)}
              >
                <td>
                  <span
                    className="inline-block h-2 w-2 rounded-full mr-2"
                    style={{
                      background: COULEURS[i % COULEURS.length],
                      backgroundImage: l.demembree ? "var(--legende-hachure)" : undefined,
                    }}
                    aria-hidden
                  />
                  {noms.get(l.detenteurId) ?? l.detenteurId}
                </td>
                <td>{Math.round(l.titres)}</td>
                {vue === "capital" ? (
                  <>
                    <td>
                      {nominal === null
                        ? "—"
                        : formatMontantRond(nominal, etat.monnaie)}
                    </td>
                    <td>
                      {nominal === null
                        ? "—"
                        : formatMontantRond(Math.round(l.titres) * nominal, etat.monnaie)}{" "}
                      <span className="texte-secondaire">
                        ({formaterPourcentage(l.titres, repartition.totalTitres)} %)
                      </span>
                    </td>
                  </>
                ) : (
                  <>
                    <td>{Math.round(l.voix)}</td>
                    <td>{formaterPourcentage(l.voix, repartition.totalVoix)} %</td>
                  </>
                )}
              </tr>
            ))}
            {repartition.titresNonRenseignes > 0 ? (
              <tr data-testid="structure-non-renseigne">
                <td>
                  <span
                    className="inline-block h-2 w-2 rounded-full mr-2"
                    style={{ background: "var(--gris-pale)" }}
                    aria-hidden
                  />
                  Non renseigné
                </td>
                <td>{Math.round(repartition.titresNonRenseignes)}</td>
                {vue === "capital" ? (
                  <>
                    <td>—</td>
                    <td>
                      <span className="texte-secondaire">
                        ({formaterPourcentage(
                          repartition.titresNonRenseignes,
                          repartition.totalTitres,
                        )}{" "}
                        %)
                      </span>
                    </td>
                  </>
                ) : (
                  <>
                    <td>{Math.round(repartition.voixNonRenseignees)}</td>
                    <td>
                      {formaterPourcentage(
                        repartition.voixNonRenseignees,
                        repartition.totalVoix,
                      )}{" "}
                      %
                    </td>
                  </>
                )}
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <p className="mention texte-secondaire mt-3" data-testid="structure-mention">
        Données indicatives à la date affichée, d&apos;après les sources citées ; elles ne
        remplacent pas le registre des mouvements de titres de la société.
      </p>
      <div className="sec-t mt-4">Mouvements enregistrés</div>
      <div className="mvts" data-testid="structure-mouvements">
        {mouvements.length === 0 ? (
          <p className="texte-secondaire">Aucun mouvement saisi.</p>
        ) : (
          mouvements.map((m) => {
            const apres = m.date > dateChoisie;
            return (
              <div
                key={m.id}
                className={apres ? "mvt apres" : "mvt"}
                data-testid="structure-mouvement"
                data-apres={apres ? "1" : "0"}
              >
                <span className="d texte-secondaire">{formatDateActe(m.date)}</span>
                <span>
                  {m.libelle}
                  {m.source ? (
                    <small className="block texte-secondaire">Source : {m.source}</small>
                  ) : null}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

type PartDonut = {
  id: string;
  valeur: number;
  couleur: string;
  demembree: boolean;
};

function Donut({
  lignes,
  total,
  centre,
  sousTitre,
  onPart,
}: {
  lignes: PartDonut[];
  total: number;
  centre: string;
  sousTitre: string;
  onPart?: (id: string) => void;
}) {
  const r = 90;
  const c = 2 * Math.PI * r;
  let offset = 0;
  const arcs =
    total <= 0
      ? []
      : lignes
          .filter((l) => l.valeur > 0)
          .map((l) => {
            const longueur = (l.valeur / total) * c;
            const arc = { ...l, longueur, offset };
            offset += longueur;
            return arc;
          });

  return (
    <svg
      className="donut"
      viewBox="0 0 232 232"
      width={232}
      height={232}
      role="img"
      aria-label={`Répartition ${sousTitre}`}
      data-testid="structure-donut"
    >
      <defs>
        <pattern id="hachure-demembrement" patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="6" stroke="var(--trait-hachure)" strokeWidth="2" />
        </pattern>
      </defs>
      <circle cx="116" cy="116" r={r} fill="none" stroke="var(--gris-pale)" strokeWidth="28" />
      {arcs.map((a) => (
        <circle
          key={a.id}
          className="part"
          cx="116"
          cy="116"
          r={r}
          fill="none"
          stroke={a.demembree ? "url(#hachure-demembrement)" : a.couleur}
          strokeWidth="28"
          strokeDasharray={`${String(a.longueur)} ${String(c - a.longueur)}`}
          strokeDashoffset={-a.offset}
          transform="rotate(-90 116 116)"
          style={{ cursor: onPart && a.id !== "__non_renseigne" ? "pointer" : undefined }}
          onClick={() => {
            if (a.id !== "__non_renseigne") onPart?.(a.id);
          }}
        />
      ))}
      <text
        x="116"
        y="110"
        textAnchor="middle"
        className="c1"
        style={{ fontSize: 19, fontWeight: 800, fill: "var(--encre)" }}
      >
        {centre}
      </text>
      <text
        x="116"
        y="132"
        textAnchor="middle"
        className="c2t"
        style={{ fontSize: 12, fill: "var(--graphite)" }}
      >
        {sousTitre}
      </text>
    </svg>
  );
}

function FormulairePremierEtat({
  societeId,
  aujourdhui,
  horsLigne,
  instanceUrl,
  onChange,
}: {
  societeId: string;
  aujourdhui: string;
  horsLigne: boolean;
  instanceUrl?: string;
  onChange?: () => void;
}) {
  const [dateEffet, setDateEffet] = useState(aujourdhui);
  const [montantEuros, setMontantEuros] = useState("50000");
  const [nombreTitres, setNombreTitres] = useState("1000");
  const [nature, setNature] = useState<"parts_sociales" | "actions">("actions");
  const [source, setSource] = useState("");
  const [erreur, setErreur] = useState("");
  const [enCours, setEnCours] = useState(false);

  return (
    <form
      className="mt-4 grid max-w-md gap-2 text-left"
      data-testid="structure-form-etat"
      onSubmit={(ev) => {
        ev.preventDefault();
        void (async () => {
          setErreur("");
          setEnCours(true);
          try {
            const euros = Number(montantEuros.replace(",", "."));
            const titres = Number(nombreTitres);
            if (!Number.isFinite(euros) || euros < 0 || !Number.isFinite(titres) || titres <= 0) {
              throw new Error("Montant ou nombre de titres invalide");
            }
            const etat = {
              id: crypto.randomUUID(),
              societeId,
              dateEffet,
              montantCentimes: Math.round(euros * 100),
              monnaie: "EUR",
              capitalVariable: false,
              natureTitres: nature,
              source: source.trim() === "" ? null : source.trim(),
              categories: [
                {
                  id: crypto.randomUUID(),
                  libelle: nature === "actions" ? "Actions ordinaires" : "Parts sociales",
                  nombreTitres: titres,
                  voixParTitre: 1,
                },
              ],
            };
            if (!horsLigne && instanceUrl) {
              await envoyerEtatCapital(instanceUrl, societeId, etat);
            } else {
              await ecrireEtatCapitalLocal(etat);
            }
            onChange?.();
          } catch (e) {
            setErreur(e instanceof Error ? e.message : "Enregistrement refusé");
          } finally {
            setEnCours(false);
          }
        })();
      }}
    >
      <label className="lbl">
        Date d&apos;effet
        <input
          className="block w-full border border-[var(--filet)] px-2 py-1"
          type="date"
          value={dateEffet}
          onChange={(e) => {
            setDateEffet(e.target.value);
          }}
          required
        />
      </label>
      <label className="lbl">
        Capital (€)
        <input
          className="block w-full border border-[var(--filet)] px-2 py-1"
          value={montantEuros}
          onChange={(e) => {
            setMontantEuros(e.target.value);
          }}
          required
        />
      </label>
      <label className="lbl">
        Nombre de titres
        <input
          className="block w-full border border-[var(--filet)] px-2 py-1"
          value={nombreTitres}
          onChange={(e) => {
            setNombreTitres(e.target.value);
          }}
          required
        />
      </label>
      <label className="lbl">
        Nature
        <select
          className="block w-full border border-[var(--filet)] px-2 py-1"
          value={nature}
          onChange={(e) => {
            setNature(e.target.value as "parts_sociales" | "actions");
          }}
        >
          <option value="actions">Actions</option>
          <option value="parts_sociales">Parts sociales</option>
        </select>
      </label>
      <label className="lbl">
        Source
        <input
          className="block w-full border border-[var(--filet)] px-2 py-1"
          value={source}
          onChange={(e) => {
            setSource(e.target.value);
          }}
          placeholder="Statuts, PV…"
        />
      </label>
      {erreur !== "" ? (
        <p className="texte-erreur" role="alert">
          {erreur}
        </p>
      ) : null}
      <button type="submit" className="contacts-act" disabled={enCours} data-testid="structure-enregistrer-etat">
        {horsLigne ? "Enregistrer hors ligne" : "Enregistrer"}
      </button>
    </form>
  );
}

/** Onglet Participations : titres détenus dans d'autres sociétés. */
export function FicheParticipations({
  detenteurId,
  contacts,
  etats,
  groupes,
  participations,
  aujourdhui,
  onOuvrir,
}: {
  detenteurId: string;
  contacts: ContactListe[];
  etats: EtatCapital[];
  groupes: GroupeParticipation[];
  participations: Participation[];
  aujourdhui: string;
  onOuvrir?: (contactId: string) => void;
}) {
  const detient = participations.filter(
    (p) =>
      p.detenteurId === detenteurId &&
      p.dateEntree <= aujourdhui &&
      (p.dateSortie === null || p.dateSortie > aujourdhui),
  );
  const noms = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of contacts) map.set(c.id, c.nom);
    return map;
  }, [contacts]);

  if (detient.length === 0) {
    return (
      <div className="vide-f" data-testid="participations-vide">
        <b>Aucune participation</b>
        Ce contact ne détient aucun titre dans les sociétés du cabinet.
      </div>
    );
  }

  return (
    <div data-testid="fiche-participations">
      <div className="sec-t">Participations détenues</div>
      <table className="leg">
        <thead>
          <tr>
            <th>Société</th>
            <th>Titres</th>
            <th>Capital</th>
            <th>Mode</th>
            <th>Entrée</th>
          </tr>
        </thead>
        <tbody>
          {detient.map((p) => {
            const etat = etatADate(
              etats.filter((e) => e.societeId === p.societeId),
              aujourdhui,
            );
            let pourcent = "—";
            if (etat) {
              const vue = repartir({ etat, participations, groupes, aDate: aujourdhui });
              const ligne = vue.parts.find((l) => l.detenteurId === detenteurId);
              if (ligne && vue.totalTitres > 0) {
                pourcent = `${formaterPourcentage(ligne.titres, vue.totalTitres)} %`;
              }
            }
            const modeLib =
              p.mode === "pleine_propriete"
                ? "pleine propriété"
                : p.mode === "nue_propriete"
                  ? "nue-propriété"
                  : p.mode === "usufruit"
                    ? "usufruit"
                    : "indivision";
            return (
              <tr
                key={p.id}
                className={onOuvrir ? "cursor-pointer" : undefined}
                onClick={() => onOuvrir?.(p.societeId)}
              >
                <td>{noms.get(p.societeId) ?? p.societeId}</td>
                <td>{p.nombreTitres}</td>
                <td>{pourcent}</td>
                <td>{modeLib}</td>
                <td>{p.dateEntree}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mention texte-secondaire mt-2">
        Pourcentages calculés à partir du capital de chaque société au {aujourdhui}.
      </p>
    </div>
  );
}
