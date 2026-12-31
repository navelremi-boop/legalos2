/** Flux de synchronisation PowerSync, lu comme le poste le lit (POST /sync/stream, NDJSON), et resté ouvert. */

/**
 * @param {string} instance racine de l'instance
 * @param {string} jeton accès de l'utilisateur
 * @returns {{ attendre: (condition: (etat: object) => unknown, delaiMs?: number) => Promise<number>, fermer: () => void }}
 *   `attendre` rend la durée en ms depuis son appel ; il échoue avec l'erreur du service si le flux se ferme.
 */
export function ouvrirFlux(instance, jeton) {
  const controle = new AbortController();
  /** seaux du dernier point de contrôle ; lignes reçues, `table:id` par seau ; `complet` : tout est arrivé. */
  const etat = { seaux: new Set(), lignes: new Map(), complet: false, erreur: null };

  function recevoir(message) {
    if (message.checkpoint) {
      etat.seaux = new Set(message.checkpoint.buckets.map((s) => s.bucket));
      etat.complet = false;
    } else if (message.checkpoint_diff) {
      for (const seau of message.checkpoint_diff.updated_buckets) etat.seaux.add(seau.bucket);
      for (const seau of message.checkpoint_diff.removed_buckets) {
        etat.seaux.delete(seau);
        etat.lignes.delete(seau);
      }
      etat.complet = false;
    } else if (message.data) {
      const lignes = etat.lignes.get(message.data.bucket) ?? new Set();
      etat.lignes.set(message.data.bucket, lignes);
      for (const op of message.data.data) {
        const cle = `${op.object_type}:${op.object_id}`;
        if (op.op === "PUT") lignes.add(cle);
        else if (op.op === "REMOVE") lignes.delete(cle);
        else if (op.op === "CLEAR") lignes.clear();
      }
    } else if (message.checkpoint_complete) {
      etat.complet = true;
    }
  }

  async function lire() {
    const reponse = await fetch(`${instance}/sync/sync/stream`, {
      method: "POST",
      headers: { authorization: `Token ${jeton}`, "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify({ buckets: [], raw_data: true, include_checksum: true, client_id: "recette-flux" }),
      signal: controle.signal,
    });
    if (!reponse.ok) throw new Error(`HTTP ${String(reponse.status)} ${(await reponse.text()).slice(0, 300)}`);
    const decodeur = new TextDecoder();
    let tampon = "";
    for await (const morceau of reponse.body) {
      tampon += decodeur.decode(morceau, { stream: true });
      const messages = tampon.split("\n");
      tampon = messages.pop();
      for (const message of messages) if (message.trim() !== "") recevoir(JSON.parse(message));
    }
    throw new Error("flux fermé par le service");
  }

  lire().catch((erreur) => {
    etat.erreur = erreur;
  });

  return {
    async attendre(condition, delaiMs = 60_000) {
      const debut = performance.now();
      for (;;) {
        const lignes = { a: (cle) => [...etat.lignes.values()].some((seau) => seau.has(cle)) };
        if (etat.complet && condition({ seaux: etat.seaux.size, ...lignes })) return Math.round(performance.now() - debut);
        if (etat.erreur) throw etat.erreur;
        if (performance.now() - debut > delaiMs) throw new Error(`flux : rien après ${String(delaiMs)} ms (${String(etat.seaux.size)} seaux)`);
        await new Promise((suite) => setTimeout(suite, 10));
      }
    },
    fermer: () => controle.abort(),
  };
}
