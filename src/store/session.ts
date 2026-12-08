import type { LearningAtlas, LearningCollectionItem } from "../atlas/merge";
import { MEDIA, type Accent, type Atlas, type WordRef } from "../atlas/types";
import { hashSeed, normalize, shuffle } from "../lib/text";
import { isMastered, review, Rating, type Grade } from "./srs";
import { bumpDay, DAILY_EXTRA_LIMIT, dayKey, putSession, sessionFor, store, type ActiveSession, type Progress, type QuizKind, type SessionSlot, type Settings, type Step } from "./store";

type QuizStep = Exclude<Step, { kind: "intro" }>;
const cardFor = (p: Progress, id: string) => Object.hasOwn(p.cards, id) ? p.cards[id] : undefined;
const MAX_DUE = 120;

export function dueIds(p: Progress, now = Date.now()) {
  return Object.entries(p.cards)
    .filter(([, c]) => c.due <= now)
    .sort((a, b) => a[1].due - b[1].due)
    .map(([id]) => id);
}

export function newToday(p: Progress, now = Date.now()) {
  return p.days[dayKey(new Date(now))]?.n ?? 0;
}

/** Next unseen system words along the learning path, starting at the learner's level. */
export function nextNew(atlas: Atlas, p: Progress, settings: Settings, count: number, exclude: ReadonlySet<string> = new Set()) {
  const selected = new Set(exclude);
  const out: string[] = [];
  const pass = (from: number) => {
    for (const w of atlas.words) {
      if (out.length >= count) return;
      if (w.cefr < from || cardFor(p, w.id) || selected.has(w.id)) continue;
      out.push(w.id);
      selected.add(w.id);
    }
  };
  pass(settings.startLevel);
  if (out.length < count) pass(0);
  return out;
}

export function todayPlan(atlas: Atlas, p: Progress, s: Settings, collection: readonly LearningCollectionItem[] = [], now = Date.now()) {
  const day = dayKey(new Date(now));
  const eligible = [...collection]
    .filter((x) => atlas.byId.has(x.id) && dayKey(new Date(x.added)) < day)
    .sort((a, b) => a.added - b.added || a.id.localeCompare(b.id));
  const eligibleIds = new Set(eligible.map(({ id }) => id));
  const systemIds = new Set(atlas.words.map(({ id }) => id));
  const due = dueIds(p, now).filter((id) => systemIds.has(id) || eligibleIds.has(id)).slice(0, MAX_DUE);
  const reserved = new Set(p.dailyExtras?.day === day ? p.dailyExtras.ids : []);
  const systemFresh = nextNew(atlas, p, s, Math.max(0, s.dailyNew - newToday(p, now)), reserved);
  const notExtra = new Set(systemFresh);
  const extraFresh: string[] = [];
  let remaining = Math.max(0, DAILY_EXTRA_LIMIT - reserved.size);
  for (const { id } of eligible) {
    if (cardFor(p, id) || notExtra.has(id)) continue;
    if (!reserved.has(id)) {
      if (remaining === 0) continue;
      remaining--;
    }
    extraFresh.push(id);
    notExtra.add(id);
  }
  const fresh = [...systemFresh, ...extraFresh];
  return { due, fresh, systemFresh, extraFresh, minutes: Math.max(1, Math.round(due.length * 0.25 + fresh.length * 0.9)) };
}

function quizKind(ref: WordRef, p: Progress, s: Settings, salt: number): QuizKind {
  const c = cardFor(p, ref.id);
  const hasImg = !!(ref.media & MEDIA.img);
  const hasAudio = !!(ref.media & MEDIA[s.accent]);
  const roll = hashSeed(ref.id + salt) % 100;
  if (!c || c.s < 2) {
    if (hasImg && roll < 45) return "picture";
    return !hasAudio || roll < 80 ? "meaning" : "listen";
  }
  if (s.spell && (c.s >= 4 || roll < 35)) return roll < 75 ? "spell" : hasImg ? "picture" : hasAudio ? "listen" : "meaning";
  return hasAudio && roll < 50 ? "listen" : hasImg ? "picture" : "meaning";
}

