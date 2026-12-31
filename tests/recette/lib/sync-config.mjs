/** Lecture statique de `instance/powersync/sync-config.yaml`. */

/** Bloc d'un flux (clés de flux : exactement deux espaces) ; `undefined` s'il n'existe pas. */
export function blocFlux(config, nom) {
  return config.match(new RegExp(`^  ${nom}:[ \\t]*\\r?\\n([\\s\\S]*?)(?=^  [a-z_]+:|(?![\\s\\S]))`, "m"))?.[1];
}

/**
 * Requêtes de `dossiers_restreints`, le flux de tout ce qu'un dossier restreint envoie à ses membres, par table cliente.
 * Les réunir fait un seau par groupe d'accès, et non un par groupe et par table.
 */
export function requetesRestreintes(config) {
  const requetes = (blocFlux(config, "dossiers_restreints") ?? "").split(/^ {6}- \|\r?\n/m).slice(1);
  return new Map(
    requetes.map((sql) => {
      const [, table, alias] = /\bFROM (\w+)(?: AS "(\w+)")?/.exec(sql) ?? [];
      return [alias ?? table, sql];
    }),
  );
}
