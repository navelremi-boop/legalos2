import { useState } from "react";
import { IconInfoCircle, IconPlus } from "@tabler/icons-react";
import { fr } from "@/lib/fr";

export type ChambreServiceLue = {
  id: string;
  contactId: string;
  genre: "chambre" | "service";
  nom: string;
  email: string | null;
  telephone: string | null;
  note: string | null;
  revision: number;
};

type Props = {
  contactId: string;
  lignes: readonly ChambreServiceLue[];
  horsLigne?: boolean;
  onAjouter?: (corps: {
    genre: "chambre" | "service";
    nom: string;
    email: string;
    telephone: string;
    note: string;
  }) => Promise<void>;
};

/** Onglet Chambres et services (couche cabinet, jamais écrasée par le référentiel). */
export function FicheChambresServices({ contactId, lignes, horsLigne = false, onAjouter }: Props) {
  const liste = lignes.filter((l) => l.contactId === contactId);
  const [form, setForm] = useState(false);
  const [nom, setNom] = useState("");
  const [email, setEmail] = useState("");
  const [telephone, setTelephone] = useState("");
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");

  return (
    <div data-testid="fiche-chambres-services">
      <div className="sec-t flex items-center justify-between gap-2">
        <span>{fr("Chambres et services")}</span>
        <button
          type="button"
          className="act"
          data-testid="chambres-ajouter"
          disabled={horsLigne || onAjouter === undefined}
          onClick={() => {
            setForm((v) => !v);
            setMessage("");
          }}
        >
          <IconPlus size={14} stroke={1.7} aria-hidden />
          {fr("Ajouter")}
        </button>
      </div>
      {liste.length === 0 ? (
        <p className="text-sm text-encre-muette">{fr("Aucune chambre ni service enregistré.")}</p>
      ) : (
        <div className="ch-liste space-y-2">
          {liste.map((ligne) => (
            <div
              key={ligne.id}
              className="ch grid gap-1 border-b border-filet py-2 text-sm md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.8fr)]"
              data-testid="chambre-ligne"
            >
              <span>
                <b>{fr(ligne.nom)}</b>
                {ligne.note ? <small className="block text-encre-muette">{fr(ligne.note)}</small> : null}
              </span>
              <span>
                {ligne.email ? fr(ligne.email) : (
                  <span className="text-graphite">{fr("Pas d'e-mail")}</span>
                )}
              </span>
              <span>{ligne.telephone ? fr(ligne.telephone) : null}</span>
            </div>
          ))}
        </div>
      )}
      {form ? (
        <div className="mt-3 space-y-2 border border-filet p-3" data-testid="chambres-form">
          <div className="f">
            <label htmlFor="ch-nom">{fr("Nom")}</label>
            <input
              id="ch-nom"
              className="champ w-full"
              value={nom}
              onChange={(e) => {
                setNom(e.target.value);
              }}
            />
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            <div className="f">
              <label htmlFor="ch-mail">{fr("E-mail")}</label>
              <input
                id="ch-mail"
                className="champ w-full"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                }}
              />
            </div>
            <div className="f">
              <label htmlFor="ch-tel">{fr("Téléphone")}</label>
              <input
                id="ch-tel"
                className="champ w-full"
                value={telephone}
                onChange={(e) => {
                  setTelephone(e.target.value);
                }}
              />
            </div>
          </div>
          <div className="f">
            <label htmlFor="ch-note">{fr("Note")}</label>
            <input
              id="ch-note"
              className="champ w-full"
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </div>
          {message !== "" ? <p className="text-sm text-echeance">{fr(message)}</p> : null}
          <div className="flex gap-2">
            <button
              type="button"
              className="creer"
              onClick={() => {
                void (async () => {
                  if (onAjouter === undefined) {
                    setMessage("Ajout indisponible hors ligne pour l'instant.");
                    return;
                  }
                  if (nom.trim() === "") {
                    setMessage("Nom requis.");
                    return;
                  }
                  try {
                    await onAjouter({
                      genre: "chambre",
                      nom: nom.trim(),
                      email: email.trim(),
                      telephone: telephone.trim(),
                      note: note.trim(),
                    });
                    setForm(false);
                    setNom("");
                    setEmail("");
                    setTelephone("");
                    setNote("");
                  } catch (e) {
                    setMessage(e instanceof Error ? e.message : "Enregistrement refusé");
                  }
                })();
              }}
            >
              {fr("Enregistrer")}
            </button>
            <button
              type="button"
              className="bt-f"
              onClick={() => {
                setForm(false);
              }}
            >
              {fr("Annuler")}
            </button>
          </div>
        </div>
      ) : null}
      <p className="mention mt-3 flex gap-2 text-sm text-encre-muette">
        <IconInfoCircle size={14} stroke={1.7} aria-hidden className="mt-0.5 shrink-0" />
        <span>
          {fr(
            "Propre au cabinet : ces informations ne sont jamais écrasées par les mises à jour du référentiel. Une chambre se choisit dans chaque instance d'un dossier.",
          )}
        </span>
      </p>
    </div>
  );
}
