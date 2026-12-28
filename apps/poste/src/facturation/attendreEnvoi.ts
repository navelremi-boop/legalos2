/**
 * Attend que la file d'envoi locale soit vide, avant un appel à l'API qui suppose les saisies arrivées : valider le
 * temps avant que sa diligence soit sur l'instance la laisserait « non facturée ».
 */
export async function attendreFileEnvoiVide(
  base: { getUploadQueueStats: () => Promise<{ count: number }> },
  options: { delaiMs?: number; pauseMs?: number } = {},
): Promise<boolean> {
  const { delaiMs = 10_000, pauseMs = 250 } = options;
  for (let attendu = 0; ; attendu += pauseMs) {
    if ((await base.getUploadQueueStats()).count === 0) return true;
    if (attendu >= delaiMs) return false;
    await new Promise((resoudre) => setTimeout(resoudre, pauseMs));
  }
}
