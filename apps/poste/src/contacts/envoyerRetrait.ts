import { appeler, type ResultatApi } from "@/messagerie/appelApi";

/** Demande à l'instance de retirer un contact : supprimé s'il ne sert nulle part, archivé sinon. */
export function envoyerRetrait(instanceUrl: string, contactId: string): Promise<ResultatApi<"archive" | "supprime">> {
  return appeler(instanceUrl, "DELETE", `/contacts/${contactId}`, {
    corps: JSON.stringify({ idempotence_cle: crypto.randomUUID() }),
    typeContenu: "application/json",
    delaiMs: 12_000,
    lire: (json) => ((json as { effet?: unknown } | null)?.effet === "supprime" ? "supprime" : "archive"),
  });
}
