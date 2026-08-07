/**
 * inline-image-read.ts (v2)
 *
 * Auto-inline binary assets read via the `read` tool as multimodal content
 * for vision- and audio-capable pi models.
 *
 * Two modes per asset type (images/audio/video):
 *   - "inline":     attach the base64 asset directly to the next LLM request.
 *                   Zero roundtrips; requires the active model to accept the
 *                   modality natively. (Verified: minimax-cn/MiniMax-M3 images.)
 *   - "transcribe": POST the asset to a configured external model, get a
 *                   text description back, inject the description as a
 *                   plain-text block. Works with any active model — including
 *                   text-only ones. (Useful for audio on minimax, since
 *                   minimax's Anthropic-compatible endpoint does not accept
 *                   audio input.)
 *
 * Pipeline selection is per-mode in settings.json:
 *
 *   {
 *     "inlineImageRead": {
 *       "schemaVersion": 2,
 *       "images": {
 *         "pipeline": "inline",
 *         "maxBytes": 5242880,
 *         "mimeTypes": ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"]
 *       },
 *       "audio": {
 *         "pipeline": "transcribe",
 *         "maxBytes": 20971520,
 *         "mimeTypes": ["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/flac"],
 *         "transcribe": {
 *           "provider": "minimax-cn",
 *           "model": "MiniMax-M3",
 *           "prompt": "Describe the audio in detail. If silent, say so. Reply in plain text only — no markdown, no preamble.",
 *           "maxOutputTokens": 1024
 *         }
 *       }
 *     }
 *   }
 *
 * The transcribe pipeline currently targets the minimax-cn Anthropic-compatible
 * endpoint (`https://api.minimaxi.com/anthropic`). It uses the same
 * `MINIMAX_CN_API_KEY` env var that the main pi session uses. To wire a
 * different provider, set `transcribe.endpoint` + `transcribe.apiKeyEnv` in
 * settings.json.
 */

import { readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Mode = "images" | "audio" | "video";

type InlineModeConfig = {
  enabled?: boolean;
  pipeline?: "inline" | "transcribe";
  maxBytes?: number;
  mimeTypes?: string[];
};

type TranscribeConfig = {
  /** Provider identifier — currently only "minimax-cn" is wired. */
  provider?: "minimax-cn" | "custom";
  /** For minimax-cn: model id (e.g. "MiniMax-M3"). For custom: ignored. */
  model?: string;
  /** Override base URL (custom provider only). */
  endpoint?: string;
  /** Env var name holding the API key (custom provider only). */
  apiKeyEnv?: string;
  /** Anthropic API version header value (custom provider only). */
  apiVersion?: string;
  /** Instruction prompt sent to the model alongside the asset. */
  prompt?: string;
  maxOutputTokens?: number;
  /** HTTP timeout in ms. Default 60000. */
  timeoutMs?: number;
};

type InlineImageReadConfig = {
  schemaVersion?: 2;
  images?: InlineModeConfig & { transcribe?: TranscribeConfig };
  audio?: InlineModeConfig & { transcribe?: TranscribeConfig };
  video?: InlineModeConfig & { transcribe?: TranscribeConfig };
  // Legacy v1 fields (back-compat): top-level `enabled`, `maxBytes`, `extensions`,
  // `audio.enabled`, etc. are mapped onto the new shape below.
  enabled?: boolean;
  maxBytes?: number;
  extensions?: string[];
};

const SCHEMA_VERSION = 2 as const;

const DEFAULT_IMAGES: Required<InlineModeConfig> = {
  enabled: true,
  pipeline: "inline",
  maxBytes: 5 * 1024 * 1024,
  mimeTypes: ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"],
};
const DEFAULT_IMAGES_TRANSCRIBE: Required<TranscribeConfig> = {
  provider: "minimax-cn",
  model: "MiniMax-M3",
  endpoint: "",
  apiKeyEnv: "MINIMAX_CN_API_KEY",
  apiVersion: "2023-06-01",
  prompt: "Describe the image in detail. Note any text, shapes, colors, and layout. Reply in plain text only — no markdown, no preamble.",
  maxOutputTokens: 1024,
  timeoutMs: 60000,
};

const DEFAULT_AUDIO: Required<InlineModeConfig> = {
  enabled: true,
  pipeline: "transcribe", // audio → transcribe by default since most providers don't accept audio
  maxBytes: 20 * 1024 * 1024,
  mimeTypes: ["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/flac"],
};
const DEFAULT_AUDIO_TRANSCRIBE: Required<TranscribeConfig> = {
  provider: "minimax-cn",
  model: "MiniMax-M3",
  endpoint: "",
  apiKeyEnv: "MINIMAX_CN_API_KEY",
  apiVersion: "2023-06-01",
  prompt: "Listen to the audio and describe in detail. Mention speech content if any, plus audio characteristics (length, tone, language, speakers). If silent, say so. Reply in plain text only — no markdown, no preamble.",
  maxOutputTokens: 1024,
  timeoutMs: 120000,
};

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4", // video file extension, .mp4 can also be audio-only
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".weba": "audio/webm",
};

