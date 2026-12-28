import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { installerTauriFictif, type AppelTauri } from "../__tests__/tauri.ts";
import { arreterPowersync, connecterPowersync } from "./connecterSync.ts";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("connexion et arrêt de la synchro", () => {
  let journal: string[] = [];
  let appels: AppelTauri[] = [];
  let refus: string | null = null;

  beforeEach(() => {
    journal = [];
    refus = null;
    appels = installerTauriFictif(async ({ commande }) => {
      journal.push(`début ${commande}`);
      await pause(10);
      journal.push(`fin ${commande}`);
      if (refus !== null) throw refus;
      return null;
    });
  });

  it("ne transmet que la poignée de la base : ni adresse, ni jeton", async () => {
    await connecterPowersync(7);
    assert.deepEqual(appels, [{ commande: "connect_powersync", args: { handle: 7 } }]);
  });

  it("l'arrêt attend la connexion en vol", async () => {
    const connexion = connecterPowersync(1);
    const arret = arreterPowersync();
    await Promise.all([connexion, arret]);
    assert.deepEqual(journal, [
      "début connect_powersync",
      "fin connect_powersync",
      "début arreter_synchro",
      "fin arreter_synchro",
    ]);
  });

  it("les appels simultanés pour la même base partagent la connexion ; une autre base suit la première", async () => {
    await Promise.all([connecterPowersync(1), connecterPowersync(1), connecterPowersync(2)]);
    assert.deepEqual(
      appels.map((a) => a.args.handle),
      [1, 2],
    );
  });

  it("après un arrêt demandé, une connexion repart au lieu de rendre l'ancienne", async () => {
    const premiere = connecterPowersync(1);
    const arret = arreterPowersync();
    const seconde = connecterPowersync(1);
    assert.notEqual(premiere, seconde);
    await Promise.all([premiere, arret, seconde]);
    assert.deepEqual(
      appels.map((a) => a.commande),
      ["connect_powersync", "arreter_synchro", "connect_powersync"],
    );
  });

  it("un refus se voit, et l'appel suivant repart", async () => {
    refus = "session_verrouillee";
    await assert.rejects(connecterPowersync(1), (erreur) => erreur === "session_verrouillee");
    refus = null;
    await connecterPowersync(1);
    assert.equal(appels.length, 2);
  });
});
