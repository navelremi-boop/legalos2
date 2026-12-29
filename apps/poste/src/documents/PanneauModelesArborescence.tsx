import { useEffect, useMemo, useState } from "react";
import {
  IconChevronDown,
  IconChevronUp,
  IconFolderPlus,
  IconPencil,
  IconPlus,
  IconX,
} from "@tabler/icons-react";
import { fr } from "@/lib/fr";
import {
  aplatirModele,
  listerModelesArborescence,
  patcherModeleArborescence,
  type ModeleArborescence,
  type SousChemiseModele,
} from "@/documents/modelesArborescenceApi";

type Props = {
  horsLigne?: boolean;
};

type Edition = { id: string; nom: string } | null;

export function PanneauModelesArborescence({ horsLigne = false }: Props) {
  const [modeles, setModeles] = useState<ModeleArborescence[]>([]);
  const [modeleId, setModeleId] = useState<string>("");
  const [message, setMessage] = useState("");
  const [edition, setEdition] = useState<Edition>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (horsLigne) {
      return;
    }
    let stop = false;
    void listerModelesArborescence().then((resultat) => {
      if (stop) return;
      if (!resultat.ok) {
        setMessage(resultat.message);
        return;
      }
      setModeles(resultat.modeles);
      setModeleId((actuel) => {
        if (actuel !== "" && resultat.modeles.some((m) => m.id === actuel)) {
          return actuel;
        }
        return resultat.modeles[0]?.id ?? "";
      });
      setMessage("");
    });
    return () => {
      stop = true;
    };
  }, [horsLigne]);

  const modele = useMemo(
    () => modeles.find((m) => m.id === modeleId) ?? null,
    [modeles, modeleId],
  );

  const lignes = useMemo(
    () => (modele === null ? [] : aplatirModele(modele.sous_chemises)),
    [modele],
  );

  async function appliquerPatch(
    operations: Parameters<typeof patcherModeleArborescence>[1]["operations"],
    regles?: {
      repertoire_pieces_jointes_id?: string | null;
      repertoire_fusion_id?: string | null;
      repertoire_import_id?: string | null;
    },
  ): Promise<void> {
    if (modele === null || horsLigne) {
      setMessage(horsLigne ? "Enregistrement indisponible hors ligne." : "Aucun modèle.");
      return;
    }
    setBusy(true);
    const resultat = await patcherModeleArborescence(modele.id, {
      operations,
      ...regles,
    });
    setBusy(false);
    if (!resultat.ok) {
      setMessage(resultat.message);
      return;
    }
    setModeles((precedents) =>
      precedents.map((m) => (m.id === resultat.modele.id ? resultat.modele : m)),
    );
    setMessage("");
    setEdition(null);
  }

  async function ajouter(parentId: string | null): Promise<void> {
    if (modele === null) return;
    const id = crypto.randomUUID();
    const freres = modele.sous_chemises.filter((s) => (s.parent_id ?? null) === parentId);
    const ordre = freres.reduce((max, s) => Math.max(max, s.ordre), -1) + 1;
    await appliquerPatch([
      {
        action: "ajouter",
        id,
        parent_id: parentId,
        nom: "Nouvelle sous-chemise",
        ordre,
      },
    ]);
    setEdition({ id, nom: "Nouvelle sous-chemise" });
  }

  async function renommer(id: string, nom: string): Promise<void> {
    const nettoye = nom.trim();
    if (nettoye === "") {
      setMessage("Le nom ne peut pas être vide.");
      return;
    }
    await appliquerPatch([{ action: "renommer", id, nom: nettoye }]);
  }

  async function retirer(id: string): Promise<void> {
    await appliquerPatch([{ action: "retirer", id }]);
  }

  async function deplacer(sousChemise: SousChemiseModele, sens: -1 | 1): Promise<void> {
    if (modele === null) return;
    const freres = modele.sous_chemises
      .filter((s) => (s.parent_id ?? null) === (sousChemise.parent_id ?? null))
      .slice()
      .sort((a, b) => a.ordre - b.ordre || a.nom.localeCompare(b.nom, "fr"));
    const index = freres.findIndex((s) => s.id === sousChemise.id);
    const voisin = freres[index + sens];
    if (voisin === undefined) return;
    await appliquerPatch([
      { action: "ordonner", id: sousChemise.id, ordre: voisin.ordre },
      { action: "ordonner", id: voisin.id, ordre: sousChemise.ordre },
    ]);
  }

  async function changerRegle(
    cle: "repertoire_pieces_jointes_id" | "repertoire_fusion_id" | "repertoire_import_id",
    valeur: string,
  ): Promise<void> {
    const id = valeur === "" ? null : valeur;
    await appliquerPatch([], { [cle]: id });
  }

  return (
    <section
      id="reglages-modeles-arborescence"
      className="space-y-4"
      data-testid="reglages-modeles-arborescence"
    >
      <header>
        <h2 className="feuille-titre mb-1">{fr("Modèles d'arborescence")}</h2>
        <p className="text-graphite">
          {fr(
            "Chaque type de dossier part de ces sous-chemises. On les change ensuite librement dans chaque dossier.",
          )}
        </p>
      </header>

      {modeles.length === 0 ? (
        <p className="text-graphite" data-testid="reglages-modeles-arborescence-vide">
          {fr(horsLigne ? "Indisponible hors ligne." : "Aucun modèle n'est encore synchronisé.")}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2" role="list" data-testid="reglages-modeles-liste">
            {modeles.map((entree) => (
              <button
                key={entree.id}
                type="button"
                role="listitem"
                className="filtre"
                aria-pressed={entree.id === modeleId}
                data-testid={`reglages-modele-${entree.type_dossier}`}
                disabled={busy}
                onClick={() => {
                  setModeleId(entree.id);
                  setEdition(null);
                }}
              >
                {fr(entree.nom)}
              </button>
            ))}
          </div>

          {modele !== null ? (
            <div className="space-y-3" data-testid="reglages-modele-editeur">
              <h3 className="feuille-sous-titre">
                {fr(`Sous-chemises d'un nouveau dossier « ${modele.nom} »`)}
              </h3>
              <ul className="flex flex-col gap-1" data-testid="reglages-modele-arbre">
                {lignes.map(({ sousChemise, niveau, indexParmiFreres, freres }) => {
                  const marquePj =
                    modele.repertoire_pieces_jointes_id === sousChemise.id
                      ? "pièces jointes des mails"
                      : "";
                  const marqueFusion =
                    modele.repertoire_fusion_id === sousChemise.id
                      ? "documents produits par la fusion"
                      : "";
                  const marques = [marquePj, marqueFusion].filter((m) => m !== "").join(", ");
                  return (
                    <li
                      key={sousChemise.id}
                      className="flex items-center gap-2"
                      style={{ paddingLeft: String(6 + niveau * 20) + "px" }}
                      data-testid={`reglages-modele-sous-chemise-${sousChemise.id}`}
                    >
                      {edition?.id === sousChemise.id ? (
                        <input
                          className="champ flex-1"
                          value={edition.nom}
                          aria-label={fr("Nom de la sous-chemise")}
                          data-testid="reglages-modele-renommer"
                          autoFocus
                          onChange={(e) => {
                            setEdition({ id: sousChemise.id, nom: e.target.value });
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void renommer(sousChemise.id, edition.nom);
                            }
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setEdition(null);
                            }
                          }}
                          onBlur={() => {
                            void renommer(sousChemise.id, edition.nom);
                          }}
                        />
                      ) : (
                        <span className="min-w-0 flex-1 truncate text-encre">
                          {fr(sousChemise.nom)}
                          {marques !== "" ? (
                            <em className="ml-2 text-graphite not-italic">{fr(marques)}</em>
                          ) : null}
                        </span>
                      )}
                      <span className="flex shrink-0 gap-1">
                        <button
                          type="button"
                          className="filtre px-2"
                          aria-label={fr(`Ajouter une sous-chemise dans ${sousChemise.nom}`)}
                          title={fr("Ajouter dedans")}
                          disabled={busy}
                          data-testid={`reglages-modele-ajout-${sousChemise.id}`}
                          onClick={() => {
                            void ajouter(sousChemise.id);
                          }}
                        >
                          <IconPlus size={15} stroke={1.7} aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="filtre px-2"
                          aria-label={fr(`Renommer ${sousChemise.nom}`)}
                          title={fr("Renommer")}
                          disabled={busy}
                          data-testid={`reglages-modele-ren-${sousChemise.id}`}
                          onClick={() => {
                            setEdition({ id: sousChemise.id, nom: sousChemise.nom });
                          }}
                        >
                          <IconPencil size={15} stroke={1.7} aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="filtre px-2"
                          aria-label={fr(`Monter ${sousChemise.nom}`)}
                          title={fr("Monter")}
                          disabled={busy || indexParmiFreres === 0}
                          data-testid={`reglages-modele-haut-${sousChemise.id}`}
                          onClick={() => {
                            void deplacer(sousChemise, -1);
                          }}
                        >
                          <IconChevronUp size={15} stroke={1.7} aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="filtre px-2"
                          aria-label={fr(`Descendre ${sousChemise.nom}`)}
                          title={fr("Descendre")}
                          disabled={busy || indexParmiFreres >= freres.length - 1}
                          data-testid={`reglages-modele-bas-${sousChemise.id}`}
                          onClick={() => {
                            void deplacer(sousChemise, 1);
                          }}
                        >
                          <IconChevronDown size={15} stroke={1.7} aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="filtre px-2"
                          aria-label={fr(`Retirer ${sousChemise.nom} du modèle`)}
                          title={fr("Retirer du modèle")}
                          disabled={busy}
                          data-testid={`reglages-modele-retirer-${sousChemise.id}`}
                          onClick={() => {
                            void retirer(sousChemise.id);
                          }}
                        >
                          <IconX size={15} stroke={1.7} aria-hidden />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>

              <button
                type="button"
                className="filtre"
                disabled={busy}
                data-testid="reglages-modele-ajout-racine"
                onClick={() => {
                  void ajouter(null);
                }}
              >
                <IconFolderPlus size={15} stroke={1.7} aria-hidden />
                {fr("Ajouter une sous-chemise")}
              </button>

              <div className="space-y-3" data-rien-a-perdre data-testid="reglages-modele-regles">
                <label className="etiquette-champ block">
                  {fr("Pièces jointes classées depuis un mail")}
                  <select
                    className="champ mt-1 max-w-lg"
                    data-testid="reglages-modele-regle-pj"
                    disabled={busy}
                    value={modele.repertoire_pieces_jointes_id ?? ""}
                    onChange={(e) => {
                      void changerRegle("repertoire_pieces_jointes_id", e.target.value);
                    }}
                  >
                    <option value="">{fr("Aucune (racine)")}</option>
                    {lignes.map(({ sousChemise }) => (
                      <option key={sousChemise.id} value={sousChemise.id}>
                        {fr(sousChemise.nom)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="etiquette-champ block">
                  {fr("Documents produits par la fusion d'un modèle")}
                  <select
                    className="champ mt-1 max-w-lg"
                    data-testid="reglages-modele-regle-fusion"
                    disabled={busy}
                    value={modele.repertoire_fusion_id ?? ""}
                    onChange={(e) => {
                      void changerRegle("repertoire_fusion_id", e.target.value);
                    }}
                  >
                    <option value="">{fr("Aucune (racine)")}</option>
                    {lignes.map(({ sousChemise }) => (
                      <option key={sousChemise.id} value={sousChemise.id}>
                        {fr(sousChemise.nom)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="etiquette-champ block">
                  {fr("Fichiers importés sans destination")}
                  <select
                    className="champ mt-1 max-w-lg"
                    data-testid="reglages-modele-regle-import"
                    disabled={busy}
                    value={modele.repertoire_import_id ?? ""}
                    onChange={(e) => {
                      void changerRegle("repertoire_import_id", e.target.value);
                    }}
                  >
                    <option value="">{fr("Racine du classeur")}</option>
                    {lignes.map(({ sousChemise }) => (
                      <option key={sousChemise.id} value={sousChemise.id}>
                        {fr(sousChemise.nom)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <p className="text-graphite text-[length:var(--font-size-dense)]">
                {fr(
                  `Modifier ce modèle ne touche pas les dossiers « ${modele.nom} » existants. Les dossiers créés à partir de maintenant reçoivent cette arborescence.`,
                )}
              </p>
            </div>
          ) : null}
        </>
      )}

      {message !== "" ? (
        <p role="status" data-testid="reglages-modeles-arborescence-message">
          {fr(message)}
        </p>
      ) : null}
    </section>
  );
}
