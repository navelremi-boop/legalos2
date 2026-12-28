import { invoke } from "@tauri-apps/api/core";

/**
 * Connexion et arrêt de la synchro, exécutés dans l'ordre des appels : un arrêt attend la connexion en vol, sinon elle
 * aboutirait après lui. L'adresse et le jeton viennent du trousseau, lus par le Rust.
 */

let file: Promise<unknown> = Promise.resolve();
let connexion: { handle: number; promesse: Promise<void> } | null = null;

function enfiler(commande: string, args?: Record<string, unknown>): Promise<void> {
  const resultat = file.then(() => invoke(commande, args)).then(() => undefined);
  file = resultat.catch(() => undefined);
  return resultat;
}

/** Les appels simultanés pour la même base partagent la même connexion. */
export function connecterPowersync(handle: number): Promise<void> {
  if (connexion?.handle === handle) return connexion.promesse;
  const promesse = enfiler("connect_powersync", { handle }).finally(() => {
    if (connexion?.promesse === promesse) connexion = null;
  });
  connexion = { handle, promesse };
  return promesse;
}

export function arreterPowersync(): Promise<void> {
  connexion = null;
  return enfiler("arreter_synchro");
}
