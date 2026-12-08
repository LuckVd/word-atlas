import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeLearningAtlas, type LearningCollectionItem } from "../atlas/merge";
import { MEDIA, type Atlas, type Entry, type WordRef } from "../atlas/types";
import type { CustomWord } from "./custom";
import { advanceStep, answerStep, buildSession, playableStep, reconcileSession, reserveSession, todayPlan } from "./session";
import { Rating, review } from "./srs";
import { dayKey, defaultSettings, emptyProgress, exportBackup, importBackup, sanitizeProgress, store, type ActiveSession, type Progress, type SessionSlot } from "./store";

const date = (d: number, h = 12) => new Date(2026, 11, d, h).getTime();
const now = date(8);
const yesterday = date(7);
const settings = { ...defaultSettings, dailyNew: 1 };
const fixture = (word: string, zh: string, order: number): WordRef => ({ id: word, word, zh: `n. ${zh}`, ipa: "/base/", cefr: 0, topic: 0, media: MEDIA.img | MEDIA.uk | MEDIA.us, order });
const words = [fixture("apple", "苹果", 0), fixture("bell", "铃铛", 1), fixture("crow", "乌鸦", 2), fixture("desk", "书桌", 3), fixture("eagle", "鹰", 4)];
const base: Atlas = {
  id: "wordbook-test", name: "Fixture", kind: "open", count: words.length, examples: 0, illustrated: 5,
  topics: [["daily", "日常"]], cefr: ["A1"], words, byId: new Map(words.map((w) => [w.id, w])),
  entry: async (id) => ({ id, w: id } as Entry), peek: () => undefined,
  img: ({ id }) => `baseimg:${id}`, audio: ({ id }, kind) => `baseaudio:${id}:${kind}`,
};
const custom = (name: string, gloss: string, added = yesterday): LearningCollectionItem & { entry: CustomWord } => {
  const id = `cw-${name}`;
  const notes = `Found ${name} in a book`;
  return { id, added, notes, entry: { id, notes, added, w: name, uk: "/test/", us: "/test/", senses: [{ pos: "n.", zh: gloss, en: "" }], ex: [{ en: `They found the ${name}.`, zh: "" }], col: [], fam: [], syn: [], ant: [], tip: "", cefr: "A1", topic: "daily", scene: "" } };
};
const lagoon = custom("lagoon", "潟湖", date(6));
const pearl = custom("pearl", "珍珠");
const shell = custom("shell", "贝壳");
const cave = custom("cave", "洞穴", date(8, 0));
const favorite = (id: string, added = yesterday): LearningCollectionItem => ({ id, added, notes: "My source" });
const grade = (p: Progress, atlas: Atlas, slot: SessionSlot, t: number, correct = true) => {
  const session = (slot === "today" ? p.session : p.wordbookSession)!;
  const step = session.steps[session.index];
  assert.notEqual(step.kind, "intro");
  if (step.kind === "intro") throw new Error("expected quiz");
  return answerStep(p, atlas, slot, step, correct, correct ? Rating.Good : Rating.Again, step.id, settings, t);
};
const quizStart = (p: Progress, slot: SessionSlot, t: number) => {
  const session = (slot === "today" ? p.session : p.wordbookSession)!;
  return session.steps[session.index].kind === "intro" ? advanceStep(p, slot, 0, t) : p;
};
const asStorage = (p: Progress) => sanitizeProgress(JSON.parse(JSON.stringify(p)), p.datasetId);

test("merged lookups add only custom entries, preserve catalog lists and use authenticated URLs", async () => {
  const a = mergeLearningAtlas(base, [favorite("apple"), lagoon], (id, kind) => kind === "us" ? `blob:${id}:${kind}` : null);
  assert.equal(a.words, base.words);
  assert.equal(a.count, base.count);
  assert.equal(a.topics, base.topics);
  assert.equal(a.byId.get("apple"), base.byId.get("apple"));
  assert.equal(a.byId.get(lagoon.id)?.media, MEDIA.us);
  const entry = await a.entry(lagoon.id);
  assert.equal(a.peek(lagoon.id), entry);
  assert.equal(a.audio(entry, "us"), `blob:${lagoon.id}:us`);
  assert.equal(a.audio(entry, "uk"), null);
  assert.equal(a.img(entry), null);
  assert.equal(a.img(base.byId.get("apple")!), "baseimg:apple");
});

