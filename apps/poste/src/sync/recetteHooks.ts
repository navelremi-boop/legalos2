import { invoke } from "@tauri-apps/api/core";
import { lireNotificationsEmises, type NotificationEmise } from "@/lib/notificationBureau";
import { ouvrirDocument } from "@/documents/ouvrirDocument";
import { retenirOuverturesPourLaRecette } from "@/documents/ouvertureSysteme";
import { cheminCacheDocument, renvoyerVersionDepuisCache } from "@/documents/renvoyerDocument";
import { estFichierIgnorePourVersion } from "@/documents/filtreTemporaire";
import { suspendreRappelsRecette } from "@/agenda/rappels";
import { chargerClasseur } from "@/documents/classeurDonnees";
import {
  importerDepuisDepot,
  type MetaNoeudDepot,
  type BilanImportArbre,
} from "@/documents/importerDocuments";
import { creerCrochetOAuthRecette, type CrochetOAuthRecette } from "@/messagerie/oauthRecette";
import { fts5Disponible } from "@/documents/rechercheDocuments";
import { reprendreDepots as reprendreDepotsModeles } from "@/documents/versement";
import { exigerCabinetCourant, lireCabinetCourant } from "@/sync/cabinetCourant";
import { arreterPowersync, connecterPowersync } from "@/sync/connecterSync";
import { getPowerSyncDatabase } from "@/sync/database";
import {
  CHAMP_SEUL_PAR_TABLE,
  CHAMPS_PAR_TABLE,
  type TableModifiable,
  estTableModifiable,
} from "@/sync/uploadContrat";

async function memoriserRevision(table: TableModifiable, id: string): Promise<void> {
  const database = await getPowerSyncDatabase();
  await database.execute(
    "CREATE TABLE IF NOT EXISTS revision_edition (id TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
  );
  const rows = await database.getAll<{ revision: number | null }>(
    `SELECT revision FROM ${table} WHERE id = ? LIMIT 1`,
    [id],
  );
  const depuisLigne = rows[0]?.revision ?? 1;
  const deja = await database.getAll<{ revision: number | null }>(
    "SELECT revision FROM revision_edition WHERE id = ? LIMIT 1",
    [id],
  );
  const depuisEdition = deja[0]?.revision ?? 0;
  // Ne jamais redescendre : une édition forcée (recette) ou une réponse d'upload prime.
  const revision = Math.max(depuisLigne, depuisEdition);
  await database.execute(
    "INSERT INTO revision_edition (id, revision) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision",
    [id, revision],
  );
}

async function patcherChamp(
  table: TableModifiable,
  id: string,
  champ: string,
  valeur: string | number,
): Promise<void> {
  const autorises = CHAMPS_PAR_TABLE[table];
  if (!autorises.includes(champ)) {
    throw new Error(`champ hors périmètre: ${table}.${champ}`);
  }
  await memoriserRevision(table, id);
  const database = await getPowerSyncDatabase();
  // table et champ validés contre le contrat (pas d'interpolation libre).
  // Le SDK journalise le PATCH dans ps_crud (même chemin qu'en production).
  await database.writeTransaction(async (tx) => {
    await tx.execute(`UPDATE ${table} SET ${champ} = ? WHERE id = ?`, [valeur, id]);
  });
}

