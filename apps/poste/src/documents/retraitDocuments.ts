import { invoke } from "@tauri-apps/api/core";
import { refusDuPoste } from "@/documents/refusDocuments";
import { jetonEtBase } from "@/documents/renvoyerDocument";
import {
  retirerDocumentsFermes,
  retirerSiFerme,
  type DependancesRetrait,
  type DocumentRecu,
} from "@/documents/retirerDocuments";
import { ID_CACHE_MODELE } from "@/modeles/depotCabinet";
import { apiUrl } from "@/lib/auth/client";
import { annoncesDuPoste } from "@/session/annonces";
import { compacterJournal, getPowerSyncDatabase } from "@/sync/database";

/** `lastSyncedAt` est à la seconde : deux réceptions rapprochées n'en font qu'une, la passe attend la suivante. */
const REPOS_MS = 1_500;
const DELAI_MS = 20_000;

async function consigner(cle: string, documentId: string, operation: string, message: string): Promise<void> {
  const database = await getPowerSyncDatabase();
  await database.execute(
    `INSERT INTO refus_sync (id, table_cible, enregistrement_id, operation, statut, message, cree_le)
     VALUES (?, 'documents', ?, ?, 404, ?, ?)`,
    [cle, documentId, operation, message, String(Math.floor(Date.now() / 1_000))],
  );
}

const DEPENDANCES: DependancesRetrait = {
  async recus() {
    const modeles = new Set<string>(Object.values(ID_CACHE_MODELE));
    return (await invoke<DocumentRecu[]>("documents_recus")).filter(({ document_id: id }) => !modeles.has(id));
  },
  async connus() {
    const database = await getPowerSyncDatabase();
    return new Set((await database.getAll<{ id: string }>("SELECT id FROM documents")).map(({ id }) => id));
  },
  async lire(chemin) {
    const { jeton, base } = await jetonEtBase();
    const reponse = await fetch(apiUrl(base, chemin), {
      headers: { authorization: `Bearer ${jeton}` },
      signal: AbortSignal.timeout(DELAI_MS),
    });
    return { statut: reponse.status, corps: await reponse.json().catch(() => null) };
  },
  async retirer(documentId) {
    const nom = await invoke<string | null>("retirer_document_cache", { documentId });
    refusDuPoste.oublier(documentId);
    return nom;
  },
  async signaler(documentId, nom) {
    annoncesDuPoste.ajouter(
      `« ${nom} » n'est plus sur ce poste : son dossier ne vous est plus ouvert. Vos dernières modifications n'ont pas été envoyées.`,
    );
    await consigner(
      `refus-documents-${documentId}-${String(Date.now())}`,
      documentId,
      "VERSION",
      "Ce dossier ne vous est plus ouvert : la modification d'un de ses documents n'a pas été appliquée.",
    );
  },
  async signalerInconnu({ document_id: documentId, nom }) {
    const cle = `inconnu-documents-${documentId}`;
    const database = await getPowerSyncDatabase();
    if ((await database.getAll("SELECT id FROM refus_sync WHERE id = ?", [cle])).length > 0) return;
    annoncesDuPoste.ajouter(
      `Le serveur du cabinet ne connaît plus « ${nom} ». Le fichier reste sur ce poste.`,
    );
    await consigner(
      cle,
      documentId,
      "INCONNU",
      "Le serveur du cabinet ne connaît plus un document dont ce poste a une copie. Le fichier est gardé.",
    );
  },
};

export const retirerDocumentSiFerme = (documentId: string): Promise<boolean> => retirerSiFerme(documentId, DEPENDANCES);

/** Une passe à l'ouverture de la coque, puis après chaque réception de la synchronisation. Rend la fonction d'arrêt. */
export function demarrerRetrait(): () => void {
  let arret = false;
  let vuLe: number | undefined;
  let minuterie: number | undefined;
  let desabonner: (() => void) | undefined;
  let dossiers = new Set<string>();
  let passe: Promise<void> = Promise.resolve();

  const passer = async (): Promise<void> => {
    if (arret) return;
    const database = await getPowerSyncDatabase();
    const presents = new Set((await database.getAll<{ id: string }>("SELECT id FROM dossiers")).map(({ id }) => id));
    // Un dossier vient de quitter la base : son contenu quitte aussi le journal de SQLite.
    if ([...dossiers].some((id) => !presents.has(id))) await compacterJournal(database);
    dossiers = presents;
    await retirerDocumentsFermes(DEPENDANCES);
  };
  const enchainer = () => {
    passe = passe.then(passer).catch(() => undefined);
  };

  void getPowerSyncDatabase()
    .then((database) => {
      if (arret) return;
      enchainer();
      desabonner = database.registerListener({
        statusChanged: ({ lastSyncedAt }) => {
          const recuLe = lastSyncedAt?.getTime();
          if (recuLe === undefined || recuLe === vuLe) return;
          vuLe = recuLe;
          window.clearTimeout(minuterie);
          minuterie = window.setTimeout(enchainer, REPOS_MS);
        },
      });
    })
    .catch(() => undefined);
  return () => {
    arret = true;
    desabonner?.();
    window.clearTimeout(minuterie);
  };
}