test("Today gates added custom cards on local day, preserves ordinary system routes and orders due", () => {
  const collection = [favorite("apple", now), favorite("bell", now), lagoon, pearl, shell, cave];
  const atlas = mergeLearningAtlas(base, collection);
  let p = emptyProgress(base.id);
  assert.deepEqual(todayPlan(atlas, p, settings, collection, now).systemFresh, ["apple"]);
  assert.deepEqual(todayPlan(atlas, p, settings, collection, now).extraFresh, [lagoon.id, pearl.id]);
  p = { ...p, cards: {
    [cave.id]: { ...review(undefined, Rating.Good, yesterday), due: now - 20 },
    [lagoon.id]: { ...review(undefined, Rating.Good, yesterday), due: now - 10 },
    bell: { ...review(undefined, Rating.Good, yesterday), due: now - 5 },
  } };
  assert.deepEqual(todayPlan(atlas, p, settings, collection, now).due, [lagoon.id, "bell"]);
  assert.deepEqual(todayPlan(atlas, p, settings, collection, date(9)).due, [cave.id, lagoon.id, "bell"]);
});

test("a favorite selected in the ordinary system tranche is not selected again as extra", () => {
  const collection = [favorite("apple"), favorite("bell"), lagoon, pearl];
  const atlas = mergeLearningAtlas(base, collection);
  const plan = todayPlan(atlas, emptyProgress(base.id), settings, collection, now);
  assert.deepEqual(plan.systemFresh, ["apple"]);
  assert.deepEqual(plan.extraFresh, [lagoon.id, "bell"]);
  assert.equal(new Set(plan.fresh).size, plan.fresh.length);
});

test("reservations survive reload and replacement; completed extras do not reopen the same-day quota", () => {
  const collection = [shell, pearl, lagoon, cave];
  const atlas = mergeLearningAtlas(base, collection);
  const prefs = { ...settings, dailyNew: 0 };
  const initial = emptyProgress(base.id);
  const round = buildSession(atlas, initial, prefs, { collection, now });
  let p = reserveSession(initial, "today", round);
  p = asStorage(p);
  assert.deepEqual(p.dailyExtras, { day: dayKey(new Date(now)), ids: [lagoon.id, pearl.id] });
  p = { ...p, session: null, cards: { [lagoon.id]: review(undefined, Rating.Good, now) } };
  assert.deepEqual(todayPlan(atlas, p, prefs, collection, now).extraFresh, [pearl.id]);
  assert.deepEqual(todayPlan(atlas, p, prefs, collection, date(9)).extraFresh, [pearl.id, shell.id]);
  assert.equal(reserveSession(p, "today", { ...round, extras: { day: dayKey(new Date(now)), ids: [shell.id] } }), p);
});

test("formal answer in Wordbook skips unseen Today intro and quiz even in the same millisecond; resume preserves both slots", () => {
  const collection = [favorite("apple"), lagoon];
  const atlas = mergeLearningAtlas(base, collection);
  let p = emptyProgress(base.id);
  p = reserveSession(p, "today", buildSession(atlas, p, settings, { collection, now }));
  p = reserveSession(p, "wordbook", buildSession(atlas, p, settings, { slot: "wordbook", ids: ["apple"], now }));
  p = grade(quizStart(p, "wordbook", now), atlas, "wordbook", now);
  p = asStorage(p);
  assert.equal(p.wordbookSession?.pending?.correct, true);
  assert.equal(p.session?.index, 0);
  p = reconcileSession(atlas, p, "today", now);
  assert.equal(p.session?.steps.some(({ id }) => id === "apple"), false);
  assert.equal(p.cards.apple.reps, 1);
  assert.deepEqual(p.days[dayKey(new Date(now))], { n: 0, r: 1, c: 1, t: 0 });
});

test("Today completion skips Wordbook quiz after its intro; Today charges only its ordinary new-word quota", () => {
  const collection = [favorite("apple"), lagoon];
  const atlas = mergeLearningAtlas(base, collection);
  let p = emptyProgress(base.id);
  p = reserveSession(p, "wordbook", buildSession(atlas, p, settings, { slot: "wordbook", ids: ["apple"], now }));
  p = quizStart(p, "wordbook", now);
  p = reserveSession(p, "today", buildSession(atlas, p, settings, { collection, now }));
  for (let i = 0; i < 4; i++) {
    if (p.session!.steps[p.session!.index].kind !== "intro") p = grade(p, atlas, "today", now);
    p = advanceStep(p, "today", 0, now);
  }
  p = reconcileSession(atlas, p, "wordbook", now);
  assert.equal(p.wordbookSession?.finished, now);
  assert.equal(p.wordbookSession?.steps.length, 1);
  assert.equal(p.cards[lagoon.id].reps, 1);
  assert.deepEqual(p.days[dayKey(new Date(now))], { n: 1, r: 2, c: 2, t: 0 });
});

