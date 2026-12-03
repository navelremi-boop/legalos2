import { assurerJetonAcces } from "@/lib/session/rafraichir";

/** Crée une chambre (couche cabinet) via l'API. */
export async function creerChambreContact(
  instanceUrl: string,
  contactId: string,
  corps: { nom: string; email: string; telephone: string; note: string },
): Promise<void> {
  const jeton = await assurerJetonAcces();
  if (jeton === null) throw new Error("La session a expiré. Reconnectez-vous.");
  const base = instanceUrl.replace(/\/$/, "");
  const reponse = await fetch(`${base}/api/contacts/${contactId}/chambres`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify({
      id: crypto.randomUUID(),
      idempotence_cle: crypto.randomUUID(),
      nom: corps.nom,
      email: corps.email === "" ? null : corps.email,
      telephone: corps.telephone === "" ? null : corps.telephone,
      note: corps.note === "" ? null : corps.note,
    }),
  });
  if (!reponse.ok) {
    const texte = await reponse.text();
    throw new Error(texte.slice(0, 200) || "Enregistrement refusé");
  }
}
