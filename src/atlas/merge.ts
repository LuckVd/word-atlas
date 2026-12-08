import { classifyCefr, classifyTopic } from "../ai/prompt";
import type { CustomWord } from "../store/custom";
import { MEDIA, type Atlas, type Entry, type WordRef } from "./types";

export interface LearningCollectionItem {
  id: string;
  added: number;
  notes: string;
  entry?: CustomWord;
}

export type LearningMediaKind = "img" | "uk" | "us" | "ex";
export type LearningMediaUrl = (id: string, kind: LearningMediaKind) => string | null | undefined;

export interface LearningAtlas extends Atlas {
  customWords: readonly WordRef[];
}

export interface BrowseAtlas extends Atlas {
  systemWords: readonly WordRef[];
  customIds: ReadonlySet<string>;
  unclassifiedIds: ReadonlySet<string>;
  geometry: { systemWords: readonly WordRef[]; customWords: readonly WordRef[] };
}

const geometryBySystem = new WeakMap<readonly WordRef[], BrowseAtlas["geometry"]>();

/** Extend the browsing catalog without changing the system learning path. */
export function browseCatalog(learning: LearningAtlas): BrowseAtlas {
  const systemWords = learning.words;
  const custom = learning.customWords.map((ref, i) => ({ ...ref, order: systemWords.length + i }));
  const classified = custom.filter((ref) => ref.topic >= 0 && ref.cefr >= 0);
  let geometry = geometryBySystem.get(systemWords);
  // Media updates affect cards and playback, but not the positions of stars.
  if (!geometry || geometry.customWords.length !== classified.length || classified.some((ref, i) => {
    const previous = geometry?.customWords[i];
    return previous?.id !== ref.id || previous.topic !== ref.topic || previous.cefr !== ref.cefr;
  })) {
    geometry = { systemWords, customWords: classified };
    geometryBySystem.set(systemWords, geometry);
  }
  const byId = custom.length ? new Map(learning.byId) : learning.byId;
  for (const ref of custom) byId.set(ref.id, ref);
  return {
    ...learning,
    words: custom.length ? [...systemWords, ...custom] : systemWords,
    count: learning.count + custom.length,
    byId,
    systemWords,
    customIds: new Set(custom.map(({ id }) => id)),
    unclassifiedIds: new Set(custom.filter(({ topic, cefr }) => topic < 0 || cefr < 0).map(({ id }) => id)),
    geometry,
  };
}

/** Extend the lookup surface for Learn without changing the system catalog. */
export function mergeLearningAtlas(base: Atlas, items: readonly LearningCollectionItem[], mediaUrl?: LearningMediaUrl): LearningAtlas {
  const byId = new Map(base.byId);
  const entries = new Map<string, Entry>();
  const customWords: WordRef[] = [];
  const levelOffsets = new Map<number, number>();
  for (const w of base.words) if (!levelOffsets.has(w.cefr)) levelOffsets.set(w.cefr, w.order);

  for (const { id, entry } of items) {
    if (!entry || byId.has(id)) continue;
    const media = { img: mediaUrl?.(id, "img"), uk: mediaUrl?.(id, "uk"), us: mediaUrl?.(id, "us"), ex: mediaUrl?.(id, "ex") };
    const bits = (Object.keys(media) as LearningMediaKind[]).reduce((n, kind) => n | (media[kind] ? MEDIA[kind] : 0), 0);
    const level = classifyCefr(entry.cefr);
    const topic = classifyTopic(entry.topic);
    const cefr = base.cefr.indexOf(level);
    const ref: WordRef = {
      id,
      word: entry.w,
      zh: entry.senses.map(({ pos, zh }) => `${pos} ${zh}`.trim()).join(" | "),
      ipa: entry.uk || entry.us,
      cefr,
      topic: base.topics.findIndex(([key]) => key === topic),
      media: bits,
      order: levelOffsets.get(cefr) ?? 0,
    };
    byId.set(id, ref);
    entries.set(id, { ...entry, id, cefr: level, topic, m: bits, media });
    customWords.push(ref);
  }
  return {
    ...base,
    byId,
    customWords,
    entry: async (id) => entries.get(id) ?? (await base.entry(id)),
    peek: (id) => entries.get(id) ?? base.peek(id),
    img: (ref, size) => entries.has(ref.id) ? entries.get(ref.id)?.media?.img ?? null : base.img(ref, size),
    audio: (ref, kind) => entries.has(ref.id) ? entries.get(ref.id)?.media?.[kind] ?? null : base.audio(ref, kind),
  };
}
