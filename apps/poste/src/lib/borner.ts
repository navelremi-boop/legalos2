/** Rejette si `travail` n'a pas abouti dans le délai. Le travail, lui, n'est pas interrompu. */
export function borner<T>(travail: Promise<T>, delaiMs: number): Promise<T> {
  let minuterie: ReturnType<typeof setTimeout> | undefined;
  const delai = new Promise<never>((_, reject) => {
    minuterie = setTimeout(() => {
      reject(new Error("délai dépassé"));
    }, delaiMs);
  });
  return Promise.race([travail, delai]).finally(() => {
    clearTimeout(minuterie);
  });
}
