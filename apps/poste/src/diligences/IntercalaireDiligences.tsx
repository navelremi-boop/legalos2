import { useEffect, useMemo, useState } from "react";
import { saisieEnregistree } from "@/coque/saisiesEnCours";
import {
  htHorsTempsCentimes,
  htRemiseCentimes,
  htTempsCentimes,
  milliVersQuantite,
  quantiteVersMilli,
  regrouperLignesFacture,
  totauxSelection,
  type LigneRegroupement,
} from "@/diligences/calculs";
import {
  deplacerDiligenceEnLigne,
  ecrireDiligenceLocale,
  modifierDiligenceLocale,
  preparerFactureEnLigne,
  supprimerDiligenceEnLigne,
} from "@/diligences/ecrireDiligence";
import { parserDateDiligence, parserDureeMinutes, formaterDuree } from "@/diligences/saisie";
import { LectureEnEchec } from "@/coque/LectureEnEchec";
import { formatDateCourte, formatMontant } from "@/lib/format";
import { fr } from "@/lib/fr";
import { aujourdhuiParis } from "@/lib/jourParis";
import { libelleReferenceDossier } from "@/lib/referenceDossier";
import { propositionTemps } from "@/messagerie/tempsMail";
import { utilisateurCourant } from "@/lib/session/utilisateurCourant";
import { getPowerSyncDatabase } from "@/sync/database";
import { centimesDepuisEuros, eurosDepuisCentimes } from "@/facturation/ecrireTemps";
import { alerteDuDossier, lireConventions } from "@/conventions/stockConvention";

type Filtre = "a_facturer" | "facturees" | "toutes";

type TypeRow = {
  id: string;
  code: string;
  categorie: string;
  libelle: string;
  unite: string;
  prix_defaut_centimes: number;
  /** 0 : archivé, plus proposé ; les diligences qui le portent gardent son libellé et sa nature. */
  actif: number;
};

type DiligenceRow = {
  id: string;
  date_diligence: string;
  intervenant_id: string;
  description: string;
  type_id: string;
  quantite_milli: number;
  prix_unitaire_centimes: number;
  montant_ht_centimes: number;
  facturable: number;
  etat: string;
  facture_id: string | null;
  brouillon_id: string | null;
  revision: number;
};

type UtilisateurRow = { id: string; prenom: string; nom: string };

type Props = {
  dossierId: string;
  onSaisirTemps: () => void;
  /** Demande d'ouvrir la préparation de facture (« Facturer » du dossier), traitée une fois ; `null` : aucune. */
  preparation: object | null;
  onBrouillonCree: () => void;
};

function natureCategorie(categorie: string): LigneRegroupement["nature"] {
  if (categorie === "frais") return "frais";
  if (categorie === "debours") return "debours";
  return "honoraires";
}

function initiales(u: UtilisateurRow | undefined): string {
  if (!u) return "—";
  const p = (u.prenom || "").trim();
  const n = (u.nom || "").trim();
  if (p && n) return `${p[0] ?? ""}${n[0] ?? ""}`.toUpperCase();
  return (n || p || "?").slice(0, 2).toUpperCase();
}

