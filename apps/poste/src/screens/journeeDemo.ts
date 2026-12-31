import { decalerJour } from "@/agenda/navigationAgenda";
import type { LigneAgenda } from "@/agenda/lireAgenda";
import { assemblerAgenda } from "@/screens/assemblerJournee";
import { htTempsCentimes } from "@/facturation/ecrireTemps";
import type { DonneesJournee, LigneJournee } from "@/screens/typesJournee";

/** Taux du jeu de la galerie (en centimes par heure) : il ne sert qu'aux captures, jamais à une saisie réelle. */
const TAUX_GALERIE_CENTIMES = 6_000;

const JOUR_PAGE_GALERIE = "2026-10-28";
const DOSSIERS_GALERIE: Record<string, NonNullable<LigneJournee["dossier"]>> = {
  ferrand: { nom: "Ferrand Métal", chemise: "kraft", reference: "2026-042" },
  martin: { nom: "Martin c/ Assurances Loire", chemise: "bleu-classeur", reference: "2026-031" },
  lilas: { nom: "SCI des Lilas", chemise: "vert-amande", reference: "2026-038" },
};

/** Paramètres d'un délai fictif en métropole. */
export const CALCUL_METROPOLE = {
  augmentation_mois: 0,
  type_delai_calcul: "libre",
  regime_distance_calcul: "oui",
  siege_calcul: "metropole",
  lieu_partie_calcul: "metropole",
} as const;

/** Élément d'agenda fictif, tel que la base locale le rendrait. */
export function elementFictif(
  element: Pick<LigneAgenda, "id" | "dossier_id" | "type_element" | "titre" | "debut"> & Partial<LigneAgenda>,
): LigneAgenda {
  return {
    rappel_le: null,
    note: null,
    origine_calcul: null,
    jours_calcul: null,
    mois_calcul: null,
    annees_calcul: null,
    augmentation_mois: null,
    type_delai_calcul: null,
    regime_distance_calcul: null,
    siege_calcul: null,
    departement_siege_calcul: null,
    lieu_partie_calcul: null,
    departement_partie_calcul: null,
    role_partie_calcul: null,
    date_expedition_calcul: null,
    date_remise_calcul: null,
    debut_manuel: 0,
    fait_le: null,
    cree_le: null,
    ...element,
  };
}

const DELAIS_GALERIE = assemblerAgenda(
  [
    elementFictif({
      id: "del-1",
      dossier_id: "ferrand",
      type_element: "echeance",
      titre: "Conclusions en réplique",
      debut: `${decalerJour(JOUR_PAGE_GALERIE, 5)}T09:00`,
      origine_calcul: "2026-10-02",
      mois_calcul: 1,
      ...CALCUL_METROPOLE,
    }),
    elementFictif({
      id: "del-2",
      dossier_id: "martin",
      type_element: "echeance",
      titre: "Appel incident",
      debut: `${decalerJour(JOUR_PAGE_GALERIE, 2)}T09:00`,
    }),
  ],
  (id) => DOSSIERS_GALERIE[id],
  JOUR_PAGE_GALERIE,
);

/** Jeu fictif pour DEV / galerie / captures B9 (§ 7.6). */
export const JOURNEE_DEMO: DonneesJournee = {
  jourPage: JOUR_PAGE_GALERIE,
  audiences: [
    {
      id: "aud-1",
      titre: "Audience de mise en état",
      meta: "Tribunal judiciaire de Nanterre",
      heure: "9 h 30",
      dossier: { nom: "Ferrand Métal", chemise: "kraft", reference: "2026-042" },
    },
    {
      id: "aud-2",
      titre: "Rendez-vous client",
      meta: "Cabinet",
      heure: "14 h 00",
      dossier: { nom: "SCI des Lilas", chemise: "vert-amande", reference: "2026-038" },
    },
    {
      id: "tache-1",
      titre: "Relire le projet d'assignation",
      meta: "À faire aujourd'hui",
      tache: true,
      dossier: { nom: "Ferrand Métal", chemise: "kraft", reference: "2026-042" },
    },
  ],
  delais: DELAIS_GALERIE.delais,
  autresDelais: DELAIS_GALERIE.autresDelais,
  mails: [
    {
      id: "mail-1",
      titre: "Pièces n° 12 et 13, de Me Vasseur",
      meta: "Suggéré : Ferrand Métal",
      extrait: "Les pièces 12 et 13 sont jointes.",
      dossier: { nom: "Ferrand Métal", chemise: "kraft", reference: "2026-042" },
      classer: { messageId: "mail-1", dossierId: "ferrand" },
    },
    {
      id: "mail-2",
      titre: "Mise en demeure de l'assureur",
      meta: "Suggéré : Martin c/ Assurances Loire",
      dossier: { nom: "Martin c/ Assurances Loire", chemise: "bleu-classeur", reference: "2026-031" },
      classer: { messageId: "mail-2", dossierId: "martin" },
    },
  ],
  temps: [
    {
      id: "tps-1",
      titre: "Préparation audience",
      meta: "Relevé sur vos mails",
      saisir: { minutes: 45 },
      dossier: { nom: "Ferrand Métal", chemise: "kraft", reference: "2026-042" },
    },
    {
      id: "tps-2",
      titre: "Entretien téléphonique",
      meta: "Relevé sur votre agenda",
      saisir: { minutes: 20 },
      dossier: { nom: "SCI des Lilas", chemise: "vert-amande", reference: "2026-038" },
    },
  ],
  nonFacture: { minutes: 90, htCentimes: htTempsCentimes(90, TAUX_GALERIE_CENTIMES) },
};