test("a formal review starts from the shared card and is not counted twice across slots", () => {
  const collection = [favorite("apple")];
  const atlas = mergeLearningAtlas(base, collection);
  let p = emptyProgress(base.id);
  p.cards.apple = { ...review(undefined, Rating.Good, yesterday), due: now };
  p = reserveSession(p, "today", buildSession(atlas, p, settings, { collection, now, reviewOnly: true }));
  p = reserveSession(p, "wordbook", buildSession(atlas, p, settings, { slot: "wordbook", ids: ["apple"], now }));
  p = grade(p, atlas, "wordbook", now);
  p = grade(p, atlas, "today", now + 1);
  assert.equal(p.cards.apple.reps, 2);
  assert.equal(p.session?.finished, now + 1);
  assert.deepEqual(p.days[dayKey(new Date(now))], { n: 0, r: 1, c: 1, t: 0 });
});

test("early Wordbook practice leaves FSRS, global stats, and the Today round untouched", () => {
  const atlas = mergeLearningAtlas(base, [favorite("apple")]);
  let p = emptyProgress(base.id);
  const card = { ...review(undefined, Rating.Good, yesterday), due: now + 60_000 };
  p.cards.apple = card;
  p = reserveSession(p, "today", buildSession(atlas, p, settings, { now }));
  const today = p.session;
  p = reserveSession(p, "wordbook", buildSession(atlas, p, settings, { slot: "wordbook", ids: ["apple"], now }));
  p = grade(p, atlas, "wordbook", now);
  p = advanceStep(p, "wordbook", 15, now);
  assert.equal(p.cards.apple, card);
  assert.deepEqual(p.days, {});
  assert.equal(p.session, today);
  assert.equal(p.wordbookSession?.graded.apple, Rating.Good);
});

test("custom meaning questions use system distractors, retry without media, and retain own retries", () => {
  const atlas = mergeLearningAtlas(base, [lagoon]);
  let p = emptyProgress(base.id);
  const session = buildSession(atlas, p, settings, { slot: "wordbook", ids: [lagoon.id, lagoon.id, "missing"], now });
  assert.deepEqual(session.newIds, [lagoon.id]);
  const quiz = session.steps[1];
  assert.ok(quiz.kind === "meaning" && quiz.options?.length === 4 && quiz.options.includes(lagoon.id));
  p = reserveSession(p, "wordbook", session);
  p = grade(quizStart(p, "wordbook", now), atlas, "wordbook", now, false);
  p = advanceStep(p, "wordbook", 0, now);
  assert.equal(reconcileSession(atlas, p, "wordbook", now + 1), p);
  const retry = p.wordbookSession?.steps[2];
  assert.ok(retry?.kind === "spell" && retry.retry);
  p = grade(p, atlas, "wordbook", now + 1);
  assert.equal(p.cards[lagoon.id].reps, 1);
  assert.equal(p.days[dayKey(new Date(now))].r, 1);
});

test("fallback for a saved listen step checks the selected accent", () => {
  const a = mergeLearningAtlas(base, [lagoon], (_id, kind) => kind === "us" ? "blob:us" : null);
  const listen = { id: lagoon.id, kind: "listen", options: [lagoon.id, "apple"] } as const;
  const step = { ...listen, options: [...listen.options] };
  assert.equal(playableStep(a, step, "uk", now).kind, "meaning");
  assert.equal(playableStep(a, step, "us", now), step);
});

test("legacy rounds and word backups retain old data; server-backed collection roundtrips without media", () => {
  const stored = new Map<string, string>();
  Object.assign(globalThis, {
    window: { clearTimeout: () => {}, setTimeout: () => 0 },
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
  });
  store.useDataset(base.id);
  const legacy: ActiveSession = { id: "old", started: yesterday, steps: [{ id: "apple", kind: "intro" }], index: 0, graded: {}, newIds: ["apple"], reviewIds: [] };
  const p = sanitizeProgress({ ...emptyProgress(base.id), session: legacy, custom: [lagoon.entry] }, base.id);
  assert.equal(p.session?.id, "old");
  assert.equal(p.wordbookSession, null);
  store.progress(() => p);
  let result = importBackup(exportBackup());
  assert.ok(result.ok && result.collection === undefined);
  assert.equal(store.get().progress.custom[0].id, lagoon.id);
  const collection = [favorite("apple"), { ...lagoon, media: { img: "/should-not-be-backed-up" } }];
  store.settings({ ai: { ...settings.ai, text: { ...settings.ai.text, key: "secret" } } });
  const backup = exportBackup(collection);
  assert.ok(!backup.includes("should-not-be-backed-up") && !backup.includes("secret"));
  result = importBackup(backup);
  assert.ok(result.ok && result.collection?.length === 2);
  assert.equal(result.collection[0].notes, "My source");
  assert.equal(result.collection[1].entry?.id, lagoon.id);
});