export function IntercalaireDiligences({ dossierId, onSaisirTemps, preparation, onBrouillonCree }: Props) {
  const [filtre, setFiltre] = useState<Filtre>("a_facturer");
  const [types, setTypes] = useState<TypeRow[]>([]);
  /** `undefined` : pas encore lues ; `null` : lecture en échec. */
  const [lignesLues, setLignesLues] = useState<DiligenceRow[] | null | undefined>(undefined);
  const lignes = useMemo(() => lignesLues ?? [], [lignesLues]);
  const [tour, setTour] = useState(0);
  const [preparationTraitee, setPreparationTraitee] = useState<object | null>(null);
  const [utilisateurs, setUtilisateurs] = useState<UtilisateurRow[]>([]);
  const [tauxTvaBp, setTauxTvaBp] = useState(2_000);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<string | null>(null);
  const [dialogDeplacer, setDialogDeplacer] = useState(false);
  const [dossiersCibles, setDossiersCibles] = useState<
    { id: string; nom: string; reference: string | null }[]
  >([]);
  const [panneauIds, setPanneauIds] = useState<string[] | null>(null);
  const [releveDetaille, setReleveDetaille] = useState(true);
  const [afficherReleve, setAfficherReleve] = useState(false);
  const [clientLibelle, setClientLibelle] = useState<string | null>(null);
  const [propositionsMail, setPropositionsMail] = useState<
    { id: string; objet: string; minutes: number; libelle: string }[]
  >([]);
  const [propositionsIgnorees, setPropositionsIgnorees] = useState<Set<string>>(() => new Set());
  const [alerteConvention, setAlerteConvention] = useState(false);

  const [dateTexte, setDateTexte] = useState("aujourd'hui");
  const [typeId, setTypeId] = useState("");
  const [quantiteTexte, setQuantiteTexte] = useState("");
  const [prixTexte, setPrixTexte] = useState("");
  const [description, setDescription] = useState("");

  useEffect(() => {
    let stop = false;
    const tick = () => {
      void getPowerSyncDatabase()
        .then(async (db) => {
          const [t, d, u, clients, mails, conventions] = await Promise.all([
            db.getAll<TypeRow>(
              `SELECT id, code, categorie, libelle, unite, prix_defaut_centimes, actif
               FROM types_diligence ORDER BY categorie, libelle`,
            ),
            db.getAll<DiligenceRow>(
              `SELECT id, date_diligence, intervenant_id, description, type_id,
                      quantite_milli, prix_unitaire_centimes, montant_ht_centimes,
                      facturable, etat, facture_id, brouillon_id, revision
               FROM diligences WHERE dossier_id = ?
               ORDER BY date_diligence DESC, cree_le DESC`,
              [dossierId],
            ),
            db.getAll<UtilisateurRow>(`SELECT id, prenom, nom FROM utilisateurs`),
            db.getAll<{ nom: string }>(
              `SELECT nom FROM parties WHERE dossier_id = ? AND role = 'client'
               ORDER BY cree_le LIMIT 1`,
              [dossierId],
            ),
            db.getAll<{ id: string; objet: string }>(
              `SELECT id, objet FROM messages
               WHERE dossier_id = ? AND etat_classement = 'classe'
               ORDER BY date_entete DESC LIMIT 8`,
              [dossierId],
            ),
            lireConventions(dossierId),
          ]);
          return {
            t,
            d,
            u,
            client: clients[0]?.nom ?? null,
            mails,
            alerte: alerteDuDossier(conventions, aujourdhuiParis()),
          };
        })
        .then(({ t, d, u, client, mails, alerte }) => {
          if (stop) return;
          setTypes(t);
          setLignesLues(d);
          setUtilisateurs(u);
          setClientLibelle(client);
          setAlerteConvention(alerte);
          setPropositionsMail(
            mails.map((m) => {
              const p = propositionTemps(["reponse"]);
              return {
                id: m.id,
                objet: m.objet || fr("Sans objet"),
                minutes: p.minutes,
                libelle: p.libelle,
              };
            }),
          );
          setTauxTvaBp(2_000);
          setTypeId((actuel) => {
            const proposes = t.filter((x) => x.actif === 1);
            if (proposes.some((x) => x.id === actuel)) return actuel;
            return proposes.find((x) => x.code === "temps_passe")?.id ?? proposes[0]?.id ?? "";
          });
        })
        .catch(() => {
          if (stop) return;
          setTypes([]);
          setLignesLues(null);
          setAlerteConvention(false);
        });
    };
    tick();
    const timer = window.setInterval(tick, 1_500);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [dossierId, tour]);

  const typesParId = useMemo(() => new Map(types.map((t) => [t.id, t])), [types]);

  function choisirType(id: string) {
    setTypeId(id);
    const t = types.find((x) => x.id === id);
    if (t !== undefined && t.prix_defaut_centimes > 0) {
      setPrixTexte(eurosDepuisCentimes(t.prix_defaut_centimes));
    }
  }
  const usersParId = useMemo(() => new Map(utilisateurs.map((u) => [u.id, u])), [utilisateurs]);

  const visibles = useMemo(() => {
    return lignes.filter((l) => {
      if (filtre === "a_facturer") return l.etat === "libre" && l.facturable === 1;
      if (filtre === "facturees") return l.etat === "facturee";
      return true;
    });
  }, [lignes, filtre]);

  const typeChoisi = typesParId.get(typeId);
  const estTemps = typeChoisi?.code === "temps_passe";

  const lignesRecap: LigneRegroupement[] = useMemo(() => {
    const source =
      selection.size > 0
        ? lignes.filter((l) => selection.has(l.id) && l.facturable === 1)
        : lignes.filter((l) => l.etat === "libre" && l.facturable === 1);
    return source.map((l) => {
      const t = typesParId.get(l.type_id);
      return {
        nature: natureCategorie(t?.categorie ?? "honoraires"),
        libelle: t?.libelle ?? "",
        montantHtCentimes: l.montant_ht_centimes,
      };
    });
  }, [lignes, selection, typesParId]);

  const totaux = totauxSelection(lignesRecap, tauxTvaBp);

  const groupes = useMemo(() => {
    const libres = visibles.filter((l) => l.etat === "libre");
    const reservees = visibles.filter((l) => l.etat === "reservee");
    const facturees = visibles.filter((l) => l.etat === "facturee");
    const parFacture = new Map<string, DiligenceRow[]>();
    for (const l of facturees) {
      const cle = l.facture_id ?? "sans-facture";
      const bucket = parFacture.get(cle) ?? [];
      bucket.push(l);
      parFacture.set(cle, bucket);
    }
    return { libres, reservees, parFacture };
  }, [visibles]);

  async function ajouter(formulaire: HTMLFormElement) {
    setMessage(null);
    const date = parserDateDiligence(dateTexte);
    if (!date.ok) {
      setMessage(date.message);
      return;
    }
    if (!typeId) {
      setMessage(fr("Choisissez un type."));
      return;
    }
    const t = typesParId.get(typeId);
    if (!t) {
      setMessage(fr("Type introuvable."));
      return;
    }

    let quantiteMilli: number;
    if (t.code === "temps_passe") {
      const duree = parserDureeMinutes(quantiteTexte);
      if (!duree.ok) {
        setMessage(duree.message);
        return;
      }
      quantiteMilli = duree.minutes * 1_000;
    } else {
      const q = Number(quantiteTexte.trim().replace(",", "."));
      const milli = quantiteVersMilli(q);
      if (milli === null) {
        setMessage(fr("Quantité invalide (trois décimales au plus)."));
        return;
      }
      quantiteMilli = milli;
    }

    const prix = centimesDepuisEuros(prixTexte);
    if (prix === null && t.code === "temps_passe") {
      setMessage(fr("Indiquez un taux horaire."));
      return;
    }
    const prixCentimes = prix ?? t.prix_defaut_centimes;

    const resultat = await ecrireDiligenceLocale({
      dossierId,
      dateDiligence: date.iso,
      typeId,
      quantiteMilli,
      prixUnitaireCentimes: prixCentimes,
      description,
      origine: "saisie",
      intervenantId: utilisateurCourant(),
    });
    if (!resultat.ok) {
      setMessage(resultat.message);
      return;
    }
    setQuantiteTexte("");
    setDescription("");
    setDateTexte("aujourd'hui");
    saisieEnregistree(formulaire);
  }

  /** Ces actions rendent leurs refus en phrases ; reste l'écriture sur le poste, qui peut échouer. */
  function lancer(action: Promise<void>) {
    action.catch(() => {
      setMessage(fr("L'opération n'a pas pu être enregistrée sur ce poste."));
    });
  }

  function basculerSelection(id: string, etat: string) {
    if (etat !== "libre") return;
    setSelection((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function basculerFacturable(valeur: boolean) {
    setMessage(null);
    for (const id of selection) {
      const r = await modifierDiligenceLocale(id, { facturable: valeur });
      if (!r.ok) {
        setMessage(r.message);
        return;
      }
    }
    setSelection(new Set());
  }

  async function ouvrirDeplacer() {
    setMessage(null);
    setDialogDeplacer(true);
    const db = await getPowerSyncDatabase();
    const rows = await db.getAll<{ id: string; nom: string; reference: string | null }>(
      `SELECT id, nom, reference FROM dossiers WHERE id <> ? ORDER BY nom`,
      [dossierId],
    );
    setDossiersCibles(rows);
  }

  async function confirmerDeplacer(cibleId: string) {
    setMessage(null);
    for (const id of selection) {
      const ligne = lignes.find((l) => l.id === id);
      if (!ligne || ligne.etat !== "libre") continue;
      const r = await deplacerDiligenceEnLigne({
        diligenceId: id,
        dossierCibleId: cibleId,
        baseRevision: ligne.revision,
      });
      if (!r.ok) {
        setMessage(r.message);
        return;
      }
    }
    setSelection(new Set());
    setDialogDeplacer(false);
    setMessage(fr("Diligence(s) déplacée(s) ; le taux du temps passé est recalculé pour le dossier d'arrivée."));
  }

  async function supprimerSelection() {
    setMessage(null);
    for (const id of selection) {
      const r = await supprimerDiligenceEnLigne(id);
      if (!r.ok) {
        setMessage(r.message);
        return;
      }
    }
    setSelection(new Set());
    setMessage(fr("Diligence(s) supprimée(s) ; la suppression est inscrite au journal du dossier."));
  }

  function ouvrirPanneauBrouillon(ids: string[]) {
    if (ids.length === 0) {
      setMessage(fr("Rien à facturer : aucune diligence libre et facturable dans ce dossier."));
      return;
    }
    setMessage(null);
    setPanneauIds(ids);
    setReleveDetaille(true);
    setAfficherReleve(false);
  }

  const aFacturer = lignes.filter((l) => l.etat === "libre" && l.facturable === 1).map((l) => l.id);
  if (preparation !== null && preparation !== preparationTraitee && lignesLues) {
    setPreparationTraitee(preparation);
    ouvrirPanneauBrouillon(aFacturer);
  }

  async function creerBrouillonDepuisPanneau() {
    if (!panneauIds || panneauIds.length === 0) return;
    setMessage(null);
    const r = await preparerFactureEnLigne({
      dossierId,
      diligenceIds: panneauIds,
      releveDetaille,
    });
    if (!r.ok) {
      setMessage(r.message);
      return;
    }
    setPanneauIds(null);
    setSelection(new Set());
    const ecartes =
      r.nonFacturablesEcartees > 0
        ? ` ${String(r.nonFacturablesEcartees)} non facturable(s) écartée(s).`
        : "";
    setMessage(
      fr(
        `Brouillon préparé : ${String(r.diligencesReservees)} diligence(s) réservée(s).${ecartes}`,
      ),
    );
    onBrouillonCree();
  }

  const panneauLignes = useMemo(() => {
    if (!panneauIds) return null;
    const choisies = lignes.filter((l) => panneauIds.includes(l.id));
    const pourRegroupement = choisies.map((l) => {
      const t = typesParId.get(l.type_id);
      const u = utilisateurs.find((x) => x.id === l.intervenant_id);
      const nom =
        u && (u.prenom || u.nom)
          ? `Me ${(u.prenom || "").trim()} ${(u.nom || "").trim()}`.trim()
          : initiales(u);
      return {
        facturable: l.facturable === 1,
        categorie: natureCategorie(t?.categorie ?? "honoraires"),
        typeCode: t?.code ?? "",
        typeLibelle: t?.libelle ?? "",
        unite: t?.unite ?? "",
        intervenantNom: nom,
        prixUnitaireCentimes: l.prix_unitaire_centimes,
        quantiteMilli: l.quantite_milli,
        montantHtCentimes: l.montant_ht_centimes,
      };
    });
    const { lignes: regroupees, nonFacturables } = regrouperLignesFacture(pourRegroupement);
    const totaux = totauxSelection(regroupees, tauxTvaBp);
    return { choisies, regroupees, nonFacturables, totaux };
  }, [panneauIds, lignes, typesParId, utilisateurs, tauxTvaBp]);

  function renderLigne(l: DiligenceRow) {
    const t = typesParId.get(l.type_id);
    const libre = l.etat === "libre";
    const qAff =
      t?.code === "temps_passe"
        ? formaterDuree(Math.trunc(l.quantite_milli / 1_000))
        : String(milliVersQuantite(l.quantite_milli)).replace(".", ",");
    return (
      <tr
        key={l.id}
        data-testid="diligences-ligne"
        data-diligence-id={l.id}
        data-etat={l.etat}
        className={libre ? undefined : "opacity-70"}
      >
        <td>
          {libre ? (
            <input
              type="checkbox"
              data-rien-a-perdre
              checked={selection.has(l.id)}
              data-testid={`diligences-coche-${l.id}`}
              onChange={() => {
                basculerSelection(l.id, l.etat);
              }}
            />
          ) : null}
        </td>
        <td>{formatDateCourte(l.date_diligence)}</td>
        <td title={usersParId.get(l.intervenant_id)?.nom ?? ""}>
          {initiales(usersParId.get(l.intervenant_id))}
        </td>
        <td>
          <input
            className="champ"
            data-rien-a-perdre
            defaultValue={l.description}
            disabled={!libre}
            aria-label={fr("Description")}
            onBlur={(e) => {
              if (!libre || e.target.value === l.description) return;
              lancer(
                modifierDiligenceLocale(l.id, { description: e.target.value }).then((r) => {
                  if (!r.ok) setMessage(r.message);
                }),
              );
            }}
          />
        </td>
        <td>{t?.libelle ?? "—"}</td>
        <td className="tabular-nums">{qAff}</td>
        <td className="tabular-nums">{formatMontant(l.prix_unitaire_centimes)}</td>
        <td className="tabular-nums">{formatMontant(l.montant_ht_centimes)}</td>
        <td>
          {l.etat === "libre"
            ? l.facturable === 1
              ? fr("À facturer")
              : fr("Non facturable")
            : l.etat === "reservee"
              ? fr("Brouillon")
              : fr("Facturée")}
        </td>
      </tr>
    );
  }

  const avecSelection = selection.size > 0;

  return (
    <div className="flex h-full min-h-0 flex-col p-[22px] pb-28" data-testid="intercalaire-diligences">
      <div className="mb-3 flex flex-wrap items-center gap-2" role="group" aria-label={fr("Filtre des diligences")}>
        {(
          [
            ["a_facturer", "À facturer"],
            ["facturees", "Facturées"],
            ["toutes", "Toutes"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className="bouton"
            data-testid="diligences-filtre"
            data-filtre={id}
            aria-pressed={filtre === id}
            onClick={() => {
              setFiltre(id);
            }}
          >
            {fr(label)}
          </button>
        ))}
      </div>

      <div
        className="mb-4 grid grid-cols-2 gap-x-6 gap-y-1 text-[length:var(--font-size-dense)] sm:grid-cols-3"
        data-testid="diligences-recap"
      >
        <div>
          {fr("Honoraires")}{" "}
          <strong className="tabular-nums">{formatMontant(totaux.honorairesHt)}</strong>
        </div>
        <div>
          {fr("Frais")} <strong className="tabular-nums">{formatMontant(totaux.fraisHt)}</strong>
        </div>
        <div>
          {fr("Total HT")} <strong className="tabular-nums">{formatMontant(totaux.totalHt)}</strong>
        </div>
        <div>
          {fr("TVA")} <strong className="tabular-nums">{formatMontant(totaux.tva)}</strong>
        </div>
        <div>
          {fr("Débours")} <strong className="tabular-nums">{formatMontant(totaux.debours)}</strong>
        </div>
        <div>
          {fr("Total TTC")} <strong className="tabular-nums">{formatMontant(totaux.totalTtc)}</strong>
        </div>
      </div>

      <form
        className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-6"
        data-testid="diligences-saisie"
        onSubmit={(e) => {
          e.preventDefault();
          lancer(ajouter(e.currentTarget));
        }}
      >
        <label className="etiquette-champ flex flex-col gap-1">
          {fr("Date")}
          <input
            className="champ"
            value={dateTexte}
            onChange={(e) => {
              setDateTexte(e.target.value);
            }}
            aria-label={fr("Date de diligence")}
          />
        </label>
        <label className="etiquette-champ flex flex-col gap-1 md:col-span-1">
          {fr("Type")}
          <select
            className="champ"
            value={typeId}
            onChange={(e) => {
              choisirType(e.target.value);
            }}
            aria-label={fr("Type de diligence")}
          >
            {types.filter((t) => t.actif === 1).map((t) => (
              <option key={t.id} value={t.id}>
                {t.libelle}
              </option>
            ))}
          </select>
        </label>
        <label className="etiquette-champ flex flex-col gap-1">
          {estTemps ? fr("Durée") : fr("Quantité")}
          <input
            className="champ"
            value={quantiteTexte}
            placeholder={estTemps ? "1 h 30" : "1"}
            onChange={(e) => {
              setQuantiteTexte(e.target.value);
            }}
          />
        </label>
        <label className="etiquette-champ flex flex-col gap-1">
          {estTemps ? fr("Taux") : fr("Prix")}
          <input
            className="champ"
            value={prixTexte}
            onChange={(e) => {
              setPrixTexte(e.target.value);
            }}
          />
        </label>
        <label className="etiquette-champ flex flex-col gap-1 md:col-span-2">
          {fr("Description")}
          <input
            className="champ"
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
            }}
          />
        </label>
        <button type="submit" className="bouton bouton--prim md:col-span-6 md:justify-self-start">
          {fr("Ajouter")}
        </button>
      </form>

      {message ? (
        <p className="message-info mb-3" role="status" data-testid="diligences-message">
          {message}
        </p>
      ) : null}

      {lignesLues === null ? (
        <LectureEnEchec
          texte="Diligences non lues"
          onReessayer={() => {
            setTour((n) => n + 1);
          }}
        />
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full text-left text-[length:var(--font-size-dense)]">
          <thead>
            <tr>
              <th aria-label={fr("Sélection")} />
              <th>{fr("Date")}</th>
              <th>{fr("Qui")}</th>
              <th>{fr("Description")}</th>
              <th>{fr("Type")}</th>
              <th>{fr("Qté")}</th>
              <th>{fr("Prix")}</th>
              <th>{fr("HT")}</th>
              <th>{fr("État")}</th>
            </tr>
          </thead>
          <tbody>
            {filtre !== "facturees"
              ? propositionsMail
                  .filter((p) => !propositionsIgnorees.has(p.id))
                  .map((p) => (
                    <tr key={`prop-${p.id}`} data-testid="diligences-proposition-mail">
                      <td colSpan={7}>
                        {fr(
                          `Proposée d'après le mail « ${p.objet} » : ${formaterDuree(p.minutes)} (${p.libelle}).`,
                        )}
                      </td>
                      <td colSpan={2} className="text-right whitespace-nowrap">
                        <button
                          type="button"
                          className="bouton"
                          data-testid={`diligences-proposition-ajouter-${p.id}`}
                          onClick={() => {
                            lancer((async () => {
                              const typeTemps = types.find((x) => x.code === "temps_passe");
                              if (!typeTemps) {
                                setMessage(fr("Type temps passé introuvable."));
                                return;
                              }
                              const r = await ecrireDiligenceLocale({
                                dossierId,
                                dateDiligence: aujourdhuiParis(),
                                typeId: typeTemps.id,
                                quantiteMilli: p.minutes * 1_000,
                                prixUnitaireCentimes: typeTemps.prix_defaut_centimes,
                                description: p.libelle,
                                origine: "mail",
                                intervenantId: utilisateurCourant(),
                              });
                              if (!r.ok) {
                                setMessage(r.message);
                                return;
                              }
                              setPropositionsIgnorees((prev) => new Set(prev).add(p.id));
                              setMessage(fr("Diligence ajoutée d'après le mail."));
                            })());
                          }}
                        >
                          {fr("Ajouter")}
                        </button>{" "}
                        <button
                          type="button"
                          className="bouton"
                          data-testid={`diligences-proposition-ignorer-${p.id}`}
                          onClick={() => {
                            setPropositionsIgnorees((prev) => new Set(prev).add(p.id));
                          }}
                        >
                          {fr("Ignorer")}
                        </button>
                      </td>
                    </tr>
                  ))
              : null}
            {groupes.libres.map(renderLigne)}
            {groupes.reservees.length > 0 ? (
              <tr key="titre-brouillon">
                <td colSpan={9} className="pt-4 font-bold text-graphite">
                  {fr("Dans un brouillon de facture")}
                </td>
              </tr>
            ) : null}
            {groupes.reservees.map(renderLigne)}
            {[...groupes.parFacture.entries()].flatMap(([factureId, rows]) => [
              <tr key={`titre-facture-${factureId}`}>
                <td colSpan={9} className="pt-4 font-bold text-graphite">
                  {fr(`Facture ${factureId.slice(0, 8)}`)}
                </td>
              </tr>,
              ...rows.map(renderLigne),
            ])}
            {lignesLues && visibles.length === 0 ? (
              <tr>
                <td colSpan={9} className="etat-vide py-6">
                  {fr("Aucune diligence dans ce filtre.")}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div
        className="absolute bottom-4 left-1/2 z-[4] flex -translate-x-1/2 items-center gap-1 rounded-[16px] px-2 py-1.5"
        style={{
          background: "var(--dock-fond)",
          boxShadow: "var(--dock-ombre), inset 0 0 0 1px var(--dock-bord)",
          color: "var(--dock-texte)",
        }}
        data-testid="diligences-dock"
      >
        {avecSelection ? (
          <>
            <button
              type="button"
              className="bouton"
              data-testid="diligences-facturer-selection"
              onClick={() => {
                ouvrirPanneauBrouillon([...selection]);
              }}
            >
              {fr("Facturer la sélection")}
            </button>
            <button
              type="button"
              className="bouton"
              data-testid="diligences-deplacer"
              onClick={() => {
                lancer(ouvrirDeplacer());
              }}
            >
              {fr("Déplacer")}
            </button>
            <button
              type="button"
              className="bouton"
              data-testid="diligences-non-facturable"
              onClick={() => {
                lancer(basculerFacturable(false));
              }}
            >
              {fr("Non facturable")}
            </button>
            <button
              type="button"
              className="bouton"
              data-testid="diligences-rendre-facturable"
              onClick={() => {
                lancer(basculerFacturable(true));
              }}
            >
              {fr("Rendre facturable")}
            </button>
            <button
              type="button"
              className="bouton"
              data-testid="diligences-supprimer"
              onClick={() => {
                lancer(supprimerSelection());
              }}
            >
              {fr("Supprimer")}
            </button>
            <span className="px-2 text-[length:var(--font-size-dense)] opacity-80">
              {fr(`${String(selection.size)} sélectionnée(s)`)}
            </span>
          </>
        ) : (
          <>
            <button type="button" className="bouton" onClick={onSaisirTemps}>
              {fr("Saisir du temps")}
            </button>
            <button
              type="button"
              className="bouton bouton--prim"
              data-testid="diligences-preparer-facture"
              onClick={() => {
                ouvrirPanneauBrouillon(aFacturer);
              }}
            >
              {fr("Préparer une facture")}
            </button>
          </>
        )}
      </div>

      {panneauLignes && panneauIds ? (
        <div
          className="absolute inset-0 z-[6] flex justify-end"
          style={{ background: "var(--voile-leger)" }}
          data-testid="diligences-panneau-voile"
        >
          <aside
            className="flex h-full w-full max-w-md flex-col overflow-auto p-4"
            style={{
              background: "var(--feuille)",
              boxShadow: "var(--ombre-carte), inset 0 0 0 1px var(--filet)",
            }}
            role="dialog"
            aria-label={fr("Brouillon de facture")}
            data-testid="diligences-panneau-brouillon"
          >
            <h4 className="mb-1 text-[length:var(--font-size-titre)] font-medium">
              {fr("Brouillon de facture")}
            </h4>
            {alerteConvention ? (
              <p className="alerte-chemise mb-3" data-testid="alerte-convention-preparer" role="status">
                {fr("Aucune convention d'honoraires signée.")}
              </p>
            ) : null}
            <p className="mb-3 text-[length:var(--font-size-dense)] text-encre-muette">
              {fr(
                `${String(panneauLignes.choisies.length - panneauLignes.nonFacturables)} diligence(s)${
                  panneauLignes.nonFacturables > 0
                    ? `, ${String(panneauLignes.nonFacturables)} non facturable(s) écartée(s)`
                    : ""
                }`,
              )}
            </p>
            {clientLibelle ? (
              <p className="mb-3 text-[length:var(--font-size-dense)]" data-testid="diligences-panneau-client">
                <strong>{fr(clientLibelle)}</strong>
              </p>
            ) : null}
            <p className="mb-1 text-[length:var(--font-size-dense)] font-medium">
              {fr("Lignes de la facture, regroupées par type")}
            </p>
            <ul className="mb-3 space-y-1" data-testid="diligences-panneau-lignes">
              {panneauLignes.regroupees.map((l) => (
                <li
                  key={`${l.libelle}-${String(l.montantHtCentimes)}`}
                  className="flex justify-between gap-2 text-[length:var(--font-size-dense)]"
                >
                  <span>
                    {fr(l.libelle)}
                    <small className="ml-1 text-encre-muette">
                      {fr(
                        l.nature === "debours"
                          ? "Débours, hors TVA"
                          : l.nature === "frais"
                            ? "Frais"
                            : "Honoraires",
                      )}
                    </small>
                  </span>
                  <b>{formatMontant(l.montantHtCentimes)}</b>
                </li>
              ))}
            </ul>
            <div
              className="mb-3 grid grid-cols-2 gap-1 text-[length:var(--font-size-dense)]"
              data-testid="diligences-panneau-totaux"
            >
              <span>{fr("Total HT")}</span>
              <b className="text-right">{formatMontant(panneauLignes.totaux.totalHt)}</b>
              <span>{fr("TVA")}</span>
              <b className="text-right">{formatMontant(panneauLignes.totaux.tva)}</b>
              <span>{fr("Débours")}</span>
              <b className="text-right">{formatMontant(panneauLignes.totaux.debours)}</b>
              <span>{fr("Total TTC")}</span>
              <b className="text-right">{formatMontant(panneauLignes.totaux.totalTtc)}</b>
            </div>
            <label className="mb-2 flex items-start gap-2 text-[length:var(--font-size-dense)]">
              <input
                type="checkbox"
                data-rien-a-perdre
                checked={releveDetaille}
                data-testid="diligences-releve-detaille"
                onChange={(e) => {
                  setReleveDetaille(e.target.checked);
                  if (!e.target.checked) setAfficherReleve(false);
                }}
              />
              <span>
                {fr("Joindre le relevé détaillé des diligences")}
                <small className="block text-encre-muette">
                  {fr(
                    "Annexe du PDF : date, intervenant, description, quantité. Le Factur-X garde les lignes regroupées.",
                  )}
                </small>
              </span>
            </label>
            {releveDetaille ? (
              <button
                type="button"
                className="bouton mb-2 self-start"
                data-testid="diligences-afficher-releve"
                onClick={() => {
                  setAfficherReleve((v) => !v);
                }}
              >
                {fr(afficherReleve ? "Masquer le relevé" : "Afficher le relevé")}
              </button>
            ) : null}
            {afficherReleve && releveDetaille ? (
              <div
                className="mb-3 max-h-40 overflow-auto rounded-[8px] p-2 text-[length:var(--font-size-dense)]"
                style={{ boxShadow: "inset 0 0 0 1px var(--filet)" }}
                data-testid="diligences-releve"
              >
                {panneauLignes.choisies
                  .filter((l) => l.facturable === 1)
                  .slice()
                  .sort((a, b) => a.date_diligence.localeCompare(b.date_diligence))
                  .map((l) => {
                    const t = typesParId.get(l.type_id);
                    const u = utilisateurs.find((x) => x.id === l.intervenant_id);
                    const q =
                      t?.code === "temps_passe"
                        ? formaterDuree(Math.trunc(l.quantite_milli / 1_000))
                        : String(milliVersQuantite(l.quantite_milli)).replace(".", ",");
                    return (
                      <div
                        key={l.id}
                        className="grid grid-cols-[72px_36px_minmax(0,1fr)_auto] gap-2 border-t border-[color:var(--filet)] py-1 first:border-t-0"
                      >
                        <span>{formatDateCourte(l.date_diligence)}</span>
                        <span>{initiales(u)}</span>
                        <span className="truncate">{fr(l.description)}</span>
                        <span className="tabular-nums">{q}</span>
                      </div>
                    );
                  })}
              </div>
            ) : null}
            <p className="mb-3 text-[length:var(--font-size-dense)] text-encre-muette">
              {fr(
                "Le numéro est attribué par le serveur à la validation. Jusque-là, ces diligences sont réservées par le brouillon ; à la validation, elles sont verrouillées.",
              )}
            </p>
            <div className="mt-auto flex gap-2">
              <button
                type="button"
                className="bouton bouton--prim"
                data-testid="diligences-creer-brouillon"
                onClick={() => {
                  lancer(creerBrouillonDepuisPanneau());
                }}
              >
                {fr("Créer le brouillon")}
              </button>
              <button
                type="button"
                className="bouton"
                data-testid="diligences-panneau-annuler"
                onClick={() => {
                  setPanneauIds(null);
                }}
              >
                {fr("Annuler")}
              </button>
            </div>
          </aside>
        </div>
      ) : null}

      {dialogDeplacer ? (
        <div
          className="absolute inset-x-4 bottom-24 z-[5] max-h-64 overflow-auto rounded-[12px] p-4"
          style={{
            background: "var(--feuille)",
            boxShadow: "var(--ombre-carte), inset 0 0 0 1px var(--filet)",
          }}
          role="dialog"
          aria-label={fr("Déplacer vers un autre dossier")}
          data-testid="diligences-dialog-deplacer"
        >
          <h5 className="mb-2 text-[length:var(--font-size-dense)] font-medium">
            {fr(
              `Déplacer ${String(selection.size)} diligence(s) vers`,
            )}
          </h5>
          <ul className="flex flex-col gap-1">
            {dossiersCibles.map((d) => (
              <li key={d.id}>
                <button
                  type="button"
                  className="bouton w-full justify-start text-left"
                  data-testid={`diligences-deplacer-vers-${d.id}`}
                  onClick={() => {
                    lancer(confirmerDeplacer(d.id));
                  }}
                >
                  {d.reference
                    ? fr(`${libelleReferenceDossier(d.reference)} — ${d.nom}`)
                    : fr(d.nom)}
                </button>
              </li>
            ))}
            {dossiersCibles.length === 0 ? (
              <li className="etat-vide py-2">{fr("Aucun autre dossier accessible.")}</li>
            ) : null}
          </ul>
          <p className="mt-2 text-[length:var(--font-size-dense)] text-encre-muette">
            {fr(
              "Le taux du temps passé est recalculé pour le dossier d'arrivée ; le déplacement est inscrit au journal des deux dossiers.",
            )}
          </p>
          <button
            type="button"
            className="bouton mt-2"
            data-testid="diligences-deplacer-annuler"
            onClick={() => {
              setDialogDeplacer(false);
            }}
          >
            {fr("Annuler")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Montant local provisoire (miroir API) — exporté pour les tests. */
export function montantProvisoire(
  code: string,
  quantiteMilli: number,
  prix: number,
): number | null {
  if (code === "temps_passe") {
    if (quantiteMilli % 1_000 !== 0) return null;
    return htTempsCentimes(quantiteMilli / 1_000, prix);
  }
  if (code === "remise") return htRemiseCentimes(quantiteMilli, prix);
  return htHorsTempsCentimes(quantiteMilli, prix);
}
