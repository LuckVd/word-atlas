import { classifyEleven, classifyMinimax, httpPost, httpPostRaw, minimaxEnvelopeError, withKeys } from "./keys";
import { ELEVEN_UK_VOICE, ELEVEN_US_VOICE } from "./config";
import { AiError } from "./errors";
import type { SpeechAi } from "./config";

export interface SpeechEngineCfg {
  engine: SpeechAi["engine"];
  elevenlabs: SpeechAi["elevenlabs"];
  minimax: SpeechAi["minimax"];
}

export async function synthSpeech(cfg: SpeechEngineCfg, accent: "uk" | "us", text: string, opts?: { start?: number; onSwitch?: (i: number) => void }): Promise<Blob> {
  if (cfg.engine === "elevenlabs") {
    const voice = accent === "us" ? ELEVEN_US_VOICE : ELEVEN_UK_VOICE;
    return withKeys({
      keys: cfg.elevenlabs.keys,
      start: opts?.start,
      call: async (key) => {
        const res = await httpPostRaw(
          `https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_64`,
          { "Content-Type": "application/json", "xi-api-key": key },
          { text, model_id: cfg.elevenlabs.model, language_code: "en" },
          120000,
        );
        if (res.blob) return res.blob;
        const kind = classifyEleven(res.status, res.text);
        throw new AiError(`ElevenLabs 出错（${res.status}）`, kind);
      },
      onSwitch: opts?.onSwitch,
    });
  }
  const voice = accent === "us" ? cfg.minimax.voiceUs : cfg.minimax.voiceUk;
  return withKeys({
    keys: cfg.minimax.keys,
    start: opts?.start,
    call: async (key) => {
      const res = await httpPost(
        "https://api.minimax.cn/v1/t2a_v2",
        { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        {
          model: cfg.minimax.model,
          text,
          stream: false,
          language_boost: "English",
          voice_setting: { voice_id: voice, speed: 0.9, vol: 1, pitch: 0 },
          audio_setting: { sample_rate: 32000, bitrate: 128000, format: "mp3", channel: 1 },
          output_format: "hex",
        },
        120000,
      );
      const env = minimaxEnvelopeError(res.json);
      if (env) throw env;
      const kind = classifyMinimax(res.status, res.text);
      if (kind !== "other") throw new AiError(`MiniMax 语音出错（${res.status}）`, kind);
      const hex = res.json?.data?.audio;
      if (typeof hex !== "string") throw new AiError("语音接口没有返回音频。", "other");
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return new Blob([bytes], { type: "audio/mpeg" });
    },
    onSwitch: opts?.onSwitch,
  });
}
