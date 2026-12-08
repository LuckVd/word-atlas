import { createReadStream, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { pipeline } from "node:stream";
import { AiError } from "../src/ai/errors";
import { validateEntry, type PreviewEvent } from "../src/ai/text";
import { normalize } from "../src/lib/text";
import { customId, sanitizeCustom } from "../src/store/custom";
import { Queue, type Provider } from "./queue";
import { ProfileInputError, purposeOf, readProfile } from "./profiles";
import {
  KINDS,
  type Collection,
  type MediaKind,
  type Storage,
} from "./storage";

const BASE = "/api/wordbook";
const MAX_BODY = 32 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const MAX_NOTES = 300;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(res: ServerResponse, status: number, value: object) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

const isObj = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

async function jsonBody(
  req: IncomingMessage,
  allowEmpty = false,
): Promise<Record<string, unknown>> {
  const badBody = () => new HttpError(400, "请求内容必须是 JSON 对象。");
  const tooLarge = () => new HttpError(413, "请求内容过长。");
  if (Number(req.headers["content-length"]) > MAX_BODY) {
    req.resume();
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) {
      req.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  if (!size && allowEmpty) return {};
  const mime = req.headers["content-type"]
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (mime !== "application/json")
    throw new HttpError(415, "请使用 application/json。");
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw badBody();
  }
  if (!isObj(body)) throw badBody();
  return body;
}

function headword(value: unknown) {
  if (typeof value !== "string") throw new HttpError(400, "请输入单词。");
  const word = value.trim();
  if (word.length > 40 || !/^(?=.*\p{L})[\p{L}\p{M}'’\- ]+$/u.test(word))
    throw new HttpError(400, "请输入有效的单词或短语（最多 40 字符）。");
  return word;
}

function userNotes(value: unknown) {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new HttpError(400, "备注必须是文本。");
  return value.trim().slice(0, MAX_NOTES);
}

function idParam(value: unknown) {
  if (typeof value !== "string" || !ID.test(value))
    throw new HttpError(400, "词卡 ID 无效。");
  return value;
}

const mediaKind = (value: unknown): value is MediaKind =>
  KINDS.some((kind) => value === kind);

function boolean(value: unknown, fallback: boolean) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new HttpError(400, "开关值无效。");
  return value;
}

function readCollection(
  body: Record<string, unknown>,
  byId: ReadonlyMap<string, string>,
  builtin: ReadonlySet<string>,
  createOnly: boolean,
): Collection {
  const id = idParam(body.id);
  const notes = userNotes(body.notes);
  const now = Date.now();
  const added = body.added === undefined ? now : body.added;
  if (
    typeof added !== "number" ||
    !Number.isSafeInteger(added) ||
    added < 1 ||
    added > now + 300_000
  )
    throw new HttpError(400, "收藏时间无效。");
  if (body.entry === undefined) {
    if (!byId.has(id)) throw new HttpError(400, "系统词库中没有这张词卡。");
    return { id, notes, added };
  }
  if (!isObj(body.entry) || !id.startsWith("cw-"))
    throw new HttpError(400, "自建词条无效。");
  const w = headword(body.entry.w);
  if (
    id !== customId(w) ||
    (body.entry.id !== undefined && body.entry.id !== id)
  )
    throw new HttpError(400, "自建词 ID 与词条不一致。");
  if (builtin.has(normalize(w)) && !createOnly)
    throw new HttpError(409, "系统词库已有这个词，请收藏原词卡。");
  const entry = sanitizeCustom([{ ...body.entry, id, w, notes, added }])[0];
  if (!entry) throw new HttpError(400, "词条缺少有效的释义或例句。");
  return { id, notes, added, entry };
}

function rangeOf(header: string, size: number): [number, number] | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const end =
    match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start <= end &&
    start < size
  )
    return [start, end];
}

function serveMedia(
  req: IncomingMessage,
  res: ServerResponse,
  storage: Storage,
  id: string,
  kind: MediaKind,
) {
  const missing = () => new HttpError(404, "媒体尚未就绪。");
  const job = storage.job(id, kind);
  if (job?.status !== "ready" || !job.mime) throw missing();
  const path = storage.path(job);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw missing();
  const { size } = stat;
  res.setHeader("Accept-Ranges", "bytes");
  const range = req.headers.range && rangeOf(req.headers.range, size);
  if (req.headers.range && !range) {
    res.setHeader("Content-Range", `bytes */${size}`);
    res.writeHead(416).end();
    return;
  }
  if (range)
    res.setHeader("Content-Range", `bytes ${range[0]}-${range[1]}/${size}`);
  res.writeHead(range ? 206 : 200, {
    "Content-Type": job.mime,
    "Content-Length": range ? range[1] - range[0] + 1 : size,
  });
  if (req.method === "HEAD") res.end();
  else
    pipeline(
      createReadStream(
        path,
        range ? { start: range[0], end: range[1] } : undefined,
      ),
      res,
      () => {},
    );
}

function previewError(e: unknown): HttpError {
  if (e instanceof AiError) {
    if (e.kind === "content")
      return new HttpError(
        422,
        "无法为该输入生成有效词条，请检查单词和上下文。",
      );
    if (e.kind === "quota")
      return new HttpError(
        503,
        "当前文本配置的额度已用完，请切换配置或稍后再试。",
      );
    if (e.kind === "rate")
      return new HttpError(503, "文本服务暂不可用，请稍后重试。");
    if (e.kind === "invalid")
      return new HttpError(503, "服务端文本模型尚未配置或授权失效。");
  }
  return new HttpError(502, "词条生成失败，请重试。");
}

