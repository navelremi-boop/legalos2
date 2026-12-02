import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cabinetIdDepuisJeton,
  estIdentifiantCabinet,
  resoudreCabinetId,
  uniqueCabinetLocal,
  type SourcesCabinet,
} from "@/lib/session/cabinetCourant";

const CABINET_JETON = "0195a000-1111-7222-8333-444444444444";
const CABINET_SESSION = "0195a000-aaaa-7bbb-8ccc-dddddddddddd";
const CABINET_LOCAL = "0195a000-5555-7666-8777-888888888888";

function jeton(corps: Record<string, unknown>): string {
  const base64 = btoa(JSON.stringify(corps))
    .replace(/=+$/u, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return `aa.${base64}.bb`;
}

function sources(partiel: Partial<SourcesCabinet> = {}): SourcesCabinet {
  return {
    jeton: () => null,
    conserve: () => null,
    idsLocaux: () => Promise.resolve([]),
    ...partiel,
  };
}

describe("identifiant du cabinet dans le jeton d'accès", () => {
  it("lit le claim cabinet_id", () => {
    assert.equal(cabinetIdDepuisJeton(jeton({ cabinet_id: CABINET_JETON, sub: "x" })), CABINET_JETON);
  });

  it("rend l'identifiant en minuscules", () => {
    assert.equal(
      cabinetIdDepuisJeton(jeton({ cabinet_id: CABINET_JETON.toUpperCase() })),
      CABINET_JETON,
    );
  });

  it("ne rend rien pour un jeton absent, vide, illisible ou sans claim", () => {
    assert.equal(cabinetIdDepuisJeton(null), null);
    assert.equal(cabinetIdDepuisJeton(undefined), null);
    assert.equal(cabinetIdDepuisJeton("   "), null);
    assert.equal(cabinetIdDepuisJeton("pas-un-jeton"), null);
    assert.equal(cabinetIdDepuisJeton("aa.!!!.bb"), null);
    assert.equal(cabinetIdDepuisJeton(jeton({ sub: "x" })), null);
  });

  it("refuse un claim qui n'a pas la forme d'un identifiant", () => {
    assert.equal(cabinetIdDepuisJeton(jeton({ cabinet_id: "cabinet-1" })), null);
    assert.equal(cabinetIdDepuisJeton(jeton({ cabinet_id: 42 })), null);
    assert.equal(cabinetIdDepuisJeton(jeton({ cabinet_id: "" })), null);
  });

  it("reconnaît la forme d'un identifiant", () => {
    assert.equal(estIdentifiantCabinet(CABINET_JETON), true);
    assert.equal(estIdentifiantCabinet("0195a000-1111-7222-8333"), false);
    assert.equal(estIdentifiantCabinet(null), false);
  });
});

describe("seule ligne de la table locale des cabinets", () => {
  it("rend l'identifiant quand il n'y a qu'une ligne", () => {
    assert.equal(uniqueCabinetLocal([CABINET_LOCAL]), CABINET_LOCAL);
  });

  it("ne rend rien sans ligne (première synchronisation pas terminée)", () => {
    assert.equal(uniqueCabinetLocal([]), null);
  });

  it("ne devine pas quand il y en a plusieurs", () => {
    assert.equal(uniqueCabinetLocal([CABINET_LOCAL, CABINET_SESSION]), null);
  });

  it("ignore une valeur qui n'est pas un identifiant", () => {
    assert.equal(uniqueCabinetLocal(["n-importe-quoi"]), null);
  });
});

describe("résolution de l'identifiant du cabinet", () => {
  it("préfère le jeton à tout le reste", async () => {
    const id = await resoudreCabinetId(
      sources({
        jeton: () => jeton({ cabinet_id: CABINET_JETON }),
        conserve: () => CABINET_SESSION,
        idsLocaux: () => Promise.resolve([CABINET_LOCAL]),
      }),
    );
    assert.equal(id, CABINET_JETON);
  });

  it("reprend l'identifiant conservé avec la session quand le jeton n'est plus en mémoire", async () => {
    const id = await resoudreCabinetId(
      sources({ conserve: () => CABINET_SESSION, idsLocaux: () => Promise.resolve([CABINET_LOCAL]) }),
    );
    assert.equal(id, CABINET_SESSION);
  });

  it("se rabat sur la seule ligne locale sans jeton ni identifiant conservé", async () => {
    const id = await resoudreCabinetId(sources({ idsLocaux: () => Promise.resolve([CABINET_LOCAL]) }));
    assert.equal(id, CABINET_LOCAL);
  });

  it("ne lit pas la base quand le jeton suffit", async () => {
    let lectures = 0;
    await resoudreCabinetId(
      sources({
        jeton: () => jeton({ cabinet_id: CABINET_JETON }),
        idsLocaux: () => {
          lectures += 1;
          return Promise.resolve([]);
        },
      }),
    );
    assert.equal(lectures, 0);
  });

  it("rend null tant que le cabinet n'est pas connu", async () => {
    assert.equal(await resoudreCabinetId(sources()), null);
  });

  it("rend null, sans lever, quand la lecture locale échoue", async () => {
    const id = await resoudreCabinetId(
      sources({ idsLocaux: () => Promise.reject(new Error("base pas prête")) }),
    );
    assert.equal(id, null);
  });

  it("n'a aucune valeur de repli codée : un jeton sans claim et une base vide donnent null", async () => {
    const id = await resoudreCabinetId(sources({ jeton: () => jeton({ sub: "x" }) }));
    assert.equal(id, null);
  });
});
