import { useEffect, useState } from "react";
import { Annonce } from "@/coque/Annonce";
import type { SubmitEvent } from "react";
import { ajouterPartie, ecrireContact, lierDossiers } from "@/dossiers/ecrireContact";
import type { NatureContact, RolePartie, TypeClient } from "@/dossiers/ecrireContact";
import { majusculeInitiale } from "@/dossiers/majusculeInitiale";
import { PanneauLateral } from "@/coque/PanneauLateral";
import { fr } from "@/lib/fr";
import { libelleReferenceDossier } from "@/lib/referenceDossier";
import { getPowerSyncDatabase } from "@/sync/database";

function champ(form: FormData, nom: string): string {
  const valeur = form.get(nom);
  return typeof valeur === "string" ? valeur.trim() : "";
}

const ROLES: RolePartie[] = ["client", "adversaire", "confrere"];
const NATURES: NatureContact[] = ["physique", "morale"];
const TYPES: TypeClient[] = ["professionnel", "particulier", "etranger"];

const LIBELLE_ROLE: Record<RolePartie, string> = {
  client: "Client",
  adversaire: "Adversaire",
  confrere: "Confrère",
};

type DossierLien = { id: string; nom: string; reference: string | null };

export function CompleterDossier({ dossierId }: { dossierId: string }) {
  const [message, setMessage] = useState("");
  const [ouvert, setOuvert] = useState(false);
  const [recherche, setRecherche] = useState("");
  const [dossiers, setDossiers] = useState<DossierLien[]>([]);
  const [choisiId, setChoisiId] = useState("");

  useEffect(() => {
    let stop = false;
    void getPowerSyncDatabase()
      .then((database) =>
        database.getAll<DossierLien>("SELECT id, nom, reference FROM dossiers ORDER BY nom"),
      )
      .then((lignes) => {
        if (!stop) setDossiers(lignes);
      })
      .catch(() => {
        if (!stop) setDossiers([]);
      });
    return () => {
      stop = true;
    };
  }, []);

  const trouves = dossiers.filter((ligne) => {
    if (ligne.id === dossierId || recherche.trim() === "") return false;
    const texte = `${ligne.nom} ${ligne.reference ?? ""}`.toLocaleLowerCase("fr-FR");
    return texte.includes(recherche.trim().toLocaleLowerCase("fr-FR"));
  });

  async function ajouter(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formulaire = event.currentTarget;
    const form = new FormData(formulaire);
    const role = champ(form, "role");
    const nom = majusculeInitiale(champ(form, "nom"));
    if (role !== "client" && role !== "adversaire" && role !== "confrere") {
      setMessage(fr("Rôle de partie inconnu."));
      return;
    }
    try {
      let contactId: string | undefined;
      const contactNom = majusculeInitiale(champ(form, "contact_nom"));
      if (contactNom !== "") {
        const nature = champ(form, "nature");
        const typeClient = champ(form, "type_client");
        if (nature !== "physique" && nature !== "morale") {
          setMessage(fr("Nature de contact inconnue."));
          return;
        }
        if (
          typeClient !== "professionnel" &&
          typeClient !== "particulier" &&
          typeClient !== "etranger"
        ) {
          setMessage(fr("Type de client inconnu."));
          return;
        }
        contactId = await ecrireContact({
          nature,
          nom: contactNom,
          siren: champ(form, "siren"),
          numeroTva: champ(form, "numero_tva"),
          typeClient,
        });
      }
      await ajouterPartie(dossierId, role, nom, contactId);
      setMessage(fr("Partie enregistrée."));
      formulaire.reset();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : fr("Enregistrement impossible."));
    }
  }

  async function lier(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formulaire = event.currentTarget;
    const cible = champ(new FormData(formulaire), "lie_a_id") || choisiId;
    if (cible === "") {
      setMessage(fr("Choisissez un dossier par son nom ou sa référence."));
      return;
    }
    try {
      await lierDossiers(dossierId, cible);
      setMessage(fr("Dossiers liés."));
      setRecherche("");
      setChoisiId("");
      formulaire.reset();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : fr("Lien impossible."));
    }
  }

  return (
    <div className="contents" data-testid="panneau-parties">
      <button
        type="button"
        className="bouton-chemise"
        data-testid="panneau-parties-ouvrir"
        aria-expanded={ouvert}
        onClick={() => {
          setOuvert(true);
        }}
      >
        {fr("Parties et dossiers liés")}
      </button>
      <PanneauLateral
        ouvert={ouvert}
        titre="Parties et dossiers liés"
        sousTitre="Ajouter une partie au dossier ou le lier à un autre dossier."
        onFermer={() => {
          setOuvert(false);
        }}
      >
        <div data-testid="completer-dossier">
          <form className="panneau-lateral__section" onSubmit={(event) => void ajouter(event)}>
            <h3 className="feuille-titre mb-3">{fr("Ajouter une partie")}</h3>
            <label className="etiquette-champ" htmlFor="partie-role">
              {fr("Rôle")}
            </label>
            <select
              id="partie-role"
              name="role"
              data-testid="partie-role"
              className="champ mb-3"
              defaultValue="adversaire"
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {fr(LIBELLE_ROLE[role])}
                </option>
              ))}
            </select>
            <label className="etiquette-champ" htmlFor="partie-nom">
              {fr("Nom de la partie")}
            </label>
            <input
              id="partie-nom"
              name="nom"
              required
              data-testid="partie-nom"
              className="champ mb-3"
            />
            <label className="etiquette-champ" htmlFor="contact-nature">
              {fr("Nature")}
            </label>
            <select
              id="contact-nature"
              name="nature"
              data-testid="contact-nature"
              className="champ mb-3"
              defaultValue="morale"
            >
              {NATURES.map((nature) => (
                <option key={nature} value={nature}>
                  {fr(nature === "physique" ? "Personne physique" : "Personne morale")}
                </option>
              ))}
            </select>
            <label className="etiquette-champ" htmlFor="contact-nom">
              {fr("Contact")}
            </label>
            <input
              id="contact-nom"
              name="contact_nom"
              data-testid="contact-nom"
              className="champ mb-3"
            />
            <label className="etiquette-champ" htmlFor="contact-siren">
              {fr("SIREN")}
            </label>
            <input
              id="contact-siren"
              name="siren"
              data-testid="contact-siren"
              className="champ mb-3"
            />
            <label className="etiquette-champ" htmlFor="contact-tva">
              {fr("Numéro de TVA")}
            </label>
            <input
              id="contact-tva"
              name="numero_tva"
              data-testid="contact-tva"
              className="champ mb-3"
            />
            <label className="etiquette-champ" htmlFor="contact-type">
              {fr("Type de client")}
            </label>
            <select
              id="contact-type"
              name="type_client"
              data-testid="contact-type"
              className="champ mb-3"
              defaultValue="professionnel"
            >
              {TYPES.map((type) => (
                <option key={type} value={type}>
                  {fr(type === "etranger" ? "Étranger" : majusculeInitiale(type))}
                </option>
              ))}
            </select>
            <button
              type="submit"
              data-testid="partie-ajouter"
              className="bouton bouton--prim"
            >
              {fr("Ajouter la partie")}
            </button>
          </form>
          <form className="panneau-lateral__section" onSubmit={(event) => void lier(event)}>
            <h3 className="feuille-titre mb-3">{fr("Lier un autre dossier")}</h3>
            <label className="etiquette-champ" htmlFor="lien-recherche">
              {fr("Dossier lié")}
            </label>
            <input
              id="lien-recherche"
              data-testid="lien-recherche"
              value={recherche}
              placeholder={fr("Nom ou référence du dossier")}
              autoComplete="off"
              className="champ"
              onChange={(event) => {
                setRecherche(event.target.value);
                setChoisiId("");
              }}
            />
            <input
              id="lien-cible"
              name="lie_a_id"
              type="hidden"
              data-testid="lien-cible"
              value={choisiId}
              onChange={(event) => {
                setChoisiId(event.target.value);
              }}
            />
            <ul className="choix-dossier__liste mb-3" role="listbox" data-testid="lien-resultats">
              {trouves.slice(0, 8).map((ligne) => (
                <li key={ligne.id} role="presentation">
                  <button
                    type="button"
                    className="choix-dossier__option"
                    role="option"
                    aria-selected={choisiId === ligne.id}
                    data-testid="lien-resultat"
                    onClick={() => {
                      setChoisiId(ligne.id);
                      setRecherche(ligne.nom);
                    }}
                  >
                    {fr(
                      `${majusculeInitiale(ligne.nom)}${ligne.reference ? `, ${libelleReferenceDossier(ligne.reference)}` : ""}`,
                    )}
                  </button>
                </li>
              ))}
            </ul>
            <button
              type="submit"
              data-testid="lien-ajouter"
              className="bouton"
            >
              {fr("Lier les dossiers")}
            </button>
          </form>
          <Annonce
            texte={message}
            succes={message === fr("Partie enregistrée.") || message === fr("Dossiers liés.")}
            testId="completer-message"
          />
        </div>
      </PanneauLateral>
    </div>
  );
}
