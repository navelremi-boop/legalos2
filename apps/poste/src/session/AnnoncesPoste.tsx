import { useSyncExternalStore } from "react";
import { fr } from "@/lib/fr";
import { annoncesDuPoste } from "@/session/annonces";

/** Comptes rendus qu'aucun écran n'a pu montrer, en tête de l'espace de travail jusqu'à ce qu'on les ferme. */
export function AnnoncesPoste() {
  const annonces = useSyncExternalStore(annoncesDuPoste.abonner, annoncesDuPoste.lire);
  return (
    <div className="annonces-poste" role="status" data-testid="annonces-poste">
      {annonces.map(({ cle, texte }) => (
        <div key={cle} className="message-info annonces-poste__ligne" data-testid="annonce">
          <p>{fr(texte)}</p>
          <button
            type="button"
            className="bouton bouton--discret bouton--petit"
            aria-label={fr(`Fermer : ${texte}`)}
            onClick={() => {
              annoncesDuPoste.fermer(cle);
            }}
          >
            {fr("Fermer")}
          </button>
        </div>
      ))}
    </div>
  );
}
