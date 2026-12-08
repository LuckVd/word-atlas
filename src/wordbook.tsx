import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { GeneratedEntry, PreviewEvent, PreviewStage } from "./ai/text";
import { streamLines } from "./lib/streamLines";
import type { LearningCollectionItem } from "./atlas/merge";
import { store, useStore } from "./store/store";

export const mediaKinds = ["img", "uk", "us", "ex"] as const;
export type MediaKind = (typeof mediaKinds)[number];
export type MediaStatus = "queued" | "running" | "ready" | "failed";
export type WordbookRecord = LearningCollectionItem & { media: Partial<Record<MediaKind, MediaStatus>> };
export type WordbookSave = LearningCollectionItem & { autoGenerate?: boolean; createOnly?: boolean };

export type ModelPurpose = "text" | "image" | "speech";
export type ModelProvider = "glm" | "ark-plan" | "minimax" | "elevenlabs";
export type NewModelProfile = { name: string; purpose: ModelPurpose; provider: ModelProvider; model: string; keys: string[]; voiceUk?: string; voiceUs?: string };
export type ModelProfile = Omit<NewModelProfile, "keys"> & { id: string; keyCount: number };
export type ModelProfiles = { profiles: ModelProfile[]; active: Record<ModelPurpose, string | null> };

const API = `${import.meta.env.BASE_URL}api/wordbook`;
const NONE: WordbookRecord[] = [];

async function fetchApi(path: string, method = "GET", body?: unknown, accept = "application/json") {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers: { Accept: accept, ...(body !== undefined && { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(path === "/preview" ? 120_000 : 12_000),
    });
  } catch {
    throw new Error("暂时无法访问生词本服务，请稍后重试。");
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(typeof data?.error === "string" ? data.error : `生词本服务请求失败 (${response.status})。`);
  }
  return response;
}

async function readJson<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  if (!response.headers.get("Content-Type")?.includes("application/json")) throw new Error("未找到生词本服务，请检查部署配置。");
  return response.json();
}

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  return readJson(await fetchApi(path, method, body));
}

async function previewEntry(word: string, notes: string, onStage?: (stage: PreviewStage) => void) {
  const response = await fetchApi("/preview", "POST", { word, notes }, "application/x-ndjson");
  if (!response.headers.get("Content-Type")?.includes("application/x-ndjson")) {
    return (await readJson<{ entry: GeneratedEntry }>(response)).entry;
  }
  if (response.body) {
    try {
      for await (const line of streamLines(response.body)) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as PreviewEvent;
        if ("entry" in event) return event.entry;
        if ("error" in event) throw new Error(event.error);
        if ("stage" in event) onStage?.(event.stage);
      }
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof SyntaxError || error instanceof DOMException)) throw error;
    }
  }
  throw new Error("词条生成中断，请重试。");
}

export const getModelProfiles = () => request<ModelProfiles>("/profiles");
export const addModelProfile = (profile: NewModelProfile) => request<ModelProfiles>("/profiles", "POST", profile);
export const selectModelProfile = (purpose: ModelPurpose, id: string) => request<ModelProfiles>("/profiles/active", "PUT", { purpose, id });

export function mediaPending(record: WordbookRecord) {
  return Object.values(record.media).some((value) => value === "queued" || value === "running");
}

interface Wordbook {
  records: WordbookRecord[];
  connected: boolean;
  error: string;
  refresh: () => void;
  preview: typeof previewEntry;
  save: (item: WordbookSave) => Promise<WordbookRecord>;
  restore: (items: readonly LearningCollectionItem[]) => Promise<void>;
  remove: (id: string) => Promise<void>;
  retry: (id: string, kind: MediaKind) => Promise<void>;
  mediaUrl: (id: string, kind: MediaKind) => string | null;
}

const Context = createContext<Wordbook | null>(null);

export function useWordbook() {
  const value = useContext(Context);
  if (!value) throw new Error("Missing WordbookProvider");
  return value;
}

