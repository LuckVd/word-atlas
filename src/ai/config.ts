/** AI generation settings: providers, models and rotating key pools. */

export interface TextAi {
  baseUrl: string;
  key: string;
  model: string;
}

export interface ImageAi {
  /** Provider is fixed to MiniMax for now; model is user-selectable. */
  model: string;
  keys: string[];
  active: number;
}

export interface SpeechElevenLabs {
  model: string;
  keys: string[];
  active: number;
}

export interface SpeechMinimax {
  model: string;
  keys: string[];
  active: number;
  voiceUk: string;
  voiceUs: string;
}

export interface SpeechAi {
  engine: "elevenlabs" | "minimax";
  elevenlabs: SpeechElevenLabs;
  minimax: SpeechMinimax;
}

export interface AiConfig {
  text: TextAi;
  image: ImageAi;
  speech: SpeechAi;
}

export const TEXT_BASE_DEFAULT = "https://open.bigmodel.cn/api/coding/paas/v4";
export const ARK_PLAN_BASE = "https://ark.cn-beijing.volces.com/api/plan/v3";
export const ARK_PLAN_MODEL_DEFAULT = "deepseek-v4-1-flash-261017";
export const IMAGE_MODELS = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"] as const;
export const SPEECH_ENGINES = ["elevenlabs", "minimax"] as const;
export const ELEVEN_MODEL_DEFAULT = "eleven_v4_turbo";
export const ELEVEN_UK_VOICE = "Xb7hH8MSUJpSbSDYk0k2"; // Alice, same as the built-in atlas
export const ELEVEN_US_VOICE = "EXAVITQu4vr4xnSDxMaL"; // Sarah
export const MINIMAX_TTS_MODEL_DEFAULT = "speech-2.8-turbo";
export const MINIMAX_UK_VOICE_DEFAULT = "English_Graceful_Lady";
export const MINIMAX_US_VOICE_DEFAULT = "Serene_Woman";

export const defaultAi = (): AiConfig => ({
  text: { baseUrl: TEXT_BASE_DEFAULT, key: "", model: "glm-5.3-flash" },
  image: { model: "MiniMax-H3-Image", keys: [], active: 0 },
  speech: {
    engine: "elevenlabs",
    elevenlabs: { model: ELEVEN_MODEL_DEFAULT, keys: [], active: 0 },
    minimax: { model: MINIMAX_TTS_MODEL_DEFAULT, keys: [], active: 0, voiceUk: MINIMAX_UK_VOICE_DEFAULT, voiceUs: MINIMAX_US_VOICE_DEFAULT },
  },
});

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max = 300): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const num = (v: unknown, lo: number, hi: number): number =>
  typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.floor(v) : lo;
/** Key pool: strings only, trimmed, no blanks, capped. */
const keyPool = (v: unknown): string[] =>
  Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === "string" && !!x.trim())
        .map((x) => x.trim().slice(0, 300))
        .slice(0, 20)
    : [];

export function sanitizeAi(v: unknown): AiConfig {
  const a = defaultAi();
  if (!isObj(v)) return a;
  if (isObj(v.text)) {
    a.text.baseUrl = str(v.text.baseUrl) || TEXT_BASE_DEFAULT;
    a.text.key = str(v.text.key);
    a.text.model = str(v.text.model, 120) || "glm-5.3-flash";
  }
  if (isObj(v.image)) {
    a.image.model = str(v.image.model, 120) || a.image.model;
    a.image.keys = keyPool(v.image.keys);
    a.image.active = num(v.image.active, 0, 19);
  }
  if (isObj(v.speech)) {
    if (v.speech.engine === "elevenlabs" || v.speech.engine === "minimax") a.speech.engine = v.speech.engine;
    if (isObj(v.speech.elevenlabs)) {
      a.speech.elevenlabs.model = str(v.speech.elevenlabs.model, 120) || ELEVEN_MODEL_DEFAULT;
      a.speech.elevenlabs.keys = keyPool(v.speech.elevenlabs.keys);
      a.speech.elevenlabs.active = num(v.speech.elevenlabs.active, 0, 19);
    }
    if (isObj(v.speech.minimax)) {
      a.speech.minimax.model = str(v.speech.minimax.model, 120) || MINIMAX_TTS_MODEL_DEFAULT;
      a.speech.minimax.keys = keyPool(v.speech.minimax.keys);
      a.speech.minimax.active = num(v.speech.minimax.active, 0, 19);
      a.speech.minimax.voiceUk = str(v.speech.minimax.voiceUk, 120) || MINIMAX_UK_VOICE_DEFAULT;
      a.speech.minimax.voiceUs = str(v.speech.minimax.voiceUs, 120) || MINIMAX_US_VOICE_DEFAULT;
    }
  }
  return a;
}

/** Backups must never carry credentials. */
export function stripAiSecrets(ai: AiConfig): AiConfig {
  return {
    text: { ...ai.text, key: "" },
    image: { ...ai.image, keys: [], active: 0 },
    speech: {
      ...ai.speech,
      elevenlabs: { ...ai.speech.elevenlabs, keys: [], active: 0 },
      minimax: { ...ai.speech.minimax, keys: [], active: 0 },
    },
  };
}
