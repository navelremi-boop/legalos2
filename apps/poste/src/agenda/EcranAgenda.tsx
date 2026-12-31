import { useEffect, useMemo, useState } from "react";
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-react";
import type { CSSProperties } from "react";
import {
  aSurveiller,
  datesIllisibles,
  estEcheance,
  estFait,
  libelleAutres,
  libelleEcart,
  libelleListe,
} from "@/agenda/aSurveiller";
import { DatesIllisibles } from "@/agenda/DatesIllisibles";
import { lireInvitations } from "@/agenda/donneesInvitations";
import { ecrireElementAgenda } from "@/agenda/ecrireAgenda";
import { FicheElement } from "@/agenda/FicheElement";
import { FormulaireElement } from "@/agenda/FormulaireElement";
import { composantesAffichees } from "@/agenda/fuseauParis";
import {
  elementsInvitations,
  invitationsDuJour,
  presenterInvitationAgenda,
  type ElementInvitation,
} from "@/agenda/invitationsAgenda";
import { phraseConflit } from "@/agenda/libellesAgenda";
import type { LigneAgenda } from "@/agenda/lireAgenda";
import {
  categorieAgenda,
  CATEGORIES_AGENDA,
  dansLaGrille,
  GRILLE_DEBUT,
  GRILLE_FIN,
  HAUTEUR_HEURE,
  joursOccupes,
  placerSimultanes,
  positionGrille,
  sousTitrePeriode,
  type CategorieAgenda,
} from "@/agenda/dispositionAgenda";
import {
  decalerJour,
  debutMois,
  grilleMois,
  INITIALES_JOURS,
  joursSemaineAffiches,
  libelleMois,
  semaineDe,
} from "@/agenda/navigationAgenda";
import { instantsDeSaisie, saisieNouvelle } from "@/agenda/saisieElement";
import { useAgenda } from "@/agenda/useAgenda";
import { VueEcheances } from "@/agenda/VueEcheances";
import { Annonce } from "@/coque/Annonce";
import { BarreActions } from "@/coque/BarreActions";
import { Feuille } from "@/coque/Feuille";
import { LectureEnEchec } from "@/coque/LectureEnEchec";
import { PanneauLateral } from "@/coque/PanneauLateral";
import { FormulaireDelai } from "@/delais/FormulaireDelai";
import { MentionPerimee } from "@/delais/MentionPerimee";
import { lireDossiersChoix } from "@/dossiers/lireDossiersChoix";
import type { DossierChoix } from "@/dossiers/rechercheDossier";
import { isChemiseId } from "@/lib/chemise";
import { formatDateCourte, formatDateLongue, formatHeureMur, formatJourColonne } from "@/lib/format";
import { fr } from "@/lib/fr";
import { aujourdhuiParis, minutesMaintenantParis } from "@/lib/jourParis";
import type { InvitationLocale } from "@/messagerie/typesMails";
import { getPowerSyncDatabase } from "@/sync/database";

/** Heure courante sur la colonne du jour, remise à jour chaque minute. */
function TraitMaintenant() {
  const [minutes, setMinutes] = useState(() => minutesMaintenantParis());
  useEffect(() => {
    const minuterie = window.setInterval(() => {
      setMinutes(minutesMaintenantParis());
    }, 60_000);
    return () => {
      window.clearInterval(minuterie);
    };
  }, []);
  const position = positionGrille(minutes, 0);
  if (!position) return null;
  return <span className="agenda-maintenant" style={{ top: position.top }} aria-hidden="true" />;
}

