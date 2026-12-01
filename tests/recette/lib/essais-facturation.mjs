/**
 * Valeurs d'essai de la facturation pour les recettes : clés de contrôle calculées, jamais copiées d'un document réel.
 * Utilisé par `s9-factures.mjs` et `s9-poste-tauri.mjs`.
 */

function luhnValide(chiffres) {
  let somme = 0;
  [...chiffres].reverse().forEach((c, i) => {
    let n = Number(c);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    somme += n;
  });
  return somme % 10 === 0;
}

/** SIREN d'essai : huit chiffres tirés du préfixe, neuvième chiffre = clé de Luhn. */
export function sirenDepuis(prefixe) {
  const base = String(prefixe).padStart(8, "0");
  for (let d = 0; d < 10; d += 1) if (luhnValide(`${base}${d}`)) return `${base}${d}`;
  throw new Error("aucun chiffre de contrôle");
}

/** N° de TVA français d'essai pour un SIREN : clé = (12 + 3 × (SIREN mod 97)) mod 97. */
export function tvaFr(siren) {
  const cle = (12 + 3 * (Number(siren) % 97)) % 97;
  return `FR${String(cle).padStart(2, "0")}${siren}`;
}

/** IBAN français d'essai pour un BBAN de 23 caractères : clé = 98 − (BBAN + « FR00 » converti) mod 97. */
export function ibanFr(bban) {
  const converti = `${bban}FR00`.replace(/[A-Z]/g, (l) => String(l.charCodeAt(0) - 55));
  let reste = 0;
  for (const c of converti) reste = (reste * 10 + Number(c)) % 97;
  return `FR${String(98 - reste).padStart(2, "0")}${bban}`;
}
