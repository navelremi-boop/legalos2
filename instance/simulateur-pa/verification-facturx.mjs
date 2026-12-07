/**
 * Contrôle d'un dépôt de facture par le simulateur de plateforme agréée (SUPER PDP simulée).
 *
 * Le dépôt porte un PDF/A-3 Factur-X et les valeurs de la facture telles qu'elles sont en base. Le simulateur
 * refuse tout PDF qui n'est pas un PDF/A-3 portant le CII de CETTE facture : pièce jointe `factur-x.xml` présente,
 * puis numéro, type, date d'émission, montants, vendeur et acheteur du CII égaux aux valeurs déclarées.
 *
 * Hypothèses du simulateur (consignées dans JOURNAL.md) : l'API publique de SUPER PDP n'est pas reproduite à
 * l'identique ; le dépôt est un JSON avec le PDF en base64 et les valeurs de la facture à rapprocher du CII. Les
 * motifs de refus ne citent jamais un nom, un SIREN ni un numéro de TVA.
 */
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

const NOM_PIECE_JOINTE = "factur-x.xml";

/** Montant décimal du CII ("120.00") en centimes entiers ; null s'il est illisible. */
export function enCentimes(texte) {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(texte ?? "").trim());
  if (!m) return null;
  const centimes = Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0") || "0");
  return m[1] ? -centimes : centimes;
}

function dechapper(texte) {
  return texte
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** Objets d'un PDF « à plat » (sans flux d'objets), avec leur dictionnaire et leurs octets de flux. */
function lireObjets(buf) {
  const s = buf.toString("latin1");
  const objets = new Map();
  const entete = /(?:^|[\r\n])(\d+) (\d+) obj\b/g;
  let m;
  while ((m = entete.exec(s))) {
    const debut = m.index + m[0].length;
    let fin = s.indexOf("endobj", debut);
    if (fin < 0) break;
    const corps = s.slice(debut, fin);
    const flux = /stream\r?\n/.exec(corps);
    let dict = corps;
    let octets = null;
    if (flux) {
      dict = corps.slice(0, flux.index);
      const debutFlux = debut + flux.index + flux[0].length;
      const longueur = /\/Length\s+(\d+)\s+(?!\d+\s+R)/.exec(dict);
      let finFlux;
      if (longueur) {
        finFlux = debutFlux + Number(longueur[1]);
        if (!/^\s*endstream/.test(s.slice(finFlux, finFlux + 12))) {
          throw new Error("longueur d'un flux incohérente");
        }
        fin = s.indexOf("endobj", finFlux);
      } else {
        finFlux = s.indexOf("endstream", debutFlux);
      }
      if (finFlux < 0 || fin < 0) throw new Error("flux non terminé");
      octets = buf.subarray(debutFlux, finFlux);
    }
    objets.set(Number(m[1]), { dict, octets });
    entete.lastIndex = fin;
  }
  return objets;
}

function contenuFlux(objet) {
  if (!objet.octets) return null;
  if (/\/FlateDecode/.test(objet.dict)) return inflateSync(objet.octets);
  return objet.octets;
}

/**
 * XML de la pièce jointe `factur-x.xml` d'un PDF. Lève une Error au message clair si le PDF n'est pas un PDF/A-3
 * portant cette pièce jointe.
 */
