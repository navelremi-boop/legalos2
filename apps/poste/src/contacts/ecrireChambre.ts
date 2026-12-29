import { posterOuLever } from "@/messagerie/appelApi";

/** Crée une chambre (couche cabinet) via l'API. */
export async function creerChambreContact(
  instanceUrl: string,
  contactId: string,
  corps: { nom: string; email: string; telephone: string; note: string },
): Promise<void> {
  await posterOuLever(instanceUrl, `/contacts/${contactId}/chambres`, {
    id: crypto.randomUUID(),
    idempotence_cle: crypto.randomUUID(),
    nom: corps.nom,
    email: corps.email === "" ? null : corps.email,
    telephone: corps.telephone === "" ? null : corps.telephone,
    note: corps.note === "" ? null : corps.note,
  });
}
