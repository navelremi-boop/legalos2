import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { relierContact } from "./relierDossier.ts";

type Base = Parameters<typeof relierContact>[0];

function baseLocale() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE dossiers (id TEXT, cabinet_id TEXT);
    CREATE TABLE contacts (id TEXT);
    CREATE TABLE dossier_intervenants (id TEXT, cabinet_id TEXT, dossier_id TEXT, contact_id TEXT, qualite_id TEXT, rattache_a TEXT, note TEXT, revision INTEGER, cree_le TEXT);
    INSERT INTO dossiers VALUES ('sinistre', 'cabinet');
    INSERT INTO contacts VALUES ('assureur');
  `);
  const tx = {
    getAll: (sql: string, valeurs: string[]) => Promise.resolve(sqlite.prepare(sql).all(...valeurs)),
    execute: (sql: string, valeurs: string[]) => Promise.resolve(sqlite.prepare(sql).run(...valeurs)),
  };
  const base = { writeTransaction: (travail: (t: typeof tx) => unknown) => travail(tx) } as unknown as Base;
  const lignes = () => sqlite.prepare("SELECT cabinet_id, dossier_id, contact_id, qualite_id, rattache_a FROM dossier_intervenants").all();
  const contacts = () => sqlite.prepare("SELECT id FROM contacts").all().length;
  return { base, lignes, contacts };
}

describe("relier un contact à un dossier", () => {
  it("relie la fiche existante par son identifiant, sans la recopier", async () => {
    const { base, lignes, contacts } = baseLocale();
    assert.equal(await relierContact(base, { contactId: "assureur", dossierId: "sinistre", qualiteId: "q-assureur" }), "relie");
    assert.deepEqual(lignes().map((ligne) => ({ ...ligne })), [
      { cabinet_id: "cabinet", dossier_id: "sinistre", contact_id: "assureur", qualite_id: "q-assureur", rattache_a: null },
    ]);
    assert.equal(contacts(), 1);
  });

  it("n'écrit rien si le contact a déjà cette qualité, mais accepte une autre qualité", async () => {
    const { base, lignes } = baseLocale();
    const lien = { contactId: "assureur", dossierId: "sinistre", qualiteId: "q-assureur" };
    await relierContact(base, lien);
    assert.equal(await relierContact(base, lien), "deja");
    assert.equal(lignes().length, 1);
    assert.equal(await relierContact(base, { ...lien, qualiteId: "q-caution" }), "relie");
    assert.equal(lignes().length, 2);
  });

  it("refuse un dossier que le poste n'a pas", async () => {
    const { base, lignes } = baseLocale();
    await assert.rejects(relierContact(base, { contactId: "assureur", dossierId: "ailleurs", qualiteId: "q" }), /Dossier introuvable/);
    assert.equal(lignes().length, 0);
  });
});
