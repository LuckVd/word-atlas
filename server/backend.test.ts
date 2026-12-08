import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { ARK_PLAN_BASE, ARK_PLAN_MODEL_DEFAULT, TEXT_BASE_DEFAULT } from "../src/ai/config";
import { AiError } from "../src/ai/errors";
import { generateEntry, type GeneratedEntry } from "../src/ai/text";
import { customId } from "../src/store/custom";
import { createApi } from "./api";
import { readProfile, type ProfileState } from "./profiles";
import { profileProvider } from "./provider";
import type { Provider } from "./queue";
import {
  KINDS,
  Storage,
  type CollectionRecord,
  type MediaKind,
} from "./storage";

const BASE = "/api/wordbook";
const headers = { "Content-Type": "application/json" };
const IMAGE = new Uint8Array([255, 216, 255, 224, 1, 2, 3, 4, 5]);
const SOUND = new Uint8Array([73, 68, 51, 4, 0, 0, 1, 2]);
const builtin = new Map([
  ["library", "library"],
  ["access", "access"],
]);

function entry(w = "sonder"): GeneratedEntry {
  return {
    w,
    uk: "/a/",
    us: "/a/",
    senses: [{ pos: "n.", zh: "领悟", en: "realization" }],
    ex: [
      {
        en: "I felt sonder as I walked by strangers.",
        zh: "与陌生人擦肩而过，我有了新的领悟。",
      },
      {
        en: "Urban life can provoke a sense of sonder when people cross paths without ever speaking.",
        zh: "城市里人们不曾交谈却不断擦肩而过，这会带来一种特别的领悟。",
      },
    ],
    col: [],
    fam: [],
    syn: [],
    ant: [],
    tip: "",
    cefr: "B2",
    topic: "thinking",
    scene: "The street at midnight.",
    flag: "",
  };
}

