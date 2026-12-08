import { Download, Plus, RotateCcw, Upload, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { ARK_PLAN_MODEL_DEFAULT, defaultAi, IMAGE_MODELS, MINIMAX_UK_VOICE_DEFAULT, MINIMAX_US_VOICE_DEFAULT } from "../ai/config";
import { addModelProfile, getModelProfiles, selectModelProfile, useWordbook, type ModelProfiles, type ModelProvider, type ModelPurpose } from "../wordbook";
import { Sheet } from "../ui/Sheet";
import { useAtlas } from "../atlas/context";
import type { BrowseAtlas } from "../atlas/merge";
import { isMastered } from "../store/srs";
import { dayKey, exportBackup, importBackup, resetProgress, store, useStore, type Settings } from "../store/store";
import { toast } from "../ui/Toast";
import { streakOf } from "./Today";

export function Me({ privateAvailable, browseAtlas }: { privateAvailable: boolean; browseAtlas: BrowseAtlas }) {
  const atlas = useAtlas();
  const book = useWordbook();
  const progress = useStore((s) => s.progress);
  const settings = useStore((s) => s.settings);
  const saveError = useStore((s) => s.saveError);
  const file = useRef<HTMLInputElement>(null);

  const stats = useMemo(() => {
    const catalogCards = Object.entries(progress.cards).filter(([id]) => browseAtlas.byId.has(id));
    const litIds = catalogCards.map(([id]) => id).filter((id) => !browseAtlas.unclassifiedIds.has(id));
    const legacyIds = new Set(progress.custom.map(({ id }) => id));
    const cards = Object.entries(progress.cards).filter(([id]) => browseAtlas.byId.has(id) || legacyIds.has(id)).map(([, card]) => card);
    const days = Object.values(progress.days);
    const r = days.reduce((n, d) => n + d.r, 0);
    const c = days.reduce((n, d) => n + d.c, 0);
    const t = days.reduce((n, d) => n + d.t, 0);
    const forecast = Array.from({ length: 7 }, (_, i) => {
      const end = new Date();
      end.setHours(23, 59, 59, 999);
      end.setDate(end.getDate() + i);
      const start = new Date(end);
      start.setHours(0, 0, 0, 0);
      return cards.filter((x) => (i === 0 ? x.due <= end.getTime() : x.due >= start.getTime() && x.due <= end.getTime())).length;
    });
    return {
      learned: litIds.length,
      customLit: litIds.filter((id) => browseAtlas.customIds.has(id)).length,
      mastered: catalogCards.filter(([, card]) => isMastered(card)).length,
      accuracy: r ? Math.round((c / r) * 100) : 0,
      minutes: Math.round(t / 60),
      forecast,
    };
  }, [browseAtlas, progress]);

  const set = (patch: Partial<Settings>) => store.settings(patch);
  const download = () => {
    const blob = new Blob([exportBackup(book.connected ? book.records : undefined)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `word-atlas-backup-${dayKey()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  const restore = async (f: File) => {
    if (f.size > 30 * 1024 * 1024) return toast("文件太大，不像是学习备份。", "warn");
    const text = await f.text();
    let metadata: { collection?: unknown[] } | null;
    try { metadata = JSON.parse(text); } catch { return toast("无法读取这份 JSON 备份。", "warn"); }
    if (metadata?.collection?.length && !book.connected) return toast("这份备份含生词。请在生词本服务恢复后重新导入。", "warn");
    const r = importBackup(text);
    if (!r.ok) return toast(r.error, "warn");
    if (r.collection?.length) {
      try { await book.restore(r.collection); }
      catch (err) { return toast(`学习进度已恢复，但生词尚未全部导入：${err instanceof Error ? err.message : String(err)}`, "warn"); }
    }
    toast(`已恢复 ${r.cards} 个词的记忆`, "ok");
  };
  const maxF = Math.max(1, ...stats.forecast);

  return (
    <div className="page me">
      <header className="page-head">
        <p className="eyebrow">我的</p>
        <h1 className="display">你的星空</h1>
      </header>

      <section className="stat-strip">
        <div>
          <dt>连续学习</dt>
          <dd>
            {streakOf(progress.days)}
            <small>天</small>
          </dd>
        </div>
        <div>
          <dt>已点亮</dt>
          <dd>{stats.learned.toLocaleString()}{stats.customLit > 0 && <small>含自建词 {stats.customLit.toLocaleString()}</small>}</dd>
        </div>
        <div>
          <dt>长期记住</dt>
          <dd>{stats.mastered.toLocaleString()}</dd>
        </div>
        <div>
          <dt>首次正确率</dt>
          <dd>
            {stats.accuracy}
            <small>%</small>
          </dd>
        </div>
        <div>
          <dt>学习时长</dt>
          <dd>
            {stats.minutes}
            <small>分钟</small>
          </dd>
        </div>
      </section>

      <div className="me-grid">
        <section className="panel">
          <h3 className="eyebrow">过去 20 周</h3>
          <Heatmap days={progress.days} />
          <p className="muted">一格是一天，颜色越深，那天答得越多。「长期记住」指记忆稳定度超过 21 天。</p>
        </section>

        <section className="panel">
          <h3 className="eyebrow">未来 7 天的复习量</h3>
          <ol className="forecast">
            {stats.forecast.map((n, i) => (
              <li key={i}>
                <span style={{ height: `${(n / maxF) * 100}%` }} />
                <b>{n}</b>
                <small>{i === 0 ? "今天" : i === 1 ? "明天" : `+${i}`}</small>
              </li>
            ))}
          </ol>
        </section>

        <section className="panel settings">
          <h3 className="eyebrow">学习设置</h3>
          <Field label="每日新词" hint="复习不设上限，算法只安排快要遗忘的词。">
            <div className="segmented">
              {[5, 10, 15, 20, 30].map((n) => (
                <button key={n} className={settings.dailyNew === n ? "is-on" : ""} onClick={() => set({ dailyNew: n })}>
                  {n}
                </button>
              ))}
            </div>
          </Field>
          <Field label="从哪个难度开始" hint="跳过已经熟悉的低级别词。">
            <div className="segmented">
              {atlas.cefr.map((l, i) => (
                <button key={l} className={settings.startLevel === i ? "is-on" : ""} onClick={() => set({ startLevel: i })}>
                  {l}
                </button>
              ))}
            </div>
          </Field>
          <Field label="目标记忆率" hint="越高复习越频繁。90% 是大多数人的甜点。">
            <div className="segmented">
              {[0.85, 0.9, 0.95].map((n) => (
                <button key={n} className={settings.retention === n ? "is-on" : ""} onClick={() => set({ retention: n })}>
                  {Math.round(n * 100)}%
                </button>
              ))}
            </div>
          </Field>
          <Field label="发音">
            <div className="segmented">
              <button className={settings.accent === "uk" ? "is-on" : ""} onClick={() => set({ accent: "uk" })}>
                英式
              </button>
              <button className={settings.accent === "us" ? "is-on" : ""} onClick={() => set({ accent: "us" })}>
                美式
              </button>
            </div>
          </Field>
          <Field label="外观">
            <div className="segmented">
              {(
                [
                  ["system", "跟随系统"],
                  ["light", "浅色"],
                  ["dark", "深色"],
                ] as const
              ).map(([k, l]) => (
                <button key={k} className={settings.theme === k ? "is-on" : ""} onClick={() => set({ theme: k })}>
                  {l}
                </button>
              ))}
            </div>
          </Field>
          <Toggle label="自动播放发音" on={settings.autoplay} set={(v) => set({ autoplay: v })} />
          <Toggle label="界面音效" on={settings.sfx} set={(v) => set({ sfx: v })} />
          <Toggle label="开屏动画（每天一次）" on={settings.splash} set={(v) => set({ splash: v })} />
          <Toggle label="复习时加入拼写题" on={settings.spell} set={(v) => set({ spell: v })} />
          {privateAvailable && (
            <Field label="词库" hint="私人词库只在本机开发服务器中可用，不会被打包发布。">
              <div className="segmented">
                <button className={settings.dataset === "open" ? "is-on" : ""} onClick={() => set({ dataset: "open" })}>
                  开放图鉴
                </button>
                <button className={settings.dataset === "private" ? "is-on" : ""} onClick={() => set({ dataset: "private" })}>
                  私人 8000
                </button>
              </div>
            </Field>
          )}
        </section>

        <ModelSettings />

        <section className="panel">
          <h3 className="eyebrow">数据</h3>
          <p className="muted">学习进度保存在当前浏览器。生词本可用时，备份也包括生词和备注，不包括媒体或 API Key。</p>
          {saveError && <p className="warn-text">浏览器拒绝保存（可能是隐私模式或空间已满）。请尽快导出备份。</p>}
          <div className="data-actions">
            <button className="btn btn-ghost" onClick={download}>
              <Download size={18} /> 导出备份
            </button>
            <button className="btn btn-ghost" onClick={() => file.current?.click()}>
              <Upload size={18} /> 导入备份
            </button>
            <input ref={file} type="file" accept="application/json,.json" hidden onChange={(e) => e.target.files?.[0] && restore(e.target.files[0]).finally(() => (e.target.value = ""))} />
            <button
              className="btn btn-ghost btn-danger"
              onClick={() => {
                if (confirm("确定清空这个词库的全部学习记录？此操作无法撤销，建议先导出备份。")) {
                  resetProgress();
                  toast("学习记录已清空");
                }
              }}
            >
              <RotateCcw size={18} /> 清空记录
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="field">
      <div>
        <b>{label}</b>
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  );
}

const PURPOSES = ["text", "image", "speech"] as const;
const PURPOSE_LABEL: Record<ModelPurpose, string> = { text: "词条和例句", image: "插画", speech: "发音和例句朗读" };
const PROVIDERS: Record<ModelPurpose, readonly ModelProvider[]> = { text: ["glm", "ark-plan"], image: ["minimax"], speech: ["elevenlabs", "minimax"] };
const PROVIDER_LABEL: Record<ModelProvider, string> = { glm: "GLM", "ark-plan": "火山方舟 · Agent Plan", minimax: "MiniMax", elevenlabs: "ElevenLabs" };
const DEFAULT_AI = defaultAi();

function defaultModel(purpose: ModelPurpose, provider: ModelProvider) {
  if (purpose === "text") return provider === "ark-plan" ? ARK_PLAN_MODEL_DEFAULT : DEFAULT_AI.text.model;
  if (purpose === "image") return DEFAULT_AI.image.model;
  return provider === "minimax" ? DEFAULT_AI.speech.minimax.model : DEFAULT_AI.speech.elevenlabs.model;
}

function ModelSettings() {
  const [data, setData] = useState<ModelProfiles | null>(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<ModelPurpose | null>(null);
  const [switching, setSwitching] = useState(false);
  const close = useCallback(() => setEditing(null), []);
  const saved = (models: ModelProfiles) => {
    setData(models);
    close();
    toast("已保存模型配置。", "ok");
  };

  useEffect(() => {
    let active = true;
    getModelProfiles().then((models) => {
      if (active) { setData(models); setLoadError(""); }
    }, (err: unknown) => {
      if (active) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => { active = false; };
  }, [attempt]);

  const choose = async (purpose: ModelPurpose, id: string) => {
    if (!id || data?.active[purpose] === id) return;
    setSwitching(true);
    try {
      setData(await selectModelProfile(purpose, id));
      toast("已切换模型。", "ok");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "warn");
    } finally {
      setSwitching(false);
    }
  };

  return (
    <section className="panel settings ai-panel">
      <h3 className="eyebrow">AI 模型设置</h3>
      <p className="muted">为生词选择词条、插画和语音模型。API Key 只保存在服务端，不会回显。</p>
      {!data && (loadError ? (
        <div role="status">
          <p className="warn-text">{loadError}</p>
          <button className="btn btn-ghost" type="button" onClick={() => { setLoadError(""); setAttempt(attempt + 1); }}>重新加载模型</button>
        </div>
      ) : <p className="muted" role="status">正在加载模型…</p>)}
      {PURPOSES.map((purpose) => {
        const label = PURPOSE_LABEL[purpose];
        const options = data?.profiles.filter((profile) => profile.purpose === purpose) ?? [];
        const active = data?.active[purpose] ?? "";
        const selected = options.find(({ id }) => id === active);
        return (
          <Field key={purpose} label={label} hint={selected ? `已配置 · ${selected.keyCount} 把 Key` : undefined}>
            <div className="ai-model-choice">
              <select className="ai-input" aria-label={label} value={active} onChange={(e) => void choose(purpose, e.target.value)} disabled={!options.length || switching}>
                <option value="" disabled>{!data ? "未加载" : options.length ? "选择已保存的配置" : "尚未配置"}</option>
                {options.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.name} · {PROVIDER_LABEL[profile.provider]} / {profile.model}</option>
                ))}
              </select>
              <button className="btn btn-ghost" type="button" aria-label={`新增${label}模型`} onClick={() => setEditing(purpose)} disabled={!data || switching}>
                <Plus size={16} aria-hidden="true" /> 新增
              </button>
            </div>
          </Field>
        );
      })}
      {editing && <AddModelProfile key={editing} purpose={editing} dismiss={close} saved={saved} />}
    </section>
  );
}

function AddModelProfile({ purpose, dismiss, saved }: { purpose: ModelPurpose; dismiss: () => void; saved: (data: ModelProfiles) => void }) {
  const providers = PROVIDERS[purpose];
  const [provider, setProvider] = useState<ModelProvider>(providers[0]);
  const [name, setName] = useState("");
  const [model, setModel] = useState(() => defaultModel(purpose, providers[0]));
  const [voiceUk, setVoiceUk] = useState("");
  const [voiceUs, setVoiceUs] = useState("");
  const [keys, setKeys] = useState([""]);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  const title = `新增${PURPOSE_LABEL[purpose]}模型`;
  const usesVoices = purpose === "speech" && provider === "minimax";
  const close = useCallback(() => { if (!submitting.current) dismiss(); }, [dismiss]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const uniqueKeys = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
    if (submitting.current || !name.trim() || !model.trim() || !uniqueKeys.length) return;
    submitting.current = true;
    setSending(true);
    setError("");
    try {
      saved(await addModelProfile({
        name: name.trim(), purpose, provider, model: model.trim(), keys: uniqueKeys,
        ...(usesVoices && { voiceUk: voiceUk.trim() || undefined, voiceUs: voiceUs.trim() || undefined }),
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      setSending(false);
    }
  };

  return createPortal(
    <Sheet open onClose={close} label={title}>
      <form className="ai-model-form" onSubmit={(e) => void submit(e)}>
        <h2>{title}</h2>
        <label>供应商
          <select className="ai-input" value={provider} disabled={sending} onChange={(e) => {
            const next = e.target.value as ModelProvider;
            setProvider(next);
            setModel(defaultModel(purpose, next));
            setKeys([""]);
          }}>
            {providers.map((id) => <option key={id} value={id}>{PROVIDER_LABEL[id]}</option>)}
          </select>
        </label>
        <label>配置名称
          <input className="ai-input" value={name} onChange={(e) => setName(e.target.value)} placeholder={`${PROVIDER_LABEL[provider]} · 主用`} maxLength={60} required disabled={sending} />
        </label>
        <label>模型
          <input className="ai-input" list={purpose === "image" ? "wordbook-image-models" : undefined} value={model} onChange={(e) => setModel(e.target.value)} spellCheck={false} maxLength={120} required disabled={sending} />
        </label>
        {purpose === "image" && <datalist id="wordbook-image-models">{IMAGE_MODELS.map((name) => <option key={name} value={name} />)}</datalist>}
        {usesVoices && (
          <div className="ai-voice-fields">
            <label>英音音色
              <input className="ai-input" value={voiceUk} onChange={(e) => setVoiceUk(e.target.value)} placeholder={MINIMAX_UK_VOICE_DEFAULT} spellCheck={false} maxLength={120} disabled={sending} />
            </label>
            <label>美音音色
              <input className="ai-input" value={voiceUs} onChange={(e) => setVoiceUs(e.target.value)} placeholder={MINIMAX_US_VOICE_DEFAULT} spellCheck={false} maxLength={120} disabled={sending} />
            </label>
          </div>
        )}
        {keys.map((key, i) => (
          <div key={i} className="ai-key-row">
            <label>{i === 0 ? "API Key" : `API Key ${i + 1}`}
              <input className="ai-input" type="password" value={key} onChange={(e) => setKeys(keys.map((k, j) => j === i ? e.target.value : k))} autoComplete="off" spellCheck={false} maxLength={512} disabled={sending} />
            </label>
            {i > 0 && <button className="icon-btn" type="button" aria-label={`移除第 ${i + 1} 把 Key`} onClick={() => setKeys(keys.filter((_, j) => j !== i))} disabled={sending}><X size={16} aria-hidden="true" /></button>}
          </div>
        ))}
        {keys.length < 20 && <button className="link ai-add-key" type="button" onClick={() => setKeys([...keys, ""])} disabled={sending}><Plus size={14} aria-hidden="true" /> 添加另一把 Key</button>}
        {error && <p className="warn-text" role="alert">{error}</p>}
        <div className="data-actions">
          <button className="btn btn-primary" type="submit" disabled={sending || !name.trim() || !model.trim() || !keys.some((key) => key.trim())}>{sending ? "正在保存…" : "保存配置"}</button>
          <button className="btn btn-ghost" type="button" onClick={close} disabled={sending}>取消</button>
        </div>
      </form>
    </Sheet>,
    document.body,
  );
}

function Toggle({ label, on, set }: { label: string; on: boolean; set: (v: boolean) => void }) {
  return (
    <label className="field toggle">
      <b>{label}</b>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => set(e.target.checked)} />
      <span className="switch" aria-hidden="true" />
    </label>
  );
}

function Heatmap({ days }: { days: Record<string, { r: number }> }) {
  const weeks = 20;
  const end = new Date();
  const start = new Date();
  start.setDate(end.getDate() - (weeks * 7 - 1) - end.getDay());
  const cells: { k: string; v: number; future: boolean }[] = [];
  const d = new Date(start);
  for (let i = 0; i < (weeks + 1) * 7; i++) {
    const k = dayKey(d);
    cells.push({ k, v: days[k]?.r ?? 0, future: d > end });
    d.setDate(d.getDate() + 1);
  }
  const lvl = (v: number) => (v === 0 ? 0 : v < 10 ? 1 : v < 25 ? 2 : v < 50 ? 3 : 4);
  return (
    <div className="heatmap" role="img" aria-label="学习热力图">
      {cells.map((c) => (
        <span key={c.k} className={`h${c.future ? "x" : lvl(c.v)}`} title={`${c.k} · ${c.v} 题`} />
      ))}
    </div>
  );
}
