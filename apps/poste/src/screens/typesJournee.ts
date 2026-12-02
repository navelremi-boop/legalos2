import type { ChemiseId } from "@/lib/chemise";

export type LigneJournee = {
  id: string;
  titre: string;
  meta: string;
  dossier?: { nom: string; chemise: ChemiseId; reference?: string | null };
  urgent?: boolean;
  calcule?: boolean;
  classer?: { messageId: string; dossierId: string };
  extrait?: string;
  saisir?: { minutes: number };
  heure?: string;
  jours?: number;
  tache?: boolean;
};

export type DonneesJournee = {
  jourPage?: string;
  audiences: LigneJournee[];
  delais: LigneJournee[];
  mails: LigneJournee[];
  temps: LigneJournee[];
  nonFacture: { minutes: number; htCentimes: number };
};