/** Distinct meaning segments of a zh gloss (senses and sub-meanings), with pos tags stripped. */
function senses(zh: string): Set<string> {
  return new Set(zh.split(/[｜|；;，,]/).map((s) => normalize(s.trim().replace(/^[a-z.]+\s*/, ""))).filter(Boolean));
}

/** Distractors should share neither the answer's spelling nor any of its meanings. */
export function distractors(atlas: Atlas, ref: WordRef, kind: QuizKind, seed: number, preferred: readonly WordRef[] = []) {
  const target = normalize(ref.word);
  const refSenses = senses(ref.zh);
  const seen = new Set<string>();
  const picks: string[] = [];
  const rank = (words: readonly WordRef[]) => {
    const scored: [number, WordRef][] = [];
    for (const w of words) {
      if (w.id === ref.id || normalize(w.word) === target) continue;
      if ([...senses(w.zh)].some((s) => refSenses.has(s))) continue;
      let score = hashSeed(w.id + seed) % 100;
      if (kind === "listen" || kind === "picture") {
        if (w.word[0]?.toLowerCase() === target[0]) score += 120;
        score += Math.max(0, 60 - Math.abs(w.word.length - target.length) * 20);
      } else {
        if (w.cefr === ref.cefr) score += 40;
        if (w.zh.split(" ")[0] === ref.zh.split(" ")[0]) score += 60;
      }
      scored.push([score, w]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    for (const [, w] of scored) {
      const keys = kind === "meaning" ? [...senses(w.zh)] : [normalize(w.word)];
      if (keys.some((k) => seen.has(k)) || picks.includes(w.id)) continue;
      keys.forEach((k) => seen.add(k));
      picks.push(w.id);
      if (picks.length === 3) return;
    }
  };
  if (preferred.length) rank(preferred);
  if (picks.length < 3) rank(atlas.words.slice(Math.max(0, ref.order - 400), ref.order + 400));
  if (picks.length < 3 && atlas.words.length > 400) rank(atlas.words);
  return shuffle([ref.id, ...picks], seed);
}

function makeQuiz(atlas: Atlas, ref: WordRef, kind: QuizKind, seed: number, retry?: boolean): QuizStep {
  const custom = (atlas as Partial<LearningAtlas>).customWords;
  const preferred = custom?.includes(ref) ? custom : [];
  const options = kind === "spell" ? undefined : distractors(atlas, ref, kind, seed, preferred);
  // A question with only the correct option is not a recall exercise.
  return options?.length === 1 ? { id: ref.id, kind: "spell", retry } : { id: ref.id, kind, retry, options };
}

/** Do not turn a hydrated page's currently displayed question into a different one as media arrives. */
export function playableStep(atlas: Atlas, step: Step, accent: Accent, seed: number): Step {
  if (step.kind === "intro") return step;
  const ref = atlas.byId.get(step.id);
  if (!ref) return step;
  const kind = step.kind === "picture" && !(ref.media & MEDIA.img) || step.kind === "listen" && !(ref.media & MEDIA[accent]) ? "meaning" : step.kind;
  if (kind !== step.kind || (kind !== "spell" && (!step.options || step.options.some((id) => !atlas.byId.has(id)))))
    return makeQuiz(atlas, ref, kind, seed, step.retry);
  return step;
}

interface SessionOptions {
  ids?: string[];
  collection?: readonly LearningCollectionItem[];
  reviewOnly?: boolean;
  slot?: SessionSlot;
  practiceOnly?: boolean;
  now?: number;
}

export function buildSession(atlas: Atlas, p: Progress, s: Settings, opts?: SessionOptions): ActiveSession {
  const seed = opts?.now ?? Date.now();
  const explicitIds = opts?.ids ?? (opts?.slot === "wordbook" ? opts.collection?.map(({ id }) => id) ?? [] : undefined);
  const ids = explicitIds && [...new Set(explicitIds)].filter((id) => atlas.byId.has(id));
  const plan = ids ? null : todayPlan(atlas, p, s, opts?.collection, seed);
  const reviewIds = ids ? ids.filter((id) => cardFor(p, id)) : plan?.due ?? [];
  const newIds = opts?.reviewOnly ? [] : ids ? ids.filter((id) => !cardFor(p, id)) : plan?.fresh ?? [];
  const knownIds = [...reviewIds, ...newIds];
  const practiceIds = opts?.practiceOnly ? knownIds : reviewIds.filter((id) => cardFor(p, id)!.due > seed);
  const initialReps = Object.fromEntries(knownIds.map((id) => [id, cardFor(p, id)?.reps ?? 0]));
  const quotaIds = opts?.reviewOnly ? [] : plan?.systemFresh ?? [];
  const extras = !opts?.reviewOnly && plan?.extraFresh.length ? { day: dayKey(new Date(seed)), ids: plan.extraFresh } : undefined;
  const steps: Step[] = [];
  const quiz = (id: string, salt: number) => {
    const ref = atlas.byId.get(id)!;
    return makeQuiz(atlas, ref, quizKind(ref, p, s, seed + salt), seed + salt);
  };
  // Review due cards before introducing new ones in groups of five.
  reviewIds.forEach((id, i) => steps.push(quiz(id, i)));
  for (let g = 0; g < newIds.length; g += 5) {
    const group = newIds.slice(g, g + 5);
    group.forEach((id) => steps.push({ id, kind: "intro" }));
    shuffle(group, seed + g).forEach((id, i) => steps.push(quiz(id, 1000 + g + i)));
  }
  return { id: `s${seed}`, started: seed, steps, index: 0, graded: {}, newIds, reviewIds, initialReps, practiceIds, quotaIds, extras };
}

export function reserveSession(p: Progress, slot: SessionSlot, session: ActiveSession): Progress {
  if (!session.steps.length) return p;
  const active = sessionFor(p, slot);
  if (active && !active.finished && active.index < active.steps.length) return p;
  const next = putSession(p, slot, session);
  if (slot !== "today" || !session.extras) return next;
  const { day, ids } = session.extras;
  const reserved = new Set([...(p.dailyExtras?.day === day ? p.dailyExtras.ids : []), ...ids]);
  if (reserved.size > DAILY_EXTRA_LIMIT) return p;
  return { ...next, dailyExtras: { day, ids: [...reserved] } };
}

export function startSession(slot: SessionSlot, session: ActiveSession) {
  store.progress((p) => reserveSession(p, slot, session));
}

function answeredElsewhere(p: Progress, session: ActiveSession, id: string) {
  if (Object.hasOwn(session.graded, id)) return false;
  const card = cardFor(p, id);
  if (!card) return false;
  if (session.initialReps && Object.hasOwn(session.initialReps, id)) return card.reps > session.initialReps[id];
  return (card.last ?? 0) > session.started;
}

/** Preserve the prefix, pending feedback, and the round's own retries; clear overlapping future cards. */
export function reconcileSession(atlas: Atlas, p: Progress, slot: SessionSlot, now = Date.now()): Progress {
  const s = sessionFor(p, slot);
  if (!s || s.finished) return p;
  const pending = s.pending && atlas.byId.has(s.steps[s.index]?.id) ? s.pending : undefined;
  const keepThrough = s.index + (pending ? 1 : 0);
  const future = s.steps.slice(keepThrough);
  const skip = new Set<string>();
  for (const step of future) {
    if (!atlas.byId.has(step.id) || answeredElsewhere(p, s, step.id)) skip.add(step.id);
  }
  if (!skip.size && s.index < s.steps.length) return p;
  const steps = [...s.steps.slice(0, keepThrough), ...future.filter(({ id }) => !skip.has(id))];
  return putSession(p, slot, {
    ...s,
    steps,
    pending,
    newIds: s.newIds.filter((id) => !skip.has(id)),
    reviewIds: s.reviewIds.filter((id) => !skip.has(id)),
    finished: s.index >= steps.length ? now : undefined,
  });
}

export function gradeFor(kind: QuizKind, correct: boolean, ms: number, hinted: boolean): Grade {
  if (!correct) return Rating.Again;
  if (hinted) return Rating.Hard;
  const slow = kind === "spell" ? 20000 : 9000;
  if (ms > slow) return Rating.Hard;
  if (ms < 6000 && kind === "spell") return Rating.Easy;
  return Rating.Good;
}

/** Apply only a first formal attempt to the shared FSRS card and global statistics. */
export function answerStep(p: Progress, atlas: Atlas, slot: SessionSlot, step: QuizStep, correct: boolean, grade: Grade, value: string, settings: Settings, now: number, checkpoint?: { id: string; index: number }): Progress {
  const sess = sessionFor(p, slot);
  const current = sess?.steps[sess.index];
  if (!sess || sess.finished || sess.pending || !current || current.kind === "intro" || current.id !== step.id || !!current.retry !== !!step.retry || (checkpoint && (sess.id !== checkpoint.id || sess.index !== checkpoint.index))) return p;
  const ref = atlas.byId.get(step.id);
  if (!ref || answeredElsewhere(p, sess, step.id)) return reconcileSession(atlas, p, slot, now);
  const steps = [...sess.steps];
  steps[sess.index] = step;
  const nextSession: ActiveSession = { ...sess, steps, pending: { correct, value } };
  let next = putSession(p, slot, nextSession);
  if (!Object.hasOwn(sess.graded, step.id) && !step.retry) {
    nextSession.graded = { ...sess.graded, [step.id]: grade };
    if (!sess.practiceIds?.includes(step.id)) {
      next = {
        ...next,
        cards: { ...p.cards, [step.id]: review(cardFor(p, step.id), grade, now, settings.retention) },
        mistakes: correct ? next.mistakes : [step.id, ...next.mistakes.filter((x) => x !== step.id)].slice(0, 300),
      };
      const quotaIds = sess.quotaIds ?? sess.newIds; // legacy Today rounds contained only ordinary system words
      next = bumpDay(next, { r: 1, c: correct ? 1 : 0, n: slot === "today" && quotaIds.includes(step.id) ? 1 : 0 }, now);
    }
  }
  if (!correct) {
    const retries = steps.filter((x) => x.id === step.id && x.kind !== "intro" && x.retry).length;
    if (retries < 2) {
      const kind = step.kind !== "meaning" ? "meaning" : ref.media & MEDIA.img ? "picture" : ref.media & MEDIA[settings.accent] ? "listen" : settings.spell ? "spell" : "meaning";
      steps.splice(Math.min(steps.length, sess.index + 4), 0, makeQuiz(atlas, ref, kind, now, true));
    }
  }
  return next;
}

export function answer(atlas: Atlas, step: QuizStep, correct: boolean, grade: Grade, value: string, slot: SessionSlot = "today", checkpoint?: { id: string; index: number }) {
  const { settings } = store.get();
  store.progress((p) => answerStep(p, atlas, slot, step, correct, grade, value, settings, Date.now(), checkpoint));
}

export function advanceStep(p: Progress, slot: SessionSlot, seconds: number, now: number, checkpoint?: { id: string; index: number }): Progress {
  const s = sessionFor(p, slot);
  const step = s?.steps[s.index];
  if (!s || !step || s.finished || (step.kind !== "intro" && !s.pending) || (checkpoint && (s.id !== checkpoint.id || s.index !== checkpoint.index))) return p;
  const index = s.index + 1;
  const finished = index >= s.steps.length ? now : undefined;
  const next = s.practiceIds?.includes(step.id) ? p : bumpDay(p, { t: Math.max(0, Math.min(90, Math.round(seconds))) }, now);
  return putSession(next, slot, { ...s, index, pending: undefined, finished });
}

export function advance(seconds: number, slot: SessionSlot = "today", checkpoint?: { id: string; index: number }) {
  store.progress((p) => advanceStep(p, slot, seconds, Date.now(), checkpoint));
}

export function sessionStats(s: ActiveSession) {
  const graded = Object.values(s.graded);
  const correct = graded.filter((g) => g !== Rating.Again).length;
  return { total: graded.length, correct, accuracy: graded.length ? Math.round((correct / graded.length) * 100) : 0 };
}

export const masteredCount = (p: Progress) => Object.values(p.cards).filter(isMastered).length;
