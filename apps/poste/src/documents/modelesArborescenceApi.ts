import type { components } from "@/api/schema";
import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl } from "@/lib/session/storage";
import { messageErreurHttp } from "@/messagerie/erreursHttp";

export type ModeleArborescence = components["schemas"]["ModeleArborescenceResponse"];
export type OperationSousChemiseModele = components["schemas"]["OperationSousChemiseModele"];
export type SousChemiseModele = components["schemas"]["SousChemiseModeleResponse"];

export type ResultatModeles =
  | { ok: true; modeles: ModeleArborescence[] }
  | { ok: false; message: string };

export type ResultatModele =
  | { ok: true; modele: ModeleArborescence }
  | { ok: false; message: string };

export type ResultatAppliquer =
  | { ok: true; repertoiresCrees: number }
  | { ok: false; message: string };

async function appelerJson(
  methode: "GET" | "PATCH" | "POST",
  chemin: string,
  corps?: unknown,
): Promise<{ ok: true; json: unknown } | { ok: false; message: string }> {
  const instanceUrl = loadInstanceUrl();
  if (instanceUrl === null || instanceUrl.trim() === "") {
    return { ok: false, message: "Adresse de l'instance inconnue. Reconnectez-vous." };
  }
  const jeton = await assurerJetonAcces();
  if (jeton === null) {
    return { ok: false, message: "La session a expiré. Reconnectez-vous." };
  }
  try {
    const init: RequestInit = {
      method: methode,
      headers: {
        authorization: `Bearer ${jeton}`,
        accept: "application/json",
        ...(corps === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      signal: AbortSignal.timeout(20_000),
    };
    if (corps !== undefined) {
      init.body = JSON.stringify(corps);
    }
    const reponse = await fetch(apiUrl(instanceUrl, chemin), init);
    const texte = await reponse.text();
    let json: unknown = null;
    if (texte !== "") {
      try {
        json = JSON.parse(texte) as unknown;
      } catch {
        return { ok: false, message: "Réponse inattendue du serveur." };
      }
    }
    if (!reponse.ok) {
      return { ok: false, message: messageErreurHttp(reponse.status, json) };
    }
    return { ok: true, json };
  } catch {
    return { ok: false, message: "L'instance est injoignable." };
  }
}

function lireModele(json: unknown): ModeleArborescence | null {
  if (json === null || typeof json !== "object") return null;
  const corps = json as ModeleArborescence;
  if (
    typeof corps.id !== "string" ||
    typeof corps.type_dossier !== "string" ||
    typeof corps.nom !== "string" ||
    !Array.isArray(corps.sous_chemises)
  ) {
    return null;
  }
  return corps;
}

export async function listerModelesArborescence(): Promise<ResultatModeles> {
  const resultat = await appelerJson("GET", "/modeles-arborescence");
  if (!resultat.ok) return resultat;
  if (!Array.isArray(resultat.json)) {
    return { ok: false, message: "Réponse inattendue du serveur." };
  }
  const modeles: ModeleArborescence[] = [];
  for (const entree of resultat.json) {
    const modele = lireModele(entree);
    if (modele === null) {
      return { ok: false, message: "Réponse inattendue du serveur." };
    }
    modeles.push(modele);
  }
  return { ok: true, modeles };
}

export async function patcherModeleArborescence(
  modeleId: string,
  corps: {
    operations?: OperationSousChemiseModele[];
    repertoire_pieces_jointes_id?: string | null;
    repertoire_fusion_id?: string | null;
    repertoire_import_id?: string | null;
  },
): Promise<ResultatModele> {
  const resultat = await appelerJson("PATCH", `/modeles-arborescence/${modeleId}`, {
    idempotence_cle: crypto.randomUUID(),
    ...corps,
  });
  if (!resultat.ok) return resultat;
  const modele = lireModele(resultat.json);
  if (modele === null) {
    return { ok: false, message: "Réponse inattendue du serveur." };
  }
  return { ok: true, modele };
}

export async function appliquerModeleArborescence(
  dossierId: string,
): Promise<ResultatAppliquer> {
  const resultat = await appelerJson(
    "POST",
    `/dossiers/${dossierId}/appliquer-modele-arborescence`,
    { idempotence_cle: crypto.randomUUID() },
  );
  if (!resultat.ok) return resultat;
  if (resultat.json === null || typeof resultat.json !== "object") {
    return { ok: false, message: "Réponse inattendue du serveur." };
  }
  const corps = resultat.json as { repertoires_crees?: unknown };
  if (typeof corps.repertoires_crees !== "number") {
    return { ok: false, message: "Réponse inattendue du serveur." };
  }
  return { ok: true, repertoiresCrees: corps.repertoires_crees };
}

/** Frères d'une sous-chemise, triés par ordre puis nom. */
export function freresModele(
  sousChemises: SousChemiseModele[],
  parentId: string | null,
): SousChemiseModele[] {
  return sousChemises
    .filter((s) => (s.parent_id ?? null) === parentId)
    .slice()
    .sort((a, b) => a.ordre - b.ordre || a.nom.localeCompare(b.nom, "fr"));
}

export type LigneModelePlate = {
  sousChemise: SousChemiseModele;
  niveau: number;
  indexParmiFreres: number;
  freres: SousChemiseModele[];
};

export function aplatirModele(sousChemises: SousChemiseModele[]): LigneModelePlate[] {
  const lignes: LigneModelePlate[] = [];
  function parcourir(parentId: string | null, niveau: number): void {
    const freres = freresModele(sousChemises, parentId);
    freres.forEach((sousChemise, indexParmiFreres) => {
      lignes.push({ sousChemise, niveau, indexParmiFreres, freres });
      parcourir(sousChemise.id, niveau + 1);
    });
  }
  parcourir(null, 0);
  return lignes;
}