export type RecetteHooks = {
  readCabinetNom: () => Promise<string | null>;
  readCabinetSlug: () => Promise<string | null>;
  patchCabinetNom: (nom: string) => Promise<void>;
  patchCabinetSlug: (slug: string) => Promise<void>;
  readConflits: () => Promise<number>;
  readRefus: () => Promise<{ message: string; statut: number | null } | null>;
  patchChamp: (
    table: TableModifiable,
    id: string,
    champ: string,
    valeur: string | number,
  ) => Promise<void>;
  patchChampSeul: (
    table: TableModifiable,
    id: string,
    valeur: string | number,
  ) => Promise<void>;
  compterJournalConflits: (tableCible?: string) => Promise<number>;
  compterJournalDossier: (dossierId: string) => Promise<number>;
  injecterCrud: (payload: {
    op: "PUT" | "PATCH" | "DELETE";
    table: string;
    id: string;
    data?: Record<string, unknown>;
  }) => Promise<void>;
  lireSqlite: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  lireNotifications: () => NotificationEmise[];
  suspendreRappels: () => void;
  decalerOrigineSansRecalcul: (id: string, origine: string) => Promise<void>;
  /** Fait échouer toute lecture qui nomme cette table ; `null` : tout se lit de nouveau. */
  echouerLecturesDe: (table: string | null) => Promise<void>;
  /** Coupe le flux PowerSync sans fermer la base (écritures locales → ps_crud). */
  disconnectSync: () => Promise<void>;
  /** Rétablit la synchronisation coupée par `disconnectSync` (même appel que le démarrage de l'app) : la file d'envoi part. */
  reconnectSync: () => Promise<void>;
  /** Cinq `connect_powersync` simultanés (garde Rust, hors promesse JS). */
  connecterCinqFois: () => Promise<void>;
  compteursSynchro: () => Promise<{
    clients_actifs: number;
    connexions: number;
    deconnexions: number;
  }>;
  remettreCompteursSynchro: () => Promise<void>;
  cheminCacheDocument: (documentId: string) => Promise<string | null>;
  /** Le programme du système n'est pas lancé : voir `retenirOuverturesPourLaRecette`. */
  ouvrirDocument: (documentId: string) => Promise<string>;
  /** La coque a été montée depuis le chargement de la page, même un instant. */
  coqueVue: () => boolean;
  renvoyerVersionDocument: (
    documentId: string,
    baseNumero: number,
  ) => Promise<{ numero: number; divergence: boolean } | null>;
  estFichierIgnorePourVersion: (nom: string) => boolean;
  fts5Disponible: () => Promise<boolean>;
  /** Connexion OAuth des boîtes : le « navigateur » et le fournisseur simulé sont ceux de la recette. */
  oauth: CrochetOAuthRecette;
  /** Enregistre un dépôt OS à partir de chemins (recette) — jamais transmis à l'UI. */
  enregistrerDepot: (
    chemins: string[],
  ) => Promise<{ identifiant: string; noeuds: MetaNoeudDepot[] }>;
  /** Fixe la limite de taille côté Rust (refus d'import). */
  fixerLimiteTailleDocument: (tailleMaxOctets: number) => Promise<void>;
  /**
   * Importe un dépôt déjà enregistré vers une sous-chemise (ou la racine).
   * Même chemin que le drop OS (`importerDepuisDepot`).
   */
  importerDepotRecette: (
    identifiant: string,
    dossierId: string,
    repertoireId: string | null,
    tailleMaxOctets?: number,
  ) => Promise<BilanImportArbre>;
  /** Reprend les fichiers en file d'attente d'envoi (après reconnect). */
  reprendreDepots: () => Promise<number>;
};

/** À appeler avant le premier rendu : aucun montage, même bref, n'échappe à l'observateur. */
function suivreLaCoque(): () => boolean {
  let vue = false;
  new MutationObserver((changements) => {
    vue ||= changements.some(({ addedNodes }) =>
      [...addedNodes].some(
        (noeud) =>
          noeud instanceof Element &&
          (noeud.matches("[data-testid=barre-haut]") || noeud.querySelector("[data-testid=barre-haut]") !== null),
      ),
    );
  }).observe(document.documentElement, { childList: true, subtree: true });
  return () => vue;
}

