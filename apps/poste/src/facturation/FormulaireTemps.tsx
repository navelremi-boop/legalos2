import { useEffect, useRef, useState } from "react";
import { saisieEnregistree } from "@/coque/saisiesEnCours";
import { formatDuree, formatMontant } from "@/lib/format";
import { lireDuree } from "@/facturation/lireDuree";
import { ChoixDossier } from "@/dossiers/ChoixDossier";
import type { SubmitEvent } from "react";
import { apiUrl } from "@/lib/auth/client";
import { aujourdhuiParis } from "@/lib/jourParis";
import { fr } from "@/lib/fr";
import { assurerJetonAcces, refusSansJeton } from "@/lib/session/rafraichir";
import {
  centimesDepuisEuros,
  chargerTauxHorairesScopes,
  enregistrerTemps,
  eurosDepuisCentimes,
  htTempsCentimes,
} from "@/facturation/ecrireTemps";
import { resoudreTauxHoraire } from "@/facturation/tauxHoraire";
import { alerteDuDossier, lireConventions } from "@/conventions/stockConvention";
import { ecrireDiligenceLocale } from "@/diligences/ecrireDiligence";
import { attendreFileEnvoiVide } from "@/facturation/attendreEnvoi";
import { parserDateDiligence } from "@/diligences/saisie";
import { quantiteVersMilli } from "@/diligences/calculs";
import { utilisateurCourant } from "@/lib/session/utilisateurCourant";
import { getPowerSyncDatabase } from "@/sync/database";
import { messageErreurHttp } from "@/messagerie/erreursHttp";

/** Corps JSON d'une réponse, ou null s'il est vide ou illisible. */
async function lireJson(reponse: Response): Promise<unknown> {
  try {
    return await reponse.json();
  } catch {
    return null;
  }
}

function champ(form: FormData, nom: string): string {
  const valeur = form.get(nom);
  return typeof valeur === "string" ? valeur.trim() : "";
}

type DossierOption = { id: string; nom: string };

type TypeOption = {
  id: string;
  code: string;
  libelle: string;
  categorie: string;
  prix_defaut_centimes: number;
};

type BrouillonLocal = {
  factureId: string;
  tempsId: string;
  dossierId: string;
  minutes: number;
  libelle: string;
  ht: number;
  taux: number;
};

/**
 * Saisie de temps hors ligne sur un dossier existant.
 * Le numéro de facture reste nul jusqu'à la validation serveur.
 */
