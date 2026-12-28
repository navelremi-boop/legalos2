/**
 * Trace d'une base ouverte par cette page. Elle survit à un rechargement, pas à un arrêt de l'application : présente au
 * chargement, c'est que la page précédente n'a pas rendu sa base.
 */
const CLE = "legalos.base_ouverte";

type Stockage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function creerTraceBase(stockage: () => Stockage) {
  return {
    ouverte(): void {
      stockage().setItem(CLE, "1");
    },
    fermee(): void {
      stockage().removeItem(CLE);
    },
    /** Vrai une seule fois : une relance qui échoue ne recommence pas en boucle. */
    laisseeOuverte(): boolean {
      const laissee = stockage().getItem(CLE) !== null;
      stockage().removeItem(CLE);
      return laissee;
    },
  };
}

export const traceBase = creerTraceBase(() => window.sessionStorage);
