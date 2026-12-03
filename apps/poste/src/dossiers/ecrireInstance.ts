import { assurerJetonAcces } from "@/lib/session/rafraichir";

export type FicheReferentielLue = {
  referentiel_id: string;
  nom: string;
  genre: string;
  organisme_type: string;
  adresse_normalisee?: string | null;
};

export type OrganismeRetenu = {
  id: string;
  nom: string;
  referentiel_id: string;
};

/** Recherche en ligne dans le référentiel DILA (via l'instance). */
export async function rechercherOrganismesReferentiel(
  instanceUrl: string,
  q: string,
): Promise<FicheReferentielLue[]> {
  const jeton = await assurerJetonAcces();
  if (jeton === null) throw new Error("La session a expiré. Reconnectez-vous.");
  const base = instanceUrl.replace(/\/$/, "");
  const reponse = await fetch(
    `${base}/api/referentiel/organismes?q=${encodeURIComponent(q.trim())}`,
    { headers: { authorization: `Bearer ${jeton}` } },
  );
  if (!reponse.ok) {
    const texte = await reponse.text();
    throw new Error(texte.slice(0, 200) || "Recherche refusée");
  }
  return (await reponse.json()) as FicheReferentielLue[];
}

/** Retient une fiche du référentiel dans l'annuaire du cabinet. */
export async function retenirOrganismeReferentiel(
  instanceUrl: string,
  referentielId: string,
): Promise<OrganismeRetenu> {
  const jeton = await assurerJetonAcces();
  if (jeton === null) throw new Error("La session a expiré. Reconnectez-vous.");
  const base = instanceUrl.replace(/\/$/, "");
  const reponse = await fetch(`${base}/api/referentiel/organismes/${referentielId}/retenir`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify({ id: crypto.randomUUID(), idempotence_cle: crypto.randomUUID() }),
  });
  if (!reponse.ok) {
    const texte = await reponse.text();
    throw new Error(texte.slice(0, 200) || "Retenue refusée");
  }
  const corps = (await reponse.json()) as OrganismeRetenu;
  return corps;
}

/** Crée une instance de dossier via l'API. */
export async function creerInstanceDossier(
  instanceUrl: string,
  dossierId: string,
  corps: {
    id: string;
    ordre: number;
    degre: string;
    juridictionContactId: string | null;
    chambre: string;
    numeroRg: string;
    dateSaisine?: string;
    acteSaisine?: string;
    dateDecision?: string;
    natureDecision?: string;
    sensDecision?: string;
  },
): Promise<void> {
  const jeton = await assurerJetonAcces();
  if (jeton === null) throw new Error("La session a expiré. Reconnectez-vous.");
  const base = instanceUrl.replace(/\/$/, "");
  const vide = (v: string | undefined) => (v === undefined || v.trim() === "" ? null : v.trim());
  const reponse = await fetch(`${base}/api/dossiers/${dossierId}/instances`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify({
      id: corps.id,
      idempotence_cle: crypto.randomUUID(),
      ordre: corps.ordre,
      degre: corps.degre,
      juridiction_contact_id: corps.juridictionContactId,
      chambre: corps.chambre === "" ? null : corps.chambre,
      numero_rg: corps.numeroRg === "" ? null : corps.numeroRg,
      date_saisine: vide(corps.dateSaisine),
      acte_saisine: vide(corps.acteSaisine),
      date_decision: vide(corps.dateDecision),
      nature_decision: vide(corps.natureDecision),
      sens_decision: vide(corps.sensDecision),
    }),
  });
  if (!reponse.ok) {
    const texte = await reponse.text();
    throw new Error(texte.slice(0, 200) || "Enregistrement refusé");
  }
}
