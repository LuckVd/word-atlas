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
    const cefr = Math.max(0, base.cefr.indexOf(entry.cefr));
    const ref: WordRef = {
      id,
      word: entry.w,
      zh: entry.senses.map(({ pos, zh }) => `${pos} ${zh}`.trim()).join(" | "),
      ipa: entry.uk || entry.us,
      cefr,
      topic: Math.max(0, base.topics.findIndex(([topic]) => topic === entry.topic)),
      media: bits,
      order: levelOffsets.get(cefr) ?? 0,
    };
    byId.set(id, ref);
    entries.set(id, { ...entry, id, m: bits, media });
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
