import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { IconCheck } from "@tabler/icons-react";
import { datesIllisibles, libelleAutres, libelleEcart } from "@/agenda/aSurveiller";
import { DatesIllisibles } from "@/agenda/DatesIllisibles";
import type { OuvertureAgenda } from "@/agenda/EcranAgenda";
import { marquerFait } from "@/agenda/ecrireAgenda";
import { useAgenda } from "@/agenda/useAgenda";
import { AnneauJours } from "@/coque/AnneauJours";
import { LectureEnEchec } from "@/coque/LectureEnEchec";
import { MentionPerimee } from "@/delais/MentionPerimee";
import { LignesFantomes } from "@/coque/LignesFantomes";
import { Feuille } from "@/coque/Feuille";
import { ChoixDossier } from "@/dossiers/ChoixDossier";
import { BarreActions } from "@/coque/BarreActions";
import { aujourdhuiParis, minutesMaintenantParis } from "@/lib/jourParis";
import { classerMessage } from "@/messagerie/apiMessagerie";
import { CONDITION_SQL_A_CLASSER, SUGGESTION_SQL } from "@/messagerie/classement";
import { propositionTemps } from "@/messagerie/tempsMail";
import { isChemiseId, type ChemiseId } from "@/lib/chemise";
import { fr } from "@/lib/fr";
import { lireRegistre } from "@/facturation/lireRegistre";
import { calculerNonFacture } from "@/facturation/nonFacture";
import type { DonneesJournee, LigneJournee } from "@/screens/typesJournee";
import { formatDateLongue, formatDuree, formatMontant } from "@/lib/format";
import { getPowerSyncDatabase } from "@/sync/database";
import {
  assemblerAgenda,
  libelleProchainRendezVous,
  ligneMail,
  ligneTemps,
  minutesDepuisLibelle,
} from "@/screens/assemblerJournee";

type JourneeProps = {
  onNouveauDossier: () => void;
  onNouveauMail: () => void;
  onOuvrirMails: () => void;
  onSaisirTemps: () => void;
  onOuvrirFacturation: () => void;
  /** `null` : aujourd'hui ; sinon la fiche d'un élément, ou la liste des échéances. */
  onOuvrirAgenda: (ouverture: OuvertureAgenda | null) => void;
  /** Jeu figé (galerie, tests). Sans cela, les quatre sections viennent de la base locale. */
  donneesFixes?: DonneesJournee;
  instanceUrl?: string;
};

/** Ce qui ne vient pas de l'agenda. `null` : la lecture a échoué. */
type Reste = {
  dossiers: { id: string; nom: string; chemise: string; reference: string | null }[] | null;
  mails: LigneJournee[] | null;
  temps: LigneJournee[] | null;
  nonFacture: DonneesJournee["nonFacture"] | null;
};

function Pastille({ chemise, reference }: { chemise: ChemiseId; reference?: string | null }) {
  if (reference) {
    return (
      <span className="mails-dos" data-testid="pastille-dossier" data-chemise={chemise}>
        <i aria-hidden />
        {fr(reference)}
      </span>
    );
  }
  return (
    <span
      className="ligne-journee__pastille"
      data-testid="pastille-dossier"
      data-chemise={chemise}
      aria-hidden
    />
  );
}

