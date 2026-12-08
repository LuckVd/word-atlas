import { useSyncExternalStore } from "react";
import type { Accent } from "../atlas/types";
import type { LearningCollectionItem } from "../atlas/merge";
import { defaultAi, sanitizeAi, stripAiSecrets, type AiConfig } from "../ai/config";
import { sanitizeCustom, type CustomWord } from "./custom";
import type { CardState, Grade } from "./srs";

export type SessionSlot = "today" | "wordbook";
export type QuizKind = "meaning" | "picture" | "listen" | "spell";
export type Step = { id: string; kind: "intro" } | { id: string; kind: QuizKind; retry?: boolean; options?: string[] };

export interface ActiveSession {
  id: string;
  started: number;
  steps: Step[];
  index: number;
  /** First-attempt grade per word; retries never change it. */
  graded: Record<string, Grade>;
  newIds: string[];
  reviewIds: string[];
  /** Existing repetition counts when this queue was built, for cross-slot deduplication. */
  initialReps?: Record<string, number>;
  /** Free practice is scored in the round, not by FSRS or global stats. */
  practiceIds?: string[];
  /** System new words that count toward the ordinary daily limit. */
  quotaIds?: string[];
  /** Extra wordbook new words reserved for the day this Today round was opened. */
  extras?: DailyExtras;
  /** Answer shown but not yet continued; survives reload without double counting. */
  pending?: { correct: boolean; value: string };
  finished?: number;
}

export interface DailyExtras {
  day: string;
  ids: string[];
}

export const DAILY_EXTRA_LIMIT = 2;

export interface DayStat {
  n: number; // new words met
  r: number; // graded reviews (first attempts)
  c: number; // correct first attempts
  t: number; // active seconds
}

export interface TypingRound {
  at: number;
  mode: "word" | "sentence" | "dictation";
  items: number;
  wpm: number;
  accuracy: number;
}

export interface Progress {
  version: 2;
  datasetId: string;
  cards: Record<string, CardState>;
  bookmarks: string[];
  days: Record<string, DayStat>;
  typing: TypingRound[];
  session: ActiveSession | null;
  wordbookSession: ActiveSession | null;
  dailyExtras: DailyExtras | null;
  /** Rolling list of recent mistakes, newest first. */
  mistakes: string[];
  /** Learner-collected words, newest first. */
  custom: CustomWord[];
}

export interface Settings {
  accent: Accent;
  autoplay: boolean;
  dailyNew: number;
  retention: number;
  theme: "system" | "light" | "dark";
  sfx: boolean;
  spell: boolean;
  startLevel: number;
  onboarded: boolean;
  dataset: "open" | "private";
  ambience: "off" | "stars" | "rain" | "sea" | "forest" | "fire" | "voyage" | "cafe";
  ambienceVolume: number;
  splash: boolean;
  ai: AiConfig;
}

export const defaultSettings: Settings = {
  accent: "uk",
  autoplay: true,
  dailyNew: 10,
  retention: 0.9,
  theme: "dark",
  sfx: true,
  spell: true,
  startLevel: 0,
  onboarded: false,
  dataset: "open",
  ambience: "stars",
  ambienceVolume: 0.45,
  splash: true,
  ai: defaultAi(),
};

export const emptyProgress = (datasetId: string): Progress => ({
  version: 2,
  datasetId,
  cards: {},
  bookmarks: [],
  days: {},
  typing: [],
  session: null,
  wordbookSession: null,
  dailyExtras: null,
  mistakes: [],
  custom: [],
});

export const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const SETTINGS_KEY = "word-atlas:settings";
const progressKey = (id: string) => `word-atlas:v2:${id}`;

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/* ---------- validation (backups and stored data are untrusted) ---------- */

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown, lo = -Infinity, hi = Infinity) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

