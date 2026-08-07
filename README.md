# pi-inline-image-read

> Auto-inline images read via the `read` tool as base64 `ImageContent` for
> vision-capable pi models. Zero delegation cost — the image is delivered
> natively to the active model alongside the next prompt.

Part of the [pi coding agent](https://github.com/badlogic/pi-mono) extension
ecosystem.

## Why

`pi`'s built-in `read` tool reads text files. When the active model is
multimodal (e.g. `minimax-cn/MiniMax-M3`, `anthropic/claude-3.5-sonnet`,
`openai/gpt-4o`), the image can be passed to the model as an `ImageContent`
block. Without this extension, **the `read` tool returns a text "image read"
string and the model never sees the image** — even when the model is
multimodal. This forces the user to manually attach images via drag-and-drop
or arguments.

This extension hooks `tool_call` + `tool_result` + `context` to:

1. Detect when the `read` tool is invoked on an image path.
2. Read the file from disk by absolute path.
3. Replace the tool result's `content` with `[text: confirmation, image:
   base64]`.
4. Re-attach the image at context-build time as a defense against serializers
   that strip image content from tool results.

No extra tool calls. No external vision API. No token overhead beyond the image
itself.

## Comparison

| Approach | Tokens | Roundtrips | Native vision? |
|---|---|---|---|
| Plain `read` for image | 0 (only text "image read") | — | ❌ model can't see it |
| `describe_image` via vision model | input + output tokens | 1 extra | ✅ via text |
| **This extension** | image tokens only | 0 extra | ✅ native |

## Install

```bash
# From a local checkout (no npm publish needed)
pi install /path/to/pi-inline-image-read

# From git
pi install git:github.com/chenty/pi-inline-image-read@v0.1.0

# From npm (after publish)
pi install npm:pi-inline-image-read@0.1.0
```

Or try without installing:

```bash
pi -e /path/to/pi-inline-image-read
```

## Configuration

Add to `~/.pi/agent/settings.json` (global) or `<project>/.pi/settings.json`
(project overrides global):

```json
{
  "inlineImageRead": {
    "enabled": true,
    "maxBytes": 5242880,
    "extensions": [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]
  }
}
```

| Field | Type | Default | Notes |
|---|---|---|---|
| `enabled` | boolean | `true` | Master switch. Set to `false` to fully disable the extension at runtime without uninstalling. |
| `maxBytes` | number | `5242880` (5 MB) | Images larger than this are blocked at `tool_call`. Lower this if your model has a smaller image-input cap. |
| `extensions` | string[] | `[".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]` | Whitelist of file extensions to inline. Add `.tiff`/`.avif` if your model supports them. |

The config is re-read on every `tool_call`, so you can toggle `enabled` without
`/reload`.

## Verified with

- minimax-cn / MiniMax-M3 (Anthropic Messages API, multimodal)
- pi 0.84.1

Other multimodal models (Anthropic Claude 3.5+, OpenAI GPT-4o, Google Gemini
1.5+) should work the same way since they accept the same `ImageContent` shape
via `pi-ai`'s adapter layer.

## Limitations

- **Only `read` tool is intercepted.** If the agent uses `bash` + `cat` to read
  a PNG, the binary is dumped as text and the model sees garbage. (This is a
  general limitation — `cat` is not a vision path.)
- **No image dedup.** Reading the same image twice in a session inlines it twice
  in the message history. `/compact` will compress old image blocks but not
  dedup them.
- **Pasting images via drag-and-drop** does not flow through `read`; the
  extension does not touch those. Pair with a dedicated paste-extension if you
  need that.
- **No streaming for huge images.** A 5 MB image is ~5 MB of base64 in the
  in-memory event payload. If you routinely hit 5 MB images, consider an
  external vision API workflow instead.

## License

MIT
