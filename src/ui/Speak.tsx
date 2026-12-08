import { Volume2 } from "lucide-react";
import { useState } from "react";
import { play } from "../lib/audio";
import { toast } from "./Toast";

export function Speak({
  url,
  text,
  accent = "uk",
  label,
  size = "md",
  rate = 1,
  className = "",
  kbd,
  recordingOnly = false,
  ariaLabel,
}: {
  url: string | null;
  text: string;
  accent?: "uk" | "us";
  label?: React.ReactNode;
  size?: "sm" | "md" | "lg";
  rate?: number;
  className?: string;
  kbd?: string;
  recordingOnly?: boolean;
  ariaLabel?: string;
}) {
  const [on, setOn] = useState(false);
  if (recordingOnly && !url) return null;
  const run = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setOn(true);
    try {
      if (await play(url, text, accent, rate, recordingOnly) === "unavailable") {
        toast("录音暂时无法播放，请稍后重试。", "warn");
      }
    } finally {
      setOn(false);
    }
  };
  return (
    <button
      type="button"
      className={`speak speak-${size} ${on ? "is-on" : ""} ${label ? "has-label" : ""} ${className}`}
      onClick={run}
      aria-label={ariaLabel ?? (typeof label === "string" ? `朗读 ${label}` : `朗读 ${text}`)}
      title={kbd ? `朗读（${kbd}）` : "朗读"}
    >
      <span className="speak-icon">
        <Volume2 size={size === "lg" ? 22 : size === "sm" ? 15 : 18} strokeWidth={1.8} />
        <span className="speak-waves" />
      </span>
      {label && <span className="speak-label">{label}</span>}
    </button>
  );
}
