import { useState, useSyncExternalStore, type SubmitEvent } from "react";
import { validerNomClasseur } from "@/documents/classeurLogique";
import { reprendreMaintenant } from "@/documents/programmeRejeu";
import { refusDuPoste, type RefusDocument } from "@/documents/refusDocuments";
import { renommerEnAttente, retirerAttenteSansFichier } from "@/documents/versement";
import { fr } from "@/lib/fr";

/** Documents que l'instance refuse : leur nom, la cause, et de quoi en sortir. Rien à l'écran s'il n'y en a pas. */
export function DocumentsNonEnvoyes() {
  const refus = useSyncExternalStore(refusDuPoste.abonner, refusDuPoste.lire);
  if (refus.length === 0) return null;
  return (
    <section className="documents-refuses" data-testid="documents-non-envoyes" aria-labelledby="documents-refuses-titre">
      <h2 id="documents-refuses-titre" className="text-[length:var(--font-size-section)] font-extrabold text-encre">
        {fr("Documents pas envoyés")}
      </h2>
      <p className="text-graphite">
        {fr("Ces documents sont sur ce poste, mais pas sur le serveur du cabinet.")}
      </p>
      <ul>
        {refus.map((ligne) => (
          <LigneRefus key={ligne.documentId} refus={ligne} />
        ))}
      </ul>
    </section>
  );
}

function reessayer(documentId: string): void {
  refusDuPoste.oublier(documentId);
  reprendreMaintenant();
}

function LigneRefus({ refus }: { refus: RefusDocument }) {
  const { documentId, nom, cause, genre } = refus;
  const [saisie, setSaisie] = useState<string | null>(null);
  const [erreur, setErreur] = useState("");
  const champ = `renommer-${documentId}`;

  const renommer = (event: SubmitEvent) => {
    event.preventDefault();
    const valide = validerNomClasseur(saisie ?? "");
    if (!valide.ok) {
      setErreur(valide.message);
      return;
    }
    renommerEnAttente(documentId, valide.nom);
    reessayer(documentId);
  };

  return (
    <li data-testid="document-non-envoye" data-document-id={documentId} data-genre={genre}>
      <p>
        <b>{fr(nom)}</b>
      </p>
      <p>{fr(cause)}</p>
      {saisie !== null ? (
        <form className="documents-refuses__actions" onSubmit={renommer}>
          <label className="etiquette-champ" htmlFor={champ}>
            {fr("Nouveau nom")}
          </label>
          <input
            id={champ}
            className="champ"
            value={saisie}
            autoFocus
            aria-invalid={erreur !== ""}
            onChange={(event) => {
              setSaisie(event.target.value);
              setErreur("");
            }}
          />
          <button type="submit" className="bouton bouton--petit">
            {fr("Renommer et envoyer")}
          </button>
          <button
            type="button"
            className="bouton bouton--discret bouton--petit"
            onClick={() => {
              setSaisie(null);
              setErreur("");
            }}
          >
            {fr("Annuler")}
          </button>
          {erreur !== "" ? (
            <p className="message-erreur" role="alert">
              {fr(erreur)}
            </p>
          ) : null}
        </form>
      ) : (
        <div className="documents-refuses__actions">
          {genre === "creation" || genre === "version" ? (
            <button
              type="button"
              className="bouton bouton--petit"
              aria-label={fr(`Réessayer d'envoyer ${nom}`)}
              onClick={() => {
                reessayer(documentId);
              }}
            >
              {fr("Réessayer")}
            </button>
          ) : null}
          {genre === "creation" ? (
            <button
              type="button"
              className="bouton bouton--petit"
              aria-label={fr(`Renommer ${nom}`)}
              onClick={() => {
                setSaisie(nom);
              }}
            >
              {fr("Renommer")}
            </button>
          ) : null}
          {genre === "absent" ? (
            <button
              type="button"
              className="bouton bouton--petit"
              aria-label={fr(`Retirer ${nom} de la liste`)}
              onClick={() => {
                retirerAttenteSansFichier(documentId);
              }}
            >
              {fr("Retirer de la liste")}
            </button>
          ) : null}
        </div>
      )}
    </li>
  );
}