const MODE_BY_MIME_PREFIX: Record<string, Mode> = {
  "image/": "images",
  "audio/": "audio",
  "video/": "video",
};

type ReadToolInput = { path: string; offset?: number; limit?: number };

type ResolvedModeConfig = {
  enabled: boolean;
  pipeline: "inline" | "transcribe";
  maxBytes: number;
  mimeTypes: string[];
  transcribe: Required<TranscribeConfig>;
};

type ResolvedConfig = {
  schemaVersion: 2;
  images: ResolvedModeConfig;
  audio: ResolvedModeConfig;
  // Future: video.
};

function resolveMode(
  raw: InlineModeConfig | undefined,
  defaults: Required<InlineModeConfig>,
  defaultTranscribe: Required<TranscribeConfig>,
): ResolvedModeConfig {
  const t = raw && (raw as any).transcribe;
  return {
    enabled: raw?.enabled ?? defaults.enabled,
    pipeline: raw?.pipeline ?? defaults.pipeline,
    maxBytes: raw?.maxBytes ?? defaults.maxBytes,
    mimeTypes: Array.isArray(raw?.mimeTypes) && raw.mimeTypes.length > 0
      ? raw.mimeTypes.map((m: string) => m.toLowerCase())
      : defaults.mimeTypes,
    transcribe: {
      provider: t?.provider ?? defaultTranscribe.provider,
      model: t?.model ?? defaultTranscribe.model,
      endpoint: t?.endpoint ?? defaultTranscribe.endpoint,
      apiKeyEnv: t?.apiKeyEnv ?? defaultTranscribe.apiKeyEnv,
      apiVersion: t?.apiVersion ?? defaultTranscribe.apiVersion,
      prompt: t?.prompt ?? defaultTranscribe.prompt,
      maxOutputTokens: t?.maxOutputTokens ?? defaultTranscribe.maxOutputTokens,
      timeoutMs: t?.timeoutMs ?? defaultTranscribe.timeoutMs,
    },
  };
}

function readSettingsConfig(): ResolvedConfig {
  const projectPath = resolve(process.cwd(), ".pi", "settings.json");
  const globalPath = process.env.USERPROFILE
    ? `${process.env.USERPROFILE}\\.pi\\agent\\settings.json`
    : process.env.HOME
      ? `${process.env.HOME}/.pi/agent/settings.json`
      : null;

  let merged: InlineImageReadConfig = {};
  for (const path of [globalPath, projectPath].filter(Boolean) as string[]) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8"));
      if (raw?.inlineImageRead) merged = { ...merged, ...raw.inlineImageRead };
    } catch {
      /* missing or unreadable — skip */
    }
  }

  // Back-compat v1: top-level enabled/maxBytes/extensions map to images.
  let imagesRaw = merged.images;
  if (merged.extensions && !imagesRaw?.mimeTypes) {
    const exts = merged.extensions.map((e: string) => e.toLowerCase());
    const mimes = exts.map((e: string) => EXT_TO_MIME[e]).filter(Boolean) as string[];
    if (mimes.length > 0) {
      imagesRaw = { ...(imagesRaw ?? {}), mimeTypes: mimes };
    }
  }
  if (typeof merged.enabled === "boolean" && imagesRaw?.enabled === undefined) {
    imagesRaw = { ...(imagesRaw ?? {}), enabled: merged.enabled };
  }
  if (typeof merged.maxBytes === "number" && imagesRaw?.maxBytes === undefined) {
    imagesRaw = { ...(imagesRaw ?? {}), maxBytes: merged.maxBytes };
  }

  const images = resolveMode(imagesRaw, DEFAULT_IMAGES, DEFAULT_IMAGES_TRANSCRIBE);
  const audio = resolveMode(merged.audio, DEFAULT_AUDIO, DEFAULT_AUDIO_TRANSCRIBE);

  return { schemaVersion: SCHEMA_VERSION, images, audio };
}