function validCard(v: unknown): v is CardState {
  return (
    isObj(v) &&
    num(v.due, 0) &&
    num(v.s, 0) &&
    num(v.d, 0, 11) &&
    num(v.el, 0) &&
    num(v.sd, 0) &&
    num(v.ls, 0) &&
    num(v.reps, 0) &&
    num(v.lapses, 0) &&
    [0, 1, 2, 3].includes(v.st as number) &&
    (v.last === undefined || num(v.last, 0)) &&
    num(v.seen, 0)
  );
}

const quizKinds: readonly string[] = ["meaning", "picture", "listen", "spell"];
const isDayKey = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const ids = (v: unknown) => Array.isArray(v) ? v.filter((id): id is string => typeof id === "string").slice(0, 20000) : [];

function sanitizeExtras(v: unknown): DailyExtras | null {
  if (!isObj(v) || !isDayKey(v.day)) return null;
  return { day: v.day, ids: [...new Set(ids(v.ids))].slice(0, DAILY_EXTRA_LIMIT) };
}

function sanitizeSession(v: unknown): ActiveSession | null {
  if (!isObj(v) || typeof v.id !== "string" || !num(v.started, 0) || !Array.isArray(v.steps) || !num(v.index, 0, v.steps.length) || !Number.isInteger(v.index) || !isObj(v.graded)) return null;
  const steps: Step[] = [];
  for (const step of v.steps) {
    if (!isObj(step) || typeof step.id !== "string") return null;
    if (step.kind === "intro") steps.push({ id: step.id, kind: "intro" });
    else if (typeof step.kind === "string" && quizKinds.includes(step.kind))
      steps.push({ id: step.id, kind: step.kind as QuizKind, retry: step.retry === true || undefined, options: Array.isArray(step.options) ? ids(step.options).slice(0, 4) : undefined });
    else return null;
  }
  return {
    id: v.id,
    started: v.started as number,
    steps,
    index: v.index as number,
    graded: Object.fromEntries(Object.entries(v.graded).filter((g): g is [string, Grade] => [1, 2, 3, 4].includes(g[1] as number))),
    newIds: ids(v.newIds),
    reviewIds: ids(v.reviewIds),
    initialReps: isObj(v.initialReps) ? Object.fromEntries(Object.entries(v.initialReps).filter((x): x is [string, number] => num(x[1], 0))) : undefined,
    practiceIds: ids(v.practiceIds),
    quotaIds: Array.isArray(v.quotaIds) ? ids(v.quotaIds) : undefined,
    extras: sanitizeExtras(v.extras) ?? undefined,
    pending: isObj(v.pending) && typeof v.pending.correct === "boolean" && typeof v.pending.value === "string" ? { correct: v.pending.correct, value: v.pending.value } : undefined,
    finished: num(v.finished, 0) ? (v.finished as number) : undefined,
  };
}

export function sanitizeProgress(v: unknown, datasetId: string): Progress {
  const out = emptyProgress(datasetId);
  if (!isObj(v) || v.version !== 2) return out;
  if (isObj(v.cards)) for (const [k, c] of Object.entries(v.cards)) if (validCard(c)) out.cards[k] = c;
  if (Array.isArray(v.bookmarks)) out.bookmarks = v.bookmarks.filter((x): x is string => typeof x === "string").slice(0, 20000);
  if (Array.isArray(v.mistakes)) out.mistakes = v.mistakes.filter((x): x is string => typeof x === "string").slice(0, 300);
  out.custom = sanitizeCustom(v.custom);
  if (isObj(v.days))
    for (const [k, d] of Object.entries(v.days))
      if (/^\d{4}-\d{2}-\d{2}$/.test(k) && isObj(d) && num(d.n, 0) && num(d.r, 0) && num(d.c, 0) && num(d.t, 0))
        out.days[k] = { n: d.n as number, r: d.r as number, c: d.c as number, t: d.t as number };
  if (Array.isArray(v.typing))
    out.typing = v.typing
      .filter(
        (t): t is TypingRound =>
          isObj(t) && num(t.at, 0) && ["word", "sentence", "dictation"].includes(t.mode as string) && num(t.items, 0) && num(t.wpm, 0, 400) && num(t.accuracy, 0, 100),
      )
      .slice(-500);
  out.session = sanitizeSession(v.session);
  out.wordbookSession = sanitizeSession(v.wordbookSession);
  out.dailyExtras = sanitizeExtras(v.dailyExtras);
  return out;
}

