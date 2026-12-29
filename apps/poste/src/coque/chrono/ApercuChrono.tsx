import { fr } from "@/lib/fr";
import { TexteReferences } from "@/coque/TexteReferences";
import { extensionPiece } from "@/messagerie/listeMails";
import type { ChronoItem } from "./types";
import { IconeEncart } from "./icones";

/** Pièces jointes nommées ; les autres se comptent. */
const PIECES_NOMMEES = 3;

type ApercuChronoProps = {
  item: ChronoItem;
};

export function ApercuChrono({ item }: ApercuChronoProps) {
  const { apercu, type } = item;
  const pieces = apercu.piecesJointes ?? [];
  const autresPieces = pieces.length - PIECES_NOMMEES;
  const pourcent =
    apercu.progres !== undefined ? Math.round(apercu.progres * 100) : undefined;

  return (
    <div
      className="chrono-apercu"
      data-testid="chrono-apercu"
      data-type={type}
      role="region"
      aria-label={fr("Aperçu")}
    >
      <div className="chrono-apercu__tete">
        <span className="chrono-apercu__mono" aria-hidden>
          {apercu.mono}
        </span>
        <div className="chrono-apercu__qui">
          <b>{fr(apercu.qui)}</b>
          <span>{fr(apercu.sousTitre)}</span>
        </div>
        <span className="chrono-apercu__quand">{fr(apercu.quand)}</span>
      </div>

      <p className="chrono-apercu__titre"><TexteReferences texte={apercu.titre} /></p>

      {apercu.corps !== undefined && apercu.corps.length > 0 ? (
        <div className="chrono-apercu__corps" data-testid="chrono-apercu-corps">
          {apercu.corps.map((paragraphe, index) => (
            <p key={index}>{fr(paragraphe)}</p>
          ))}
        </div>
      ) : null}

      {apercu.chiffres !== undefined ? (
        <>
          <div className="chrono-chiffres" data-testid="chrono-apercu-chiffres">
            {apercu.chiffres.map((c) => (
              <div key={c.libelle}>
                <span>{fr(c.libelle)}</span>
                <b>{fr(c.valeur)}</b>
              </div>
            ))}
          </div>
          {apercu.progres !== undefined ? (
            <>
              <div
                className="chrono-progres"
                role="progressbar"
                aria-valuenow={pourcent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={fr("Part encaissée")}
              >
                <i style={{ width: `${String(pourcent)}%` }} />
              </div>
              <p className="chrono-progres__libelle">
                {fr(`${String(pourcent)} % encaissé`)}
              </p>
            </>
          ) : null}
        </>
      ) : null}

      {pieces.length > 0 ? (
        <div className="chrono-pj" data-testid="chrono-apercu-pj">
          {pieces.slice(0, PIECES_NOMMEES).map((nom, index) => {
            const extension = extensionPiece(nom);
            return (
              <span key={index} className="chrono-fichier">
                {extension === "" ? null : <i>{extension}</i>}
                <span>{fr(extension === "" ? nom : nom.slice(0, -extension.length - 1))}</span>
              </span>
            );
          })}
          {autresPieces > 0 ? (
            <span className="chrono-fichier chrono-fichier--plus">
              {fr(`+ ${String(autresPieces)} ${autresPieces > 1 ? "autres" : "autre"}`)}
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        className="chrono-encart"
        data-testid="chrono-encart"
        data-variante={apercu.encart.variante}
      >
        <IconeEncart variante={apercu.encart.variante} />
        <div className="min-w-0 flex-1">
          <b>{fr(apercu.encart.titre)}</b>
          <TexteReferences texte={apercu.encart.detail} />
        </div>
      </div>
    </div>
  );
}