function classifyPath(path: string, cfg: ResolvedConfig): {
  mode: Mode | null;
  mime: string | null;
} {
  const ext = extname(path).toLowerCase();
  const mime = EXT_TO_MIME[ext] ?? null;
  if (!mime) return { mode: null, mime: null };
  const prefix = mime.split("/")[0] + "/";
  const mode = MODE_BY_MIME_PREFIX[prefix] ?? null;
  if (!mode) return { mode: null, mime };
  const mode_cfg = (cfg as any)[mode] as ResolvedModeConfig | undefined;
  if (!mode_cfg || !mode_cfg.enabled) return { mode: null, mime };
  if (!mode_cfg.mimeTypes.includes(mime)) return { mode: null, mime };
  return { mode, mime };
}

/**
 * Call the transcribe endpoint. Returns the model's text reply.
 * Currently supports minimax-cn (and any Anthropic-Messages-compatible endpoint).
 */
async function transcribe(
  buf: Buffer,
  mime: string,
  mode: Mode,
  cfg: ResolvedModeConfig,
  signal: AbortSignal | undefined,
): Promise<string> {
  const t = cfg.transcribe;
  let url: string;
  let apiKey: string | undefined;
  let apiVersion: string;
  if (t.provider === "minimax-cn") {
    url = "https://api.minimaxi.com/anthropic/v1/messages";
    apiKey = process.env[t.apiKeyEnv] ?? process.env.MINIMAX_CN_API_KEY;
    apiVersion = t.apiVersion;
  } else {
    if (!t.endpoint) throw new Error("inline-image-read: custom transcribe provider requires `endpoint`");
    url = t.endpoint;
    apiKey = process.env[t.apiKeyEnv ?? ""] ?? "";
    apiVersion = t.apiVersion;
  }
  if (!apiKey) {
    throw new Error(
      `inline-image-read: transcribe needs API key. Set env var ${t.apiKeyEnv} (or MINIMAX_CN_API_KEY).`,
    );
  }

  const base64 = buf.toString("base64");
  const body = {
    model: t.model,
    max_tokens: t.maxOutputTokens,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: t.prompt },
          // Anthropic-style image block. The transcribe model must accept images.
          { type: "image", source: { type: "base64", media_type: mime, data: base64 } },
        ],
      },
    ],
  };

  const ctl = new AbortController();
  const timeoutId = setTimeout(() => ctl.abort(), t.timeoutMs);
  signal?.addEventListener("abort", () => ctl.abort());
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": apiVersion,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`transcribe HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }
    const j = (await res.json()) as any;
    const textBlocks: string[] = [];
    for (const blk of j.content ?? []) {
      if (blk.type === "text") textBlocks.push(blk.text);
    }
    return textBlocks.join("\n").trim() || "(empty response)";
  } finally {
    clearTimeout(timeoutId);
  }
}

