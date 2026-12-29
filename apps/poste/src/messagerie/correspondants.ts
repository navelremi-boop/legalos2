import { libelleRattache, nomIntervenant, type IntervenantAffiche } from "@/contacts/intervenants";
import { adresseValide, type Destinataire } from "@/messagerie/adressesRedaction";

/** À qui écrire depuis un dossier : le client et le confrère adverse. Proposés, jamais mis d'office en destinataires. */

export type PartieDossier = { role: string; nom: string; contactId: string | null };
export type IntervenantDossier = IntervenantAffiche & { contactId: string };
export type AdresseContact = { contactId: string; valeur: string; principale: boolean };

export type Correspondant = {
  cle: string;
  /** « SAS Vasseur, client » ; « Me Anne Perrin, avocat de SARL Dupuis ». */
  libelle: string;
  /** `null` : aucune adresse connue. */
  destinataire: Destinataire | null;
};

/** Adresse d'un contact à employer d'abord : la principale, à défaut la première. Les autres suivent. */
export function adressesDuContact(contactId: string, nom: string, adresses: readonly AdresseContact[]): Destinataire[] {
  return adresses
    .filter((ligne) => ligne.contactId === contactId && adresseValide(ligne.valeur))
    .sort((a, b) => Number(b.principale) - Number(a.principale))
    .map((ligne) => ({ adresse: ligne.valeur.trim(), nom }));
}

export function correspondantsDuDossier(
  parties: readonly PartieDossier[],
  intervenants: readonly IntervenantDossier[],
  adresses: readonly AdresseContact[],
): Correspondant[] {
  const clients = new Set([
    ...intervenants.filter((ligne) => ligne.codeQualite === "client").map((ligne) => ligne.contactId),
    ...parties.filter((ligne) => ligne.role === "client").flatMap((ligne) => (ligne.contactId === null ? [] : [ligne.contactId])),
  ]);
  const retenus = new Map<string, Correspondant>();
  const retenir = (contactId: string | null, nom: string, libelle: string) => {
    const cle = contactId ?? nom.trim().toLocaleLowerCase("fr");
    if (retenus.has(cle)) return;
    const destinataire = contactId === null ? null : (adressesDuContact(contactId, nom, adresses)[0] ?? null);
    retenus.set(cle, { cle, libelle, destinataire });
  };

  for (const ligne of intervenants) {
    if (ligne.codeQualite === "client") retenir(ligne.contactId, nomIntervenant(ligne), `${nomIntervenant(ligne)}, client`);
  }
  for (const ligne of parties) if (ligne.role === "client") retenir(ligne.contactId, ligne.nom, `${ligne.nom}, client`);

  for (const ligne of intervenants) {
    if (ligne.codeQualite !== "avocat" && !ligne.codeQualite.startsWith("avocat_")) continue;
    const represente = intervenants.find((autre) => autre.id === ligne.rattacheA);
    // L'avocat de notre client est de notre côté.
    if (represente !== undefined && clients.has(represente.contactId)) continue;
    const nom = [ligne.prenoms, ligne.nom].filter((part) => part !== null && part !== "").join(" ");
    retenir(
      ligne.contactId,
      nom,
      represente === undefined ? `${nomIntervenant(ligne)}, ${ligne.libelleQualite}` : libelleRattache(ligne, nomIntervenant(represente)),
    );
  }
  for (const ligne of parties) if (ligne.role === "confrere") retenir(ligne.contactId, ligne.nom, `${ligne.nom}, confrère`);
  return [...retenus.values()];
}