export function sanitizeSettings(v: unknown): Settings {
  const s = { ...defaultSettings };
  if (!isObj(v)) return s;
  if (v.accent === "uk" || v.accent === "us") s.accent = v.accent;
  if (typeof v.autoplay === "boolean") s.autoplay = v.autoplay;
  if (num(v.dailyNew, 0, 100)) s.dailyNew = Math.round(v.dailyNew as number);
  if (num(v.retention, 0.7, 0.97)) s.retention = v.retention as number;
  if (v.theme === "system" || v.theme === "light" || v.theme === "dark") s.theme = v.theme;
  if (typeof v.sfx === "boolean") s.sfx = v.sfx;
  if (typeof v.spell === "boolean") s.spell = v.spell;
  if (num(v.startLevel, 0, 5)) s.startLevel = Math.round(v.startLevel as number);
  if (typeof v.onboarded === "boolean") s.onboarded = v.onboarded;
  if (v.dataset === "open" || v.dataset === "private") s.dataset = v.dataset;
  if (["off", "stars", "rain", "sea", "forest", "fire", "voyage", "cafe"].includes(v.ambience as string)) s.ambience = v.ambience as Settings["ambience"];
  if (num(v.ambienceVolume, 0, 1)) s.ambienceVolume = v.ambienceVolume as number;
  if (typeof v.splash === "boolean") s.splash = v.splash;
  s.ai = sanitizeAi(v.ai);
  return s;
}

/* ---------- store ---------- */

interface State {
  progress: Progress;
  settings: Settings;
  saveError: boolean;
}

let state: State = {
  progress: emptyProgress("word-atlas-open"),
  settings: sanitizeSettings(read(SETTINGS_KEY)),
  saveError: false,
};
const listeners = new Set<() => void>();
let saveTimer: number | undefined;
/** Only write when this tab changed something, so idle tabs never clobber newer data. */
let dirty = false;
/** Progress is written only after it has been read from storage for this dataset. */
let loadedId: string | null = null;

function emit() {
  listeners.forEach((l) => l());
}

function scheduleSave() {
  dirty = true;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(flush, 250);
}

export function flush() {
  window.clearTimeout(saveTimer);
  if (!dirty) return;
  const progressOk = loadedId !== state.progress.datasetId || write(progressKey(state.progress.datasetId), state.progress);
  const ok = progressOk && write(SETTINGS_KEY, state.settings);
  dirty = !ok; // keep the change pending so a later flush retries after a transient failure (e.g. quota)
  if (ok === state.saveError) {
    state = { ...state, saveError: !ok };
    emit();
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flush());
  // Another tab saved: adopt its data instead of keeping a stale copy.
  window.addEventListener("storage", (e) => {
    if (!e.newValue) return;
    try {
      if (e.key === SETTINGS_KEY) state = { ...state, settings: sanitizeSettings(JSON.parse(e.newValue)) };
      else if (e.key === progressKey(state.progress.datasetId))
        state = { ...state, progress: sanitizeProgress(JSON.parse(e.newValue), state.progress.datasetId) };
      else return;
      emit();
    } catch {
      /* ignore malformed writes */
    }
  });
}

export const store = {
  get: () => state,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  useDataset(datasetId: string) {
    flush();
    state = { ...state, progress: sanitizeProgress(read(progressKey(datasetId)), datasetId) };
    loadedId = datasetId;
    emit();
  },
  progress(fn: (p: Progress) => Progress) {
    const progress = fn(state.progress);
    if (progress === state.progress) return;
    state = { ...state, progress };
    emit();
    scheduleSave();
  },
  settings(patch: Partial<Settings>) {
    state = { ...state, settings: { ...state.settings, ...patch } };
    emit();
    scheduleSave();
  },
};

