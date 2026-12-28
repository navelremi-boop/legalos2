import { useCallback, useEffect, useRef } from "react";
import { annoncesDuPoste } from "@/session/annonces";

/** Affiche un compte rendu dans l'écran s'il est encore là ; sinon, la coque l'annonce. */
export function useCompteRendu(afficher: (texte: string) => void): (texte: string) => void {
  const monte = useRef(false);
  useEffect(() => {
    monte.current = true;
    return () => {
      monte.current = false;
    };
  }, []);
  return useCallback(
    (texte: string) => {
      if (monte.current) afficher(texte);
      else if (texte !== "") annoncesDuPoste.ajouter(texte);
    },
    [afficher],
  );
}
