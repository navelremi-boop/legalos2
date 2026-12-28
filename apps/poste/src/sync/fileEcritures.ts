/**
 * Nombre d'écritures locales pas encore envoyées, pour les modules qui n'ouvrent pas la base eux-mêmes.
 * `database.ts` fournit la lecture. Sans elle, ou base fermée, le nombre est inconnu : la promesse rejette.
 */
let lire: () => Promise<number> = () => Promise.reject(new Error("file d'écriture non lue"));

export function definirLectureFile(lecture: () => Promise<number>): void {
  lire = lecture;
}

export function ecrituresEnFile(): Promise<number> {
  return lire();
}
