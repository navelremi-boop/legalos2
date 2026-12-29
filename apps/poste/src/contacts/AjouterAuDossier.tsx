import { useEffect, useState, type SubmitEvent } from "react";
import { saisieEnregistree } from "@/coque/saisiesEnCours";
import { lireQualites, relierContact, type QualiteChoix } from "@/contacts/relierDossier";
import { PanneauLateral } from "@/coque/PanneauLateral";
import { ChoixDossier } from "@/dossiers/ChoixDossier";
import { lireDossiersChoix } from "@/dossiers/lireDossiersChoix";
import type { DossierChoix } from "@/dossiers/rechercheDossier";
import { fr } from "@/lib/fr";
import { getPowerSyncDatabase } from "@/sync/database";

type AjouterAuDossierProps = {
  contact: { id: string; nom: string };
  onRelie: () => void;
  onFermer: () => void;
};

/** « Ajouter à un dossier » : la fiche existante est reliée avec sa qualité, sur le poste d'abord. */
export function AjouterAuDossier({ contact, onRelie, onFermer }: AjouterAuDossierProps) {
  const [choix, setChoix] = useState<{ dossiers: DossierChoix[]; qualites: QualiteChoix[] } | null>(null);
  const [dossierId, setDossierId] = useState("");
  const [qualiteId, setQualiteId] = useState("");
  const [message, setMessage] = useState<{ texte: string; erreur: boolean } | null>(null);

  useEffect(() => {
    let stop = false;
    Promise.all([lireDossiersChoix(), getPowerSyncDatabase().then(lireQualites)]).then(
      ([dossiers, qualites]) => {
        if (!stop) setChoix({ dossiers, qualites });
      },
      () => {
        if (!stop) setMessage({ texte: "Dossiers et qualités non lus. Fermez ce panneau et rouvrez-le.", erreur: true });
      },
    );
    return () => {
      stop = true;
    };
  }, []);

  async function ajouter(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formulaire = event.currentTarget;
    const dossier = choix?.dossiers.find((ligne) => ligne.id === dossierId);
    const qualite = choix?.qualites.find((ligne) => ligne.id === qualiteId);
    if (dossier === undefined || qualite === undefined) {
      setMessage({ texte: dossier === undefined ? "Choisissez un dossier." : "Choisissez une qualité.", erreur: true });
      return;
    }
    try {
      const effet = await relierContact(await getPowerSyncDatabase(), { contactId: contact.id, dossierId, qualiteId });
      if (effet === "deja") {
        setMessage({ texte: `${contact.nom} est déjà dans « ${dossier.nom} » avec la qualité « ${qualite.libelle} ».`, erreur: false });
        return;
      }
      saisieEnregistree(formulaire);
      setMessage({ texte: `Ajout enregistré : ${contact.nom}, ${qualite.libelle}, dans « ${dossier.nom} ».`, erreur: false });
      onRelie();
    } catch {
      setMessage({ texte: "L'ajout au dossier n'a pas pu être enregistré.", erreur: true });
    }
  }

  return (
    <PanneauLateral
      ouvert
      titre="Ajouter à un dossier"
      sousTitre={`${contact.nom}, avec sa qualité dans ce dossier.`}
      testId="contacts-panneau-dossier"
      onFermer={onFermer}
    >
      <form onSubmit={(event) => void ajouter(event)}>
        <label className="etiquette-champ" htmlFor="contacts-dossier-recherche">
          {fr("Dossier")}
        </label>
        <div className="mb-4">
          <ChoixDossier
            id="contacts-dossier"
            name="dossier_id"
            testId="contacts-dossier-choix"
            dossiers={choix?.dossiers ?? []}
            valeur={dossierId}
            onChange={(id) => {
              setDossierId(id);
              setMessage(null);
            }}
          />
        </div>
        <label className="etiquette-champ" htmlFor="contacts-dossier-qualite">
          {fr("Qualité")}
        </label>
        <select
          id="contacts-dossier-qualite"
          className="champ"
          value={qualiteId}
          onChange={(event) => {
            setQualiteId(event.target.value);
            setMessage(null);
          }}
        >
          <option value="">{fr("Choisir une qualité")}</option>
          {(choix?.qualites ?? []).map((qualite) => (
            <option key={qualite.id} value={qualite.id}>
              {fr(qualite.libelle)}
            </option>
          ))}
        </select>
        <div className="formulaire-actions">
          <button type="submit" className="bouton bouton--prim" data-testid="contacts-dossier-ajouter">
            {fr("Ajouter au dossier")}
          </button>
        </div>
        {message === null ? null : (
          <p
            className={message.erreur ? "message-erreur mt-4" : "message-info mt-4"}
            role={message.erreur ? "alert" : "status"}
            data-testid="contacts-dossier-message"
          >
            {fr(message.texte)}
          </p>
        )}
      </form>
    </PanneauLateral>
  );
}
