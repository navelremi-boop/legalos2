/**
 * Pont Tauri des tests unitaires : `invoke` de `@tauri-apps/api` y appelle `repondre`. Même forme que le vrai pont
 * (`window.__TAURI_INTERNALS__`). Importé par des fichiers `.test.ts` seulement.
 */
export type AppelTauri = { commande: string; args: Record<string, unknown> };

export function installerTauriFictif(repondre: (appel: AppelTauri) => unknown): AppelTauri[] {
  const appels: AppelTauri[] = [];
  const invoke = (commande: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const appel = { commande, args };
    appels.push(appel);
    return Promise.resolve().then(() => repondre(appel));
  };
  const cible = globalThis as unknown as { window?: object };
  cible.window = Object.assign(cible.window ?? {}, { __TAURI_INTERNALS__: { invoke } });
  return appels;
}

/** Stockage de navigateur en mémoire, posé sur `globalThis`. */
export function installerStockageFictif(): Map<string, string> {
  const valeurs = new Map<string, string>();
  const stockage = {
    getItem: (cle: string) => valeurs.get(cle) ?? null,
    setItem: (cle: string, valeur: string) => void valeurs.set(cle, valeur),
    removeItem: (cle: string) => void valeurs.delete(cle),
  };
  Object.defineProperty(globalThis, "localStorage", { value: stockage, configurable: true });
  return valeurs;
}
