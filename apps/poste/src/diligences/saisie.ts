import { aujourdhuiParis } from "@/lib/jourParis";

/** Formate une date civile UTC (composants calendaires) en AAAA-MM-JJ. */
function isoCivil(annee: number, mois: number, jour: number): string {
  return `${String(annee).padStart(4, "0")}-${String(mois).padStart(2, "0")}-${String(jour).padStart(2, "0")}`;
}

/** Parse une date civile française (« aujourd'hui », « hier », « j/m », « j/m/aaaa »). Refus si postérieure à aujourd'hui. */
export function parserDateDiligence(
  texte: string,
  aujourdhui: string = aujourdhuiParis(),
): { ok: true; iso: string } | { ok: false; message: string } {
  const brut = texte.trim().toLowerCase();
  if (brut === "" || brut.startsWith("auj")) {
    return { ok: true, iso: aujourdhui };
  }
  const parts = aujourdhui.split("-").map(Number);
  const ay = parts[0] ?? 0;
  const am = parts[1] ?? 1;
  const ad = parts[2] ?? 1;
  if (brut === "hier") {
    const h = new Date(Date.UTC(ay, am - 1, ad));
    h.setUTCDate(h.getUTCDate() - 1);
    return {
      ok: true,
      iso: isoCivil(h.getUTCFullYear(), h.getUTCMonth() + 1, h.getUTCDate()),
    };
  }
  const m = brut.match(/^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?$/);
  if (!m) {
    return { ok: false, message: "Date non reconnue. Exemples : aujourd'hui, hier, 5/10, 5/10/2026." };
  }
  const jour = Number(m[1]);
  const mois = Number(m[2]);
  let annee = m[3] !== undefined ? Number(m[3]) : ay;
  if (m[3] !== undefined && m[3].length === 2) annee += 2000;
  if (mois < 1 || mois > 12 || jour < 1 || jour > 31) {
    return { ok: false, message: "Date invalide." };
  }
  const date = new Date(Date.UTC(annee, mois - 1, jour));
  if (
    date.getUTCFullYear() !== annee ||
    date.getUTCMonth() !== mois - 1 ||
    date.getUTCDate() !== jour
  ) {
    return { ok: false, message: "Date invalide." };
  }
  const iso = isoCivil(annee, mois, jour);
  if (iso > aujourdhui) {
    return { ok: false, message: "La date de diligence ne peut pas être postérieure à aujourd'hui." };
  }
  return { ok: true, iso };
}

/**
 * Parse une durée (« 1 h 30 », « 45 min », « 0,75 », « 45 ») en minutes entières.
 * Nombre décimal ou < 10 sans unité = heures ; entier ≥ 10 sans unité = minutes.
 */
export function parserDureeMinutes(
  texte: string,
): { ok: true; minutes: number } | { ok: false; message: string } {
  const s = texte.trim().toLowerCase().replace(",", ".");
  if (s === "") {
    return { ok: false, message: "Saisissez une durée." };
  }
  let m = s.match(/^(\d+(?:\.\d+)?)\s*(?:h|:)\s*(\d{1,2})?\s*(?:min|m)?$/);
  if (m) {
    const heures = Number(m[1]);
    const minutes = m[2] !== undefined ? Number(m[2]) : 0;
    const total = Math.round(heures * 60 + minutes);
    if (total <= 0) return { ok: false, message: "La durée doit être positive." };
    return { ok: true, minutes: total };
  }
  m = s.match(/^(\d+)\s*(?:min|mn|m)$/);
  if (m) {
    const minutes = Number(m[1]);
    if (minutes <= 0) return { ok: false, message: "La durée doit être positive." };
    return { ok: true, minutes };
  }
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const v = Number(s);
    const minutes = s.includes(".") || v < 10 ? Math.round(v * 60) : Math.round(v);
    if (minutes <= 0) return { ok: false, message: "La durée doit être positive." };
    return { ok: true, minutes };
  }
  return { ok: false, message: "Durée non reconnue. Exemples : 1 h 30, 45 min, 0,75." };
}

/** Affiche des minutes en « H h MM ». */
export function formaterDuree(minutes: number): string {
  const h = Math.floor(Math.abs(minutes) / 60);
  const m = Math.abs(minutes) % 60;
  return `${String(h)} h ${String(m).padStart(2, "0")}`;
}
