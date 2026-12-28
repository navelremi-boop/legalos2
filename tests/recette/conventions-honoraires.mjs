#!/usr/bin/env node
/**
 * Conventions d'honoraires — sync instance, deux postes, production par la fusion, alerte Diligences.
 * Usage : node tests/recette/conventions-honoraires.mjs
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sleep, sqlServeur } from "./lib/poste-session.mjs";

const session = creerSession("conventions-honoraires");
const { fail, ok, assurerInstance, evaluate, setField } = session;

await assurerInstance();
session.resetPostes(["cho", "chb"]);
const creds = {
  email: demoEmail,
  password: demoPassword,
  secret: totpSecretB32,
  mode: "dev",
};
const { child, page } = await session.ouvrirPoste("cho", "9299", {
  ...creds,
  nomAppareil: `Conventions A ${session.marque}`,
});
const send = page.send;
let childB = null;
let pageB = null;

async function attendreSur(sendCible, nom, expression, delaiMs = 25_000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (await evaluate(sendCible, expression)) return;
    await sleep(250);
  }
  fail(`${nom} : condition non atteinte`);
}

async function attendre(nom, expression, delaiMs = 25_000) {
  await attendreSur(send, nom, expression, delaiMs);
}

async function referencePrete(dossierId) {
  await attendre(
    "référence",
    `(async () => {
      const rows = await window.__legalosRecette.lireSqlite("SELECT reference FROM dossiers WHERE id = ?", [${JSON.stringify(dossierId)}]);
      return Boolean(rows?.[0]?.reference);
    })()`,
    60_000,
  );
}

try {
  const id = await session.creerDossier(send, {
    nom: `Convention ${session.marque}`,
    juridiction: "TJ Paris",
    rg: `CV${session.marque}`,
    partie: `Client ${session.marque}`,
    typeDossier: "contentieux",
    etape: "ouverture",
  });
  await session.ouvrirDossier(send, id);
  await referencePrete(id);
  await attendre("alerte", `Boolean(document.querySelector("[data-testid=alerte-convention]"))`);

  const jeton = await demoAccessToken(session.api, `Conventions API ${session.marque}`);
  const typeId = await evaluate(
    send,
    `(async () => (await window.__legalosRecette.lireSqlite(
      "SELECT id FROM types_diligence WHERE code = 'temps_passe' AND actif = 1 LIMIT 1",
    ))?.[0]?.id)()`,
  );
  if (!typeId) fail("type temps_passe absent");
  const idDil = randomUUID();
  const cree = await session.apiJson(jeton, "POST", "/diligences", {
    id: idDil,
    dossier_id: id,
    date_diligence: "2026-12-01",
    type_id: typeId,
    quantite_milli: 60_000,
    prix_unitaire_centimes: 6_000,
    description: `Diligence convention ${session.marque}`,
    idempotence_cle: `conv-dil-${idDil}`,
  });
  if (cree.status !== 200) fail(`création diligence ${cree.status} ${String(cree.texte).slice(0, 200)}`);
  await attendre(
    "diligence locale",
    `(async () => Number((await window.__legalosRecette.lireSqlite(
      "SELECT COUNT(*) AS n FROM diligences WHERE id = ?",
      [${JSON.stringify(idDil)}],
    ))?.[0]?.n) === 1)()`,
    120_000,
  );

  await attendre(
    "intercalaire diligences",
    `Boolean(document.querySelector("button[data-testid=intercalaire-diligences]"))`,
  );
  await evaluate(send, `document.querySelector("button[data-testid=intercalaire-diligences]")?.click()`);
  await attendre(
    "panneau diligences",
    `Boolean(document.querySelector("div[data-testid=intercalaire-diligences]"))`,
  );
  await attendre(
    "ligne diligence",
    `Boolean(document.querySelector("[data-testid=diligences-ligne]"))`,
    60_000,
  );
  await evaluate(send, `document.querySelector("[data-testid=diligences-preparer-facture]")?.click()`);
  await attendre(
    "alerte préparateur",
    `Boolean(document.querySelector("[data-testid=alerte-convention-preparer]"))`,
  );
  ok("alerte de convention manquante dans Préparer une facture");
  await evaluate(send, `document.querySelector("[data-testid=diligences-panneau-annuler]")?.click()`);

  await setField(send, "convention-mode", "forfait");
  await evaluate(send, `document.querySelector("[data-testid=convention-produire]")?.click()`);
  await attendre(
    "brouillon",
    `document.querySelector("[data-testid=convention-ligne]")?.getAttribute("data-statut") === "brouillon" && document.querySelector("[data-testid=convention-ligne]")?.getAttribute("data-mode") === "forfait"`,
    40_000,
  );
  ok("convention produite, brouillon, mode forfait");

  const ouvertB = await session.ouvrirPoste("chb", "9298", {
    ...creds,
    nomAppareil: `Conventions B ${session.marque}`,
    mode: "copie",
  });
  childB = ouvertB.child;
  pageB = ouvertB.page;
  const sendB = pageB.send;
  await attendreSur(
    sendB,
    "sync second poste",
    `(async () => {
      const rows = await window.__legalosRecette.lireSqlite(
        "SELECT statut, mode FROM conventions_honoraires WHERE dossier_id = ?",
        [${JSON.stringify(id)}],
      );
      return rows?.[0]?.statut === "brouillon" && rows?.[0]?.mode === "forfait";
    })()`,
    120_000,
  );
  await session.ouvrirDossier(sendB, id);
  await attendreSur(sendB, "alerte second poste", `Boolean(document.querySelector("[data-testid=alerte-convention]"))`);
  ok("deuxième poste : convention et alerte synchronisées");

  await evaluate(send, `document.querySelector("[data-testid=convention-envoyer]")?.click()`);
  await attendre(
    "envoyée",
    `document.querySelector("[data-testid=convention-ligne]")?.getAttribute("data-statut") === "envoyee"`,
  );
  const dossierTemp = mkdtempSync(join(tmpdir(), "convention-signee-"));
  const chemin = join(dossierTemp, "exemplaire-signe.pdf");
  writeFileSync(chemin, "exemplaire fictif");
  const doc = await send("DOM.getDocument", { depth: 0 });
  const noeud = await send("DOM.querySelector", {
    nodeId: doc.result.root.nodeId,
    selector: "[data-testid=convention-signe]",
  });
  if (!noeud.result.nodeId) fail("dépôt de l'exemplaire signé absent");
  await send("DOM.setFileInputFiles", { files: [chemin], nodeId: noeud.result.nodeId });
  await attendre(
    "signée",
    `document.querySelector("[data-testid=convention-ligne]")?.getAttribute("data-statut") === "signee" && !document.querySelector("[data-testid=alerte-convention]")`,
    20_000,
  );
  const ligne = await evaluate(
    send,
    `(async () => (await window.__legalosRecette.lireSqlite(
      "SELECT statut, mode, document_id, signe_nom, cabinet_id, revision FROM conventions_honoraires WHERE dossier_id = ?",
      [${JSON.stringify(id)}],
    ))?.[0])()`,
  );
  if (
    ligne?.statut !== "signee" ||
    ligne?.mode !== "forfait" ||
    !ligne?.document_id ||
    !ligne?.cabinet_id ||
    !String(ligne?.signe_nom).includes("exemplaire-signe")
  ) {
    fail(`ligne locale inattendue (${JSON.stringify(ligne)})`);
  }
  // Le poste affiche sa propre écriture avant la réponse de l'instance : la preuve est là-bas.
  const signeeServeur = `SELECT statut || '|' || COALESCE(signe_nom, '') FROM conventions_honoraires WHERE dossier_id = '${id}' AND mode = 'forfait'`;
  const debutSignee = Date.now();
  while ((await sqlServeur(signeeServeur)) !== "signee|exemplaire-signe.pdf") {
    if (Date.now() - debutSignee > 30_000) fail(`signature absente de l'instance (${await sqlServeur(signeeServeur)})`);
    await sleep(500);
  }
  ok("exemplaire signé déposé et enregistré à l'instance, alerte levée par la signature");

  for (const mode of ["temps", "resultat"]) {
    await setField(send, "convention-mode", mode);
    await evaluate(send, `document.querySelector("[data-testid=convention-produire]")?.click()`);
    await attendre(
      mode,
      `[...document.querySelectorAll("[data-testid=convention-ligne]")].some((ligne) => ligne.getAttribute("data-mode") === ${JSON.stringify(mode)})`,
      40_000,
    );
  }
  ok("modes temps passé et résultat enregistrés");

  await evaluate(send, `document.querySelector("[data-testid=menu-compte]")?.click()`);
  await attendre("menu temps", `Boolean(document.querySelector("[data-testid=menu-compte-temps]"))`, 5_000);
  await evaluate(send, `document.querySelector("[data-testid=menu-compte-temps]")?.click()`);
  await attendre("temps", `Boolean(document.getElementById("temps-dossier"))`);
  await attendre(
    "dossier dans le temps",
    `Boolean(document.querySelector(${JSON.stringify(`#temps-dossier option[value="${id}"]`)}))`,
    20_000,
  );
  await setField(send, "temps-dossier", id);
  await attendre(
    "mode repris",
    `document.querySelector("[data-testid=convention-mode-facture]")?.textContent?.includes("forfait")`,
  );
  ok("la facturation reprend le forfait");

  const idLevee = await session.creerDossier(send, {
    nom: `Levee ${session.marque}`,
    juridiction: "TJ Lyon",
    rg: `LV${session.marque}`,
    partie: `Client levee ${session.marque}`,
    typeDossier: "conseil",
    etape: "ouverture",
    precedent: id,
  });
  await session.ouvrirDossier(send, idLevee);
  await attendre("alerte levée", `Boolean(document.querySelector("[data-testid=alerte-convention]"))`);
  await setField(send, "convention-motif", "dossier_interne");
  await evaluate(send, `document.querySelector("[data-testid=convention-lever]")?.click()`);
  await attendre("alerte partie", `!document.querySelector("[data-testid=alerte-convention]")`);
  const motif = await evaluate(
    send,
    `(async () => (await window.__legalosRecette.lireSqlite(
      "SELECT motif_levee FROM conventions_honoraires WHERE dossier_id = ?",
      [${JSON.stringify(idLevee)}],
    ))?.[0]?.motif_levee)()`,
  );
  if (motif !== "dossier_interne") fail(`motif non consigné (${motif})`);
  ok("levée consignée pour un dossier interne");

  const idNu = await session.creerDossier(send, {
    nom: `Sans convention ${session.marque}`,
    juridiction: "TJ Lille",
    rg: `SC${session.marque}`,
    partie: `Client nu ${session.marque}`,
    typeDossier: "autre",
    etape: "ouverture",
    precedent: idLevee,
  });
  await evaluate(send, `document.querySelector("[data-testid=menu-compte]")?.click()`);
  await attendre("menu temps 2", `Boolean(document.querySelector("[data-testid=menu-compte-temps]"))`, 5_000);
  await evaluate(send, `document.querySelector("[data-testid=menu-compte-temps]")?.click()`);
  await attendre(
    "dossier nu",
    `Boolean(document.querySelector(${JSON.stringify(`#temps-dossier option[value="${idNu}"]`)}))`,
    20_000,
  );
  await setField(send, "temps-dossier", idNu);
  await attendre("alerte facture", `Boolean(document.querySelector("[data-testid=alerte-convention-facture]"))`);
  ok("alerte à la création d'une facture");
  console.log("conventions-honoraires: OK");
} finally {
  try {
    page.ws.close();
  } catch {
    /* déjà fermé */
  }
  try {
    pageB?.ws.close();
  } catch {
    /* déjà fermé */
  }
  await session.stopApp(child);
  if (childB) await session.stopApp(childB);
  session.fermer();
}
session.resetPostes(["cho", "chb"]);