export function extraireCii(pdf) {
  if (!Buffer.isBuffer(pdf) || pdf.length < 200 || pdf.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new Error("le fichier déposé n'est pas un PDF");
  }
  if (!pdf.subarray(Math.max(0, pdf.length - 1024)).toString("latin1").includes("%%EOF")) {
    throw new Error("le PDF est tronqué (fin de fichier absente)");
  }
  let objets;
  try {
    objets = lireObjets(pdf);
  } catch (err) {
    throw new Error(`le PDF est illisible (${err.message})`);
  }
  const metadonnees = [...objets.values()].find((o) => /\/Type\s*\/Metadata/.test(o.dict));
  let xmp = "";
  try {
    xmp = metadonnees ? (contenuFlux(metadonnees)?.toString("utf8") ?? "") : "";
  } catch {
    xmp = "";
  }
  if (!/pdfaid:part(?:>|="?)\s*3\b/.test(xmp)) {
    throw new Error("le PDF ne déclare pas le profil PDF/A-3 (métadonnées XMP)");
  }
  const catalogue = [...objets.values()].find((o) => /\/Type\s*\/Catalog\b/.test(o.dict));
  const specification = [...objets.entries()].find(
    ([, o]) =>
      /\/Type\s*\/Filespec/.test(o.dict) &&
      new RegExp(`/F\\s*\\(${NOM_PIECE_JOINTE.replace(".", "\\.")}\\)`).test(o.dict),
  );
  if (!specification || !catalogue) {
    throw new Error(`la pièce jointe ${NOM_PIECE_JOINTE} est absente du PDF`);
  }
  const [numeroSpec, spec] = specification;
  if (!new RegExp(`\\b${numeroSpec}\\s+0\\s+R\\b`).test(catalogue.dict)) {
    throw new Error(`la pièce jointe ${NOM_PIECE_JOINTE} n'est pas rattachée au document`);
  }
  const cible = /\/EF\s*<<\s*\/F\s+(\d+)\s+0\s+R/.exec(spec.dict);
  const flux = cible ? objets.get(Number(cible[1])) : undefined;
  if (!flux?.octets) {
    throw new Error(`le contenu de ${NOM_PIECE_JOINTE} est absent du PDF`);
  }
  let xml;
  try {
    xml = contenuFlux(flux);
  } catch {
    throw new Error(`le contenu de ${NOM_PIECE_JOINTE} est corrompu`);
  }
  const taille = /\/Size\s+(\d+)/.exec(flux.dict);
  if (taille && Number(taille[1]) !== xml.length) {
    throw new Error(`le contenu de ${NOM_PIECE_JOINTE} ne correspond pas à sa taille déclarée`);
  }
  return xml.toString("utf8");
}

function bloc(xml, nom) {
  const m = new RegExp(`<${nom}>([\\s\\S]*?)</${nom}>`).exec(xml);
  return m ? m[1] : null;
}

function valeur(texte, balise) {
  const m = new RegExp(`<${balise}(?:\\s[^>]*)?>([^<]*)</${balise}>`).exec(texte ?? "");
  return m ? dechapper(m[1].trim()) : null;
}

function partie(xml, nom) {
  const corps = bloc(xml, nom);
  if (corps === null) return null;
  const organisation = bloc(corps, "ram:SpecifiedLegalOrganization");
  const tva = bloc(corps, "ram:SpecifiedTaxRegistration");
  return {
    nom: valeur(corps, "ram:Name"),
    siren: valeur(organisation, "ram:ID"),
    numero_tva: valeur(tva, "ram:ID"),
  };
}

/** Valeurs du CII que le simulateur rapproche de la facture. */
export function lireCii(xml) {
  if (!/<rsm:CrossIndustryInvoice[\s>]/.test(xml) || !xml.includes("urn:cen.eu:en16931:2017")) {
    throw new Error("la pièce jointe n'est pas un CII au profil EN 16931");
  }
  const document = bloc(xml, "rsm:ExchangedDocument");
  const sommes = bloc(xml, "ram:SpecifiedTradeSettlementHeaderMonetarySummation");
  if (document === null || sommes === null) throw new Error("le CII est incomplet");
  return {
    numero: valeur(document, "ram:ID"),
    type: valeur(document, "ram:TypeCode"),
    date: /<udt:DateTimeString format="102">(\d{8})</.exec(bloc(document, "ram:IssueDateTime") ?? "")?.[1] ?? null,
    ht: enCentimes(valeur(sommes, "ram:LineTotalAmount")),
    tva: enCentimes(valeur(sommes, "ram:TaxTotalAmount")),
    ttc: enCentimes(valeur(sommes, "ram:GrandTotalAmount")),
    vendeur: partie(xml, "ram:SellerTradeParty"),
    acheteur: partie(xml, "ram:BuyerTradeParty"),
  };
}

function compareParties(libelle, cii, declare, motifs) {
  if (!cii) {
    motifs.push(`partie ${libelle} absente du CII`);
    return;
  }
  for (const [champ, nom] of [
    ["nom", "nom"],
    ["siren", "SIREN"],
    ["numero_tva", "numéro de TVA"],
  ]) {
    if ((cii[champ] ?? null) !== (declare?.[champ] ?? null)) {
      motifs.push(`${nom} ${libelle} du CII différent de celui de la facture`);
    }
  }
}

/**
 * Motifs de refus d'un dépôt (liste vide si le dépôt est acceptable).
 * `depot` : le JSON reçu (reference, numero, type_document, date_emission, montants, vendeur, acheteur,
 * pdf_sha256, pdf_facturx_base64).
 */
export function motifsDeRefus(depot) {
  if (typeof depot?.pdf_facturx_base64 !== "string" || depot.pdf_facturx_base64.length === 0) {
    return ["le PDF Factur-X de la facture est absent du dépôt"];
  }
  const pdf = Buffer.from(depot.pdf_facturx_base64, "base64");
  if (createHash("sha256").update(pdf).digest("hex") !== depot.pdf_sha256) {
    return ["le PDF reçu a été altéré (empreinte SHA-256 différente de celle déclarée)"];
  }
  let cii;
  try {
    cii = lireCii(extraireCii(pdf));
  } catch (err) {
    return [`PDF/A-3 Factur-X non conforme : ${err.message}`];
  }
  const motifs = [];
  if (cii.numero !== String(depot.numero ?? "")) {
    motifs.push(`numéro du CII (${cii.numero}) différent de celui de la facture (${depot.numero})`);
  }
  const typeAttendu =
    depot.type_document === "avoir" ? "381" : depot.type_document === "acompte" ? "386" : "380";
  if (cii.type !== typeAttendu) {
    motifs.push(`type de document du CII (${cii.type}) différent de celui de la facture (${typeAttendu})`);
  }
  if (cii.date !== String(depot.date_emission ?? "").replaceAll("-", "")) {
    motifs.push("date d'émission du CII différente de celle de la facture");
  }
  for (const [champ, nom, attendu] of [
    ["ht", "total HT", depot.montant_ht_centimes],
    ["tva", "montant de TVA", depot.montant_tva_centimes],
    ["ttc", "total TTC", depot.montant_ttc_centimes],
  ]) {
    if (cii[champ] !== attendu) {
      motifs.push(`${nom} du CII (${cii[champ]} centimes) différent de celui de la facture (${attendu} centimes)`);
    }
  }
  compareParties("du vendeur", cii.vendeur, depot.vendeur, motifs);
  compareParties("de l'acheteur", cii.acheteur, depot.acheteur, motifs);
  return motifs;
}
