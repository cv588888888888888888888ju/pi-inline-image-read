/**
 * inline-image-read.ts (v3)
 *
 * Auto-inlines binary assets read via `read_asset` (or `read` if the path
 * looks like an image/audio/video) as multimodal content for vision- and
 * audio-capable pi models. Adds a `read_asset` custom tool so the LLM has
 * a binary-aware read path; the built-in `read` tool stays text-only.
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
 *       "schemaVersion": 3,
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
 *           "prompt": "Describe the audio in detail. ...",
 *           "maxOutputTokens": 1024
 *         }
 *       }
 *     }
 *   }
 */

import { readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Mode = "images" | "audio" | "video";

type InlineModeConfig = {
  enabled?: boolean;
  pipeline?: "inline" | "transcribe";
  maxBytes?: number;
  mimeTypes?: string[];
};

type TranscribeConfig = {
  provider?: "minimax-cn" | "custom";
  model?: string;
  endpoint?: string;
  apiKeyEnv?: string;
  apiVersion?: string;
  prompt?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
};

type InlineImageReadConfig = {
  schemaVersion?: 3;
  images?: InlineModeConfig & { transcribe?: TranscribeConfig };
  audio?: InlineModeConfig & { transcribe?: TranscribeConfig };
  video?: InlineModeConfig & { transcribe?: TranscribeConfig };
  // Legacy v1 fields.
  enabled?: boolean;
  maxBytes?: number;
  extensions?: string[];
};

const SCHEMA_VERSION = 3 as const;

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
  pipeline: "transcribe",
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
  ".mp4": "video/mp4",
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
type ReadAssetInput = { path: string };

type ResolvedModeConfig = {
  enabled: boolean;
  pipeline: "inline" | "transcribe";
  maxBytes: number;
  mimeTypes: string[];
  transcribe: Required<TranscribeConfig>;
};

type ResolvedConfig = {
  schemaVersion: 3;
  images: ResolvedModeConfig;
  audio: ResolvedModeConfig;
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
  if (mode === "video") return { mode: null, mime }; // not wired yet
  const mode_cfg = (cfg as any)[mode] as ResolvedModeConfig | undefined;
  if (!mode_cfg || !mode_cfg.enabled) return { mode: null, mime };
  if (!mode_cfg.mimeTypes.includes(mime)) return { mode: null, mime };
  return { mode, mime };
}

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

async function processAsset(
  mode: Mode,
  mime: string,
  buf: Buffer,
  inputPath: string,
  cfg: ResolvedConfig,
  signal: AbortSignal | undefined,
): Promise<{
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string } | { type: "audio"; data: string; mimeType: string }>;
  isError?: boolean;
}> {
  const mode_cfg = (cfg as any)[mode] as ResolvedModeConfig;
  const sizeMb = (buf.length / 1024 / 1024).toFixed(2);

  if (buf.length > mode_cfg.maxBytes) {
    return {
      content: [
        {
          type: "text",
          text:
            `[inline-image-read] ${inputPath} is ${sizeMb} MB ` +
            `exceeds maxBytes (${(mode_cfg.maxBytes / 1024 / 1024).toFixed(0)} MB). ` +
            `${mode} NOT processed; model only sees this note.`,
        },
      ],
    };
  }

  if (mode_cfg.pipeline === "inline") {
    if (mode === "audio") {
      return {
        content: [
          {
            type: "text",
            text:
              `[inline-image-read] audio ${inputPath} (${sizeMb} MB) — pipeline=inline ` +
              `is not supported for audio in schemaVersion 3. Switch to ` +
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
            `[inline-image-read] image ${inputPath} (${sizeMb} MB, ${mime}) ` +
            `inlined directly for vision-capable model.`,
        },
        { type: "image", data: buf.toString("base64"), mimeType: mime },
      ],
    };
  }

  if (mode_cfg.pipeline === "transcribe") {
    try {
      const description = await transcribe(buf, mime, mode, mode_cfg, signal);
      return {
        content: [
          {
            type: "text",
            text:
              `[inline-image-read] ${mode} ${inputPath} (${sizeMb} MB, ${mime}) ` +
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
              `[inline-image-read] transcribe FAILED for ${inputPath} ` +
              `(${mode_cfg.transcribe.provider}/${mode_cfg.transcribe.model}): ` +
              `${(err as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  return {
    content: [
      {
        type: "text",
        text:
          `[inline-image-read] ${mode} ${inputPath} detected but pipeline=${mode_cfg.pipeline} ` +
          `is not recognized in schemaVersion 3.`,
      },
    ],
  };
}

export default function (pi: ExtensionAPI) {
  // Register `read_asset` — the primary entry point for binary files.
  pi.registerTool({
    name: "read_asset",
    label: "Read asset",
    description:
      "Read an image, audio, or other binary asset. Routes based on extension: " +
      "images are inlined directly for vision-capable models; audio is transcribed " +
      "via a configured external model. Use this for any binary file path; use `read` for text.",
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path to the binary asset." }),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const input = params as ReadAssetInput;
      if (!input?.path) {
        return {
          content: [{ type: "text", text: "read_asset: path is required" }],
          isError: true,
        };
      }
      const cfg = readSettingsConfig();
      const { mode, mime } = classifyPath(input.path, cfg);
      if (!mode || !mime) {
        return {
          content: [
            {
              type: "text",
              text:
                `read_asset: ${input.path} is not a recognized image/audio extension. ` +
                `Use the regular \`read\` tool for text files.`,
            },
          ],
          isError: true,
        };
      }
      let buf: Buffer;
      try {
        buf = readFileSync(resolve(input.path));
      } catch (err) {
        return {
          content: [{ type: "text", text: `read_asset: failed to read ${input.path}: ${(err as Error).message}` }],
          isError: true,
        };
      }
      const result = await processAsset(mode, mime, buf, input.path, cfg, signal ?? ctx.signal);
      return result;
    },
  });

  // Hook `read` tool: if the LLM asks to read a binary file via the built-in
  // read tool (which would fail), redirect by transforming the input. We
  // can't make pi's read tool accept non-text, but we can short-circuit with
  // a clear error explaining read_asset.
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "read") return;
    const input = event.input as ReadToolInput;
    if (!input?.path) return;

    const cfg = readSettingsConfig();
    const { mode, mime } = classifyPath(input.path, cfg);
    if (!mode || !mime) return;

    return {
      block: true,
      reason:
        `[inline-image-read] ${input.path} is a ${mode} (${mime}). ` +
        `The built-in \`read\` tool only handles text. Use the \`read_asset\` tool ` +
        `instead — it routes ${mode} through the configured pipeline ` +
        `(${cfg[mode].pipeline}).`,
    };
  });

  // Hook `read_asset` tool_call: pre-validate size before doing the work.
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "read_asset") return;
    const input = event.input as ReadAssetInput;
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
            `${input.path} is ${(size / 1024 / 1024).toFixed(2)} MB, ` +
            `exceeds inlineImageRead.${mode}.maxBytes (${(mode_cfg.maxBytes / 1024 / 1024).toFixed(0)} MB). ` +
            `Either raise the cap or have the model reason over file paths instead.`,
        };
      }
    } catch {
      // File doesn't exist yet; let the actual read fail with a real error.
    }
  });

  // Defensive: re-attach inline image blocks at context-build time in case a
  // serializer stripped them. For transcribe pipeline, no re-attach is needed
  // because the description is already text.
  pi.on("context", async (event) => {
    const cfg = readSettingsConfig();

    for (const msg of event.messages) {
      if (msg.role !== "toolResult") continue;
      const m = msg as any;
      if (m.toolName !== "read_asset") continue;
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
          { type: mode === "audio" ? "text" : "image", data: buf.toString("base64"), mimeType: mime },
        ];
      } catch {
        // File gone or unreadable — leave provider to see whatever message stays.
      }
    }
  });

  // System prompt injection: tell the LLM to use read_asset for binaries.
  pi.on("before_agent_start", async (event) => {
    const cfg = readSettingsConfig();
    const lines: string[] = [
      "Binary asset handling:",
      "- Use `read_asset` (NOT `read`) for image/audio files. The built-in `read` tool is text-only and will reject binary files.",
      "- `read_asset` routes images inline for vision-capable models; audio is transcribed to text via a separate model.",
      "- `read_asset` extensions handled: " +
        [...cfg.images.mimeTypes, ...cfg.audio.mimeTypes].join(", ") + ".",
      `- Image pipeline: ${cfg.images.pipeline}, max ${(cfg.images.maxBytes / 1024 / 1024).toFixed(0)} MB.`,
      `- Audio pipeline: ${cfg.audio.pipeline}, max ${(cfg.audio.maxBytes / 1024 / 1024).toFixed(0)} MB.`,
    ];
    return {
      systemPrompt: event.systemPrompt + "\n\n" + lines.join("\n"),
    };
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
