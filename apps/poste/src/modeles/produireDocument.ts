import { invoke } from "@tauri-apps/api/core";
import { lireAnnuaireLocal } from "@/contacts/lireAnnuaire";
import { destinationParRegle } from "@/documents/destinationModele";
import { lireAttente, memoriserAttente, oublierAttente, type DepotEnAttente } from "@/modeles/attenteDepot";
import { champsAnnuaireFusion } from "@/modeles/champsFusionAnnuaire";
import { champsCapitalFusion } from "@/modeles/champsFusionCapital";
import { champsInstancesFusion } from "@/modeles/champsFusionInstances";
import { lireCapitalLocal } from "@/contacts/lireCapital";
import { aujourdhuiParis } from "@/lib/jourParis";
import { chargerClasseur, nomLibreAvecSuffixe } from "@/documents/classeurDonnees";
import { DepotDiffere, empreinteSha256, verserDocument } from "@/modeles/depotCabinet";
import {
  balisesResiduelles,
  fusionnerDocx,
  stylesIdentiques,
  type DonneesFusion,
  type GenreModele,
} from "@/modeles/fusionDocx";
import { lireModele } from "@/modeles/stockModeles";
import { getPowerSyncDatabase } from "@/sync/database";

export type ResultatFusion = {
  documentId: string;
  nom: string;
  stylesIdentiques: boolean;
  balisesResiduelles: number;
  enAttente: boolean;
};

const NOMS: Record<GenreModele, string> = {
  courrier: "Courrier",
  convention: "Convention",
  acte: "Acte",
};

async function donneesDossier(dossierId: string): Promise<{
  cabinetId: string;
  donnees: DonneesFusion;
}> {
  const database = await getPowerSyncDatabase();
  const dossiers = await database.getAll<{
    nom: string;
    reference: string | null;
    cabinet_id: string;
  }>("SELECT nom, reference, cabinet_id FROM dossiers WHERE id = ? LIMIT 1", [dossierId]);
  const dossier = dossiers[0];
  if (!dossier?.cabinet_id) throw new Error("Dossier introuvable");
  const cabinets = await database.getAll<{ nom: string }>("SELECT nom FROM cabinets WHERE id = ? LIMIT 1", [
    dossier.cabinet_id,
  ]);
  const clients = await database.getAll<{ nom: string }>(
    "SELECT nom FROM parties WHERE dossier_id = ? AND role = 'client' ORDER BY cree_le LIMIT 1",
    [dossierId],
  );
  const [annuaire, capital] = await Promise.all([lireAnnuaireLocal(), lireCapitalLocal()]);
  const parties = await database.getAll<{ role: string; contact_id: string | null }>(
    "SELECT role, contact_id FROM parties WHERE dossier_id = ? ORDER BY cree_le",
    [dossierId],
  );
  const intervenants = await database.getAll<{
    id: string;
    contact_id: string;
    code: string;
    rattache_a: string | null;
  }>(
    `SELECT i.id, i.contact_id, q.code AS code, i.rattache_a
     FROM dossier_intervenants i
     JOIN qualites q ON q.id = i.qualite_id
     WHERE i.dossier_id = ?`,
    [dossierId],
  );
  const codes = await database.getAll<{ code: string }>("SELECT code FROM qualites");
  const instances = await database.getAll<{
    ordre: number;
    degre: string;
    juridiction_contact_id: string | null;
    chambre: string | null;
    numero_rg: string | null;
    date_decision: string | null;
    nature_decision: string | null;
  }>(
    `SELECT ordre, degre, juridiction_contact_id, chambre, numero_rg, date_decision, nature_decision
     FROM dossier_instances WHERE dossier_id = ? ORDER BY ordre`,
    [dossierId],
  );
  return {
    cabinetId: dossier.cabinet_id,
    donnees: {
      dossier_nom: dossier.nom,
      dossier_reference: dossier.reference ?? "",
      client_nom: clients[0]?.nom ?? "",
      cabinet_nom: cabinets[0]?.nom ?? "",
      ...champsAnnuaireFusion({
        parties: parties.map((partie) => ({ role: partie.role, contactId: partie.contact_id })),
        intervenants: intervenants.map((ligne) => ({
          id: ligne.id,
          contactId: ligne.contact_id,
          code: ligne.code,
          rattacheA: ligne.rattache_a,
        })),
        codes: codes.map((ligne) => ligne.code),
        contacts: annuaire.contacts,
        liens: annuaire.liens,
      }),
      ...(() => {
        const clientId = parties.find((p) => p.role === "client")?.contact_id;
        if (clientId === null || clientId === undefined) {
          return { societe_capital: "", societe_titres: "", associes: [] as const };
        }
        return champsCapitalFusion({
          societeId: clientId,
          aDate: aujourdhuiParis(),
          contacts: annuaire.contacts,
          etats: capital.etats,
          groupes: capital.groupes,
          participations: capital.participations,
        });
      })(),
      ...champsInstancesFusion({
        instances: instances.map((ligne) => ({
          ordre: ligne.ordre,
          degre: ligne.degre,
          juridictionContactId: ligne.juridiction_contact_id,
          chambre: ligne.chambre,
          numeroRg: ligne.numero_rg,
          dateDecision: ligne.date_decision,
          natureDecision: ligne.nature_decision,
        })),
        contacts: annuaire.contacts,
      }),
    },
  };
}

