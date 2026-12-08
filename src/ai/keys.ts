import { AiError } from "./errors";

/** Rotate through a key pool: quota/invalid keys fall through to the next one. */
export async function withKeys<T>(args: {
  keys: string[];
  /** Persisted index of the key that last worked; rotation starts here. */
  start?: number;
  call: (key: string) => Promise<T>;
  onSwitch?: (index: number) => void;
}): Promise<T> {
  const keys = args.keys.filter(Boolean);
  if (!keys.length) throw new AiError("还没有配置 API key。", "invalid");
  const start = args.start !== undefined && args.start >= 0 && args.start < keys.length ? args.start : 0;
  let last: AiError | undefined;
  for (let step = 0; step < keys.length; step++) {
    const index = (start + step) % keys.length;
    try {
      const out = await args.call(keys[index]);
      if (step > 0) args.onSwitch?.(index);
      return out;
    } catch (e) {
      const err = e instanceof AiError ? e : new AiError(String(e), "other");
      // Rate limits get one delayed retry on the same key, then fall through.
      if (err.kind === "rate" || err.kind === "network") {
        await new Promise((r) => setTimeout(r, 1500));
        try {
          const out = await args.call(keys[index]);
          if (step > 0) args.onSwitch?.(index);
          return out;
        } catch (e2) {
          last = e2 instanceof AiError ? e2 : new AiError(String(e2), "other");
          if (last.kind === "content" || last.kind === "other") throw last;
        }
        continue;
      }
      if (err.kind === "invalid" || err.kind === "quota") {
        last = err;
        continue;
      }
      throw err; // content/other: other keys won't help
    }
  }
  throw last ?? new AiError("所有 key 都不可用。", "quota");
}

export async function httpPost(url: string, headers: Record<string, string>, payload: unknown, timeoutMs = 120000): Promise<{ status: number; text: string; json: any }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload), signal: ctl.signal });
  } catch (e) {
    throw new AiError(`网络请求失败（${e instanceof Error && e.name === "AbortError" ? "超时" : "无法连接"}）`, "network");
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, text, json };
}

/** POST that returns the raw body as a Blob (binary endpoints like TTS). Non-2xx returns status + text for classification. */
export async function httpPostRaw(url: string, headers: Record<string, string>, payload: unknown, timeoutMs = 120000): Promise<{ status: number; blob?: Blob; text: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload), signal: ctl.signal });
  } catch (e) {
    throw new AiError(`网络请求失败（${e instanceof Error && e.name === "AbortError" ? "超时" : "无法连接"}）`, "network");
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) return { status: res.status, text: await res.text().catch(() => "") };
  return { status: res.status, blob: await res.blob(), text: "" };
}

export async function httpGet(url: string, headers: Record<string, string>, timeoutMs = 60000): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { headers, signal: ctl.signal });
  } catch (e) {
    throw new AiError(`网络请求失败（${e instanceof Error && e.name === "AbortError" ? "超时" : "无法连接"}）`, "network");
  } finally {
    clearTimeout(timer);
  }
}

/** OpenAI-compatible chat endpoints (GLM etc.). */
export function classifyOpenai(status: number, body: string) {
  if (status === 401 || status === 403) return "invalid" as const;
  if (status === 429) return (body.includes("insufficient_quota") || body.includes("arrear") || /"code"\s*:\s*(?:"1310"|1310)\s*[,}]/.test(body)) ? ("quota" as const) : ("rate" as const);
  if (status >= 500) return "network" as const;
  return "other" as const;
}

/** MiniMax platform APIs (images, T2A). */
export function classifyMinimax(status: number, body: string) {
  if (status === 401) return /(quota|balance|arrear|credit|额度|余额|欠费)/i.test(body) ? ("quota" as const) : ("invalid" as const);
  if (status === 400) return /invalid|key/i.test(body) ? ("invalid" as const) : ("other" as const);
  if (status === 429) return "rate" as const;
  if (status >= 500) return "network" as const;
  return "other" as const;
}

/** MiniMax returns errors inside a 200 envelope (base_resp / data[].error). */
export function minimaxEnvelopeError(json: any): AiError | undefined {
  const base = json?.base_resp;
  if (base && base.status_code !== 0) {
    const msg = String(base.status_msg ?? "调用失败");
    const kind = /key|token|auth/i.test(msg) ? "invalid" : /balance|arrear|quota|credit|额度|余额/i.test(msg) ? "quota" : /rate|频率/i.test(msg) ? "rate" : "other";
    return new AiError(`MiniMax：${msg}（${base.status_code}）`, kind);
  }
  const item = Array.isArray(json?.data) ? json.data.find((d: any) => d?.error) : undefined;
  if (item?.error) {
    const code = String(item.error.code ?? "");
    if (code === "1027") return new AiError("内容未通过安全检查，请换一个场景描述。", "content");
    if (/key|auth/i.test(String(item.error.message))) return new AiError(`MiniMax：${item.error.message}`, "invalid");
    return new AiError(`MiniMax：${item.error.message ?? "生成失败"}`, "other");
  }
  return undefined;
}

/** ElevenLabs APIs. */
export function classifyEleven(status: number, body: string) {
  if (status === 401) return body.includes("quota_exceeded") ? ("quota" as const) : ("invalid" as const);
  if (status === 429) return "rate" as const;
  if (status >= 500) return "network" as const;
  return "other" as const;
}