const normal: Provider = {
  preview: async (word) => entry(word),
  generate: async (_, kind) =>
    new Blob([kind === "img" ? IMAGE : SOUND], {
      type: "application/octet-stream",
    }),
};

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "wordbook-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(t: TestContext, dir: string, provider: Provider = normal) {
  const storage = new Storage(dir);
  const { server, stop } = createApi({
    builtin,
    storage,
    provider,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}${BASE}`;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    stop();
    const close = once(server, "close");
    server.close();
    server.closeAllConnections();
    await close;
    storage.close();
  }
  t.after(close);
  const post = (path: string, body: object) =>
    fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
  const list = async () =>
    (
      (await (await fetch(url, { headers })).json()) as {
        records: CollectionRecord[];
      }
    ).records;
  return { url, post, list, close, storage };
}

async function eventually<T>(fn: () => Promise<T | undefined>) {
  for (let i = 0; i < 80; i++) {
    const result = await fn();
    if (result) return result;
    await delay(15);
  }
  throw new Error("Timed out waiting for backend state");
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test("tokenless previews, canonical IDs, and idempotent import", async (t) => {
  const dir = temp(t);
  let notesSeen: string | undefined;
  const { url, post, list } = await start(t, dir, {
    ...normal,
    preview: async (word, notes) => {
      notesSeen = notes;
      return entry(word);
    },
  });
  const unauthenticated = await fetch(url);
  assert.equal(unauthenticated.status, 200);
  assert.equal(unauthenticated.headers.get("www-authenticate"), null);
  assert.equal(unauthenticated.headers.get("set-cookie"), null);
  assert.equal((await post("/_access", {})).status, 404);
  assert.equal(
    (await fetch(url + "/_access", { method: "DELETE" })).status,
    404,
  );
  assert.equal((await post("", { id: "bogus" })).status, 400);
  assert.equal(
    (await post("", { id: "../../escape", entry: entry() })).status,
    400,
  );
  assert.equal(
    (await post("", { id: "cw-invalid", entry: entry() })).status,
    400,
  );
  assert.equal(
    (await post("", { id: customId("library"), entry: entry("library") }))
      .status,
    409,
  );
  assert.equal((await post("/preview", { word: "---" })).status, 400);
  const preview = await post("/preview", {
    word: "sonder",
    notes: "  On the train.  ",
  });
  assert.equal(preview.status, 200);
  assert.equal(notesSeen, "On the train.");
  assert.equal((await preview.json()).entry.w, "sonder");
  assert.deepEqual(await list(), []);
  assert.equal(
    (await post("", { id: "access", notes: "builtin" })).status,
    200,
  );
  assert.equal(
    (await fetch(url + "/access", { method: "DELETE", headers })).status,
    204,
  );
  assert.deepEqual(await list(), []);
  const id = customId("sonder");
  const importData = {
    id,
    entry: entry(),
    notes: "legacy",
    added: 432,
    createOnly: true,
    autoGenerate: false,
  };
  assert.equal((await post("", importData)).status, 200);
  assert.equal(
    (
      await post("", {
        ...importData,
        notes: "overwritten",
        added: 123,
        autoGenerate: true,
      })
    ).status,
    200,
  );
  const [saved] = await list();
  assert.equal(saved.notes, "legacy");
  assert.equal(saved.added, 432);
  assert.equal(saved.entry?.id, id);
  assert.deepEqual(saved.media, {});
  const big = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ notes: "a".repeat(32768) }),
  });
  assert.equal(big.status, 413);
});

test("durable, parallel jobs resume after restart without rerunning ready outputs", async (t) => {
  const dir = temp(t);
  const blocked = deferred();
  const calls: MediaKind[] = [];
  const one = await start(t, dir, {
    ...normal,
    async generate(word, kind) {
      calls.push(kind);
      if (kind !== "img") await blocked.promise;
      return normal.generate(word, kind);
    },
  });
  const id = customId("sonder");
  assert.equal((await one.post("", { id, entry: entry() })).status, 200);
  await eventually(async () =>
    (await one.list())[0].media.img === "ready" ? true : undefined,
  );
  assert.deepEqual(calls, [...KINDS]);
  assert.equal((await one.list())[0].media.ex, "running");
  await one.close();
  blocked.release();

  // Simulate a crash after committing the media file but before marking its row ready.
  const storage = new Storage(dir);
  const uk = storage.job(id, "uk")!;
  mkdirSync(storage.assetFolder(uk), { recursive: true });
  writeFileSync(storage.path(uk), SOUND);
  storage.close();

  const replayed: MediaKind[] = [];
  const two = await start(t, dir, {
    ...normal,
    async generate(word, kind) {
      replayed.push(kind);
      return normal.generate(word, kind);
    },
  });
  await eventually(async () => {
    const [record] = await two.list();
    return KINDS.every((kind) => record.media[kind] === "ready")
      ? record
      : undefined;
  });
  assert.deepEqual(replayed, ["us", "ex"]);
  const audioUrl = `${two.url}/${id}/media/uk`;
  assert.equal((await fetch(audioUrl)).status, 200);
  const part = await fetch(audioUrl, { headers: { Range: "bytes=0-2" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-type"), "audio/mpeg");
  assert.equal(await part.text(), "ID3");
  const head = await fetch(audioUrl, { method: "HEAD", headers });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get("content-length")), SOUND.length);
  assert.equal(await head.text(), "");
});

test("a retry only regenerates the requested kind and rejects unsafe provider formats", async (t) => {
  const dir = temp(t);
  const counts = new Map<MediaKind, number>();
  const { url, post, list } = await start(t, dir, {
    ...normal,
    async generate(word, kind) {
      const n = counts.get(kind) ?? 0;
      counts.set(kind, n + 1);
      if (kind === "img" && !n)
        return new Blob(["<svg xmlns='http://www.w3.org/2000/svg'/>"], {
          type: "image/svg+xml",
        });
      return normal.generate(word, kind);
    },
  });
  const id = customId("sonder");
  assert.equal((await post("", { id, entry: entry() })).status, 200);
  await eventually(async () => {
    const [record] = await list();
    return record.media.img === "failed" && record.media.ex === "ready"
      ? record
      : undefined;
  });
  assert.equal(
    (await fetch(`${url}/${id}/media/img`, { headers })).status,
    404,
  );
  assert.equal((await post(`/${id}/retry`, { kinds: ["nope"] })).status, 400);
  assert.equal(
    (await post(`/${id}/retry`, { kinds: ["img", "ex"] })).status,
    200,
  );
  await eventually(async () =>
    (await list())[0].media.img === "ready" ? true : undefined,
  );
  assert.equal(counts.get("img"), 2);
  assert.equal(counts.get("ex"), 1);
  assert.deepEqual(
    new Uint8Array(
      await (await fetch(`${url}/${id}/media/img`, { headers })).arrayBuffer(),
    ),
    IMAGE,
  );
  assert.equal(
    (await fetch(`${url}/${id}`, { method: "DELETE", headers })).status,
    204,
  );
  assert.deepEqual(await list(), []);
  assert.equal(
    (await fetch(`${url}/${id}/media/img`, { headers })).status,
    404,
  );
});

test("same-kind work is serialized and deleted work cannot overwrite a replacement", async (t) => {
  const dir = temp(t);
  const gate = deferred();
  const seen: string[] = [];
  const { url, post, list } = await start(t, dir, {
    ...normal,
    async generate(word, kind) {
      if (kind !== "img") return normal.generate(word, kind);
      seen.push(word.scene);
      if (seen.length === 1) {
        await gate.promise;
        return new Blob([IMAGE, new Uint8Array([88])]);
      }
      return normal.generate(word, kind);
    },
  });
  const id = customId("sonder");
  await post("", { id, entry: { ...entry(), scene: "original scene" } });
  await eventually(async () => (seen.length ? true : undefined));
  assert.equal(
    (await fetch(`${url}/${id}`, { method: "DELETE", headers })).status,
    204,
  );
  await post("", { id, entry: { ...entry(), scene: "replacement scene" } });
  await eventually(async () =>
    (await list())[0].media.ex === "ready" ? true : undefined,
  );
  assert.deepEqual(seen, ["original scene"]);
  assert.equal((await list())[0].media.img, "queued");
  gate.release();
  await eventually(async () =>
    (await list())[0].media.img === "ready" ? true : undefined,
  );
  assert.deepEqual(seen, ["original scene", "replacement scene"]);
  assert.deepEqual(
    new Uint8Array(
      await (await fetch(`${url}/${id}/media/img`, { headers })).arrayBuffer(),
    ),
    IMAGE,
  );
});

test("tokenless model settings accept multiple profiles, redact keys and persist active choice", async (t) => {
  const dir = temp(t);
  const one = await start(t, dir);
  const read = async (r: Response): Promise<ProfileState> => {
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.doesNotMatch(
      text,
      /first-key|second-key|replacement-key|"keys"|"secret_keys"/,
    );
    return JSON.parse(text);
  };
  assert.deepEqual(await read(await fetch(one.url + "/profiles")), {
    profiles: [],
    active: { text: null, image: null, speech: null },
  });
  const first = {
    name: "GLM 主用",
    purpose: "text",
    provider: "glm",
    model: "glm-first",
    keys: [" first-key ", "first-key", "second-key"],
  };
  let state = await read(await one.post("/profiles", first));
  const firstId = state.profiles[0].id;
  assert.equal(state.profiles[0].keyCount, 2);
  assert.equal(state.active.text, firstId);
  state = await read(
    await one.post("/profiles", {
      ...first,
      name: "GLM 备用",
      model: "glm-second",
      keys: ["replacement-key"],
    }),
  );
  const secondId = state.profiles[1].id;
  assert.equal(
    state.active.text,
    firstId,
    "adding a profile does not switch the selection",
  );
  assert.equal(
    (await one.post("/profiles", { ...first, purpose: "speech" })).status,
    400,
  );
  assert.equal(
    (await one.post("/profiles", { ...first, keys: ["bad key"] })).status,
    400,
  );
  const select = (purpose: string, id: string) =>
    fetch(one.url + "/profiles/active", {
      method: "PUT",
      headers,
      body: JSON.stringify({ purpose, id }),
    });
  assert.equal((await select("image", secondId)).status, 404);
  assert.equal(
    (await read(await select("text", secondId))).active.text,
    secondId,
  );
  await one.close();
  const two = await start(t, dir);
  state = await read(await fetch(two.url + "/profiles"));
  assert.equal(state.active.text, secondId);
  assert.deepEqual(
    state.profiles.map((p) => p.name),
    ["GLM 主用", "GLM 备用"],
  );
});

test("one-time env bootstrap retains wordbook data, both speech engines, defaults and legacy cursors", (t) => {
  const dir = temp(t);
  let storage = new Storage(dir);
  storage.save({ id: "library", notes: "keep", added: 100 }, false, false);
  storage.setCursor("speech:elevenlabs", 1);
  storage.setCursor("image", 1);
  storage.close();
  storage = new Storage(dir);
  storage.profiles.bootstrap({
    WORDBOOK_TEXT_KEY: "glm-existing",
    WORDBOOK_TEXT_MODEL: "glm-existing-model",
    WORDBOOK_IMAGE_KEYS: "img-primary,img-backup",
    WORDBOOK_MINIMAX_KEYS: "minimax-a,minimax-b",
    WORDBOOK_ELEVENLABS_KEYS: "eleven-a,eleven-b",
    WORDBOOK_SPEECH_ENGINE: "minimax",
    WORDBOOK_MINIMAX_VOICE_UK: "custom-voice",
  });
  assert.equal(storage.get("library")?.notes, "keep");
  const before = storage.profiles.state();
  assert.deepEqual(
    before.profiles.map((p) => [p.purpose, p.provider, p.keyCount]),
    [
      ["text", "glm", 1],
      ["image", "minimax", 2],
      ["speech", "elevenlabs", 2],
      ["speech", "minimax", 2],
    ],
  );
  assert.equal(storage.profiles.current("text")?.model, "glm-existing-model");
  assert.deepEqual(storage.profiles.current("image")?.keys, [
    "img-primary",
    "img-backup",
  ]);
  assert.equal(storage.profiles.current("image")?.cursor, 1);
  assert.deepEqual(storage.profiles.current("speech")?.keys, [
    "minimax-a",
    "minimax-b",
  ]);
  assert.equal(storage.profiles.current("speech")?.voiceUk, "custom-voice");
  assert.equal(storage.profiles.current("speech")?.voiceUs, "Serene_Woman");
  const elevenId = before.profiles.find((p) => p.provider === "elevenlabs")!.id;
  assert.ok(storage.profiles.select("speech", elevenId));
  assert.equal(storage.profiles.current("speech")?.cursor, 1);
  storage.close();
  storage = new Storage(dir);
  storage.profiles.bootstrap({
    WORDBOOK_TEXT_KEY: "new-env-should-not-overwrite",
  });
  assert.deepEqual(storage.profiles.state(), {
    ...before,
    active: { ...before.active, speech: elevenId },
  });
  assert.deepEqual(storage.profiles.current("text")?.keys, ["glm-existing"]);
  storage.close();
});

test("active GLM pool rotates and persists after quota, but never switches profile automatically", async (t) => {
  const dir = temp(t);
  let storage = new Storage(dir);
  const profiles = storage.profiles;
  const first = profiles.create({
    purpose: "text",
    provider: "glm",
    name: "first",
    model: "glm-one",
    keys: ["depleted", "working"],
  });
  const other = profiles.create({
    purpose: "text",
    provider: "glm",
    name: "other",
    model: "glm-two",
    keys: ["also-depleted"],
  });
  const requests: [string, string][] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string, opts: RequestInit) => {
      assert.equal(input, TEXT_BASE_DEFAULT + "/chat/completions");
      const headers = new Headers(opts.headers);
      const key = headers.get("Authorization")!;
      const model = JSON.parse(opts.body as string).model;
      requests.push([model, key]);
      return key.endsWith("depleted")
        ? new Response(JSON.stringify({ error: { code: 1310 } }), {
            status: 429,
          })
        : Response.json({
            choices: [{ message: { content: JSON.stringify(entry()) } }],
          });
    },
  );
  const result = await profileProvider(profiles).preview("sonder", "");
  assert.equal(result.w, "sonder");
  assert.deepEqual(requests, [
    ["glm-one", "Bearer depleted"],
    ["glm-one", "Bearer working"],
  ]);
  assert.equal(profiles.current("text")?.id, first);
  assert.equal(profiles.current("text")?.cursor, 1);
  storage.close();
  storage = new Storage(dir);
  t.after(() => storage.close());
  const provider = profileProvider(storage.profiles);
  await provider.preview("sonder", "");
  assert.deepEqual(requests.slice(2), [["glm-one", "Bearer working"]]);
  assert.ok(storage.profiles.select("text", other));
  await assert.rejects(
    () => provider.preview("sonder", ""),
    (error) => error instanceof AiError && error.kind === "quota",
  );
  assert.deepEqual(requests.slice(3), [["glm-two", "Bearer also-depleted"]]);
  assert.equal(storage.profiles.current("text")?.id, other);
});

test("legacy profile schema upgrades without losing keys, cursors or active choices", (t) => {
  const dir = temp(t);
  const old = new DatabaseSync(join(dir, "wordbook.sqlite"));
  old.exec(`
    CREATE TABLE provider_profiles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, purpose TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, secret_keys TEXT NOT NULL,
      voice_uk TEXT, voice_us TEXT, cursor INTEGER NOT NULL DEFAULT 0,
      UNIQUE (purpose,id),
      CHECK ((purpose='text' AND provider='glm') OR (purpose='image' AND provider='minimax') OR (purpose='speech' AND provider IN ('minimax','elevenlabs')))
    ) STRICT;
    CREATE TABLE active_profiles (
      purpose TEXT PRIMARY KEY, profile_id TEXT NOT NULL,
      FOREIGN KEY (purpose,profile_id) REFERENCES provider_profiles(purpose,id)
    ) STRICT;
    CREATE TABLE wordbook_meta (key TEXT PRIMARY KEY) STRICT;
    INSERT INTO wordbook_meta VALUES ('provider_env_bootstrap_v1');
    INSERT INTO provider_profiles VALUES
      ('other','GLM secondary','text','glm','glm-other','["other"]',NULL,NULL,0),
      ('main','GLM primary','text','glm','glm-main','["first","second"]',NULL,NULL,1),
      ('voice','Speech','speech','minimax','tts','["speech-key"]','voice-uk','voice-us',0);
    INSERT INTO active_profiles VALUES ('text','main'), ('speech','voice');
  `);
  old.close();

  const storage = new Storage(dir);
  t.after(() => storage.close());
  const profiles = storage.profiles;
  profiles.bootstrap({ WORDBOOK_TEXT_KEY: "do-not-reimport" });
  assert.deepEqual(profiles.state().profiles.map(({ id }) => id), ["other", "main", "voice"]);
  assert.deepEqual(profiles.current("text")?.keys, ["first", "second"]);
  assert.equal(profiles.current("text")?.cursor, 1);
  assert.equal(profiles.current("speech")?.voiceUs, "voice-us");

  const ark = readProfile({
    purpose: "text", provider: "ark-plan", name: "Ark", model: ARK_PLAN_MODEL_DEFAULT, keys: ["test-ark"],
  });
  assert.throws(() => readProfile({ ...ark, purpose: "image" }), /不支持/);
  const arkId = profiles.create(ark);
  assert.equal(profiles.current("text")?.id, "main");
  assert.ok(profiles.select("text", arkId));
  const reopened = new Storage(dir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.profiles.state().active, { text: arkId, image: null, speech: "voice" });
});

test("selected Ark profile sends the model and key to the Agent Plan endpoint", async (t) => {
  const storage = new Storage(temp(t));
  t.after(() => storage.close());
  const model = ARK_PLAN_MODEL_DEFAULT;
  storage.profiles.create({ purpose: "text", provider: "ark-plan", name: "Ark", model, keys: ["test-ark"] });
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    assert.equal(url, ARK_PLAN_BASE + "/chat/completions");
    assert.equal(new Headers(opts.headers).get("Authorization"), "Bearer test-ark");
    assert.equal(JSON.parse(opts.body as string).model, model);
    return Response.json({ choices: [{ message: { content: JSON.stringify(entry()) } }] });
  });
  assert.equal((await profileProvider(storage.profiles).preview("sonder", "")).w, "sonder");
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("streamed previews deliver stages and safe results, without exposing model reasoning", async (t) => {
  const { url, storage } = await start(t, temp(t), {
    ...normal,
    async preview(word, _notes, progress) {
      assert.ok(progress?.signal);
      progress.onStage?.("thinking");
      progress.onStage?.("writing");
      if (word === "error") throw new Error("private upstream details");
      return entry(word);
    },
  });
  const preview = (word: string) => fetch(`${url}/preview`, {
    method: "POST", headers: { ...headers, Accept: "application/x-ndjson" }, body: JSON.stringify({ word }),
  });
  const res = await preview("sonder");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const events = (await res.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events, [{ pending: true }, { stage: "thinking" }, { stage: "writing" }, { entry: entry() }]);
  assert.equal(storage.get(customId("sonder")), undefined);
  const failed = await (await preview("error")).text();
  assert.match(failed, /词条生成失败/);
  assert.doesNotMatch(failed, /private upstream details/);
});

test("Ark streams without deep thinking and assembles fragmented SSE text", async (t) => {
  const storage = new Storage(temp(t));
  t.after(() => storage.close());
  storage.profiles.create({ purpose: "text", provider: "ark-plan", name: "Ark", model: ARK_PLAN_MODEL_DEFAULT, keys: ["test-ark"] });
  t.mock.method(globalThis, "fetch", async (_url: string, opts: RequestInit) => {
    const body = JSON.parse(opts.body as string);
    assert.equal(body.stream, true);
    assert.deepEqual(body.thinking, { type: "disabled" });
    const serialized = JSON.stringify(entry());
    const event = (delta: object) => `data: ${JSON.stringify({ choices: [{ delta }] })}\r\n\r\n`;
    const bytes = new TextEncoder().encode(event({ content: serialized.slice(0, 30) }) + event({ content: serialized.slice(30) }) + "data: [DONE]\n\n");
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    } });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  const stages: string[] = [];
  assert.deepEqual(await profileProvider(storage.profiles).preview("sonder", "", { onStage: (stage) => stages.push(stage) }), entry());
  assert.deepEqual(stages, ["writing"]);
});

test("media generation dispatches to whichever image or speech profile was selected", async (t) => {
  const storage = new Storage(temp(t));
  t.after(() => storage.close());
  const profiles = storage.profiles;
  profiles.create({
    purpose: "image",
    provider: "minimax",
    name: "Image",
    model: "image-model",
    keys: ["image-key"],
  });
  const eleven = profiles.create({
    purpose: "speech",
    provider: "elevenlabs",
    name: "Eleven",
    model: "eleven-model",
    keys: ["eleven-key"],
  });
  profiles.create({
    purpose: "speech",
    provider: "minimax",
    name: "MiniMax",
    model: "tts-model",
    keys: ["mini-key"],
    voiceUk: "custom-uk",
    voiceUs: "custom-us",
  });
  assert.equal(profiles.current("speech")?.id, eleven);
  const item = { ...entry(), id: customId("sonder"), notes: "", added: 1 };
  const observed: unknown[] = [];
  const provider = profileProvider(profiles, {
    generateEntry,
    async generateImage(cfg, scene) {
      observed.push([cfg.model, cfg.keys, scene]);
      return new Blob([IMAGE]);
    },
    async synthSpeech(cfg, accent, text) {
      const choice = cfg[cfg.engine];
      observed.push([
        cfg.engine,
        choice.model,
        choice.keys,
        accent,
        text,
        cfg.minimax.voiceUs,
      ]);
      return new Blob([SOUND]);
    },
  });
  await provider.generate(item, "img");
  await provider.generate(item, "ex");
  const minimax = profiles
    .state()
    .profiles.find((p) => p.provider === "minimax" && p.purpose === "speech")!;
  assert.ok(profiles.select("speech", minimax.id));
  await provider.generate(item, "us");
  assert.deepEqual(observed, [
    ["image-model", ["image-key"], item.scene],
    [
      "elevenlabs",
      "eleven-model",
      ["eleven-key"],
      "uk",
      item.ex[0].en,
      "Serene_Woman",
    ],
    ["minimax", "tts-model", ["mini-key"], "us", item.w, "custom-us"],
  ]);
});