function Section({
  id,
  titre,
  lignes,
  vide,
  lien,
  taches,
  actions,
  onOuvrirElement,
  annonce,
  echec,
  autres,
}: {
  id: string;
  titre: string;
  lignes: LigneJournee[];
  vide: string;
  lien: { texte: string; onOuvrir: () => void };
  /** Tâches à cocher, sous les autres lignes. */
  taches?: { lignes: LigneJournee[]; onBasculer: (id: string, faite: boolean) => void };
  /** Boutons au bout d'une ligne. */
  actions?: (ligne: LigneJournee) => ReactNode;
  onOuvrirElement?: (id: string, jour: string) => void;
  annonce?: ReactNode;
  /** La lecture a échoué : dit à la place de « rien ». */
  echec?: { texte: string; onReessayer: () => void };
  /** Lignes qui ne sont pas affichées. */
  autres?: { nombre: number; onOuvrir: () => void };
}) {
  return (
    <section data-testid={`section-${id}`}>
      <h2 className="journee-section__titre">
        <span>{fr(titre)}</span>
        <button type="button" className="lien-action ml-auto" onClick={lien.onOuvrir}>
          {fr(lien.texte)}
        </button>
      </h2>
      {annonce}
      {echec ? (
        <LectureEnEchec texte={echec.texte} onReessayer={echec.onReessayer} />
      ) : lignes.length === 0 && !taches?.lignes.length ? (
        <p className="etat-vide">{fr(vide)}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {lignes.map((ligne) => (
            <li
              key={ligne.id}
              className={`ligne-journee${ligne.urgent ? " ligne-journee--urgent" : ""}`}
              data-testid="journee-ligne"
              data-id={ligne.id}
              data-urgent={ligne.urgent ? "true" : "false"}
            >
              {ligne.jours !== undefined ? (
                <AnneauJours jours={ligne.jours} urgent={ligne.urgent ?? false} testId="journee-anneau" />
              ) : null}
              {ligne.heure ? (
                <span className="shrink-0 whitespace-nowrap font-bold" data-testid="journee-heure">
                  {fr(ligne.heure)}
                </span>
              ) : null}
              {ligne.dossier ? <Pastille chemise={ligne.dossier.chemise} reference={ligne.dossier.reference} /> : null}
              <CorpsLigne ligne={ligne} onOuvrir={onOuvrirElement}>
                <div className="text-[length:var(--font-size-dense)] text-graphite">
                  {fr(ligne.meta)}
                  {ligne.calcule ? (
                    <span className="pastille-calcule" data-testid="journee-calcule">
                      {fr("Calculé")}
                    </span>
                  ) : null}
                </div>
                {ligne.extrait ? (
                  <p className="truncate text-[length:var(--font-size-dense)] text-graphite" data-testid="journee-extrait">
                    {fr(ligne.extrait)}
                  </p>
                ) : null}
                {ligne.calcul ? <MentionPerimee ligne={ligne.calcul} /> : null}
              </CorpsLigne>
              {ligne.jours !== undefined ? (
                <span className="shrink-0 whitespace-nowrap text-right font-bold" data-testid="journee-dans">
                  {fr(libelleEcart(ligne.jours))}
                </span>
              ) : null}
              {actions?.(ligne)}
            </li>
          ))}
          {taches?.lignes.length ? (
            <li className="feuille-sous-titre mt-4 mb-1 list-none">{fr("À faire aujourd'hui")}</li>
          ) : null}
          {taches?.lignes.map((ligne) => {
            const faite = ligne.faite ?? false;
            return (
              <li key={ligne.id} className="ligne-journee">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={faite}
                  aria-label={fr(`Marquer comme faite : ${ligne.titre}`)}
                  data-testid="journee-tache"
                  data-id={ligne.id}
                  className="case-tache"
                  onClick={() => {
                    taches.onBasculer(ligne.id, !faite);
                  }}
                >
                  {faite ? <IconCheck size={14} stroke={3} aria-hidden /> : null}
                </button>
                {ligne.dossier ? <Pastille chemise={ligne.dossier.chemise} reference={ligne.dossier.reference} /> : null}
                <CorpsLigne ligne={ligne} onOuvrir={onOuvrirElement}>
                  <div className="text-[length:var(--font-size-dense)] text-graphite">
                    {fr(faite ? "Faite" : ligne.meta)}
                  </div>
                </CorpsLigne>
              </li>
            );
          })}
        </ul>
      )}
      {autres?.nombre ? (
        <button type="button" className="lien-action mt-1 ml-[10px]" data-testid="journee-autres" onClick={autres.onOuvrir}>
          {fr(libelleAutres(autres.nombre))}
        </button>
      ) : null}
    </section>
  );
}

