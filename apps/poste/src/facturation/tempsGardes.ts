/** Temps de chronomètre gardés sur ce poste : une clé par compte, dans le stockage de la page. */
export const PREFIXE_TEMPS_GARDE = "legalos.chronometre.";
const TEMOIN = "legalos.effacement_en_cours";
const DELAI_EFFACEMENT_MS = 5_000;
const PAS_MS = 50;

function clesGardees(stockage: Storage): string[] {
  return Array.from({ length: stockage.length }, (_, rang) => stockage.key(rang) ?? "").filter((cle) =>
    cle.startsWith(PREFIXE_TEMPS_GARDE),
  );
}

export function compterTempsGardes(stockage: Storage): number {
  return clesGardees(stockage).length;
}

/**
 * Changement de compte : les données du poste sont effacées sans que leur propriétaire l'ait demandé. Son temps, que
 * lui seul relit, est remis en place. Le Rust rend la main avant la fin de l'effacement du stockage : un témoin y est
 * posé, et sa disparition le confirme.
 */
export async function effacerSaufTempsGardes(effacer: () => Promise<void>, stockage: Storage): Promise<void> {
  const gardes = clesGardees(stockage).map((cle) => [cle, stockage.getItem(cle) ?? ""] as const);
  if (gardes.length === 0) {
    await effacer();
    return;
  }
  stockage.setItem(TEMOIN, "1");
  try {
    await effacer();
    for (let attendu = 0; stockage.getItem(TEMOIN) !== null && attendu < DELAI_EFFACEMENT_MS; attendu += PAS_MS) {
      await new Promise((resolve) => setTimeout(resolve, PAS_MS));
    }
  } finally {
    stockage.removeItem(TEMOIN);
    for (const [cle, valeur] of gardes) stockage.setItem(cle, valeur);
  }
}
