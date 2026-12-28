import { createHash } from "node:crypto";
import { oublierJetonAcces, saveAccessToken } from "../lib/session/storage.ts";
import { definirCompte } from "../lib/session/utilisateurCourant.ts";
import { installerTauriFictif, type AppelTauri } from "./tauri.ts";

/**
 * Poste et instance fictifs pour l'envoi des documents. Même règles que `documents.rs` : 409 si la version 1 est scellée
 * ou son objet présent, scellement déjà fait rendu tel quel, empreinte comparée à l'objet déposé.
 */
export const INSTANCE = "https://instance.example";
export const empreinte = (texte: string): string => createHash("sha256").update(texte).digest("hex");

/** Une commande Tauri rejette avec une chaîne, pas une erreur. */
// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
const echouer = (message: string): Promise<never> => Promise.reject(message);

type Scellee = { empreinte: string; numero: number };
export type Requete = { chemin: string; corps: Record<string, unknown> };

export function banc() {
  const vraiFetch = globalThis.fetch;
  /** Contenu du fichier de chaque document dans le cache du poste. */
  const cache = new Map<string, string>();
  /** Dernière version connue du poste (`marquer_document_scelle`), et envoi préparé. */
  const references = new Map<string, Scellee>();
  const envois = new Map<string, Scellee>();
  /** Côté instance : objets déposés et versions scellées, par « document/numéro ». */
  const objets = new Map<string, string>();
  const versions = new Map<string, Scellee & { parent: number | null }>();
  const parents = new Map<string, number | null>();
  let dernierPrepare = 0;
  const requetes: Requete[] = [];
  const pannes = {
    /** Rejette avant d'atteindre l'instance, ou rend une réponse d'échec. */
    avant: (() => null) as (requete: Requete) => Response | "coupure" | null,
    /** L'instance a traité la requête, sa réponse se perd. */
    reponsePerdue: (() => false) as (requete: Requete) => boolean,
    depot: null as string | null,
  };

  const appels: AppelTauri[] = installerTauriFictif(({ commande, args }) => {
    const id = typeof args.documentId === "string" ? args.documentId : "";
    const contenu = cache.get(id);
    switch (commande) {
      case "ecrire_cache_document":
        cache.set(id, Buffer.from(args.octets as number[]).toString("utf8"));
        return `C:/cache/${id}/${String(args.nomFichier)}`;
      case "chemin_cache_document":
        return contenu === undefined ? null : `C:/cache/${id}/note.docx`;
      case "empreinte_document_cache":
        if (contenu === undefined) return echouer("document absent du cache");
        return empreinte(contenu);
      case "documents_non_renvoyes":
        return contenu === undefined || references.get(id)?.empreinte === empreinte(contenu)
          ? []
          : [
              {
                document_id: id,
                nom: "note.docx",
                base_numero: references.get(id)?.numero ?? null,
                envoi: envois.get(id) ?? null,
              },
            ];
      case "noter_envoi_document":
        envois.set(id, { empreinte: String(args.empreinte), numero: Number(args.numero) });
        return null;
      case "marquer_document_scelle":
        references.set(id, { empreinte: String(args.empreinte), numero: Number(args.numero) });
        envois.delete(id);
        return null;
      case "deposer_document_cache":
        if (pannes.depot !== null) return echouer(pannes.depot);
        if (contenu === undefined || empreinte(contenu) !== args.empreinte)
          return echouer("document enregistré pendant le dépôt");
        objets.set(String(args.url), contenu);
        return null;
      default:
        return null;
    }
  });

  const cle = (id: string, numero: number) => `https://stockage.example/${id}/${String(numero)}`;
  const refus = (statut: number, message: string) => Response.json({ code: "x", message }, { status: statut });
  const traiter = ({ chemin, corps }: Requete): Response => {
    if (chemin === "/documents") {
      const id = String(corps.id);
      if (versions.has(cle(id, 1))) return refus(409, "Version déjà scellée");
      if (objets.has(cle(id, 1))) return refus(409, "Objet déjà présent");
      return Response.json({ document_id: id, numero: 1, url: cle(id, 1), entetes: {} });
    }
    const [, , id = "", , numero] = chemin.split("/");
    if (numero === undefined) {
      // Une version préparée et jamais scellée garde son numéro.
      const suivant = Math.max(dernierPrepare, ...[...versions.values()].map((v) => v.numero)) + 1;
      dernierPrepare = suivant;
      parents.set(cle(id, suivant), Number(corps.base_numero));
      return Response.json({ document_id: id, numero: suivant, url: cle(id, suivant), entetes: {} });
    }
    const url = cle(id, Number(numero));
    let scellee = versions.get(url);
    if (scellee === undefined) {
      const objet = objets.get(url);
      if (objet === undefined) return refus(400, "lecture stockage");
      if (empreinte(objet) !== corps.empreinte) return refus(400, "Empreinte différente du fichier déposé");
      scellee = { empreinte: empreinte(objet), numero: Number(numero), parent: parents.get(url) ?? null };
      versions.set(url, scellee);
    }
    return Response.json({ document_id: id, numero: scellee.numero, empreinte: scellee.empreinte, divergence: false });
  };

  globalThis.fetch = ((url: string, init: RequestInit) => {
    const requete: Requete = {
      chemin: new URL(url).pathname.replace(/^\/api/u, ""),
      corps: JSON.parse(init.body as string) as Record<string, unknown>,
    };
    requetes.push(requete);
    const panne = pannes.avant(requete);
    if (panne === "coupure") return Promise.reject(new TypeError("réseau coupé"));
    if (panne !== null) return Promise.resolve(panne);
    const reponse = traiter(requete);
    return pannes.reponsePerdue(requete)
      ? Promise.reject(new TypeError("réponse perdue"))
      : Promise.resolve(reponse);
  }) as typeof fetch;

  const ouvrirSession = () => {
    definirCompte({ instance: INSTANCE, cabinetId: "c", utilisateurId: "u" });
    const corps = Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString("base64url");
    saveAccessToken(`e30.${corps}.sig`);
  };
  const fermerSession = () => {
    definirCompte(null);
    oublierJetonAcces();
  };
  ouvrirSession();

  return {
    cache,
    references,
    envois,
    objets,
    versions,
    requetes,
    pannes,
    appels,
    ouvrirSession,
    fermerSession,
    versionsScellees: () => [...versions.values()],
    fin: () => {
      globalThis.fetch = vraiFetch;
      fermerSession();
    },
  };
}
