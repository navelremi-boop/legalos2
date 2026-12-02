import { useEffect, useState } from "react";
import { lireCabinetCourant } from "@/sync/cabinetCourant";

const RELECTURE_MS = 2_000;

/**
 * Identifiant du cabinet courant, `null` tant qu'il n'est pas connu. La relecture s'arrête dès qu'il l'est
 * et au démontage : pas de boucle serrée, une lecture toutes les deux secondes au plus.
 */
export function useCabinetCourant(): string | null {
  const [cabinetId, setCabinetId] = useState<string | null>(null);

  useEffect(() => {
    let arret = false;
    let minuteur: number | undefined;
    const lire = () => {
      void lireCabinetCourant().then((id) => {
        if (arret) return;
        if (id !== null) {
          setCabinetId(id);
          return;
        }
        minuteur = window.setTimeout(lire, RELECTURE_MS);
      });
    };
    lire();
    return () => {
      arret = true;
      if (minuteur !== undefined) window.clearTimeout(minuteur);
    };
  }, []);

  return cabinetId;
}