function ErreurSection({ texte }: { texte: string }) {
  if (texte === "") return null;
  return (
    <p className="message-erreur mb-2" role="alert">
      {fr(texte)}
    </p>
  );
}

/** Titre et détail d'une ligne ; celle d'un élément d'agenda ouvre sa fiche. */
function CorpsLigne({
  ligne,
  onOuvrir,
  children,
}: {
  ligne: LigneJournee;
  onOuvrir?: (id: string, jour: string) => void;
  children: ReactNode;
}) {
  const { id, jour } = ligne;
  if (jour === undefined || onOuvrir === undefined) {
    return (
      <div className="ligne-journee__corps">
        <div className="truncate font-bold">{fr(ligne.titre)}</div>
        {children}
      </div>
    );
  }
  return (
    <button
      type="button"
      className="ligne-journee__ouvrir"
      data-testid="journee-ouvrir"
      onClick={() => {
        onOuvrir(id, jour);
      }}
    >
      <div className="font-bold" data-testid="journee-titre">
        {fr(ligne.titre)}
      </div>
      {children}
    </button>
  );
}

/** Classer un mail dans le dossier suggéré, ou dans un autre. */
function ActionsClassement({
  ligneId,
  messageId,
  suggestion,
  dossiers,
  choixOuvert,
  onClasser,
  onAutre,
  onAnnuler,
}: {
  ligneId: string;
  messageId: string;
  suggestion: string;
  dossiers: readonly { id: string; nom: string }[];
  choixOuvert: boolean;
  onClasser: (messageId: string, dossierId: string) => void;
  onAutre: () => void;
  onAnnuler: () => void;
}) {
  return (
    <>
      <button
        type="button"
        className="bouton bouton--prim bouton--petit"
        data-testid="journee-classer"
        onClick={() => {
          onClasser(messageId, suggestion);
        }}
      >
        {fr("Classer")}
      </button>
      {choixOuvert ? (
        <form
          className="journee-classement"
          onSubmit={(event) => {
            event.preventDefault();
            const choisi = new FormData(event.currentTarget).get("dossier");
            if (typeof choisi === "string" && choisi !== "") onClasser(messageId, choisi);
            onAnnuler();
          }}
        >
          <ChoixClassement ligneId={ligneId} initial={suggestion} dossiers={dossiers} />
          <button type="submit" className="bouton bouton--petit">
            {fr("Classer")}
          </button>
          <button type="button" className="bouton bouton--discret bouton--petit" onClick={onAnnuler}>
            {fr("Annuler")}
          </button>
        </form>
      ) : (
        <button type="button" className="bouton bouton--petit" data-testid="journee-autre-dossier" onClick={onAutre}>
          {fr("Autre dossier")}
        </button>
      )}
    </>
  );
}

/** Dossier de classement choisi par recherche ; le select masqué garde le nom « dossier » du formulaire. */
function ChoixClassement({
  ligneId,
  initial,
  dossiers,
}: {
  ligneId: string;
  initial: string;
  dossiers: readonly { id: string; nom: string }[];
}) {
  const [cible, setCible] = useState(initial);
  return (
    <div className="w-64">
      <ChoixDossier
        id={`journee-choix-${ligneId}`}
        name="dossier"
        testId="journee-choix-dossier"
        dossiers={[...dossiers]}
        valeur={cible}
        onChange={setCible}
      />
    </div>
  );
}

/** La galerie donne ses lignes déjà assemblées : son agenda ne se lit pas. */
const AGENDA_FIGE: [] = [];

function pastilleDe(dossier: { nom: string; chemise: string; reference: string | null } | undefined): LigneJournee["dossier"] {
  if (!dossier || !isChemiseId(dossier.chemise)) return undefined;
  return { nom: dossier.nom, chemise: dossier.chemise, reference: dossier.reference };
}

