import { useCallback, useEffect, useState } from "react";
import { lireAgenda, type LigneAgenda } from "@/agenda/lireAgenda";
import { getPowerSyncDatabase } from "@/sync/database";

const RELECTURE_MS = 1_500;

type Lecture = { dossierId: string | undefined; lignes: LigneAgenda[] | null };

/**
 * Éléments d'agenda (de tout le poste, ou d'un dossier), relus en continu. `undefined` : pas encore lus ; `null` : la
 * lecture a échoué, à dire à l'écran et jamais à présenter comme « rien ». `fixes` : jeu de la galerie, sans base.
 */
export function useAgenda({ dossierId, fixes }: { dossierId?: string; fixes?: LigneAgenda[] } = {}): {
  lignes: LigneAgenda[] | null | undefined;
  relire: () => void;
} {
  const [lecture, setLecture] = useState<Lecture | null>(null);
  const [tour, setTour] = useState(0);
  const fige = fixes !== undefined;

  useEffect(() => {
    if (fige) return;
    let stop = false;
    const noter = (lignes: LigneAgenda[] | null) => {
      if (stop) return;
      setLecture((avant) =>
        avant !== null && avant.dossierId === dossierId && JSON.stringify(avant.lignes) === JSON.stringify(lignes)
          ? avant
          : { dossierId, lignes },
      );
    };
    const lire = () => {
      void getPowerSyncDatabase()
        .then((database) => lireAgenda(database, dossierId))
        .then(noter)
        .catch(() => {
          noter(null);
        });
    };
    lire();
    const minuterie = window.setInterval(lire, RELECTURE_MS);
    return () => {
      stop = true;
      window.clearInterval(minuterie);
    };
  }, [dossierId, fige, tour]);

  const relire = useCallback(() => {
    setTour((n) => n + 1);
  }, []);
  // Le dossier vient de changer : les lignes de l'autre ne sont pas les siennes.
  const lignes = fixes ?? (lecture?.dossierId === dossierId ? lecture?.lignes : undefined);
  return { lignes, relire };
}
