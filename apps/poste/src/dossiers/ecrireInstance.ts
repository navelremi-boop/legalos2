import { appeler, posterOuLever } from "@/messagerie/appelApi";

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
  const resultat = await appeler(instanceUrl, "GET", `/referentiel/organismes?q=${encodeURIComponent(q.trim())}`, {
    delaiMs: 20_000,
    lire: (json) => json as FicheReferentielLue[],
  });
  if (!resultat.ok) throw new Error(resultat.message);
  return resultat.valeur;
}

/** Retient une fiche du référentiel dans l'annuaire du cabinet. */
export function retenirOrganismeReferentiel(instanceUrl: string, referentielId: string): Promise<OrganismeRetenu> {
  return posterOuLever(instanceUrl, `/referentiel/organismes/${referentielId}/retenir`, {
    id: crypto.randomUUID(),
    idempotence_cle: crypto.randomUUID(),
  });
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
  const vide = (v: string | undefined) => (v === undefined || v.trim() === "" ? null : v.trim());
  await posterOuLever(instanceUrl, `/dossiers/${dossierId}/instances`, {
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
  });
}