/** Chaque lecture échoue seule : une table illisible ne vide pas les autres sections. */
async function lireReste(): Promise<Reste> {
  const lire = async <T,>(lecture: (database: Awaited<ReturnType<typeof getPowerSyncDatabase>>) => Promise<T>) => {
    try {
      return await lecture(await getPowerSyncDatabase());
    } catch {
      return null;
    }
  };
  const [dossiers, aClasser, classes, registre] = await Promise.all([
    lire((database) =>
      database.getAll<{ id: string; nom: string; chemise: string; reference: string | null }>(
        "SELECT id, nom, chemise, reference FROM dossiers",
      ),
    ),
    lire((database) =>
      database.getAll<{
        id: string;
        objet: string | null;
        expediteur: string | null;
        extrait_texte: string | null;
        suggestion_dossier_id: string | null;
      }>(
        `SELECT id, objet, expediteur, extrait_texte, ${SUGGESTION_SQL} FROM messages
         WHERE ${CONDITION_SQL_A_CLASSER} ORDER BY cree_le DESC, id LIMIT 8`,
      ),
    ),
    lire((database) =>
      database.getAll<{ id: string; dossier_id: string }>(
        `SELECT id, dossier_id FROM messages
         WHERE etat_classement = 'classe' AND dossier_id IS NOT NULL ORDER BY cree_le DESC, id LIMIT 5`,
      ),
    ),
    lire(lireRegistre),
  ]);
  const parId = new Map((dossiers ?? []).map((dossier) => [dossier.id, dossier]));
  const champsDossier = (id: string | null) => {
    const dossier = id === null ? undefined : pastilleDe(parId.get(id));
    return { dossierNom: dossier?.nom, reference: dossier?.reference, chemise: dossier?.chemise };
  };
  const proposition = propositionTemps([]);
  return {
    dossiers,
    mails:
      aClasser?.map((ligne) =>
        ligneMail({
          id: ligne.id,
          objet: ligne.objet ?? "",
          expediteur: ligne.expediteur ?? "",
          extrait: ligne.extrait_texte,
          suggestionDossierId: ligne.suggestion_dossier_id,
          ...champsDossier(ligne.suggestion_dossier_id),
        }),
      ) ?? null,
    temps:
      classes?.map((ligne) =>
        ligneTemps({
          id: ligne.id,
          libelle: proposition.libelle,
          minutes: proposition.minutes,
          origine: "mail",
          ...champsDossier(ligne.dossier_id),
        }),
      ) ?? null,
    nonFacture: registre === null ? null : calculerNonFacture(registre).total,
  };
}

