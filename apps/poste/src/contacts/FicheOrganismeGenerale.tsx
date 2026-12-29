import { IconLock } from "@tabler/icons-react";
import type { AncienNom } from "@/contacts/lireAnnuaire";
import { formatDateActe } from "@/lib/format";
import { fr } from "@/lib/fr";
import {
  estOrganisme,
  libelleOrganisme,
  libelleRessort,
  type ContactListe,
} from "@/contacts/listeContacts";

function publie(valeur: string | null | undefined): string {
  const t = valeur?.trim() ?? "";
  return t === "" ? fr("Non publié") : fr(t);
}

type Props = {
  contact: ContactListe;
  /** Nom de la cour d'appel de ressort, si déduction univoque. */
  courAppelNom?: string | null;
  anciensNoms: readonly AncienNom[];
};

/** Bloc Général d'une juridiction ou d'une administration (données publiques en lecture seule). */
export function FicheOrganismeGenerale({ contact, courAppelNom, anciensNoms }: Props) {
  if (!estOrganisme(contact)) return null;
  const ressort = libelleRessort(contact.codesInseeRessort);
  const designation =
    contact.organismeGenre === "administration"
      ? (contact.designationProposee?.trim() ?? "")
      : "";

  return (
    <div className="contacts-org" data-testid="fiche-organisme-general">
      {designation !== "" ? (
        <section className="mb-4">
          <h4 className="sec-t">{fr("Désignation dans les actes")}</h4>
          <p className="contacts-desig" data-testid="fiche-designation-admin">
            {fr(designation)}
          </p>
          <p className="text-sm text-encre-muette">
            {contact.designationEtat === "validee"
              ? fr("Désignation validée")
              : fr("Désignation proposée — à valider avant de fusionner un acte")}
          </p>
        </section>
      ) : null}

      {anciensNoms.length > 0 ? (
        <ul className="mb-3 text-sm text-encre-muette" data-testid="fiche-anciens-noms">
          {anciensNoms.map((ligne) => (
            <li key={`${ligne.ancienNom}-${ligne.jusquAu}`}>
              {fr(`Ancien nom : ${ligne.ancienNom}, jusqu'au ${formatDateActe(ligne.jusquAu)}`)}
            </li>
          ))}
        </ul>
      ) : null}

      {contact.statutReferentiel === "retire" ? (
        <p className="mb-3 text-sm" data-testid="fiche-statut-retire">
          {fr("Retiré du référentiel")}
        </p>
      ) : null}

      <div className="sec-t flex items-center gap-2">
        <span>{fr("Données publiques")}</span>
      </div>
      <div className="refbloc" data-testid="fiche-donnees-publiques">
        <div className="rt mb-2 flex flex-wrap items-center gap-2 text-sm">
          <span>
            <b>{fr("Annuaire de l'administration")}</b>
            {fr(", synchronisé par l'instance")}
          </span>
          <span className="verrou inline-flex items-center gap-1">
            <IconLock size={12} stroke={1.7} aria-hidden />
            {fr("Mises à jour automatiques, non modifiables")}
          </span>
        </div>
        <dl className="grid gap-2 text-sm md:grid-cols-3">
          <div>
            <dt>{fr("Nature")}</dt>
            <dd>{fr(libelleOrganisme(contact))}</dd>
          </div>
          <div>
            <dt>{fr("Adresse")}</dt>
            <dd className={contact.adresseNormalisee ? undefined : "manque"}>
              {publie(contact.adresseNormalisee)}
            </dd>
          </div>
          <div>
            <dt>{fr("Téléphone")}</dt>
            <dd className={contact.telephonePublic ? undefined : "manque"}>
              {publie(contact.telephonePublic)}
            </dd>
          </div>
          <div>
            <dt>{fr("E-mail")}</dt>
            <dd className={contact.emailPublic ? undefined : "manque"}>
              {publie(contact.emailPublic)}
            </dd>
          </div>
          <div>
            <dt>{fr("Site")}</dt>
            <dd className={contact.sitePublic ? undefined : "manque"}>
              {publie(contact.sitePublic)}
            </dd>
          </div>
          <div className="md:col-span-3">
            <dt>{fr("Horaires")}</dt>
            <dd className={contact.horairesPhrase ? undefined : "manque"}>
              {contact.horairesPhrase?.trim()
                ? fr(contact.horairesPhrase)
                : fr("Non publiés")}
            </dd>
          </div>
          {contact.organismeGenre === "juridiction" ? (
            <div>
              <dt>{fr("Ressort")}</dt>
              <dd className={ressort ? undefined : "manque"}>
                {ressort !== null ? fr(ressort) : fr("Non publié par le référentiel")}
              </dd>
            </div>
          ) : null}
          {courAppelNom ? (
            <div className="md:col-span-2">
              <dt>{fr("Cour d'appel du ressort")}</dt>
              <dd>{fr(courAppelNom)}</dd>
            </div>
          ) : null}
        </dl>
      </div>
    </div>
  );
}
