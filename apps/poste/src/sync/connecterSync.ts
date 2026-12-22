import { invoke } from "@tauri-apps/api/core";

let enCours: Promise<void> | null = null;

export type ConnecterSyncArgs = {
  handle: number;
  instanceUrl: string;
  accessToken: string;
};

/** Une seule promesse d'appel en vol : les appels simultanés partagent le même connect. */
export function connecterPowersync(args: ConnecterSyncArgs): Promise<void> {
  if (enCours !== null) {
    return enCours;
  }
  enCours = invoke("connect_powersync", args).then(() => undefined).finally(() => {
    enCours = null;
  });
  return enCours;
}

export async function arreterPowersync(): Promise<void> {
  enCours = null;
  await invoke("arreter_synchro");
}