export function FormulaireTemps({
  instanceUrl,
  dossierIdPrefere,
}: {
  instanceUrl: string;
  /** Pré-sélectionne le dossier ouvert (barre d'actions / chronomètre). */
  dossierIdPrefere?: string | null;
}) {
  const [message, setMessage] = useState("");
  const [brouillon, setBrouillon] = useState<BrouillonLocal | null>(null);
  const [alertePour, setAlertePour] = useState<string | null>(null);
  const [modeFacture, setModeFacture] = useState<string | null>(null);
  const [cii, setCii] = useState("");
  const [dossiers, setDossiers] = useState<DossierOption[]>([]);
  const [types, setTypes] = useState<TypeOption[]>([]);
  const [typeId, setTypeId] = useState("");
  const [tauxSuggere, setTauxSuggere] = useState<number | null>(null);
  const [dossierChoisi, setDossierChoisi] = useState(dossierIdPrefere ?? "");
  const [apercu, setApercu] = useState<{ minutes: number | null; ht: number | null; taux: number | null } | null>(null);
  const tauxTouche = useRef(false);
  const typeChoisi = types.find((t) => t.id === typeId);
  const estTemps = (typeChoisi?.code ?? "temps_passe") === "temps_passe";

  function relireApercu(formulaire: HTMLFormElement) {
    tauxTouche.current = true;
    const donnees = new FormData(formulaire);
    const saisie = donnees.get("minutes");
    const minutes = lireDuree(typeof saisie === "string" ? saisie : "");
    const tauxBrut = donnees.get("taux_euros");
    const taux = centimesDepuisEuros(typeof tauxBrut === "string" ? tauxBrut : "");
    if (taux === null) {
      setApercu(null);
      return;
    }
    setApercu({
      minutes,
      ht: minutes === null ? null : htTempsCentimes(minutes, taux),
      taux,
    });
  }

  useEffect(() => {
    let annule = false;
    async function charger() {
      const database = await getPowerSyncDatabase();
      const lignes = await database.getAll<DossierOption>(
        "SELECT id, nom FROM dossiers ORDER BY nom COLLATE NOCASE",
      );
      const typesActifs = await database.getAll<TypeOption>(
        `SELECT id, code, libelle, categorie, prix_defaut_centimes
         FROM types_diligence WHERE actif = 1 ORDER BY categorie, libelle`,
      );
      if (!annule) {
        setDossiers(lignes);
        setTypes(typesActifs);
        setTypeId((actuel) => {
          if (actuel && typesActifs.some((t) => t.id === actuel)) return actuel;
          return typesActifs.find((t) => t.code === "temps_passe")?.id ?? typesActifs[0]?.id ?? "";
        });
      }
    }
    void charger();
    const timer = window.setInterval(() => {
      void charger();
    }, 800);
    return () => {
      annule = true;
      window.clearInterval(timer);
    };
  }, []);

  const dossierSelect =
    dossiers.length === 0
      ? dossierChoisi || dossierIdPrefere || ""
      : dossiers.some((d) => d.id === dossierChoisi)
        ? dossierChoisi
        : dossierIdPrefere && dossiers.some((d) => d.id === dossierIdPrefere)
          ? dossierIdPrefere
          : "";

  useEffect(() => {
    if (dossierSelect === "") {
      if (!tauxTouche.current) {
        setTauxSuggere(null);
        setApercu({ minutes: null, ht: null, taux: null });
      }
      return;
    }
    let annule = false;
    async function suggererTaux() {
      const database = await getPowerSyncDatabase();
      const scopes = await chargerTauxHorairesScopes(database, {
        dossierId: dossierSelect,
        intervenantId: utilisateurCourant(),
      });
      const resolu = resoudreTauxHoraire({ ...scopes, contexte: "automatique" });
      const taux = resolu.ok ? resolu.centimes : null;
      if (!annule && !tauxTouche.current) {
        setTauxSuggere(taux);
        setApercu({ minutes: null, ht: null, taux });
      }
    }
    void suggererTaux();
    return () => {
      annule = true;
    };
  }, [dossierSelect]);

  useEffect(() => {
    if (dossierSelect === "") return;
    let stop = false;
    void lireConventions(dossierSelect).then((lignes) => {
      if (stop) return;
      const signee = lignes.find((ligne) => ligne.statut === "signee");
      setModeFacture(signee?.mode ?? null);
      setAlertePour(alerteDuDossier(lignes, aujourdhuiParis()) ? dossierSelect : null);
    });
    return () => {
      stop = true;
    };
  }, [dossierSelect]);
  const tauxAffiche = apercu?.taux ?? tauxSuggere;
  const alerteFacture = alertePour === dossierSelect && dossierSelect !== "";

  /** Les refus reviennent en phrases ; ici, ce qui interrompt la commande : réseau coupé ou base du poste. */
  function lancer(commande: Promise<void>, phrase: string) {
    commande.catch(() => {
      setMessage(fr(phrase));
    });
  }

  async function soumettre(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formulaire = event.currentTarget;
    const form = new FormData(formulaire);
    const libelle = champ(form, "libelle");
    const dossierId = champ(form, "dossier_id");
    const dateBrute = champ(form, "date_diligence") || "aujourd'hui";
    const typeChoisiForm = types.find((t) => t.id === (champ(form, "type_id") || typeId));
    if (!typeChoisiForm) {
      setMessage(fr("Choisissez un type de diligence."));
      return;
    }
    if (libelle.length === 0) {
      setMessage(fr("Saisissez une description."));
      return;
    }
    if (dossierId.length === 0) {
      setMessage(fr("Choisissez un dossier existant."));
      return;
    }
    const existe = dossiers.some((d) => d.id === dossierId);
    if (!existe) {
      setMessage(fr("Dossier introuvable dans la base locale."));
      return;
    }
    const date = parserDateDiligence(dateBrute);
    if (!date.ok) {
      setMessage(fr(date.message));
      return;
    }

    if (typeChoisiForm.code === "temps_passe") {
      const minutes = lireDuree(champ(form, "minutes"));
      const tauxSaisi = centimesDepuisEuros(champ(form, "taux_euros"));
      if (minutes === null) {
        setMessage(fr("Saisissez une durée."));
        return;
      }
      const databasePourTaux = await getPowerSyncDatabase();
      const intervenantId = utilisateurCourant();
      const scopes = await chargerTauxHorairesScopes(databasePourTaux, {
        dossierId,
        intervenantId,
      });
      const resolu = resoudreTauxHoraire({
        saisiCentimes: tauxSaisi,
        ...scopes,
        contexte: "formulaire",
      });
      if (!resolu.ok) {
        setMessage(fr(resolu.message));
        return;
      }
      const taux = resolu.centimes;
      const ht = htTempsCentimes(minutes, taux);
      if (ht <= 0) {
        setMessage(fr("Montant calculé nul."));
        return;
      }
      const database = databasePourTaux;
      const ecrit = await enregistrerTemps(database, {
        dossierId,
        minutes,
        libelle,
        tauxCentimesHeure: taux,
        intervenantId,
      });
      if (!ecrit.ok) {
        setMessage(fr(ecrit.message));
        return;
      }
      const miroir = await ecrireDiligenceLocale({
        dossierId,
        dateDiligence: date.iso,
        typeId: typeChoisiForm.id,
        quantiteMilli: minutes * 1_000,
        prixUnitaireCentimes: taux,
        description: libelle,
        diligenceId: ecrit.tempsId,
        tempsId: ecrit.tempsId,
        origine: "saisie",
        intervenantId,
      });
      if (!miroir.ok) {
        setMessage(fr(miroir.message));
        return;
      }
      setBrouillon({
        factureId: ecrit.factureId,
        tempsId: ecrit.tempsId,
        dossierId,
        minutes,
        libelle,
        ht,
        taux,
      });
      setCii("");
      setMessage("sans numéro");
      formulaire.reset();
      saisieEnregistree(formulaire);
      return;
    }

    const quantiteBrute = champ(form, "quantite");
    const q = Number(quantiteBrute.replace(",", "."));
    const milli = quantiteVersMilli(q);
    if (milli === null) {
      setMessage(fr("Quantité invalide (trois décimales au plus)."));
      return;
    }
    const prix =
      centimesDepuisEuros(champ(form, "prix_euros")) ?? typeChoisiForm.prix_defaut_centimes;
    const dil = await ecrireDiligenceLocale({
      dossierId,
      dateDiligence: date.iso,
      typeId: typeChoisiForm.id,
      quantiteMilli: milli,
      prixUnitaireCentimes: prix,
      description: libelle,
      origine: "saisie",
      intervenantId: utilisateurCourant(),
    });
    if (!dil.ok) {
      setMessage(fr(dil.message));
      return;
    }
    setBrouillon(null);
    setMessage(fr("Diligence enregistrée."));
    formulaire.reset();
    saisieEnregistree(formulaire);
  }

  async function validerEnLigne() {
    if (!brouillon) {
      setMessage(fr("Enregistrez d'abord le temps hors ligne."));
      return;
    }
    const jeton = await assurerJetonAcces();
    if (!jeton) {
      setMessage(fr(refusSansJeton().message));
      return;
    }
    if (!(await attendreFileEnvoiVide(await getPowerSyncDatabase()))) {
      setMessage(fr("La saisie n'est pas encore arrivée à l'instance. Réessayez dans un instant."));
      return;
    }
    const entetes = {
      authorization: `Bearer ${jeton}`,
      "content-type": "application/json",
    };
    // Pas de création de dossier : le serveur refuse si le dossier est absent.
    const cree = await fetch(apiUrl(instanceUrl, "/factures"), {
      method: "POST",
      headers: entetes,
      // Le taux de TVA vient de l'identité du cabinet (Réglages) ; le serveur le lit, le poste ne l'invente pas.
      body: JSON.stringify({
        id: brouillon.factureId,
        dossier_id: brouillon.dossierId,
        lignes: [
          {
            libelle: brouillon.libelle,
            nature: "honoraires",
            montant_ht_centimes: brouillon.ht,
          },
        ],
      }),
    });
    if (!cree.ok) {
      // Le serveur nomme la cause en français (dossier introuvable, client à désigner, objet trop long…).
      setMessage(fr(messageErreurHttp(cree.status, await lireJson(cree))));
      return;
    }
    const validee = await fetch(apiUrl(instanceUrl, `/factures/${brouillon.factureId}/valider`), {
      method: "POST",
      headers: entetes,
    });
    const corps = await lireJson(validee);
    const numero = (corps as { numero?: unknown } | null)?.numero;
    if (!validee.ok || typeof numero !== "number") {
      // Identité du cabinet incomplète, fiche du client à compléter, client absent ou multiple : le message du serveur
      // dit quoi renseigner, et où.
      setMessage(fr(messageErreurHttp(validee.status, corps)));
      return;
    }
    const xml = await fetch(apiUrl(instanceUrl, `/factures/${brouillon.factureId}/cii`), {
      headers: { authorization: `Bearer ${jeton}` },
    });
    const texte = await xml.text();
    if (!xml.ok) {
      setMessage(fr("Factur-X indisponible."));
      return;
    }
    const database = await getPowerSyncDatabase();
    await database.execute("UPDATE brouillons_facture SET numero = ? WHERE id = ?", [
      numero,
      brouillon.factureId,
    ]);
    setCii(texte);
    setMessage(`numéro ${String(numero)}`);
  }

  return (
    <form
      className="temps-formulaire"
      onSubmit={(event) => {
        lancer(soumettre(event), "La saisie n'a pas pu être enregistrée sur ce poste.");
      }}
      onInput={(event) => {
        relireApercu(event.currentTarget);
      }}
    >
      <h2 className="feuille-titre mb-3">{fr("Saisir une diligence")}</h2>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem_minmax(0,1fr)]">
        <div>
          <label className="etiquette-champ" htmlFor="temps-dossier-recherche">
            {fr("Dossier")}
          </label>
          <ChoixDossier
            id="temps-dossier"
            name="dossier_id"
            testId="temps-dossier"
            dossiers={dossiers}
            valeur={dossierSelect}
            onChange={setDossierChoisi}
            required
          />
        </div>
        <div>
          <label className="etiquette-champ" htmlFor="temps-date">
            {fr("Date")}
          </label>
          <input
            id="temps-date"
            name="date_diligence"
            type="text"
            defaultValue="aujourd'hui"
            placeholder={fr("aujourd'hui, hier, j/m/aaaa")}
            className="champ w-full"
            data-testid="temps-date"
          />
        </div>
        <div>
          <label className="etiquette-champ" htmlFor="temps-type">
            {fr("Type")}
          </label>
          <select
            id="temps-type"
            name="type_id"
            className="champ w-full"
            data-testid="temps-type"
            value={typeId}
            onChange={(event) => {
              setTypeId(event.target.value);
            }}
            required
          >
            {types.map((t) => (
              <option key={t.id} value={t.id}>
                {fr(t.libelle)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <label className="etiquette-champ mt-3" htmlFor="temps-libelle">
        {fr("Description")}
      </label>
      <input
        id="temps-libelle"
        name="libelle"
        required
        placeholder={fr("Ce que vous avez fait")}
        className="champ mb-3 w-full"
      />
      {estTemps ? (
        <div className="mb-3 grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
          <div>
            <label className="etiquette-champ" htmlFor="temps-minutes">
              {fr("Durée")}
            </label>
            <input
              id="temps-minutes"
              name="minutes"
              type="text"
              required
              placeholder={fr("1 h 30, 45 min ou 0,75")}
              className="champ w-full"
            />
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="etiquette-champ mb-0" htmlFor="temps-taux">
              {fr("Taux, euros par heure")}
            </label>
            <input
              key={tauxSuggere ?? "aucun"}
              id="temps-taux"
              name="taux_euros"
              type="text"
              inputMode="decimal"
              required
              placeholder={fr("60 ou 60,50")}
              defaultValue={tauxSuggere === null ? "" : eurosDepuisCentimes(tauxSuggere)}
              className="champ w-28"
            />
          </div>
        </div>
      ) : (
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label className="etiquette-champ" htmlFor="temps-quantite">
              {fr("Quantité")}
            </label>
            <input
              id="temps-quantite"
              name="quantite"
              type="text"
              required
              className="champ w-full"
              data-testid="temps-quantite"
            />
          </div>
          <div>
            <label className="etiquette-champ" htmlFor="temps-prix">
              {fr("Prix unitaire, euros")}
            </label>
            <input
              id="temps-prix"
              name="prix_euros"
              type="text"
              inputMode="decimal"
              className="champ w-full"
              data-testid="temps-prix"
              defaultValue={
                typeChoisi && typeChoisi.prix_defaut_centimes > 0
                  ? eurosDepuisCentimes(typeChoisi.prix_defaut_centimes)
                  : ""
              }
            />
          </div>
        </div>
      )}
      <p className="mb-3 text-[length:var(--font-size-dense)] text-graphite" data-testid="temps-apercu">
        {apercu !== null && apercu.minutes !== null && apercu.ht !== null && apercu.taux !== null
          ? fr(
              `${formatDuree(apercu.minutes * 60)}, ${formatMontant(apercu.ht)}, taux ${formatMontant(apercu.taux)} par heure, figé à l'enregistrement`,
            )
          : fr(
              tauxAffiche === null
                ? "Durées acceptées : 1 h 30, 45 min, 0,75. Aucun taux horaire n'est enregistré : indiquez-le dans le champ ci-dessus."
                : `Durées acceptées : 1 h 30, 45 min, 0,75. Taux ${formatMontant(tauxAffiche)} par heure.`,
            )}
      </p>
      {modeFacture ? (
        <p className="mb-3 text-[length:var(--font-size-dense)]" data-testid="convention-mode-facture">
          {fr(
            modeFacture === "forfait"
              ? "Honoraires au forfait."
              : modeFacture === "resultat"
                ? "Honoraires au résultat complémentaire."
                : "Honoraires au temps passé.",
          )}
        </p>
      ) : null}
      {alerteFacture ? (
        <p className="message-info mb-3" data-testid="alerte-convention-facture" role="status">
          {fr("Aucune convention d'honoraires signée.")}
        </p>
      ) : null}
      <button
        type="submit"
        className="bouton bouton--prim"
      >
        {fr("Enregistrer")}
      </button>
      {brouillon !== null ? (
        <button
          id="valider-facture"
          type="button"
          className="bouton ml-2"
          onClick={() => {
            lancer(validerEnLigne(), "La validation n'a pas abouti. Vérifiez la facture dans Facturation avant de recommencer.");
          }}
        >
          {fr("Valider")}
        </button>
      ) : null}
      <p className="mt-2 text-[length:var(--font-size-dense)] text-encre" data-testid="brouillon-hors-ligne">
        {message}
      </p>
      <pre className="sr-only" data-testid="facture-cii">
        {cii}
      </pre>
    </form>
  );
}
