import { classifyCefr, classifyTopic } from "../ai/prompt";

/** Learner-collected words ("生词本"), stored in Progress and backed up with it. */

export interface CustomWord {
  /** cw-<hash of the lowercased headword>; re-collecting the same word updates in place. */
  id: string;
  w: string;
  uk: string;
  us: string;
  senses: { pos: string; zh: string; en: string }[];
  ex: { en: string; zh: string }[];
  col: string[];
  fam: string[];
  syn: string[];
  ant: string[];
  tip: string;
  cefr: string;
  topic: string;
  /** Illustration scene prompt produced alongside the entry. */
  scene: string;
  /** Where the learner met the word. */
  notes: string;
  added: number;
}

export const customId = (word: string) => {
  let h = 0;
  const s = word.trim().toLowerCase();
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return `cw-${h.toString(36)}`;
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const strArr = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().slice(0, 120)).slice(0, max) : [];

export function sanitizeCustom(list: unknown): CustomWord[] {
  if (!Array.isArray(list)) return [];
  const out: CustomWord[] = [];
  for (const item of list.slice(0, 2000)) {
    if (!isObj(item) || typeof item.id !== "string" || !item.id.startsWith("cw-")) continue;
    const senses = Array.isArray(item.senses)
      ? item.senses
          .filter(isObj)
          .map((s) => ({ pos: str(s.pos, 8), zh: str(s.zh, 60), en: str(s.en, 120) }))
          .filter((s) => s.zh)
          .slice(0, 3)
      : [];
    const ex = Array.isArray(item.ex)
      ? item.ex
          .filter(isObj)
          .map((s) => ({ en: str(s.en, 200), zh: str(s.zh, 120) }))
          .filter((s) => s.en)
          .slice(0, 2)
      : [];
    const w = str(item.w, 40);
    if (!w || !senses.length || !ex.length) continue;
    out.push({
      id: item.id.slice(0, 40),
      w,
      uk: str(item.uk, 40),
      us: str(item.us, 40),
      senses,
      ex,
      col: strArr(item.col, 4),
      fam: strArr(item.fam, 4),
      syn: strArr(item.syn, 3),
      ant: strArr(item.ant, 2),
      tip: str(item.tip, 80),
      cefr: classifyCefr(item.cefr),
      topic: classifyTopic(item.topic),
      scene: str(item.scene, 300),
      notes: str(item.notes, 300),
      added: typeof item.added === "number" && item.added > 0 ? item.added : Date.now(),
    });
  }
  return out.sort((a, b) => b.added - a.added);
}
