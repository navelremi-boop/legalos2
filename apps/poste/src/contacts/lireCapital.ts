import {
  type EtatCapital,
  type GroupeParticipation,
  type Participation,
} from "@/contacts/capital";
import { getPowerSyncDatabase } from "@/sync/database";

type EtatSql = {
  id: string;
  societe_id: string;
  date_effet: string;
  montant_centimes: number;
  monnaie: string;
  capital_variable: number | null;
  nature_titres: string;
  source: string | null;
};

type CatSql = {
  id: string;
  capital_etat_id: string;
  libelle: string;
  nombre_titres: number;
  voix_par_titre: number;
};

type GroupeSql = {
  id: string;
  societe_id: string;
  genre: string;
  nombre_titres: number;
  categorie_libelle: string;
};

type PartSql = {
  id: string;
  societe_id: string;
  detenteur_id: string;
  categorie_libelle: string;
  nombre_titres: number;
  mode: string;
  groupe_id: string | null;
  date_entree: string;
  date_sortie: string | null;
  origine: string | null;
  source: string | null;
};

type RegimeSql = {
  id: string;
  regime_vote: string | null;
  regime_vote_texte: string | null;
};

export type CapitalLocal = {
  etats: EtatCapital[];
  groupes: GroupeParticipation[];
  participations: Participation[];
};

/** Capital et participations lus dans la base locale. */
export async function lireCapitalLocal(): Promise<CapitalLocal> {
  const database = await getPowerSyncDatabase();
  const [etatsSql, catsSql, groupesSql, partsSql, regimesSql] = await Promise.all([
    database.getAll<EtatSql>(
      `SELECT id, societe_id, date_effet, montant_centimes, monnaie, capital_variable,
              nature_titres, source
       FROM capital_etats ORDER BY date_effet`,
    ),
    database.getAll<CatSql>(
      `SELECT id, capital_etat_id, libelle, nombre_titres, voix_par_titre FROM categories_titres`,
    ),
    database.getAll<GroupeSql>(
      `SELECT id, societe_id, genre, nombre_titres, categorie_libelle FROM participation_groupes`,
    ),
    database.getAll<PartSql>(
      `SELECT id, societe_id, detenteur_id, categorie_libelle, nombre_titres, mode, groupe_id,
              date_entree, date_sortie, origine, source FROM participations`,
    ),
    database.getAll<RegimeSql>(
      `SELECT id, regime_vote, regime_vote_texte FROM contacts WHERE nature = 'morale'`,
    ),
  ]);

  const catsParEtat = new Map<string, CatSql[]>();
  for (const c of catsSql) {
    const liste = catsParEtat.get(c.capital_etat_id) ?? [];
    liste.push(c);
    catsParEtat.set(c.capital_etat_id, liste);
  }

  const regimeParSociete = new Map<string, RegimeSql>();
  for (const r of regimesSql) regimeParSociete.set(r.id, r);

  const etats: EtatCapital[] = etatsSql.flatMap((e) => {
    if (e.nature_titres !== "parts_sociales" && e.nature_titres !== "actions") return [];
    const regime = regimeParSociete.get(e.societe_id);
    const regimeVote =
      regime?.regime_vote === "statutaire" || regime?.regime_vote === "legal"
        ? regime.regime_vote
        : "legal";
    return [
      {
        id: e.id,
        societeId: e.societe_id,
        dateEffet: e.date_effet,
        montantCentimes: e.montant_centimes,
        monnaie: e.monnaie,
        capitalVariable: e.capital_variable === 1,
        natureTitres: e.nature_titres,
        regimeVote,
        regimeVoteTexte: regime?.regime_vote_texte ?? null,
        source: e.source,
        // Clé de rapprochement = libellé (participations portent categorie_libelle).
        categories: (catsParEtat.get(e.id) ?? []).map((c) => ({
          id: c.libelle,
          libelle: c.libelle,
          nombreTitres: c.nombre_titres,
          voixParTitre: c.voix_par_titre,
        })),
      },
    ];
  });

  const groupes: GroupeParticipation[] = groupesSql.flatMap((g) => {
    if (g.genre !== "demembrement" && g.genre !== "indivision") return [];
    return [
      {
        id: g.id,
        categorieId: g.categorie_libelle,
        nature: g.genre,
        nombreTitres: g.nombre_titres,
      },
    ];
  });

  const modes = new Set(["pleine_propriete", "nue_propriete", "usufruit", "indivision"]);
  const participations: Participation[] = partsSql.flatMap((p) => {
    if (!modes.has(p.mode)) return [];
    return [
      {
        id: p.id,
        societeId: p.societe_id,
        detenteurId: p.detenteur_id,
        categorieId: p.categorie_libelle,
        nombreTitres: p.nombre_titres,
        mode: p.mode as Participation["mode"],
        groupeId: p.groupe_id,
        dateEntree: p.date_entree,
        dateSortie: p.date_sortie,
        origine: p.origine,
        source: p.source,
      },
    ];
  });

  return { etats, groupes, participations };
}
