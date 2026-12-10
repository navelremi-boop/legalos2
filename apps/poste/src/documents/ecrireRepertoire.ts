import { loadSessionTokens } from "@/lib/session/storage";
import { utilisateurIdDepuisJeton } from "@/lib/session/utilisateurCourant";
import {
  creerSousChemiseLocal,
  deplacerSousChemiseLocal,
  mettreEnCorbeilleLocal,
  renommerSousChemiseLocal,
  restaurerDeCorbeilleLocal,
} from "@/documents/ecrireRepertoireLocal";

export type ResultatEcritureRepertoire =
  | {
      ok: true;
      id: string;
      nom: string;
      parent_id: string | null;
      ordre: number;
      revision: number;
      dossier_id: string;
    }
  | { ok: false; message: string };

export type CibleCorbeille = { kind: "repertoire" | "document"; id: string };

export type ResultatCorbeille = { ok: true } | { ok: false; message: string };

/** Crée une sous-chemise (écriture locale synchronisée). */
export async function creerSousChemise(params: {
  dossierId: string;
  parentId: string | null;
  nom: string;
  id?: string;
}): Promise<ResultatEcritureRepertoire> {
  return creerSousChemiseLocal(params);
}

/** Renomme une sous-chemise (écriture locale synchronisée). */
export async function renommerSousChemise(params: {
  repertoireId: string;
  baseRevision: number;
  nom: string;
}): Promise<ResultatEcritureRepertoire> {
  const { repertoireId, nom } = params;
  return renommerSousChemiseLocal({
    repertoireId,
    nom,
  });
}

/** Déplace une sous-chemise (`parent_id` : null = racine). */
export async function deplacerSousChemise(params: {
  repertoireId: string;
  baseRevision: number;
  parentId: string | null;
}): Promise<ResultatEcritureRepertoire> {
  const { repertoireId, parentId } = params;
  return deplacerSousChemiseLocal({
    repertoireId,
    parentId,
  });
}

/** Met une sous-chemise ou un document en corbeille (soft-delete local → POST …/corbeille). */
export function mettreEnCorbeille(cible: CibleCorbeille): Promise<ResultatCorbeille> {
  return mettreEnCorbeilleLocal({
    kind: cible.kind,
    id: cible.id,
    auteurId: utilisateurIdDepuisJeton(loadSessionTokens().accessToken),
  });
}

/** Restaure depuis la corbeille (local → POST …/restaurer). */
export function restaurerDeCorbeille(cible: CibleCorbeille): Promise<ResultatCorbeille> {
  return restaurerDeCorbeilleLocal(cible);
}
