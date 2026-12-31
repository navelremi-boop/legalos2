/**
 * Collaborateur fictif, par le seul chemin de l'API : l'administrateur invite, l'invité choisit son mot de passe et
 * confirme son second facteur. Un compte neuf à chaque appel : le secret, généré par le serveur, ne se relit pas.
 */
import { randomUUID } from "node:crypto";
import { totpNow } from "./demo-auth.mjs";

/** Mot de passe des comptes fictifs des recettes. */
export const MOT_DE_PASSE_FICTIF = "MotDePasseCollab123!";

async function demander(api, chemin, corps, jeton) {
  const reponse = await fetch(`${api}${chemin}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(jeton === undefined ? {} : { authorization: `Bearer ${jeton}` }) },
    body: JSON.stringify(corps),
    signal: AbortSignal.timeout(15_000),
  });
  if (!reponse.ok) throw new Error(`${chemin} → ${String(reponse.status)}`);
  return reponse.json();
}

/** Les deux temps de l'activation, pour une invitation comme pour une réinitialisation. */
export async function activer(api, code, password = MOT_DE_PASSE_FICTIF) {
  const { secret_totp_base32: secret } = await demander(api, "/auth/activation", { code, mot_de_passe: password });
  const { email, codes_secours: codesSecours } = await demander(api, "/auth/activation/confirmer", { code, code_totp: totpNow(secret) });
  return { email, password, secret, codesSecours };
}

/**
 * @param {string} api racine de l'API
 * @param {string} jetonAdmin accès d'un administrateur du cabinet
 * @returns {Promise<{ id: string, email: string, password: string, secret: string, codesSecours: string[] }>}
 */
export async function creerCollaborateur(api, jetonAdmin, { email, password, role = "collaborateur" } = {}) {
  const invitation = await demander(
    api,
    "/collaborateurs",
    { email: email ?? `collab-${randomUUID()}@cabinet-fictif.example`, role, prenom: "Camille", nom: "Exemple", qualite: "juriste" },
    jetonAdmin,
  );
  return { id: invitation.utilisateur_id, ...(await activer(api, invitation.code, password)) };
}
