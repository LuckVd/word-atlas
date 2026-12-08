export type ErrKind = "quota" | "invalid" | "rate" | "content" | "network" | "other";

/** Error from an AI provider call; `kind` decides whether the next key should be tried. */
export class AiError extends Error {
  constructor(message: string, readonly kind: ErrKind) {
    super(message);
    this.name = "AiError";
  }
}