function BlocInvitation({
  element,
  style,
  onOuvrirMail,
}: {
  element: ElementInvitation;
  style?: CSSProperties;
  onOuvrirMail: (messageId: string) => void;
}) {
  const presentation = presenterInvitationAgenda(element);
  return (
    <div
      className={
        style
          ? "agenda-bloc agenda-bloc--invitation absolute"
          : "agenda-sans-heure__element"
      }
      style={style}
      title={fr(
        [presentation.libelle, presentation.heure, presentation.etat, presentation.reponse, presentation.organisateur]
          .filter((morceau) => morceau !== null && morceau !== "")
          .join(", "),
      )}
      data-testid="agenda-invitation"
      data-invitation-id={element.id}
      data-uid={element.uid}
      data-effet={element.effet}
      data-reponse={element.reponse}
      data-jour={element.jour}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span
          className={`truncate ${element.annulee ? "text-graphite line-through" : ""}`}
          data-testid="agenda-invitation-titre"
        >
          {fr(presentation.libelle)}
        </span>
        {presentation.heure !== "" ? (
          <span data-testid="agenda-invitation-heure">{presentation.heure}</span>
        ) : null}
      </div>
      <div className="agenda-bloc__detail">
        {presentation.etat !== null ? (
          <span data-testid="agenda-invitation-etat">{fr(presentation.etat)}</span>
        ) : null}
        {presentation.reponse !== null ? (
          <span data-testid="agenda-invitation-reponse">{fr(presentation.reponse)}</span>
        ) : null}
        {presentation.fuseau !== null ? (
          <span data-testid="agenda-invitation-fuseau">{fr(presentation.fuseau)}</span>
        ) : null}
        {presentation.organisateur !== "" ? (
          <span data-testid="agenda-invitation-organisateur">{fr(presentation.organisateur)}</span>
        ) : null}
        {presentation.avertissement !== null ? (
          <span data-testid="agenda-invitation-avertissement">{fr(presentation.avertissement)}</span>
        ) : null}
        {element.messageId !== null ? (
          <button
            type="button"
            className="lien-action text-[length:var(--font-size-meta)]"
            data-testid="agenda-invitation-ouvrir"
            onClick={() => {
              if (element.messageId !== null) onOuvrirMail(element.messageId);
            }}
          >
            {fr("Ouvrir le mail")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

const LIBELLES_FILTRE: Record<CategorieAgenda, string> = {
  audience: "Audiences",
  rendez_vous: "Rendez-vous",
  tache: "Tâches",
  echeance: "Échéances",
};

const DUREE_AFFICHEE_MINUTES = 60;

/** Éléments et invitations de la même heure, côte à côte : aucun n'en cache un autre. */
function largeurColonne({ colonne, colonnes }: { colonne: number; colonnes: number }) {
  return { left: `${String((colonne * 100) / colonnes)}%`, width: `${String(100 / colonnes)}%` };
}

type Dossier = { nom: string; reference: string | null; chemise: string | null };
type Vue = "jour" | "semaine" | "echeances";

/** Ce que l'écran montre en s'ouvrant : un élément (`jour` à `null` : date illisible), ou la liste des échéances. */
export type OuvertureAgenda = { id: string; jour: string | null } | "echeances";

const VUES: { id: Vue; libelle: string }[] = [
  { id: "jour", libelle: "Jour" },
  { id: "semaine", libelle: "Semaine" },
  { id: "echeances", libelle: "Échéances" },
];
const PROCHAINES_AFFICHEES = 5;

type EcranAgendaProps = {
  ouverture?: OuvertureAgenda | null;
  onSaisirTemps: () => void;
  /** Ouvre l'écran Mails sur le message dont l'en-tête Message-ID est donné (lien « Ouvrir le mail » d'une invitation). */
  onOuvrirMail: (messageId: string) => void;
  onOuvrirDossier: (id: string, nom: string, chemise: string, reference?: string | null) => void;
  /** Galerie : pas de PowerSync. */
  lignesFixes?: LigneAgenda[];
  dossiersFixes?: ReadonlyMap<string, Dossier>;
  invitationsFixes?: InvitationLocale[];
};

export function EcranAgenda({
  ouverture = null,
  onSaisirTemps,
  onOuvrirMail,
  onOuvrirDossier,
  lignesFixes,
  dossiersFixes,
  invitationsFixes,
}: EcranAgendaProps) {
  const { lignes: lues, relire } = useAgenda({ fixes: lignesFixes });
  const lignes = useMemo(() => lues ?? [], [lues]);
  const [dossiersConnus, setDossiersConnus] = useState<ReadonlyMap<string, Dossier>>(() => new Map());
  const dossiers = dossiersFixes ?? dossiersConnus;
  const [invitationsSync, setInvitationsSync] = useState<InvitationLocale[]>([]);
  const [invitationsNonLues, setInvitationsNonLues] = useState(false);
  const invitations = invitationsFixes ?? invitationsSync;
  const elementsInvit = useMemo(() => elementsInvitations(invitations), [invitations]);
  const ouvert = ouverture === "echeances" ? null : ouverture;
  /** Jour de repère de la vue ; `null` : aujourd'hui, qui suit l'horloge. */
  const [ancre, setAncre] = useState<string | null>(ouvert?.jour ?? null);
  const [message, setMessage] = useState("");
  const [conflit, setConflit] = useState("");
  const [saisieOuverte, setSaisieOuverte] = useState(false);
  const [creation, setCreation] = useState(false);
  /** Change après chaque élément inscrit : le formulaire suivant est vide. */
  const [creations, setCreations] = useState(0);
  const [calcul, setCalcul] = useState(false);
  const [dossiersChoix, setDossiersChoix] = useState<DossierChoix[]>([]);
  useEffect(() => {
    if (!creation) return;
    let stop = false;
    void lireDossiersChoix()
      .then((choix) => {
        if (!stop) setDossiersChoix(choix);
      })
      .catch(() => {
        if (!stop) setDossiersChoix([]);
      });
    return () => {
      stop = true;
    };
  }, [creation]);
  const [vue, setVue] = useState<Vue>(ouverture === "echeances" ? "echeances" : "jour");
  const [filtres, setFiltres] = useState<Record<CategorieAgenda, boolean>>({
    audience: true,
    rendez_vous: true,
    tache: true,
    echeance: true,
  });
  const [moisAffiche, setMoisAffiche] = useState<string | null>(null);
  const [selection, setSelection] = useState<string | null>(ouvert?.id ?? null);

  useEffect(() => {
    if (invitationsFixes) return;
    const etat = { stop: false };
    const charger = () => {
      void getPowerSyncDatabase()
        .then((database) => lireInvitations(database))
        .then((lues) => {
          if (etat.stop) return;
          setInvitationsNonLues(false);
          setInvitationsSync((actuelles) => (JSON.stringify(actuelles) === JSON.stringify(lues) ? actuelles : lues));
        })
        .catch(() => {
          if (!etat.stop) setInvitationsNonLues(true);
        });
    };
    charger();
    const timer = window.setInterval(charger, 1_500);
    return () => {
      etat.stop = true;
      window.clearInterval(timer);
    };
  }, [invitationsFixes]);

  const fige = lignesFixes !== undefined;
  useEffect(() => {
    if (fige) return;
    const etat = { stop: false };
    const arrete = () => etat.stop;
    const charger = () => {
      void getPowerSyncDatabase()
        .then(async (database) => {
          const connus = await database.getAll<Dossier & { id: string }>("SELECT id, nom, reference, chemise FROM dossiers");
          if (arrete()) return;
          setDossiersConnus(new Map(connus.map(({ id, nom, reference, chemise }) => [id, { nom, reference, chemise }])));
          const journaux = await database.getAll<{ champ: string; valeur_appliquee: string | null; titre: string }>(
            `SELECT journal.champ, journal.valeur_appliquee, elements.titre
             FROM journal_modifications AS journal
             JOIN agenda_elements AS elements ON elements.id = journal.enregistrement_id
             WHERE journal.table_cible = 'agenda_elements' AND journal.conflit = 1
             ORDER BY journal.cree_le DESC, journal.id LIMIT 1`,
          );
          const dernier = journaux[0];
          if (arrete()) return;
          setConflit(
            dernier === undefined
              ? ""
              : phraseConflit(dernier.champ, dernier.valeur_appliquee ?? "", dernier.titre, aujourdhuiParis()),
          );
        })
        // Les noms déjà lus restent ; l'échec de lecture de l'agenda, lui, est dit par `useAgenda`.
        .catch(() => undefined);
    };
    charger();
    const timer = window.setInterval(charger, 1_500);
    return () => {
      etat.stop = true;
      window.clearInterval(timer);
    };
  }, [fige]);

  const aujourdhui = aujourdhuiParis();
  const jourRepere = ancre ?? aujourdhui;
  const jourDe = (ligne: LigneAgenda) => composantesAffichees(ligne.debut)?.jour;
  const lignesVisibles = lignes.filter((ligne) => filtres[categorieAgenda(ligne.type_element, ligne.origine_calcul)]);
  const illisibles = datesIllisibles(lignes);
  const surveilles = aSurveiller(lignes, aujourdhui);
  /** La liste suit les filtres et dit ce qu'ils cachent ; « Prochaines échéances » ne cache jamais rien. */
  const listees = surveilles.filter(({ ligne }) => lignesVisibles.includes(ligne));
  const urgents = new Set(surveilles.filter(({ urgent }) => urgent).map(({ ligne }) => ligne.id));
  const joursBarre =
    vue === "semaine"
      ? joursSemaineAffiches(
          semaineDe(jourRepere),
          joursOccupes(lignesVisibles, elementsInvit),
        )
      : [jourRepere];
  const debutBarre = joursBarre[0] ?? jourRepere;
  const finBarre = joursBarre[joursBarre.length - 1] ?? jourRepere;
  const titreBarre =
    debutBarre === finBarre
      ? `${formatDateLongue(debutBarre)} ${debutBarre.slice(0, 4)}`
      : `${formatDateLongue(debutBarre)} au ${formatDateLongue(finBarre)} ${finBarre.slice(0, 4)}`;
  const mois = moisAffiche ?? debutMois(jourRepere);
  const casesMois = grilleMois(mois);
  const comptesFiltres: Record<CategorieAgenda, number> = {
    audience: 0,
    rendez_vous: 0,
    tache: 0,
    echeance: 0,
  };
  const comptesPeriode = { ...comptesFiltres };
  for (const ligne of lignes) {
    const jour = jourDe(ligne);
    if (jour === undefined || !joursBarre.includes(jour)) continue;
    comptesPeriode[categorieAgenda(ligne.type_element, ligne.origine_calcul)] += 1;
  }
  // Chaque compteur dit ce que son filtre montre ou cache dans la vue affichée.
  if (vue === "echeances") {
    for (const { ligne } of surveilles) {
      comptesFiltres[categorieAgenda(ligne.type_element, ligne.origine_calcul)] += 1;
    }
  } else Object.assign(comptesFiltres, comptesPeriode);
  const quandPeriode =
    vue === "semaine"
      ? joursBarre.includes(aujourdhui)
        ? "cette semaine"
        : `la semaine du ${formatDateCourte(debutBarre)}`
      : jourRepere === aujourdhui
        ? "aujourd'hui"
        : `le ${formatDateLongue(jourRepere)}`;
  const sousTitre =
    lues === undefined ? "" : lues === null ? "Agenda non lu" : sousTitrePeriode(comptesPeriode, quandPeriode);
  const choisi =
    lignes.find((ligne) => {
      if (ligne.id !== selection) return false;
      const jour = jourDe(ligne);
      return saisieOuverte || vue === "echeances" || jour === undefined || joursBarre.includes(jour);
    }) ?? null;
  const ficheDossier = choisi ? dossiers.get(choisi.dossier_id) : undefined;
  const chemiseFiche = ficheDossier?.chemise;
  const prochaines = surveilles.slice(0, PROCHAINES_AFFICHEES);
  const nomDossier = (id: string) => dossiers.get(id)?.nom;

  function allerAuJour(jour: string) {
    setAncre(jour);
    setMoisAffiche(null);
  }

  function ouvrirElement(id: string, jour: string) {
    allerAuJour(jour);
    if (vue === "echeances") setVue("jour");
    setSelection(id);
  }

  return (
    <div
      className="fond-neutre relative flex h-full min-h-0 flex-col ecran ecran--large ecran--borne"
      data-testid="ecran-agenda"
      data-fond="neutre"
    >
      <header className="ecran-tete">
        <div>
          <h1 className="ecran-tete__titre">{fr("Agenda")}</h1>
          <p className="ecran-tete__sous-titre" data-testid="agenda-sous-titre">
            {fr(sousTitre)}
          </p>
        </div>
      </header>
      <DatesIllisibles lignes={illisibles} nomDossier={nomDossier} onOuvrir={setSelection} />
      <Feuille uneColonne className="min-h-[360px]">
      <div className="grid h-full min-h-0 grid-cols-[17.5rem_minmax(0,1fr)_17rem]">
      <aside className="agenda-volet min-h-0 overflow-y-auto border-r border-filet">
        <div className="mb-2 flex items-center justify-between gap-2">
          <p className="agenda-mois">{fr(libelleMois(mois))}</p>
          <span className="flex gap-1">
            <button
              type="button"
              className="bouton bouton--discret bouton--petit"
              aria-label={fr("Mois précédent")}
              data-testid="agenda-mini-precedent"
              onClick={() => {
                setMoisAffiche(decalerJour(debutMois(mois), -1).slice(0, 7) + "-01");
              }}
            >
              <IconChevronLeft size={16} aria-hidden />
            </button>
            <button
              type="button"
              className="bouton bouton--discret bouton--petit"
              aria-label={fr("Mois suivant")}
              data-testid="agenda-mini-suivant"
              onClick={() => {
                setMoisAffiche(decalerJour(`${mois.slice(0, 7)}-28`, 7).slice(0, 7) + "-01");
              }}
            >
              <IconChevronRight size={16} aria-hidden />
            </button>
          </span>
        </div>
        <div className="agenda-mini__initiales" data-testid="agenda-mini-initiales" aria-hidden="true">
          {INITIALES_JOURS.map((initiale, index) => (
            <span key={`${initiale}-${String(index)}`}>{fr(initiale)}</span>
          ))}
        </div>
        <div className="agenda-mini" data-testid="agenda-mini">
          {casesMois.map((cellule) => (
            <button
              key={cellule.jour}
              type="button"
              className="agenda-mini__jour"
              data-testid="agenda-mini-jour"
              data-jour={cellule.jour}
              data-dans-mois={cellule.dansMois ? "true" : "false"}
              data-aujourdhui={cellule.jour === aujourdhui ? "true" : "false"}
              aria-pressed={cellule.jour === jourRepere}
              onClick={() => {
                allerAuJour(cellule.jour);
                if (vue === "echeances") setVue("jour");
              }}
            >
              {cellule.jour.slice(8)}
            </button>
          ))}
        </div>
        <div className="filtres mt-5" role="group" aria-label={fr("Types d'éléments")}>
          {CATEGORIES_AGENDA.map((categorie) => {
            const compte = comptesFiltres[categorie];
            return (
              <button
                key={categorie}
                type="button"
                className="filtre"
                aria-pressed={filtres[categorie]}
                data-testid={`agenda-filtre-${categorie}`}
                onClick={() => {
                  setFiltres((actuel) => ({ ...actuel, [categorie]: !actuel[categorie] }));
                }}
              >
                {fr(LIBELLES_FILTRE[categorie])} <b className="filtre__compte">{compte}</b>
              </button>
            );
          })}
        </div>
        <h2 className="feuille-sous-titre mt-6 mb-2">{fr("Prochaines échéances")}</h2>
        <ul className="agenda-prochaines" data-testid="agenda-prochaines">
          {lues === null ? (
            <li>
              <LectureEnEchec texte="Échéances non lues" onReessayer={relire} />
            </li>
          ) : lues !== undefined && prochaines.length === 0 ? (
            <li className="text-[length:var(--font-size-dense)] text-graphite">{fr("Aucune échéance à venir.")}</li>
          ) : null}
          {prochaines.map(({ ligne, jour, jours, urgent }) => (
            <li key={ligne.id}>
              <button
                type="button"
                className="agenda-prochaines__ligne"
                data-testid="agenda-prochaine"
                data-id={ligne.id}
                data-urgent={urgent ? "true" : "false"}
                onClick={() => {
                  ouvrirElement(ligne.id, jour);
                }}
              >
                <span className="agenda-prochaines__date">{fr(formatDateCourte(jour))}</span>
                <span className="min-w-0">
                  {fr(ligne.titre)}
                  {jours < 0 ? <span className="texte-ecart block">{fr(libelleEcart(jours))}</span> : null}
                  <MentionPerimee ligne={ligne} />
                </span>
              </button>
            </li>
          ))}
        </ul>
        {surveilles.length > prochaines.length ? (
          <button
            type="button"
            className="lien-action mt-1"
            onClick={() => {
              setVue("echeances");
            }}
          >
            {fr(libelleAutres(surveilles.length - prochaines.length))}
          </button>
        ) : null}
      </aside>
      <div className="min-h-0 min-w-0 overflow-y-auto p-[22px] pb-24">
      <div className="agenda-nav">
      <div className="flex flex-nowrap items-center gap-1" hidden={vue === "echeances"}>
        <button
          type="button"
          className="bouton bouton--discret bouton--petit"
          data-testid="agenda-precedent"
          onClick={() => {
            setAncre(decalerJour(ancre ?? aujourdhuiParis(), vue === "jour" ? -1 : -7));
          }}
        >
          {fr(vue === "jour" ? "Jour précédent" : "Semaine précédente")}
        </button>
        <button
          type="button"
          className="bouton bouton--discret bouton--petit"
          data-testid="agenda-suivant"
          onClick={() => {
            setAncre(decalerJour(ancre ?? aujourdhuiParis(), vue === "jour" ? 1 : 7));
          }}
        >
          {fr(vue === "jour" ? "Jour suivant" : "Semaine suivante")}
        </button>
        <button
          type="button"
          className="bouton bouton--petit"
          data-testid="agenda-aujourdhui"
          onClick={() => {
            setAncre(null);
          }}
        >
          {fr("Aujourd'hui")}
        </button>
      </div>
      {vue === "echeances" ? (
        <h2 className="agenda-nav__titre" data-testid="agenda-echeances-titre">
          {fr(lues === undefined ? "Échéances" : lues === null ? "Échéances non lues" : libelleListe(listees, surveilles.length - listees.length))}
        </h2>
      ) : (
        <h2 className="agenda-nav__titre">{fr(titreBarre)}</h2>
      )}
      <div className="segment" role="group" aria-label={fr("Affichage")}>
        {VUES.map(({ id, libelle }) => (
          <button
            key={id}
            type="button"
            data-testid={`agenda-vue-${id}`}
            aria-pressed={vue === id}
            onClick={() => {
              setVue(id);
            }}
          >
            {fr(libelle)}
          </button>
        ))}
      </div>
      </div>
      {conflit !== "" ? (
        <p
          className="message-attention mb-4"
          data-testid="agenda-conflit"
          role="status"
        >
          {fr(conflit)}
        </p>
      ) : null}
      {lues === null ? <LectureEnEchec texte="Agenda non lu" onReessayer={relire} /> : null}
      {lues !== null && invitationsNonLues && vue !== "echeances" ? (
        <p className="message-attention mb-4" role="status" data-testid="agenda-invitations-non-lues">
          {fr("Invitations non lues : l'agenda peut être incomplet.")}
        </p>
      ) : null}
      {vue === "echeances" ? (
        <VueEcheances surveilles={listees} selection={selection} nomDossier={nomDossier} onChoisir={setSelection} />
      ) : lues === null ? null : (
      <div
        className="grid min-w-0"
        style={{
          gridTemplateColumns: `6.5rem repeat(${String(joursBarre.length)}, minmax(0, 1fr))`,
          gridTemplateRows: "auto auto auto",
        }}
        data-testid={vue === "jour" ? "agenda-vue-jour-contenu" : "agenda-vue-semaine-contenu"}
      >
        <p
          className="agenda-sans-heure-titre whitespace-nowrap"
          style={{ gridColumn: 1, gridRow: 2 }}
          data-testid="agenda-sans-heure-titre"
        >
          {fr("Sans heure")}
        </p>
        <div
          className="relative"
          style={{ gridColumn: 1, gridRow: 3, height: (GRILLE_FIN - GRILLE_DEBUT) * HAUTEUR_HEURE }}
        >
          {Array.from({ length: GRILLE_FIN - GRILLE_DEBUT + 1 }, (_, index) => GRILLE_DEBUT + index).map(
            (heureGrille) => (
              <span
                key={heureGrille}
                className="agenda-heure"
                style={{ top: (heureGrille - GRILLE_DEBUT) * HAUTEUR_HEURE }}
              >
                {fr(`${String(heureGrille)} h`)}
              </span>
            ),
          )}
        </div>
        {joursBarre.map((jour, indexJour) => {
          const colonne = indexJour + 2;
          const duJour = lignesVisibles.filter((ligne) => jourDe(ligne) === jour);
          const minutes = (ligne: LigneAgenda) => {
            const quand = composantesAffichees(ligne.debut);
            if (!quand || quand.heure === null || quand.minute === null) return null;
            return quand.heure * 60 + quand.minute;
          };
          /** Audiences et rendez-vous à leur heure ; tout le reste dans la bande du haut. */
          const dansGrille = (ligne: LigneAgenda) =>
            (ligne.type_element === "audience" || ligne.type_element === "rendez_vous") &&
            !estEcheance(ligne) &&
            dansLaGrille(minutes(ligne));
          const invitationsDuJourAffichees = invitationsDuJour(elementsInvit, jour);
          const places = placerSimultanes(
            [
              ...duJour.filter(dansGrille).map((ligne) => ({ id: ligne.id, debutMinute: minutes(ligne) ?? 0 })),
              ...invitationsDuJourAffichees
                .filter((element) => dansLaGrille(element.minutes))
                .map((element) => ({ id: element.id, debutMinute: element.minutes ?? 0 })),
            ].map((creneau) => ({ ...creneau, dureeMinute: DUREE_AFFICHEE_MINUTES })),
          );
          const placeDe = (id: string) => places.find((place) => place.id === id);
          return (
            <section key={jour} className="contents" style={{ display: "contents" }} data-testid="agenda-jour" data-jour={jour}>
              <h2
                className="agenda-jour__titre"
                style={{ gridColumn: colonne, gridRow: 1 }}
                data-aujourdhui={jour === aujourdhui ? "true" : "false"}
              >
                <span aria-hidden={vue === "semaine"} title={vue === "semaine" ? formatDateLongue(jour) : undefined}>
                  {vue === "semaine" ? formatJourColonne(jour) : formatDateLongue(jour)}
                </span>
                {vue === "semaine" ? <span className="sr-only">{formatDateLongue(jour)}</span> : null}
              </h2>
              <div className="agenda-sans-heure" data-testid="agenda-sans-heure" style={{ gridColumn: colonne, gridRow: 2 }}>
                {vue === "jour" && lues !== undefined && !invitationsNonLues && duJour.length === 0 && invitationsDuJourAffichees.length === 0 ? (
                  <p className="text-[length:var(--font-size-dense)] text-graphite">{fr("Rien ce jour-là.")}</p>
                ) : null}
                <ul className="flex flex-col gap-1">
                  {duJour
                    .filter((ligne) => !dansGrille(ligne))
                    .map((ligne) => {
                      const minute = minutes(ligne);
                      const horsGrille =
                        minute !== null && (ligne.type_element === "audience" || ligne.type_element === "rendez_vous") && !estEcheance(ligne);
                      return (
                        <li key={ligne.id}>
                          <button
                            type="button"
                            className="agenda-sans-heure__element agenda-sans-heure__bouton"
                            data-testid="agenda-element"
                            data-id={ligne.id}
                            data-chemise={dossiers.get(ligne.dossier_id)?.chemise ?? undefined}
                            data-urgent={urgents.has(ligne.id) ? "true" : "false"}
                            data-faite={estFait(ligne) ? "true" : "false"}
                            data-selected={selection === ligne.id ? "true" : "false"}
                            onClick={() => {
                              setSelection(ligne.id);
                            }}
                          >
                            <span className="agenda-sans-heure__titre">{fr(ligne.titre)}</span>
                            {horsGrille ? <span>{formatHeureMur(Math.floor(minute / 60), minute % 60)}</span> : null}
                            {estFait(ligne) ? <span className="text-graphite">{fr("Faite")}</span> : null}
                          </button>
                        </li>
                      );
                    })}
                  {invitationsDuJourAffichees
                    .filter((element) => !dansLaGrille(element.minutes))
                    .map((element) => (
                      <BlocInvitation key={element.id} element={element} onOuvrirMail={onOuvrirMail} />
                    ))}
                </ul>
              </div>
              <div
                className="agenda-grille relative"
                data-aujourdhui={jour === aujourdhui ? "true" : "false"}
                data-testid="agenda-grille"
                style={{
                  gridColumn: colonne,
                  gridRow: 3,
                  height: (GRILLE_FIN - GRILLE_DEBUT) * HAUTEUR_HEURE,
                }}
              >
                {Array.from({ length: GRILLE_FIN - GRILLE_DEBUT }, (_, index) => (
                  <span
                    key={index}
                    data-testid="agenda-ligne-heure"
                    className="agenda-ligne-heure"
                    style={{ top: (index + 1) * HAUTEUR_HEURE }}
                  />
                ))}
                {jour === aujourdhui ? <TraitMaintenant /> : null}
                {invitationsDuJourAffichees
                  .filter((element) => dansLaGrille(element.minutes))
                  .map((element) => {
                    const debut = element.minutes;
                    const place = placeDe(element.id);
                    if (debut === null || !place) return null;
                    const pos = positionGrille(debut, DUREE_AFFICHEE_MINUTES);
                    if (!pos) return null;
                    return (
                      <BlocInvitation
                        key={element.id}
                        element={element}
                        onOuvrirMail={onOuvrirMail}
                        style={{ top: pos.top, height: pos.hauteur, ...largeurColonne(place) }}
                      />
                    );
                  })}
                {duJour
                  .filter(dansGrille)
                  .map((ligne) => {
                    const debut = minutes(ligne);
                    const place = placeDe(ligne.id);
                    if (debut === null || !place) return null;
                    const pos = positionGrille(debut, DUREE_AFFICHEE_MINUTES);
                    if (!pos) return null;
                    const quand = composantesAffichees(ligne.debut);
                    const heure =
                      quand !== null && quand.heure !== null && quand.minute !== null
                        ? formatHeureMur(quand.heure, quand.minute)
                        : "";
                    return (
                      <button
                        key={ligne.id}
                        type="button"
                        className="agenda-bloc absolute text-left"
                        data-testid="agenda-element"
                        data-id={ligne.id}
                        data-chemise={dossiers.get(ligne.dossier_id)?.chemise ?? undefined}
                        data-urgent={urgents.has(ligne.id) ? "true" : "false"}
                        data-faite={estFait(ligne) ? "true" : "false"}
                        title={fr(heure === "" ? ligne.titre : `${ligne.titre}, ${heure}`)}
                        style={{
                          top: pos.top,
                          height: pos.hauteur,
                          ...largeurColonne(place),
                        }}
                        data-colonne={place.colonne}
                        data-colonnes={place.colonnes}
                        data-selected={selection === ligne.id ? "true" : "false"}
                        onClick={() => {
                          setSelection(ligne.id);
                        }}
                      >
                        <span className="agenda-bloc__titre block truncate font-bold">{fr(ligne.titre)}</span>
                        {heure !== "" ? (
                          <span className="block truncate text-graphite" data-testid="agenda-element-heure">
                            {heure}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
              </div>
            </section>
          );
        })}
      </div>
      )}
      </div>
      <aside className="agenda-volet min-h-0 overflow-y-auto border-l border-filet" data-testid="agenda-apercu">
        {choisi ? (
          <FicheElement
            key={choisi.id}
            ligne={choisi}
            dossier={ficheDossier}
            aujourdhui={aujourdhui}
            onOuvrirDossier={
              ficheDossier && chemiseFiche && isChemiseId(chemiseFiche)
                ? () => {
                    onOuvrirDossier(choisi.dossier_id, ficheDossier.nom, chemiseFiche, ficheDossier.reference);
                  }
                : undefined
            }
            onSaisie={setSaisieOuverte}
            onJour={allerAuJour}
            onChange={(texte) => {
              relire();
              setMessage(texte);
            }}
          />
        ) : (
          <p className="etat-vide">{fr("Choisissez un élément de l'agenda pour en voir le détail.")}</p>
        )}
      </aside>
      </div>
      </Feuille>
      <PanneauLateral
        ouvert={creation}
        titre="Nouvel élément d'agenda"
        sousTitre="Audience, rendez-vous, tâche ou échéance, rattaché à un dossier."
        onFermer={() => {
          setCreation(false);
        }}
      >
        <FormulaireElement
          key={creations}
          prefixe="agenda"
          initiale={saisieNouvelle()}
          dossiers={dossiersChoix}
          libelleEnvoi="Ajouter à l'agenda"
          onEnregistrer={async ({ type, dossierId, ...saisie }) => {
            const { debut, rappelLe } = instantsDeSaisie(saisie);
            const id = await ecrireElementAgenda({
              dossierId,
              typeElement: type,
              titre: saisie.titre,
              debut,
              rappelLe,
              note: type === "echeance" ? saisie.note : undefined,
            });
            setCreation(false);
            setCreations((n) => n + 1);
            relire();
            ouvrirElement(id, saisie.jour);
            setMessage("Élément inscrit à l'agenda.");
          }}
        />
      </PanneauLateral>
      <PanneauLateral
        ouvert={calcul}
        titre="Calculer un délai"
        sousTitre="Point de départ, durée et report au premier jour ouvrable."
        onFermer={() => {
          setCalcul(false);
        }}
      >
        {calcul ? (
          <div data-testid="agenda-calcul-delai">
            <FormulaireDelai dossierId={choisi?.dossier_id} />
          </div>
        ) : null}
      </PanneauLateral>
      <Annonce texte={message} succes testId="agenda-message" />
      <BarreActions
        actions={[
          {
            id: "nouvel-element",
            label: "Nouvel élément",
            primaire: true,
            testId: "agenda-creer",
            onClick: () => {
              setMessage("");
              setCalcul(false);
              setCreation(true);
            },
          },
          {
            id: "calculer-delai",
            label: "Calculer un délai",
            testId: "agenda-calculer-delai",
            onClick: () => {
              setCreation(false);
              setCalcul(true);
            },
          },
          {
            id: "saisir-temps",
            label: "Saisir du temps",
            raccourci: "T",
            onClick: onSaisirTemps,
          },
        ]}
      />
    </div>
  );
}
