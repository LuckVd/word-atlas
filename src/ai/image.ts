import { classifyMinimax, httpGet, httpPost, minimaxEnvelopeError, withKeys } from "./keys";
import { STYLE_IMAGE } from "./prompt";
import { AiError } from "./errors";
import type { ImageAi } from "./config";

/** Generate one square illustration for a scene; returns the image blob. */
export async function generateImage(cfg: ImageAi, scene: string, opts?: { start?: number; onSwitch?: (i: number) => void }): Promise<Blob> {
  return withKeys({
    keys: cfg.keys,
    start: opts?.start,
    call: async (key) => {
      const res = await httpPost(
        "https://api.minimax.cn/v1/images/generations",
        { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        {
          model: cfg.model,
          prompt: `${STYLE_IMAGE}\n\nScene: ${scene}`,
          size: "1024x1024",
          n: 1,
          // Keep the house style prompt intact; enhanced prompts dilute it.
          disable_prompt_enhanced: true,
          response_format: "url",
        },
        300000,
      );
      const env = minimaxEnvelopeError(res.json);
      if (env) throw env;
      const kind = classifyMinimax(res.status, res.text);
      if (kind !== "other") throw new AiError(`插画接口出错（${res.status}）`, kind);
      const url = res.json?.data?.[0]?.url;
      if (typeof url !== "string") throw new AiError("插画接口没有返回图片。", "other");
      const img = await httpGet(url, {}, 60000);
      if (!img.ok) throw new AiError("图片下载失败。", "network");
      return await img.blob();
    },
    onSwitch: opts?.onSwitch,
  });
}