export function createRecetteHooks(): RecetteHooks {
  return {
    oauth: creerCrochetOAuthRecette(),
    async readCabinetNom() {
      const cabinetId = await lireCabinetCourant();
      if (cabinetId === null) return null;
      const database = await getPowerSyncDatabase();
      const rows = await database.getAll<{ nom: string }>(
        "SELECT nom FROM cabinets WHERE id = ? LIMIT 1",
        [cabinetId],
      );
      return rows[0]?.nom ?? null;
    },
    async readCabinetSlug() {
      const cabinetId = await lireCabinetCourant();
      if (cabinetId === null) return null;
      const database = await getPowerSyncDatabase();
      const rows = await database.getAll<{ slug: string }>(
        "SELECT slug FROM cabinets WHERE id = ? LIMIT 1",
        [cabinetId],
      );
      return rows[0]?.slug ?? null;
    },
    async patchCabinetNom(nom: string) {
      await patcherChamp("cabinets", await exigerCabinetCourant(), "nom", nom);
    },
    async patchCabinetSlug(slug: string) {
      await patcherChamp("cabinets", await exigerCabinetCourant(), "slug", slug);
    },
    async readConflits() {
      const database = await getPowerSyncDatabase();
      const rows = await database.getAll<{ n: number }>(
        "SELECT COUNT(*) AS n FROM journal_modifications WHERE conflit = 1",
      );
      return rows[0]?.n ?? 0;
    },
    async readRefus() {
      const database = await getPowerSyncDatabase();
      const rows = await database.getAll<{ message: string; statut: number | null }>(
        "SELECT message, statut FROM refus_sync ORDER BY cree_le DESC LIMIT 1",
      );
      return rows[0] ?? null;
    },
    async patchChamp(table, id, champ, valeur) {
      if (!estTableModifiable(table)) {
        throw new Error(`table hors périmètre: ${String(table)}`);
      }
      await patcherChamp(table, id, champ, valeur);
    },
    async patchChampSeul(table, id, valeur) {
      const champ = CHAMP_SEUL_PAR_TABLE[table];
      await patcherChamp(table, id, champ, valeur);
    },
    async compterJournalConflits(tableCible) {
      const database = await getPowerSyncDatabase();
      if (tableCible) {
        const rows = await database.getAll<{ n: number }>(
          "SELECT COUNT(*) AS n FROM journal_modifications WHERE conflit = 1 AND table_cible = ?",
          [tableCible],
        );
        return rows[0]?.n ?? 0;
      }
      const rows = await database.getAll<{ n: number }>(
        "SELECT COUNT(*) AS n FROM journal_modifications WHERE conflit = 1",
      );
      return rows[0]?.n ?? 0;
    },
    async compterJournalDossier(dossierId) {
      const database = await getPowerSyncDatabase();
      const rows = await database.getAll<{ n: number }>(
        "SELECT COUNT(*) AS n FROM journal_modifications WHERE dossier_id = ?",
        [dossierId],
      );
      return rows[0]?.n ?? 0;
    },
    async injecterCrud({ op, table, id, data }) {
      if (!/^[a-z][a-z0-9_]*$/u.test(table) || table.startsWith("ps_")) {
        throw new Error(`table refusée: ${table}`);
      }
      const database = await getPowerSyncDatabase();
      // Écriture métier : le SDK journalise dans sa file, sans INSERT dans ps_crud.
      if (op === "DELETE") {
        await database.execute(`DELETE FROM ${table} WHERE id = ?`, [id]);
        return;
      }
      const colonnes = data ?? {};
      if (op === "PUT") {
        for (const champ of Object.keys(colonnes)) {
          if (!/^[a-z][a-z0-9_]*$/u.test(champ)) {
            throw new Error(`champ refusé: ${champ}`);
          }
        }
        const noms = ["id", ...Object.keys(colonnes)];
        const valeurs = [id, ...Object.values(colonnes)];
        const places = noms.map(() => "?").join(", ");
        await database.execute(
          `INSERT INTO ${table} (${noms.join(", ")}) VALUES (${places})`,
          valeurs,
        );
        return;
      }
      for (const [champ, valeur] of Object.entries(colonnes)) {
        if (!/^[a-z][a-z0-9_]*$/u.test(champ)) {
          throw new Error(`champ refusé: ${champ}`);
        }
        await database.execute(`UPDATE ${table} SET ${champ} = ? WHERE id = ?`, [valeur, id]);
      }
    },
    async lireSqlite(sql, params = []) {
      // Base fermée (connexion, verrou) : l'appel rejette avec `BaseFermee`, jamais une liste vide.
      const database = await getPowerSyncDatabase();
      return database.getAll(sql, params);
    },
    lireNotifications() {
      return lireNotificationsEmises();
    },
    suspendreRappels() {
      suspendreRappelsRecette();
    },
    async decalerOrigineSansRecalcul(id: string, origine: string) {
      const database = await getPowerSyncDatabase();
      await database.execute("UPDATE agenda_elements SET origine_calcul = ? WHERE id = ?", [
        origine,
        id,
      ]);
    },
    async echouerLecturesDe(table) {
      const database = await getPowerSyncDatabase();
      Reflect.deleteProperty(database, "getAll");
      if (table === null) return;
      const lire = database.getAll.bind(database);
      database.getAll = (sql, params) =>
        sql.includes(table) ? Promise.reject(new Error("lecture refusée par la recette")) : lire(sql, params);
    },
    async disconnectSync() {
      await arreterPowersync();
      const database = await getPowerSyncDatabase();
      await database.disconnect();
    },
    async reconnectSync() {
      const database = await getPowerSyncDatabase();
      await connecterPowersync(database.rustHandle);
    },
    async connecterCinqFois() {
      const database = await getPowerSyncDatabase();
      const args = { handle: database.rustHandle };
      await Promise.all([
        invoke("connect_powersync", args),
        invoke("connect_powersync", args),
        invoke("connect_powersync", args),
        invoke("connect_powersync", args),
        invoke("connect_powersync", args),
      ]);
    },
    async compteursSynchro() {
      return invoke("recette_compteurs_synchro");
    },
    async remettreCompteursSynchro() {
      await invoke("recette_remettre_compteurs_synchro");
    },
    async cheminCacheDocument(documentId: string) {
      return cheminCacheDocument(documentId);
    },
    async ouvrirDocument(documentId: string) {
      return ouvrirDocument(documentId);
    },
    coqueVue: suivreLaCoque(),
    async renvoyerVersionDocument(documentId: string, baseNumero: number) {
      const resultat = await renvoyerVersionDepuisCache(documentId, baseNumero);
      if (!resultat) return null;
      return { numero: resultat.numero, divergence: resultat.divergence };
    },
    estFichierIgnorePourVersion(nom: string) {
      return estFichierIgnorePourVersion(nom);
    },
    async fts5Disponible() {
      return fts5Disponible();
    },
    async enregistrerDepot(chemins) {
      const brut = await invoke<{ identifiant: string; noeuds: MetaNoeudDepot[] }>(
        "enregistrer_depot_chemins",
        { chemins },
      );
      const cache = (window as unknown as { __legalosDepotNoeuds?: Record<string, MetaNoeudDepot[]> })
        .__legalosDepotNoeuds;
      const map = cache ?? {};
      map[brut.identifiant] = brut.noeuds;
      (window as unknown as { __legalosDepotNoeuds?: Record<string, MetaNoeudDepot[]> }).__legalosDepotNoeuds =
        map;
      return { identifiant: brut.identifiant, noeuds: brut.noeuds };
    },
    async fixerLimiteTailleDocument(tailleMaxOctets) {
      await invoke("fixer_limite_taille_document", { tailleMaxOctets });
    },
    async importerDepotRecette(identifiant, dossierId, repertoireId, tailleMaxOctets) {
      const jeu = await chargerClasseur(dossierId);
      const noeuds = (
        window as unknown as { __legalosDepotNoeuds?: Record<string, MetaNoeudDepot[]> }
      ).__legalosDepotNoeuds?.[identifiant];
      if (noeuds === undefined) {
        throw new Error(`nœuds du dépôt ${identifiant} absents — appeler enregistrerDepot d'abord`);
      }
      const bilan = await importerDepuisDepot({
        identifiant,
        noeuds,
        dossierId,
        parentId: repertoireId,
        repertoires: jeu.repertoires,
        documents: jeu.documents,
        tailleMaxOctets,
      });
      const win = window as unknown as { __legalosDepotNoeuds?: Record<string, MetaNoeudDepot[]> };
      const cache = win.__legalosDepotNoeuds;
      if (cache !== undefined) {
        win.__legalosDepotNoeuds = Object.fromEntries(
          Object.entries(cache).filter(([cle]) => cle !== identifiant),
        );
      }
      return bilan;
    },
    async reprendreDepots() {
      return reprendreDepotsModeles();
    },
  };
}

declare global {
  interface Window {
    __legalosRecette?: RecetteHooks;
  }
}

export function exposeRecetteHooksIfEnabled(): void {
  if (import.meta.env.VITE_LEGALOS_RECETTE_HOOKS === "1") {
    retenirOuverturesPourLaRecette();
    window.__legalosRecette = createRecetteHooks();
  }
}
