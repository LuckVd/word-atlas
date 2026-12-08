import { classifyOpenai, httpPost, withKeys } from "./keys";
import { TEXT_SYSTEM, wordPrompt } from "./prompt";
import { AiError } from "./errors";
import type { TextAi } from "./config";
import { streamLines } from "../lib/streamLines";

export type PreviewStage = "thinking" | "writing";
export type PreviewProgress = { onStage?: (stage: PreviewStage) => void; signal?: AbortSignal };
export type PreviewEvent = { stage: PreviewStage } | { entry: GeneratedEntry } | { error: string } | { pending: true };

export interface GeneratedEntry {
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
  scene: string;
  flag: string;
}

const CEFR = ["A1", "A2", "B1", "B2", "C1", "C2"];

const strArr = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().slice(0, 120)).slice(0, max) : [];

const stripFences = (text: string) =>
  text.trim().startsWith("```") ? text.trim().replace(/^```(?:json)?\s*/, "").replace(/```\s*$/, "") : text.trim();

/** Coerce a model response into a safe entry; throws a readable error on structural problems. */
export function validateEntry(raw: unknown, word: string): GeneratedEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AiError("模型没有返回 JSON 词条。", "other");
  const r = raw as Record<string, unknown>;
  if (typeof r.flag === "string" && r.flag.trim()) throw new AiError(`模型提示这个词有问题：${r.flag.trim()}`, "content");
  const senses = Array.isArray(r.senses)
    ? r.senses
        .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
        .map((s) => ({
          pos: typeof s.pos === "string" ? s.pos.trim().slice(0, 8) : "",
          zh: typeof s.zh === "string" ? s.zh.trim().slice(0, 60) : "",
          en: typeof s.en === "string" ? s.en.trim().slice(0, 120) : "",
        }))
        .filter((s) => s.zh)
        .slice(0, 3)
    : [];
  const ex = Array.isArray(r.ex)
    ? r.ex
        .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
        .map((s) => ({ en: typeof s.en === "string" ? s.en.trim().slice(0, 200) : "", zh: typeof s.zh === "string" ? s.zh.trim().slice(0, 120) : "" }))
        .filter((s) => s.en)
        .slice(0, 2)
    : [];
  if (!senses.length) throw new AiError("生成的词条缺少中文释义。", "other");
  if (!ex.length) throw new AiError("生成的词条缺少例句。", "other");
  const cefr = typeof r.cefr === "string" && CEFR.includes(r.cefr) ? r.cefr : "B1";
  const topic = typeof r.topic === "string" && r.topic ? r.topic : "thinking";
  return {
    w: (typeof r.w === "string" && r.w.trim()) || word,
    uk: typeof r.uk === "string" ? r.uk.trim().slice(0, 40) : "",
    us: typeof r.us === "string" ? r.us.trim().slice(0, 40) : "",
    senses,
    ex,
    col: strArr(r.col, 4),
    fam: strArr(r.fam, 4),
    syn: strArr(r.syn, 3),
    ant: strArr(r.ant, 2),
    tip: typeof r.tip === "string" ? r.tip.trim().slice(0, 80) : "",
    cefr,
    topic,
    scene: typeof r.scene === "string" ? r.scene.trim().slice(0, 300) : "",
    flag: "",
  };
}

function checkTextStatus(status: number, body: string) {
  if (status < 200 || status >= 300) {
    throw new AiError(`文本接口出错（${status}）`, classifyOpenai(status, body));
  }
}

async function streamText(url: string, headers: Record<string, string>, payload: object, progress: PreviewProgress) {
  const timeout = AbortSignal.timeout(105_000);
  const signal = progress.signal ? AbortSignal.any([progress.signal, timeout]) : timeout;
  try {
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, stream: true }), signal });
    if (!response.ok) checkTextStatus(response.status, await response.text());
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      return typeof content === "string" ? content : "";
    }
    if (!response.body) return "";
    let content = "";
    let thinking = false;
    for await (const line of streamLines(response.body)) {
      if (!line.startsWith("data:")) continue;
      const event = line.slice(5).trim();
      if (event === "[DONE]") break;
      if (!event) continue;
      const data = JSON.parse(event);
      if (data.error) throw new AiError("文本生成中断。", "other");
      const delta = data?.choices?.[0]?.delta;
      if (!thinking && !content && typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
        thinking = true;
        progress.onStage?.("thinking");
      }
      if (typeof delta?.content === "string" && delta.content) {
        if (!content) progress.onStage?.("writing");
        content += delta.content;
        if (content.length > 64_000) throw new AiError("词条内容过长。", "other");
      }
    }
    return content;
  } catch (error) {
    if (progress.signal?.aborted) throw new AiError("词条生成已取消。", "other");
    if (error instanceof AiError) throw error;
    throw new AiError("文本生成中断。", timeout.aborted || error instanceof TypeError ? "network" : "other");
  }
}

export async function generateEntry(cfg: TextAi, word: string, notes: string, opts?: PreviewProgress & { keys?: string[]; start?: number; onSwitch?: (i: number) => void; disableThinking?: boolean }): Promise<GeneratedEntry> {
  const text = await withKeys({
    keys: opts?.keys ?? (cfg.key ? [cfg.key] : []),
    start: opts?.start,
    call: async (key) => {
      const url = `${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`;
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
      const payload = {
        model: cfg.model,
        messages: [
          { role: "system", content: TEXT_SYSTEM },
          { role: "user", content: wordPrompt(word, notes) },
        ],
        temperature: 0.7,
        ...(opts?.disableThinking && { thinking: { type: "disabled" } }),
      };
      let msg: unknown;
      if (opts?.onStage) {
        msg = await streamText(url, headers, payload, opts);
      } else {
        const res = await httpPost(url, headers, payload, 180000);
        checkTextStatus(res.status, res.text);
        msg = res.json?.choices?.[0]?.message?.content;
      }
      if (typeof msg !== "string" || !msg.trim()) throw new AiError("文本接口返回为空。", "other");
      return msg;
    },
    onSwitch: opts?.onSwitch,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(text));
  } catch {
    throw new AiError("模型返回的不是合法 JSON，请重试。", "other");
  }
  const obj = (parsed ?? {}) as Record<string, unknown>;
  const entry = Array.isArray(parsed) ? (parsed as unknown[])[0] : ((obj.entries as unknown[] | undefined)?.[0] as unknown) ?? obj;
  return validateEntry(entry, word);
}