export function Journee({
  onNouveauDossier,
  onNouveauMail,
  onOuvrirMails,
  onSaisirTemps,
  onOuvrirFacturation,
  onOuvrirAgenda,
  donneesFixes,
  instanceUrl,
}: JourneeProps) {
  const fixe = donneesFixes ?? null;
  const { lignes: agenda, relire: relireAgenda } = useAgenda({ fixes: fixe ? AGENDA_FIGE : undefined });
  const [reste, setReste] = useState<Reste | null>(null);
  const [tour, setTour] = useState(0);
  const relireReste = useCallback(() => {
    setTour((n) => n + 1);
  }, []);
  const aujourdhui = fixe?.jourPage ?? aujourdhuiParis();
  const dossiersLus = reste?.dossiers;
  const jourAgenda = useMemo(() => {
    const parId = new Map((dossiersLus ?? []).map((dossier) => [dossier.id, dossier]));
    return assemblerAgenda(agenda ?? [], (id) => pastilleDe(parId.get(id)), aujourdhui);
  }, [agenda, dossiersLus, aujourdhui]);
  const { audiences, delais, autresDelais } = fixe ?? jourAgenda;
  const mails = fixe?.mails ?? reste?.mails ?? [];
  const temps = fixe?.temps ?? [
    ...(reste?.temps ?? []),
    ...audiences
      .filter((ligne) => ligne.tache)
      .map((ligne) =>
        ligneTemps({
          id: `agenda-${ligne.id}`,
          libelle: ligne.titre,
          minutes: 0,
          origine: "agenda",
          dossierNom: ligne.dossier?.nom,
          reference: ligne.dossier?.reference,
          chemise: ligne.dossier?.chemise,
        }),
      ),
  ];
  const nonFacture = fixe?.nonFacture ?? reste?.nonFacture ?? null;
  const fige = fixe !== null;
  const charge = fige || (agenda !== undefined && reste !== null);
  const [erreurTache, setErreurTache] = useState("");
  const [erreurClassement, setErreurClassement] = useState("");
  const [choixOuvert, setChoixOuvert] = useState<string | null>(null);
  const dossiersChoix = fixe
    ? [
        { id: "ferrand", nom: "Ferrand Métal" },
        { id: "lilas", nom: "SCI des Lilas" },
        { id: "martin", nom: "Martin / Assurances Loire" },
      ]
    : (reste?.dossiers ?? []);

  function basculerTache(id: string, faite: boolean) {
    setErreurTache("");
    marquerFait(id, faite).then(relireAgenda, () => {
      setErreurTache("La tâche n'a pas pu être enregistrée.");
    });
  }

  function ouvrirElement(id: string, jour: string | null) {
    onOuvrirAgenda({ id, jour });
  }

  function ouvrirEcheances() {
    onOuvrirAgenda("echeances");
  }

  useEffect(() => {
    if (fige) return;
    let stop = false;
    const charger = () => {
      void lireReste().then((lu) => {
        if (!stop) setReste(lu);
      });
    };
    charger();
    const timer = window.setInterval(charger, 2_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [fige, tour]);

  function classer(messageId: string, dossierId: string) {
    if (!instanceUrl || messageId === "" || dossierId === "") return;
    setErreurClassement("");
    void classerMessage(instanceUrl, messageId, dossierId).then((resultat) => {
      if (!resultat.ok) {
        setErreurClassement(`Classement impossible. ${resultat.message}`);
        return;
      }
      setReste((actuel) =>
        actuel?.mails ? { ...actuel, mails: actuel.mails.filter((ligne) => ligne.id !== messageId) } : actuel,
      );
      // Pièces jointes : dépôt GED côté serveur (octets IMAP) lors du POST /classer.
    });
  }

  return (
    <div
      className="fond-neutre relative flex h-full min-h-0 flex-col ecran pb-0"
      data-testid="ecran-journee"
      data-fond="neutre"
    >
      <div className="sr-only" data-testid="fond-neutre">
        {fr("Fond neutre")}
      </div>
      <header className="ecran-tete">
        <div>
          <h1 className="ecran-tete__titre">{fr("La journée")}</h1>
          <p className="ecran-tete__sous-titre journee-date">
            {fr(`${formatDateLongue(aujourdhui)} ${aujourdhui.slice(0, 4)}`)}
          </p>
        </div>
        <p className="ecran-tete__aside font-bold" data-testid="journee-prochain">
          {fr(
            agenda === null
              ? "Agenda non lu"
              : libelleProchainRendezVous(
                  minutesMaintenantParis(),
                  audiences.flatMap((ligne) => {
                    if (ligne.tache || !ligne.heure) return [];
                    const minutes = minutesDepuisLibelle(ligne.heure);
                    return minutes === null ? [] : [minutes];
                  }),
                ),
          )}
        </p>
      </header>
      <DatesIllisibles
        lignes={datesIllisibles(agenda ?? [])}
        nomDossier={(id) => reste?.dossiers?.find((dossier) => dossier.id === id)?.nom}
        onOuvrir={(id) => {
          ouvrirElement(id, null);
        }}
      />
      <Feuille uneColonne className="min-h-[420px]">
        {!charge ? (
          <div className="grid gap-8 p-[22px] pb-24 md:grid-cols-2">
            <LignesFantomes nombre={3} />
            <LignesFantomes nombre={3} />
          </div>
        ) : null}
        <div className="grid gap-8 p-[22px] pb-24 md:grid-cols-2" hidden={!charge}>
          <Section
            id="audiences"
            titre="Aujourd'hui"
            lignes={audiences.filter((ligne) => !ligne.tache)}
            vide="Aucune audience ni rendez-vous aujourd'hui."
            lien={{
              texte: "Ouvrir l'agenda",
              onOuvrir: () => {
                onOuvrirAgenda(null);
              },
            }}
            taches={{ lignes: audiences.filter((ligne) => ligne.tache), onBasculer: basculerTache }}
            onOuvrirElement={ouvrirElement}
            echec={agenda === null ? { texte: "Agenda non lu", onReessayer: relireAgenda } : undefined}
            annonce={<ErreurSection texte={erreurTache} />}
          />
          <Section
            id="delais"
            titre="Délais"
            lignes={delais}
            vide="Aucun délai à surveiller pour le moment."
            lien={{ texte: "Voir tous les délais", onOuvrir: ouvrirEcheances }}
            onOuvrirElement={ouvrirElement}
            echec={agenda === null ? { texte: "Échéances non lues", onReessayer: relireAgenda } : undefined}
            autres={{ nombre: autresDelais, onOuvrir: ouvrirEcheances }}
          />
          <Section
            id="mails"
            titre="Mails à classer"
            lignes={mails}
            vide="Aucun mail en attente de classement."
            lien={{ texte: "Ouvrir les mails", onOuvrir: onOuvrirMails }}
            annonce={<ErreurSection texte={erreurClassement} />}
            echec={!fige && reste?.mails === null ? { texte: "Mails à classer non lus", onReessayer: relireReste } : undefined}
            actions={(ligne) =>
              ligne.classer ? (
                <ActionsClassement
                  ligneId={ligne.id}
                  messageId={ligne.classer.messageId}
                  suggestion={ligne.classer.dossierId}
                  dossiers={dossiersChoix}
                  choixOuvert={choixOuvert === ligne.id}
                  onClasser={classer}
                  onAutre={() => {
                    setChoixOuvert(ligne.id);
                  }}
                  onAnnuler={() => {
                    setChoixOuvert(null);
                  }}
                />
              ) : null
            }
          />
          <Section
            id="temps"
            titre="Temps à saisir"
            lignes={temps}
            vide="Aucun temps en attente de saisie."
            lien={{ texte: "Ouvrir le temps", onOuvrir: onSaisirTemps }}
            actions={(ligne) =>
              ligne.saisir ? (
                <button type="button" className="bouton bouton--petit" data-testid="journee-saisir" onClick={onSaisirTemps}>
                  {fr(ligne.saisir.minutes > 0 ? `Saisir ${formatDuree(ligne.saisir.minutes * 60)}` : "Saisir")}
                </button>
              ) : null
            }
            echec={!fige && reste?.temps === null ? { texte: "Temps à saisir non lu", onReessayer: relireReste } : undefined}
            annonce={
              <p className="mb-2 flex flex-wrap items-baseline gap-3" data-testid="journee-non-facture">
                <span>
                  {fr(
                    nonFacture === null
                      ? "Non facturé : non lu"
                      : `Non facturé : ${formatDuree(nonFacture.minutes * 60)}, soit ${formatMontant(nonFacture.htCentimes)} HT`,
                  )}
                </span>
                <button
                  type="button"
                  className="font-bold text-encre"
                  onClick={onOuvrirFacturation}
                >
                  {fr("Ce qui reste à facturer")}
                </button>
              </p>
            }
          />
        </div>
      </Feuille>
      <BarreActions
        actions={[
          { id: "nouveau-dossier", label: "Nouveau dossier", primaire: true, onClick: onNouveauDossier },
          { id: "nouveau-mail", label: "Nouveau mail", onClick: onNouveauMail },
          { id: "saisir-temps", label: "Saisir du temps", raccourci: "T", onClick: onSaisirTemps },
        ]}
      />
    </div>
  );
}
