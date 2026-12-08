import { ARK_PLAN_BASE, defaultAi, TEXT_BASE_DEFAULT } from "../src/ai/config";
import { AiError } from "../src/ai/errors";
import { generateImage } from "../src/ai/image";
import { synthSpeech } from "../src/ai/speech";
import { generateEntry } from "../src/ai/text";
import type { ProfileStore, Purpose } from "./profiles";
import type { Provider } from "./queue";
import { mediaInput } from "./storage";

export function profileProvider(
  profiles: ProfileStore,
  adapters = { generateEntry, generateImage, synthSpeech },
): Provider {
  function selected(purpose: Purpose) {
    const profile = profiles.current(purpose);
    if (!profile) throw new AiError("还没有选择模型配置。", "invalid");
    return profile;
  }
  const rotation = ({ id, cursor }: { id: string; cursor: number }) => ({
    start: cursor,
    onSwitch: (index: number) => profiles.setCursor(id, index),
  });
  return {
    preview(word, notes, progress) {
      const p = selected("text");
      return adapters.generateEntry(
        {
          baseUrl: p.provider === "ark-plan" ? ARK_PLAN_BASE : TEXT_BASE_DEFAULT,
          model: p.model,
          key: "",
        },
        word,
        notes,
        { ...rotation(p), ...progress, keys: p.keys, disableThinking: p.provider === "ark-plan" },
      );
    },
    generate(entry, kind) {
      const input = mediaInput(entry, kind)!;
      if (kind === "img") {
        const p = selected("image");
        return adapters.generateImage(
          { model: p.model, keys: p.keys, active: p.cursor },
          input,
          rotation(p),
        );
      }
      const p = selected("speech");
      const speech = defaultAi().speech;
      const config = { model: p.model, keys: p.keys, active: p.cursor };
      if (p.provider === "minimax") {
        speech.engine = "minimax";
        speech.minimax = {
          ...speech.minimax,
          ...config,
          voiceUk: p.voiceUk ?? speech.minimax.voiceUk,
          voiceUs: p.voiceUs ?? speech.minimax.voiceUs,
        };
      } else {
        speech.engine = "elevenlabs";
        speech.elevenlabs = config;
      }
      return adapters.synthSpeech(
        speech,
        kind === "us" ? "us" : "uk",
        input,
        rotation(p),
      );
    },
  };
}
