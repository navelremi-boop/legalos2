import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  BarreHaut,
  type NavId,
  type OngletDossier,
  type SyncEtat,
} from "@/coque/BarreHaut";
import { initialesDuCompte } from "@/coque/identiteCompte";
import { MenuCompte } from "@/coque/MenuCompte";
import { suivreSaisies } from "@/coque/saisiesEnCours";
import { lireChemise } from "@/dossiers/lireChemise";
import { HotePanneaux, PanneauLateral } from "@/coque/PanneauLateral";
import { MonProfil } from "@/identite/MonProfil";
import { FormulaireDelai } from "@/delais/FormulaireDelai";
import { EcranAgenda, type OuvertureAgenda } from "@/agenda/EcranAgenda";
import { emettreRappelsEchus } from "@/agenda/rappels";
import { emettreNotificationsArrivee } from "@/messagerie/notificationsArrivee";
import { EcranFacturation, type OngletFacturation } from "@/facturation/EcranFacturation";
import {
  libellePhaseChrono,
  repondreInterruption,
  secondesChrono,
  type EtatChrono,
  type TransitionChrono,
} from "@/facturation/chronoTemps";
import { enregistrerChronometre } from "@/facturation/enregistrerChronometre";
import { QuestionInterruption } from "@/facturation/QuestionInterruption";
import { FormulaireDossier } from "@/dossiers/FormulaireDossier";
import { PaletteCommandes } from "@/dossiers/PaletteCommandes";
import { isChemiseId } from "@/lib/chemise";
import { fr } from "@/lib/fr";
import { instanceReachable } from "@/lib/instanceReachable";
import { libelleReferenceDossier } from "@/lib/referenceDossier";
import { DossierOuvert, type DossierVue, type OuvertureDossier } from "@/screens/DossierOuvert";
import { Dossiers } from "@/screens/Dossiers";
import { Contacts } from "@/screens/Contacts";
import { annoncesDuPoste } from "@/session/annonces";
import { CONDITION_SQL_A_CLASSER } from "@/messagerie/classement";
import { EcranMails, type OuvertureMails } from "@/messagerie/EcranMails";
import { redactionVierge, type DemandeRedaction } from "@/messagerie/redactionDemandee";
import { Journee } from "@/screens/Journee";
import { EcranTemps } from "@/screens/EcranTemps";
import { Reglages, type ThemeMode } from "@/screens/Reglages";
import { AnnoncesPoste } from "@/session/AnnoncesPoste";
import { utilisateurCourant } from "@/lib/session/utilisateurCourant";
import { getPowerSyncDatabase } from "@/sync/database";

/** Galerie absente des builds distribués (tree-shake via import.meta.env.DEV). */
const GalerieDemoLazy = import.meta.env.DEV
  ? lazy(() =>
      import("@/screens/GalerieDemo").then((m) => ({ default: m.GalerieDemo })),
    )
  : null;

function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

type Panneau = "aucun" | "dossier-form" | "temps" | "delai" | "palette";

/** Ce que la destination montre en s'ouvrant. La navigation suivante l'efface : rien ne rejoue au retour. */
type Demandes = {
  mails: OuvertureMails | null;
  /** `null` : aujourd'hui. */
  agenda: OuvertureAgenda | null;
  /** `null` : le tableau de bord. */
  facturation: OngletFacturation | null;
  dossier: OuvertureDossier | null;
};
const SANS_DEMANDE: Demandes = { mails: null, agenda: null, facturation: null, dossier: null };

type CoqueAppProps = {
  instanceUrl: string;
  /** Tenu par l'application : il continue quand le verrou démonte la coque. */
  chrono: EtatChrono;
  onChrono: (transition: TransitionChrono) => void;
  /** Échec signalé par le poste alors que la session reste ouverte. */
  signalementSession: string | null;
  onVerrouiller: () => void;
  onDeconnecter: () => void;
  onRelancerSynchro: () => Promise<string>;
  onEffacerPoste: () => void;
};