export function WordbookProvider({ children }: { children: ReactNode }) {
  const [records, setRecords] = useState<WordbookRecord[]>(NONE);
  const [connected, setConnected] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [migrationError, setMigrationError] = useState("");
  const revision = useRef(0);
  const fetchRecords = useRef<() => void>(() => {});
  const legacy = useStore((state) => state.progress.custom);
  const pendingRef = useRef(false);
  const hasPending = records.some(mediaPending);
  pendingRef.current = hasPending;
  const refresh = useCallback(() => fetchRecords.current(), []);

  useEffect(() => {
    if (hasPending) refresh();
  }, [hasPending, refresh]);

  useEffect(() => {
    try { sessionStorage.removeItem("word-atlas.wordbook-access"); } catch { /* browser storage unavailable */ }
    let stopped = false;
    let timer = 0;
    let inFlight = false;
    const tick = async () => {
      if (inFlight || stopped) return;
      window.clearTimeout(timer);
      inFlight = true;
      const before = revision.current;
      try {
        const data = await request<{ records: WordbookRecord[] }>("");
        if (stopped) return;
        if (before === revision.current) setRecords((current) => JSON.stringify(current) === JSON.stringify(data.records) ? current : data.records);
        setConnected(true);
        setConnectionError("");
      } catch (err) {
        if (!stopped) setConnectionError(err instanceof Error ? err.message : String(err));
      } finally {
        inFlight = false;
        if (!stopped) timer = window.setTimeout(tick, pendingRef.current ? 2400 : 12_000);
      }
    };
    fetchRecords.current = tick;
    void tick();
    window.addEventListener("focus", tick);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener("focus", tick);
    };
  }, []);

  const apply = useCallback((record: WordbookRecord) => {
    revision.current++;
    setRecords((current) => [record, ...current.filter((item) => item.id !== record.id)].sort((a, b) => b.added - a.added || a.id.localeCompare(b.id)));
  }, []);

  const save = useCallback(async (item: WordbookSave) => {
    const { record } = await request<{ record: WordbookRecord }>("", "POST", { autoGenerate: false, ...item });
    apply(record);
    return record;
  }, [apply]);

  const restore = useCallback(async (items: readonly LearningCollectionItem[]) => {
    for (const item of items) {
      const { record } = await request<{ record: WordbookRecord }>("", "POST", { ...item, autoGenerate: false, createOnly: true });
      apply(record);
    }
  }, [apply]);

  useEffect(() => {
    if (!connected || connectionError || !legacy.length) return;
    let active = true;
    const dataset = store.get().progress.datasetId;
    void restore(legacy.map((entry) => ({ id: entry.id, notes: entry.notes, added: entry.added, entry }))).then(() => {
      if (active && store.get().progress.datasetId === dataset) {
        const migrated = new Set(legacy);
        store.progress((progress) => ({ ...progress, custom: progress.custom.filter((entry) => !migrated.has(entry)) }));
        setMigrationError("");
      }
    }, (err: unknown) => {
      if (active) setMigrationError(`旧生词暂未迁移：${err instanceof Error ? err.message : String(err)}`);
    });
    return () => { active = false; };
  }, [connected, connectionError, legacy, restore]);

  const remove = useCallback(async (id: string) => {
    await request(`/${encodeURIComponent(id)}`, "DELETE");
    revision.current++;
    setRecords((current) => current.filter((item) => item.id !== id));
  }, []);

  const retry = useCallback(async (id: string, kind: MediaKind) => {
    const { record } = await request<{ record: WordbookRecord }>(`/${encodeURIComponent(id)}/retry`, "POST", { kinds: [kind] });
    apply(record);
  }, [apply]);

  const map = useMemo(() => new Map(records.map((record) => [record.id, record])), [records]);
  const mediaUrl = useCallback((id: string, kind: MediaKind) => {
    const record = map.get(id);
    return connected && record?.media[kind] === "ready" ? `${API}/${encodeURIComponent(id)}/media/${kind}` : null;
  }, [connected, map]);

  // A saved session can still reference legacy words while their server import is in flight.
  const collection = useMemo(() => connected && legacy.length
    ? [...records, ...legacy.filter((entry) => !map.has(entry.id)).map((entry) => ({ id: entry.id, added: entry.added, notes: entry.notes, entry, media: {} }))]
    : records, [connected, legacy, map, records]);
  const error = connectionError || migrationError;
  const value = useMemo(() => ({ records: collection, connected, error, refresh, preview: previewEntry, save, restore, remove, retry, mediaUrl }), [collection, connected, error, refresh, save, restore, remove, retry, mediaUrl]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
