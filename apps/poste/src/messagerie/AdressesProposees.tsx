import { useEffect, useState } from "react";
import { IconPlus } from "@tabler/icons-react";
import { fr } from "@/lib/fr";
import type { Destinataire } from "@/messagerie/adressesRedaction";
import type { Correspondant } from "@/messagerie/correspondants";
import { lireCorrespondants } from "@/messagerie/lireCorrespondants";

type AdressesProposeesProps = {
  dossierId: string | null;
  autres: readonly Destinataire[];
  /** Destinataires du message, tous champs confondus : ils ne sont plus proposés. */
  presents: readonly Destinataire[];
  onAjouter: (destinataire: Destinataire) => void;
};

/**
 * Sous le champ « À » : le client et le confrère adverse du dossier, les autres adresses du contact. Un clic les ajoute ;
 * rien n'est destinataire d'office, un mail au client ne doit pas partir au confrère.
 */
export function AdressesProposees({ dossierId, autres, presents, onAjouter }: AdressesProposeesProps) {
  const [lus, setLus] = useState<{ dossierId: string; correspondants: Correspondant[] | null } | null>(null);

  useEffect(() => {
    if (dossierId === null) return;
    let stop = false;
    lireCorrespondants(dossierId).then(
      (correspondants) => {
        if (!stop) setLus({ dossierId, correspondants });
      },
      () => {
        if (!stop) setLus({ dossierId, correspondants: null });
      },
    );
    return () => {
      stop = true;
    };
  }, [dossierId]);

  const duDossier = dossierId !== null && lus?.dossierId === dossierId ? lus.correspondants : [];
  const deja = new Set(presents.map((destinataire) => destinataire.adresse.toLowerCase()));
  const proposees = [
    ...(duDossier ?? []).flatMap(({ libelle, destinataire }) => (destinataire === null ? [] : [{ libelle, destinataire }])),
    ...autres.map((destinataire) => ({ libelle: destinataire.nom, destinataire })),
  ].filter(({ destinataire }) => !deja.has(destinataire.adresse.toLowerCase()));
  const phrases =
    duDossier === null
      ? ["Client et confrère du dossier non lus."]
      : dossierId !== null && lus !== null && duDossier.length === 0
        ? ["Ni client ni confrère adverse dans ce dossier."]
        : duDossier.filter(({ destinataire }) => destinataire === null).map(({ libelle }) => `${libelle} : aucune adresse connue.`);
  if (proposees.length === 0 && phrases.length === 0) return null;

  return (
    <div className="mails-redac__champ" data-testid="redac-propositions">
      <span className="mails-redac__l">{fr("Proposés")}</span>
      <span className="mails-redac__puces">
        {proposees.map(({ libelle, destinataire }) => (
          <button
            key={destinataire.adresse}
            type="button"
            className="mails-redac__proposition"
            data-testid="redac-proposition"
            data-adresse={destinataire.adresse}
            aria-label={fr(`Ajouter ${libelle}, ${destinataire.adresse}`)}
            onClick={() => {
              onAjouter(destinataire);
            }}
          >
            <IconPlus size={14} stroke={1.8} aria-hidden />
            <span>
              {fr(libelle)}
              <small>{destinataire.adresse}</small>
            </span>
          </button>
        ))}
        {phrases.map((phrase) => (
          <span key={phrase} className="text-graphite">
            {fr(phrase)}
          </span>
        ))}
      </span>
      <span />
    </div>
  );
}
