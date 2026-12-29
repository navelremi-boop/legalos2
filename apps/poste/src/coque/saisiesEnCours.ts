/**
 * Saisies modifiées et pas encore enregistrées, pour ne pas les perdre en silence au verrou ou à la déconnexion. Tout
 * champ de la coque compte par défaut ; `data-rien-a-perdre` écarte ce qui s'enregistre dès la saisie et les simples
 * choix d'affichage. Un formulaire qui reste à l'écran une fois enregistré le dit par `saisieEnregistree`.
 */
export function creerSuiviSaisies<Champ extends object>(
  valeur: (champ: Champ) => string,
  present: (champ: Champ) => boolean,
) {
  const initiales = new WeakMap<Champ, string>();
  const touches = new Set<Champ>();
  return {
    /** Le champ reçoit le curseur ou une frappe : sa valeur d'avant fait référence. */
    approcher(champ: Champ): void {
      if (!touches.has(champ)) initiales.set(champ, valeur(champ));
    },
    modifier(champ: Champ): void {
      touches.add(champ);
    },
    enregistrer(concerne: (champ: Champ) => boolean): void {
      for (const champ of touches) if (concerne(champ)) touches.delete(champ);
    },
    enCours(): boolean {
      for (const champ of touches) if (!present(champ)) touches.delete(champ);
      return [...touches].some((champ) => valeur(champ) !== initiales.get(champ));
    },
  };
}

function valeurAffichee(champ: HTMLElement): string {
  if (champ instanceof HTMLInputElement) {
    return champ.type === "checkbox" || champ.type === "radio" ? String(champ.checked) : champ.value;
  }
  if (champ instanceof HTMLTextAreaElement || champ instanceof HTMLSelectElement) return champ.value;
  return champ.innerHTML;
}

const suivi = creerSuiviSaisies(valeurAffichee, (champ) => champ.isConnected);

/** Champ d'où vient l'événement, s'il porte une saisie qui pourrait se perdre. */
function champDe(event: Event): HTMLElement | null {
  const { target: cible } = event;
  if (!(cible instanceof HTMLElement) || cible.closest(".coque-app") === null) return null;
  // Un formulaire imbriqué dans une zone sans risque compte pour lui-même.
  if (cible.closest("form, [data-rien-a-perdre]")?.hasAttribute("data-rien-a-perdre") === true) return null;
  if (cible instanceof HTMLInputElement) return ["search", "file"].includes(cible.type) ? null : cible;
  if (cible instanceof HTMLTextAreaElement || cible instanceof HTMLSelectElement) return cible;
  return cible.isContentEditable ? cible : null;
}

/** Suit les champs de la page jusqu'à l'appel de la fonction rendue. */
export function suivreSaisies(): () => void {
  const approcher = (event: Event) => {
    const champ = champDe(event);
    if (champ !== null) suivi.approcher(champ);
  };
  const modifier = (event: Event) => {
    const champ = champDe(event);
    if (champ !== null) suivi.modifier(champ);
  };
  const ecoutes = [
    ["focusin", approcher],
    ["beforeinput", approcher],
    ["input", modifier],
  ] as const;
  for (const [nom, rappel] of ecoutes) document.addEventListener(nom, rappel, true);
  return () => {
    for (const [nom, rappel] of ecoutes) document.removeEventListener(nom, rappel, true);
  };
}

/** Le contenu de `zone` vient d'être enregistré. */
export function saisieEnregistree(zone: Element | null): void {
  suivi.enregistrer((champ) => zone?.contains(champ) === true);
}

export function saisieNonEnregistree(): boolean {
  return suivi.enCours();
}