export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(state), () => select(state));
}

export const sessionFor = (p: Progress, slot: SessionSlot) => slot === "today" ? p.session : p.wordbookSession;

export const putSession = (p: Progress, slot: SessionSlot, session: ActiveSession | null): Progress =>
  slot === "today" ? { ...p, session } : { ...p, wordbookSession: session };

export function bumpDay(p: Progress, patch: Partial<DayStat>, now = Date.now()): Progress {
  const k = dayKey(new Date(now));
  const d = p.days[k] ?? { n: 0, r: 0, c: 0, t: 0 };
  return {
    ...p,
    days: {
      ...p.days,
      [k]: { n: d.n + (patch.n ?? 0), r: d.r + (patch.r ?? 0), c: d.c + (patch.c ?? 0), t: d.t + (patch.t ?? 0) },
    },
  };
}

export function toggleBookmark(id: string) {
  store.progress((p) => ({
    ...p,
    bookmarks: p.bookmarks.includes(id) ? p.bookmarks.filter((x) => x !== id) : [id, ...p.bookmarks],
  }));
}

/* ---------- backup ---------- */

export function exportBackup(collection?: readonly LearningCollectionItem[]) {
  flush();
  const { progress, settings } = state;
  // Backups omit ephemeral sessions, generated media, and credentials.
  return JSON.stringify({ app: "word-atlas", version: 2, exported: new Date().toISOString(), progress: { ...progress, session: null, wordbookSession: null }, settings: { ...settings, ai: stripAiSecrets(settings.ai) }, collection: sanitizeBackupCollection(collection) }, null, 1);
}

function sanitizeBackupCollection(value: unknown): LearningCollectionItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = new Map<string, LearningCollectionItem>();
  for (const item of value.slice(0, 20000)) {
    if (!isObj(item) || typeof item.id !== "string" || !item.id.trim() || item.id.length > 100 || !num(item.added, 0)) continue;
    const [entry] = sanitizeCustom([item.entry]);
    if (item.entry !== undefined && (!entry || entry.id !== item.id)) continue;
    if (!entry && item.id.startsWith("cw-")) continue;
    items.set(item.id, { id: item.id, added: item.added as number, notes: typeof item.notes === "string" ? item.notes.slice(0, 300) : "", entry });
  }
  return [...items.values()];
}

function markDirty() {
  dirty = true;
}

export function importBackup(text: string): { ok: true; cards: number; collection?: LearningCollectionItem[] } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: "文件不是有效的 JSON。" };
  }
  if (!isObj(data) || data.app !== "word-atlas" || data.version !== 2 || !isObj(data.progress))
    return { ok: false, error: "这不是词光的学习备份。" };
  const id = state.progress.datasetId;
  if (data.progress.datasetId !== id) return { ok: false, error: "备份来自另一个词库，请先切换到对应词库。" };
  // Reject an unsupported inner version instead of letting sanitizeProgress empty it and overwrite real cards.
  if (data.progress.version !== 2) return { ok: false, error: "备份的数据版本不受支持，未做改动。" };
  const progress = sanitizeProgress({ ...data.progress, session: null, wordbookSession: null }, id);
  state = { ...state, progress, settings: { ...sanitizeSettings(data.settings), onboarded: true } };
  emit();
  markDirty();
  flush();
  const collection = sanitizeBackupCollection(data.collection);
  return { ok: true, cards: Object.keys(progress.cards).length, ...(collection ? { collection } : {}) };
}

export function resetProgress() {
  state = { ...state, progress: emptyProgress(state.progress.datasetId) };
  emit();
  markDirty();
  flush();
}
