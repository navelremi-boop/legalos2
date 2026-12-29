import { useEffect, type RefObject } from "react";

/**
 * Ferme un menu rendu dans un portail : Échap (qui rend le focus au bouton), clic hors du menu et de son bouton,
 * redimensionnement de la fenêtre. `fermer` doit être stable.
 */
export function useFermetureMenu(
  ouvert: boolean,
  fermer: (rendreLeFocus: boolean) => void,
  boutonRef: RefObject<HTMLElement | null>,
  listeRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!ouvert) return;
    const surTouche = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        fermer(true);
      }
    };
    const surClicExterieur = (event: MouseEvent) => {
      const cible = event.target;
      if (!(cible instanceof Node)) return;
      if (listeRef.current?.contains(cible) || boutonRef.current?.contains(cible)) return;
      fermer(false);
    };
    const surRedimensionnement = () => {
      fermer(false);
    };
    document.addEventListener("keydown", surTouche, true);
    document.addEventListener("mousedown", surClicExterieur, true);
    window.addEventListener("resize", surRedimensionnement);
    return () => {
      document.removeEventListener("keydown", surTouche, true);
      document.removeEventListener("mousedown", surClicExterieur, true);
      window.removeEventListener("resize", surRedimensionnement);
    };
  }, [ouvert, fermer, boutonRef, listeRef]);
}