type DossierLocal = {
  id: string;
  nom: string;
  chemise: string;
  reference: string | null;
  juridiction: string;
  numero_rg: string;
  type_dossier: string | null;
  etape: string | null;
};

export function CoqueApp({
  instanceUrl,
  chrono,
  onChrono,
  signalementSession,
  onVerrouiller,
  onDeconnecter,
  onRelancerSynchro,
  onEffacerPoste,
}: CoqueAppProps) {
  const [nav, setNav] = useState<NavId>("journee");
  const [themeMode, setThemeMode] = useState<ThemeMode>("system");
  /** Onglets ouverts : uniquement des dossiers réels (jamais DOSSIERS_DEMO). */
  const [onglets, setOnglets] = useState<OngletDossier[]>([]);
  const [ongletActifId, setOngletActifId] = useState<string | null>(null);
  const [dossierCharge, setDossierCharge] = useState<DossierVue | null>(null);
  const [panneau, setPanneau] = useState<Panneau>("aucun");
  const [profilOuvert, setProfilOuvert] = useState(false);
  const [enAttente, setEnAttente] = useState(0);
  const [mailsAClasser, setMailsAClasser] = useState(0);
  const [demandes, setDemandes] = useState<Demandes>(SANS_DEMANDE);
  const [hotePanneaux, setHotePanneaux] = useState<HTMLDivElement | null>(null);
  const [navigateurHorsLigne, setNavigateurHorsLigne] = useState(!navigator.onLine);
  const [instanceHorsLigne, setInstanceHorsLigne] = useState(false);
  const [initiales] = useState<string | null>(initialesDuCompte);
  const [dossierChrono, setDossierChrono] = useState<{ id: string; chemise: string } | null>(null);

  /** Seul changement d'écran de la coque. */
  const aller = useCallback((destination: NavId, demande: Partial<Demandes> = {}) => {
    setDemandes({ ...SANS_DEMANDE, ...demande });
    setNav(destination);
    setPanneau("aucun");
  }, []);

  useEffect(() => {
    const surTouche = (event: KeyboardEvent) => {
      if (event.key !== "t" && event.key !== "T") return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const cible = event.target;
      if (
        cible instanceof HTMLElement &&
        cible.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      aller("temps");
    };
    window.addEventListener("keydown", surTouche);
    return () => {
      window.removeEventListener("keydown", surTouche);
    };
  }, [aller]);

  useEffect(() => suivreSaisies(), []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolveTheme(themeMode);
  }, [themeMode]);

  useEffect(() => {
    const onOnline = () => {
      setNavigateurHorsLigne(false);
    };
    const onOffline = () => {
      setNavigateurHorsLigne(true);
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  /** Coupure réelle vers l'instance (réseau local OK mais serveur injoignable). */
  useEffect(() => {
    let stop = false;
    const sonder = () => {
      void instanceReachable(instanceUrl).then((ok) => {
        if (!stop) setInstanceHorsLigne(!ok);
      });
    };
    sonder();
    const timer = window.setInterval(sonder, 4_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [instanceUrl]);

  useEffect(() => {
    let stop = false;
    const tick = () => {
      void getPowerSyncDatabase()
        .then((database) =>
          database.getAll<{ n: number }>("SELECT COUNT(*) AS n FROM ps_crud"),
        )
        .then((rows) => {
          if (!stop) setEnAttente(rows[0]?.n ?? 0);
        })
        .catch(() => {
          if (!stop) setEnAttente(0);
        });
    };
    tick();
    const timer = window.setInterval(tick, 3_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let stop = false;
    const tick = () => {
      void getPowerSyncDatabase()
        .then((database) =>
          database.getAll<{ n: number }>(
            `SELECT COUNT(*) AS n FROM messages WHERE ${CONDITION_SQL_A_CLASSER}`,
          ),
        )
        .then((rows) => {
          if (!stop) setMailsAClasser(rows[0]?.n ?? 0);
        })
        .catch(() => {
          if (!stop) setMailsAClasser(0);
        });
    };
    tick();
    const timer = window.setInterval(tick, 3_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPanneau("palette");
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  /**
   * Met à jour les références serveur dès qu’elles descendent en SQLite (§ 3.4), et ferme l'onglet d'un dossier qui a
   * quitté la base : il n'est plus ouvert à l'utilisateur.
   */
  const ongletsIds = onglets.map((o) => o.id).join("|");
  useEffect(() => {
    const ids = ongletsIds.split("|").filter((id) => id.length > 0);
    if (ids.length === 0) return;
    let stop = false;
    const tick = () => {
      const placeholders = ids.map(() => "?").join(", ");
      void getPowerSyncDatabase()
        .then((database) =>
          database.getAll<{ id: string; reference: string | null }>(
            `SELECT id, reference FROM dossiers WHERE id IN (${placeholders})`,
            ids,
          ),
        )
        .then((rows) => {
          if (stop) return;
          const presents = new Set(rows.map((row) => row.id));
          if (ids.some((id) => !presents.has(id))) {
            for (const { id, nom } of onglets) {
              if (!presents.has(id)) annoncesDuPoste.ajouter(`« ${nom} » n'est plus accessible sur ce poste.`);
            }
            setOnglets((prev) => prev.filter((onglet) => presents.has(onglet.id)));
            if (ongletActifId !== null && !presents.has(ongletActifId)) {
              setOngletActifId(null);
              if (nav === "dossier") aller("journee");
            }
            return;
          }
          setOnglets((prev) => {
            const next = prev.map((onglet) => {
              const row = rows.find((r) => r.id === onglet.id);
              if (!row) return onglet;
              const libelle = libelleReferenceDossier(row.reference);
              if (libelle === onglet.reference) return onglet;
              return { ...onglet, reference: libelle };
            });
            const changed = next.some(
              (onglet, index) => onglet.reference !== prev[index]?.reference,
            );
            return changed ? next : prev;
          });
        })
        .catch(() => {
          /* base pas encore prête */
        });
    };
    tick();
    const timer = window.setInterval(tick, 2_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [ongletsIds, onglets, ongletActifId, nav, aller]);

  /** Charge les infos réelles du dossier actif (pas le jeu DOSSIERS_DEMO). */
  useEffect(() => {
    if (!ongletActifId || nav !== "dossier") return;
    const cible = ongletActifId;
    let stop = false;
    const charger = () => {
      void getPowerSyncDatabase()
        .then(async (database) => {
          const rows = await database.getAll<DossierLocal>(
            `SELECT id, nom, chemise, reference, juridiction, numero_rg, type_dossier, etape
             FROM dossiers WHERE id = ? LIMIT 1`,
            [cible],
          );
          const row = rows[0];
          if (!row || !isChemiseId(row.chemise)) return null;
          const parties = await database.getAll<{ role: string; nom: string }>(
            "SELECT role, nom FROM parties WHERE dossier_id = ?",
            [cible],
          );
          const client =
            parties.find((p) => p.role === "client")?.nom ??
            parties.find((p) => p.role === "demandeur")?.nom ??
            "";
          const adversaire = parties
            .filter((p) => p.role === "adversaire" || p.role === "defendeur")
            .map((p) => p.nom)
            .join(", ");
          const confrere = parties
            .filter((p) => p.role === "confrere")
            .map((p) => p.nom)
            .join(", ");
          const liens = await database.getAll<{ nom: string }>(
            `SELECT d.nom AS nom FROM dossier_liens AS l
             INNER JOIN dossiers AS d ON d.id = l.lie_a_id
             WHERE l.dossier_id = ?
             UNION
             SELECT d.nom AS nom FROM dossier_liens AS l
             INNER JOIN dossiers AS d ON d.id = l.dossier_id
             WHERE l.lie_a_id = ?`,
            [cible, cible],
          );
          return {
            id: row.id,
            reference: libelleReferenceDossier(row.reference),
            nom: row.nom,
            chemise: row.chemise,
            juridiction: row.juridiction || "—",
            numeroRg: row.numero_rg || "—",
            client: client || "—",
            adversaire: adversaire || "—",
            confrere: confrere || "—",
            typeDossier: row.type_dossier || "—",
            etape: row.etape || "—",
            lies: liens.map((l) => l.nom).join(", ") || "—",
          } satisfies DossierVue;
        })
        .then((vue) => {
          if (!stop) setDossierCharge(vue);
        })
        // Une lecture manquée garde l'écran : le démonter perdrait les saisies et rejouerait la demande d'ouverture.
        .catch(() => undefined);
    };
    charger();
    const timer = window.setInterval(charger, 2_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [ongletActifId, nav]);

  useEffect(() => {
    let stop = false;
    const tick = () => {
      if (stop) return;
      void emettreRappelsEchus().catch(() => {
        /* base ou permission pas encore prêtes */
      });
    };
    tick();
    const timer = window.setInterval(tick, 2_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let stop = false;
    const tick = () => {
      if (stop) return;
      void emettreNotificationsArrivee().catch(() => {
        /* base ou permission pas encore prêtes */
      });
    };
    tick();
    const timer = window.setInterval(tick, 2_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, []);

  const dossierChronoId = chrono.dossierId;
  useEffect(() => {
    if (dossierChronoId === null) return;
    let stop = false;
    void lireChemise(dossierChronoId)
      .then((chemise) => {
        if (!stop) setDossierChrono(chemise === null ? null : { id: dossierChronoId, chemise });
      })
      // Sans la chemise, la pastille garde sa couleur neutre.
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [dossierChronoId]);

  const interruption = chrono.interruptions[0];
  const horsLigne = navigateurHorsLigne || instanceHorsLigne;

  const sync: SyncEtat = useMemo(() => {
    if (horsLigne) {
      return { kind: "hors-ligne", enAttente };
    }
    return { kind: "synchronise" };
  }, [horsLigne, enAttente]);

  const dossierActif =
    nav === "dossier" && ongletActifId && dossierCharge?.id === ongletActifId
      ? dossierCharge
      : null;

  const ouvrirDossier = useCallback(
    (id: string, nom: string, chemise: string, reference?: string | null, demande: OuvertureDossier | null = null) => {
      const libelle = libelleReferenceDossier(reference);
      setOnglets((prev) => {
        if (prev.some((o) => o.id === id)) {
          return prev.map((o) =>
            o.id === id ? { ...o, nom, chemise, reference: libelle } : o,
          );
        }
        return [...prev, { id, reference: libelle, nom, chemise }];
      });
      setOngletActifId(id);
      aller("dossier", { dossier: demande });
    },
    [aller],
  );

  const ouvrirAgenda = useCallback(
    (ouverture: OuvertureAgenda | null) => {
      aller("agenda", { agenda: ouverture });
    },
    [aller],
  );
  const ecrire = useCallback(
    (redaction: DemandeRedaction) => {
      aller("mails", { mails: { genre: "redaction", redaction } });
    },
    [aller],
  );
  const nouveauMail = useCallback(() => {
    ecrire(redactionVierge());
  }, [ecrire]);
  const nouveauMailDuDossier = useCallback(
    (dossierId: string) => {
      ecrire({ ...redactionVierge(), dossierId });
    },
    [ecrire],
  );
  const naviguer = useCallback(
    (id: NavId) => {
      aller(id);
    },
    [aller],
  );
  const saisirTemps = useCallback(() => {
    aller("temps");
  }, [aller]);
  const ouvrirAFacturer = useCallback(() => {
    aller("facturation", { facturation: "a-facturer" });
  }, [aller]);
  const nouveauDossier = useCallback(() => {
    setPanneau("dossier-form");
  }, []);

  let contenu: ReactNode;
  if (import.meta.env.DEV && nav === "galerie" && GalerieDemoLazy) {
    contenu = (
      <Suspense fallback={null}>
        <GalerieDemoLazy />
      </Suspense>
    );
  } else if (nav === "dossiers") {
    contenu = (
      <Dossiers
        instanceUrl={instanceUrl}
        horsLigne={horsLigne}
        onOuvrirDossier={ouvrirDossier}
        onNouveauMail={nouveauMail}
        onNouveauMailDuDossier={nouveauMailDuDossier}
        onSaisirTemps={saisirTemps}
      />
    );
  } else if (nav === "contacts") {
    contenu = <Contacts instanceUrl={instanceUrl} horsLigne={horsLigne} onNouveauMail={nouveauMail} onEcrire={ecrire} />;
  } else if (nav === "temps") {
    contenu = (
      <EcranTemps
        instanceUrl={instanceUrl}
        dossierIdPrefere={ongletActifId}
        moiId={utilisateurCourant()}
        chrono={chrono}
        onChrono={onChrono}
        onEnregistrerChrono={enregistrerChronometre}
        onFacturer={ouvrirAFacturer}
      />
    );
  } else if (nav === "reglages") {
    contenu = (
      <Reglages
        themeMode={themeMode}
        onThemeChange={setThemeMode}
        signalementSession={signalementSession}
        onRelancerSynchro={onRelancerSynchro}
        onEffacerPoste={onEffacerPoste}
        instanceUrl={instanceUrl}
        horsLigne={horsLigne}
        onNouveauDossier={nouveauDossier}
        onNouveauMail={nouveauMail}
        onSaisirTemps={saisirTemps}
      />
    );
  } else if (nav === "dossier" && dossierActif) {
    contenu = (
      <DossierOuvert
        dossier={dossierActif}
        ouverture={demandes.dossier}
        onNouveauMail={() => {
          nouveauMailDuDossier(dossierActif.id);
        }}
        onSaisirTemps={saisirTemps}
        onFacturer={() => {
          aller("dossier", { dossier: { intercalaire: "diligences", preparerFacture: true } });
        }}
        onBrouillonCree={() => {
          aller("facturation", { facturation: "factures" });
        }}
        onCalculerDelai={() => {
          setPanneau("delai");
        }}
      />
    );
  } else if (nav === "mails") {
    contenu = (
      <EcranMails
        instanceUrl={instanceUrl}
        ouverture={demandes.mails}
        onSaisirTemps={saisirTemps}
        onOuvrirDossier={ouvrirDossier}
      />
    );
  } else if (nav === "agenda") {
    contenu = (
      <EcranAgenda
        ouverture={demandes.agenda}
        onOuvrirMail={(messageId) => {
          aller("mails", { mails: { genre: "mail", messageId } });
        }}
        onSaisirTemps={saisirTemps}
        onOuvrirDossier={ouvrirDossier}
      />
    );
  } else if (nav === "facturation") {
    contenu = (
      <EcranFacturation
        instanceUrl={instanceUrl}
        ongletInitial={demandes.facturation ?? undefined}
        onNouveauDossier={nouveauDossier}
        onNouveauMail={nouveauMail}
        onSaisirTemps={saisirTemps}
        onOuvrirDossierDiligences={(id, nom, chemise, reference) => {
          ouvrirDossier(id, nom, chemise, reference, { intercalaire: "diligences", preparerFacture: false });
        }}
      />
    );
  } else if (nav === "dossier") {
    contenu = (
      <div className="fond-neutre flex h-full items-center justify-center" data-testid="ecran-dossier-chargement">
        <p className="text-sur-chemise">{fr("Chargement du dossier…")}</p>
      </div>
    );
  } else {
    contenu = (
      <Journee
        instanceUrl={instanceUrl}
        onNouveauDossier={nouveauDossier}
        onNouveauMail={nouveauMail}
        onOuvrirMails={() => {
          aller("mails");
        }}
        onSaisirTemps={saisirTemps}
        onOuvrirFacturation={ouvrirAFacturer}
        onOuvrirAgenda={ouvrirAgenda}
      />
    );
  }

  const compteMenu = (
    <MenuCompte
      initiales={initiales}
      onProfil={() => {
        setProfilOuvert(true);
      }}
      onTemps={saisirTemps}
      onReglages={() => {
        naviguer("reglages");
      }}
      onPalette={() => {
        setPanneau("palette");
      }}
      onVerrouiller={onVerrouiller}
      onDeconnecter={onDeconnecter}
      onGalerie={
        import.meta.env.DEV
          ? () => {
              naviguer("galerie");
            }
          : undefined
      }
    />
  );

  return (
    <HotePanneaux value={hotePanneaux}>
      <div className="coque-app">
        <BarreHaut
          actif={nav === "galerie" ? "journee" : nav}
          onNaviguer={naviguer}
          onglets={onglets}
          ongletActifId={ongletActifId}
          onOngletActiver={(id) => {
            setOngletActifId(id);
            aller("dossier");
          }}
          onOngletFermer={(id) => {
            const restants = onglets.filter((o) => o.id !== id);
            setOnglets(restants);
            if (ongletActifId !== id) return;
            setOngletActifId(restants[0]?.id ?? null);
            aller(restants.length > 0 ? "dossier" : "journee");
          }}
          sync={sync}
          mailsCompteur={mailsAClasser}
          chronoSecondes={chrono.phase === "arrete" ? undefined : secondesChrono(chrono)}
          chronoTitre={
            chrono.phase === "arrete"
              ? fr("Aucun chronomètre en cours")
              : fr(libellePhaseChrono(chrono.phase))
          }
          chronoChemise={
            chrono.phase !== "arrete" && dossierChrono?.id === dossierChronoId ? dossierChrono.chemise : undefined
          }
          onChrono={saisirTemps}
          onPalette={() => {
            setPanneau("palette");
          }}
          compteMenu={compteMenu}
        />
        <AnnoncesPoste />
        {interruption !== undefined && nav !== "temps" ? (
          <div className="annonces-poste">
            <QuestionInterruption
              interruption={interruption}
              onRepondre={(compter) => {
                onChrono(repondreInterruption(compter));
              }}
            />
          </div>
        ) : null}
        <div className="coque-workspace">{contenu}</div>

        {profilOuvert ? (
          <PanneauLateral
            ouvert
            titre="Mon profil"
            sousTitre="Votre identité dans le cabinet."
            testId="panneau-profil"
            onFermer={() => {
              setProfilOuvert(false);
            }}
          >
            <MonProfil instanceUrl={instanceUrl} horsLigne={horsLigne} />
          </PanneauLateral>
        ) : null}

        {panneau !== "aucun" ? (
          <div
            className="panneau-modal"
            role="dialog"
            aria-modal="true"
            onClick={() => {
              setPanneau("aucun");
            }}
          >
            <div
              className="panneau-modal__carte"
              onClick={(event) => {
                event.stopPropagation();
              }}
            >
              <button
                type="button"
                className="mb-4 text-[length:var(--font-size-dense)] text-graphite"
                onClick={() => {
                  setPanneau("aucun");
                }}
              >
                {fr("Fermer")}
              </button>
              {panneau === "dossier-form" ? (
                <FormulaireDossier
                  onCree={({ id, nom, chemise }) => {
                    ouvrirDossier(id, nom, chemise);
                  }}
                />
              ) : null}
              {panneau === "delai" ? <FormulaireDelai dossierId={ongletActifId} /> : null}
              {panneau === "palette" ? (
                <PaletteCommandes
                  ouverteParDefaut
                  onChoisirDossier={ouvrirDossier}
                  onNouveauDossier={nouveauDossier}
                  onOuvrirContacts={() => {
                    aller("contacts");
                  }}
                />
              ) : null}
            </div>
          </div>
        ) : null}
        <div className="contents" ref={setHotePanneaux} />
      </div>
    </HotePanneaux>
  );
}