export default function (pi: ExtensionAPI) {
  // tool_call: early-fail for oversized assets.
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "read") return;
    const input = event.input as ReadToolInput;
    if (!input?.path) return;

    const cfg = readSettingsConfig();
    const { mode, mime } = classifyPath(input.path, cfg);
    if (!mode || !mime) return;

    const mode_cfg = (cfg as any)[mode] as ResolvedModeConfig;
    try {
      const absPath = resolve(input.path);
      const size = statSync(absPath).size;
      if (size > mode_cfg.maxBytes) {
        return {
          block: true,
          reason:
            `${mode} ${input.path} is ${(size / 1024 / 1024).toFixed(2)} MB, ` +
            `exceeds inlineImageRead.${mode}.maxBytes (${(mode_cfg.maxBytes / 1024 / 1024).toFixed(0)} MB). ` +
            `Either raise the cap or have the model reason over file paths instead.`,
        };
      }
    } catch {
      // statSync failure = file doesn't exist yet; let the actual read tool report it.
    }
  });

  // tool_result: replace content with multimodal block OR transcribed text.
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "read") return;
    if (event.isError) return;
    const input = event.input as ReadToolInput;
    if (!input?.path) return;

    const cfg = readSettingsConfig();
    const { mode, mime } = classifyPath(input.path, cfg);
    if (!mode || !mime) return;

    const mode_cfg = (cfg as any)[mode] as ResolvedModeConfig;

    let absPath: string;
    let buf: Buffer;
    try {
      absPath = resolve(input.path);
      buf = readFileSync(absPath);
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `[inline-image-read] failed to read ${input.path}: ${(err as Error).message}`,
          },
        ],
        isError: true,
      };
    }

    if (buf.length > mode_cfg.maxBytes) {
      return {
        content: [
          {
            type: "text",
            text:
              `[inline-image-read] ${input.path} is ${(buf.length / 1024 / 1024).toFixed(2)} MB ` +
              `after read, exceeds maxBytes (${(mode_cfg.maxBytes / 1024 / 1024).toFixed(0)} MB). ` +
              `${mode} NOT processed; model only sees this note.`,
          },
        ],
      };
    }

    const sizeMb = (buf.length / 1024 / 1024).toFixed(2);
    const base64 = buf.toString("base64");

    // Pipeline: inline — attach as multimodal block.
    if (mode_cfg.pipeline === "inline") {
      // Audio "inline" is reserved in schemaVersion 2 — the wire serializer
      // does not emit audio. Refuse rather than send a 400.
      if (mode === "audio") {
        return {
          content: [
            {
              type: "text",
              text:
                `[inline-image-read] audio ${input.path} (${sizeMb} MB) — pipeline=inline ` +
                `is not supported for audio in schemaVersion 2. Switch to ` +
                `pipeline=transcribe, or use a model whose wire serializer emits audio.`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text:
              `[inline-image-read] image ${input.path} (${sizeMb} MB, ${mime}) ` +
              `inlined directly for vision-capable model.`,
          },
          { type: "image", data: base64, mimeType: mime },
        ],
      };
    }

    // Pipeline: transcribe — call external model, get text, inject text only.
    if (mode_cfg.pipeline === "transcribe") {
      try {
        const description = await transcribe(buf, mime, mode, mode_cfg, ctx.signal);
        return {
          content: [
            {
              type: "text",
              text:
                `[inline-image-read] ${mode} ${input.path} (${sizeMb} MB, ${mime}) ` +
                `transcribed via ${mode_cfg.transcribe.provider}/${mode_cfg.transcribe.model}. ` +
                `Description follows — model sees only this text, not the binary.\n\n` +
                description,
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text:
                `[inline-image-read] transcribe FAILED for ${input.path} ` +
                `(${mode_cfg.transcribe.provider}/${mode_cfg.transcribe.model}): ` +
                `${(err as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    }

    // Unknown pipeline — pass through as text only.
    return {
      content: [
        {
          type: "text",
          text:
            `[inline-image-read] ${mode} ${input.path} detected but pipeline=${mode_cfg.pipeline} ` +
            `is not recognized in schemaVersion 2.`,
        },
      ],
    };
  });

  // Defensive: re-attach inline blocks at context-build time in case a
  // serializer stripped them. For transcribe pipeline, no re-attach is needed
  // because the description is already text.
  pi.on("context", async (event) => {
    const cfg = readSettingsConfig();

    for (const msg of event.messages) {
      if (msg.role !== "toolResult") continue;
      const m = msg as any;
      if (m.toolName !== "read") continue;
      const path = m.input?.path;
      if (!path) continue;

      const { mode, mime } = classifyPath(String(path), cfg);
      if (!mode || !mime) continue;

      const mode_cfg = (cfg as any)[mode] as ResolvedModeConfig;
      if (mode_cfg.pipeline !== "inline") continue;

      const hasBlock = Array.isArray(m.content) && m.content.some((c: any) => c.type === mode);
      if (hasBlock) continue;

      try {
        const buf = readFileSync(resolve(String(path)));
        if (buf.length > mode_cfg.maxBytes) continue;
        m.content = [
          {
            type: "text",
            text:
              `[inline-image-read] re-attached ${mode} for ${path} ` +
              `(${mime}, ${(buf.length / 1024 / 1024).toFixed(2)} MB) at context-build time.`,
          },
          { type: mode, data: buf.toString("base64"), mimeType: mode === "audio" ? undefined : mime },
        ];
      } catch {
        // File gone or unreadable — leave provider to see whatever message stays.
      }
    }
  });

  // UX: status widget while session is active.
  pi.on("session_start", async (_event, ctx) => {
    const cfg = readSettingsConfig();
    const fmt = (m: ResolvedModeConfig, name: string) =>
      m.enabled ? `ON(${name}/${m.pipeline}/${(m.maxBytes / 1024 / 1024).toFixed(0)}MB)` : `OFF(${name})`;
    ctx.ui.setStatus(
      "inline-image-read",
      `read-asset: ${fmt(cfg.images, "img")} ${fmt(cfg.audio, "audio")} [v${cfg.schemaVersion}]`,
    );
  });
}