async function verserOuDifferer(
  stock: Storage,
  entree: DepotEnAttente,
  octets: Uint8Array,
): Promise<boolean> {
  try {
    await verserDocument(
      entree.documentId,
      entree.dossierId,
      entree.nom,
      octets,
      entree.empreinte,
      entree.repertoireId ?? null,
    );
    oublierAttente(stock, entree.documentId);
    return false;
  } catch (erreur) {
    if (!(erreur instanceof DepotDiffere)) throw erreur;
    memoriserAttente(stock, entree);
    return true;
  }
}

/** Reprend les documents déjà fusionnés dont le versement a été coupé. */
export async function reprendreDepots(stock: Storage = localStorage): Promise<number> {
  let repris = 0;
  for (const entree of lireAttente(stock)) {
    let octets: Uint8Array;
    try {
      const lus = await invoke<number[]>("lire_octets_cache", { documentId: entree.documentId });
      octets = Uint8Array.from(lus);
    } catch {
      continue;
    }
    const differe = await verserOuDifferer(stock, entree, octets);
    if (!differe) repris += 1;
  }
  return repris;
}

/** Produit le document sur le poste. Le versement au dossier versionné attend le réseau, sans rien perdre. */
export async function produireDocument(
  dossierId: string,
  genre: GenreModele,
  stock: Storage = localStorage,
): Promise<ResultatFusion> {
  const { cabinetId, donnees } = await donneesDossier(dossierId);
  const modele = lireModele(stock, cabinetId, genre);
  const octets = fusionnerDocx(modele, donnees);
  const documentId = crypto.randomUUID();
  const repertoireId = await destinationParRegle(dossierId, "fusion");
  const jeu = await chargerClasseur(dossierId);
  const nom = nomLibreAvecSuffixe(`${NOMS[genre]}.docx`, repertoireId, {
    repertoires: jeu.repertoires,
    documents: jeu.documents,
  });
  const empreinte = await empreinteSha256(octets);
  const chemin = await invoke<string>("ecrire_cache_document", {
    documentId,
    nomFichier: nom,
    octets: Array.from(octets),
  });
  const enAttente = await verserOuDifferer(
    stock,
    { documentId, dossierId, nom, empreinte, chemin, repertoireId },
    octets,
  );
  return {
    documentId,
    nom,
    stylesIdentiques: stylesIdentiques(modele, octets),
    balisesResiduelles: balisesResiduelles(octets),
    enAttente,
  };
}
