import { useEffect, useState } from "react";
import { saisieEnregistree } from "@/coque/saisiesEnCours";
import {
  LIBELLES_IDENTITE,
  identiteVide,
  validerIdentite,
  type ChampIdentite,
  type IdentiteCabinet,
  type IdentiteLue,
} from "@/identite/identiteCabinet";
import { enregistrerIdentiteCabinet, lireIdentiteCabinet } from "@/identite/identiteCabinetApi";
import { fr } from "@/lib/fr";

type PanneauIdentiteCabinetProps = {
  instanceUrl: string;
  horsLigne: boolean;
};

/** Rangées du formulaire : les champs d'une rangée s'affichent côte à côte. */
const RANGEES: readonly (readonly ChampIdentite[])[] = [
  ["denomination", "forme_juridique"],
  ["siren", "numero_tva"],
  ["adresse_ligne"],
  ["code_postal", "ville", "pays"],
  ["iban", "bic"],
  ["regime_tva"],
  ["delai_paiement_jours", "taux_tva_pourcent"],
  ["mentions_paiement"],
];

/**
 * Identité du cabinet pour ses factures : vendeur des Factur-X, conditions de paiement et taux de TVA du cabinet.
 * Une facture ne se valide que si les mentions exigées sont renseignées ; le panneau dit lesquelles manquent.
 * Lecture et écriture en ligne.
 */
export function PanneauIdentiteCabinet({ instanceUrl, horsLigne }: PanneauIdentiteCabinetProps) {
  const [lue, setLue] = useState<IdentiteLue | null>(null);
  const [saisie, setSaisie] = useState<IdentiteCabinet>(identiteVide);
  const [erreurs, setErreurs] = useState<Partial<Record<ChampIdentite, string>>>({});
  const [message, setMessage] = useState<{ texte: string; erreur: boolean } | null>(null);
  const [enCours, setEnCours] = useState(false);

  useEffect(() => {
    if (horsLigne) return;
    let stop = false;
    void lireIdentiteCabinet(instanceUrl).then((resultat) => {
      if (stop) return;
      if (resultat.ok) {
        setLue(resultat.lue);
        setSaisie(resultat.lue.identite);
        setMessage(null);
      } else {
        setMessage({ texte: resultat.message, erreur: true });
      }
    });
    return () => {
      stop = true;
    };
  }, [horsLigne, instanceUrl]);

  const modifier = (champ: ChampIdentite, valeur: string) => {
    setSaisie((etat) => ({ ...etat, [champ]: valeur }));
    setMessage(null);
  };

  const soumettre = (formulaire: HTMLFormElement) => {
    if (horsLigne || enCours || lue === null) return;
    const trouvees = validerIdentite(saisie);
    setErreurs(trouvees);
    const premiere = Object.values(trouvees)[0];
    if (premiere !== undefined) {
      setMessage({ texte: premiere, erreur: true });
      return;
    }
    setEnCours(true);
    void enregistrerIdentiteCabinet(instanceUrl, lue, saisie).then((resultat) => {
      setEnCours(false);
      if (resultat.ok) {
        setLue(resultat.lue);
        setSaisie(resultat.lue.identite);
        saisieEnregistree(formulaire);
        setMessage({ texte: "Identité du cabinet enregistrée.", erreur: false });
      } else {
        setMessage({ texte: resultat.message, erreur: true });
      }
    });
  };

  /** Tant que ni l'identité ni une erreur n'est arrivée. */
  const chargement = !horsLigne && lue === null && message === null;
  const desactive = horsLigne || enCours || lue === null;
  return (
    <section data-testid="identite-cabinet" className="space-y-3">
      <h2 className="feuille-titre">{fr("Identité du cabinet")}</h2>
      <p className="max-w-[var(--lecture-max)] text-[length:var(--font-size-dense)] text-graphite">
        {fr(
          "Ces mentions figurent sur les factures du cabinet comme vendeur, avec le taux de TVA du cabinet. Une facture ne se valide que si elles sont toutes renseignées.",
        )}
      </p>
      {horsLigne ? (
        <p className="message-info" role="status" data-testid="identite-cabinet-hors-ligne">
          {fr("Hors ligne : l'identité du cabinet se lit et se modifie en ligne seulement.")}
        </p>
      ) : null}
      {chargement ? (
        <p className="message-info" role="status">
          {fr("Chargement de l'identité du cabinet.")}
        </p>
      ) : null}
      {lue !== null && !lue.complete ? (
        <p className="message-info" role="status" data-testid="identite-cabinet-manquants">
          {fr(`Pour valider une facture, il manque : ${lue.manquants.join(", ")}.`)}
        </p>
      ) : null}
      {lue?.complete === true ? (
        <p className="message-info" role="status" data-testid="identite-cabinet-complete">
          {fr("Identité complète : les factures peuvent être validées.")}
        </p>
      ) : null}
      <form
        className="profil-formulaire"
        data-testid="identite-cabinet-formulaire"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          soumettre(event.currentTarget);
        }}
      >
        {RANGEES.map((rangee) => (
          <div key={rangee.join("-")} className="profil-formulaire__ligne">
            {rangee.map((champ) => (
              <div key={champ}>
                <label className="etiquette-champ" htmlFor={`identite-cabinet-${champ}`}>
                  {fr(LIBELLES_IDENTITE[champ])}
                </label>
                {champ === "regime_tva" ? (
                  <select
                    id={`identite-cabinet-${champ}`}
                    className="champ w-full"
                    data-testid={`identite-cabinet-${champ}`}
                    disabled={desactive}
                    aria-invalid={erreurs[champ] !== undefined}
                    value={saisie.regime_tva}
                    onChange={(event) => {
                      modifier(champ, event.target.value);
                    }}
                  >
                    <option value="normal">{fr("Régime normal")}</option>
                    <option value="franchise">{fr("Franchise en base (art. 293 B)")}</option>
                  </select>
                ) : (
                  <input
                    id={`identite-cabinet-${champ}`}
                    className="champ w-full"
                    data-testid={`identite-cabinet-${champ}`}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={desactive}
                    aria-invalid={erreurs[champ] !== undefined}
                    inputMode={
                      champ === "delai_paiement_jours"
                        ? "numeric"
                        : champ === "taux_tva_pourcent"
                          ? "decimal"
                          : undefined
                    }
                    placeholder={champ === "taux_tva_pourcent" ? fr("20 ou 5,5") : undefined}
                    value={saisie[champ]}
                    onChange={(event) => {
                      modifier(champ, event.target.value);
                    }}
                  />
                )}
              </div>
            ))}
          </div>
        ))}
        {message !== null ? (
          <p
            className={message.erreur ? "message-erreur" : "message-info"}
            role={message.erreur ? "alert" : "status"}
            data-testid="identite-cabinet-message"
          >
            {fr(message.texte)}
          </p>
        ) : null}
        <div className="profil-formulaire__pied">
          <button
            type="submit"
            className="bouton bouton--prim"
            data-testid="identite-cabinet-enregistrer"
            disabled={desactive}
          >
            {fr("Enregistrer")}
          </button>
        </div>
      </form>
    </section>
  );
}