export function createApi(opts: {
  storage: Storage;
  provider: Provider;
  builtin: ReadonlyMap<string, string>;
}) {
  const { storage, provider, builtin } = opts;
  const builtinNames = new Set(Array.from(builtin.values(), normalize));
  const queue = new Queue(storage, provider);
  let previewing = false;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const path = req.url?.split("?", 1)[0] ?? "";
    const sub =
      path === BASE
        ? []
        : path.startsWith(`${BASE}/`)
          ? path.slice(BASE.length + 1).split("/")
          : undefined;
    if (!sub) throw new HttpError(404, "接口不存在。");
    const media =
      (req.method === "GET" || req.method === "HEAD") &&
      sub.length === 3 &&
      sub[1] === "media";
    if (sub.length === 1 && sub[0] === "profiles") {
      if (req.method === "GET") return json(res, 200, storage.profiles.state());
      if (req.method === "POST") {
        storage.profiles.create(readProfile(await jsonBody(req)));
        return json(res, 200, storage.profiles.state());
      }
    }
    if (
      sub.length === 2 &&
      sub[0] === "profiles" &&
      sub[1] === "active" &&
      req.method === "PUT"
    ) {
      const { purpose: value, id } = await jsonBody(req);
      const purpose = purposeOf(value);
      if (typeof id !== "string" || !ID.test(id))
        throw new HttpError(400, "配置 ID 无效。");
      if (!storage.profiles.select(purpose, id))
        throw new HttpError(404, "该用途下没有这套配置。");
      return json(res, 200, storage.profiles.state());
    }

    if (!sub.length && req.method === "GET")
      return json(res, 200, { records: storage.list() });
    if (!sub.length && req.method === "POST") {
      const body = await jsonBody(req);
      const createOnly = boolean(body.createOnly, false);
      const autoGenerate = boolean(body.autoGenerate, true);
      const collection = readCollection(
        body,
        builtin,
        builtinNames,
        createOnly,
      );
      const prior = storage.get(collection.id);
      if (
        prior?.entry &&
        collection.entry &&
        normalize(prior.entry.w) !== normalize(collection.entry.w)
      ) {
        throw new HttpError(409, "自建词 ID 已被其他词使用。");
      }
      const record = storage.save(collection, autoGenerate, createOnly);
      queue.kick();
      return json(res, 200, { record });
    }
    if (sub.length === 1 && sub[0] === "preview" && req.method === "POST") {
      const body = await jsonBody(req);
      const word = headword(body.word);
      const notes = userNotes(body.notes);
      if (previewing)
        throw new HttpError(429, "已有词条正在生成，请稍后重试。");
      previewing = true;
      const streaming = req.headers.accept === "application/x-ndjson";
      const cancel = new AbortController();
      const onClose = () => cancel.abort();
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const send = (event: PreviewEvent) => {
        if (!res.destroyed) res.write(JSON.stringify(event) + "\n");
      };
      try {
        if (streaming) {
          res.once("close", onClose);
          res.writeHead(200, {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "X-Accel-Buffering": "no",
          });
          send({ pending: true });
          heartbeat = setInterval(() => send({ pending: true }), 10_000);
        }
        const entry = validateEntry(await provider.preview(word, notes, streaming ? {
          signal: cancel.signal,
          onStage: (stage) => send({ stage }),
        } : undefined), word);
        entry.w = headword(entry.w);
        if (entry.ex.length !== 2 || entry.ex.some((example) => !example.zh))
          throw new Error("Preview must have two bilingual examples");
        if (!streaming) return json(res, 200, { entry });
        send({ entry });
      } catch (e) {
        const error = previewError(e);
        if (!streaming || !res.headersSent) throw error;
        send({ error: error.message });
      } finally {
        clearInterval(heartbeat);
        res.off("close", onClose);
        previewing = false;
      }
      return res.end();
    }
    if (sub.length === 1 && req.method === "DELETE" && ID.test(sub[0])) {
      storage.delete(sub[0]);
      return res.writeHead(204).end();
    }
    if (sub.length === 2 && sub[1] === "retry" && req.method === "POST") {
      const id = idParam(sub[0]);
      const { kinds } = await jsonBody(req, true);
      if (
        kinds !== undefined &&
        (!Array.isArray(kinds) ||
          kinds.length > KINDS.length ||
          !kinds.every(mediaKind))
      )
        throw new HttpError(400, "媒体类型无效。");
      const collection = storage.get(id);
      if (!collection) throw new HttpError(404, "未找到词卡。");
      const record = storage.retry(collection, kinds ?? [...KINDS]);
      queue.kick();
      return json(res, 200, { record });
    }
    if (media && mediaKind(sub[2]))
      return serveMedia(req, res, storage, idParam(sub[0]), sub[2]);
    throw new HttpError(404, "接口不存在。");
  }

  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000 },
    (req, res) => {
      void handle(req, res).catch((err: unknown) => {
        if (res.destroyed) return;
        if (res.headersSent) return res.destroy();
        if (err instanceof HttpError)
          return json(res, err.status, { error: err.message });
        if (err instanceof ProfileInputError)
          return json(res, 400, { error: err.message });
        console.error("Wordbook request failed internally");
        return json(res, 500, { error: "生词本服务暂不可用。" });
      });
    },
  );
  server.once("listening", () => queue.start());
  return { server, stop: () => queue.stop() };
}
