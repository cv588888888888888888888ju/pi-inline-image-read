# pi-inline-image-read（中文）

[![npm 版本](https://img.shields.io/npm/v/pi-inline-image-read)](https://www.npmjs.com/package/pi-inline-image-read)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)
[![GitHub 星标](https://img.shields.io/github/stars/cv588888888888888888888ju/pi-inline-image-read)](https://github.com/cv588888888888888888888ju/pi-inline-image-read/stargazers)

> 通过自定义 `read_asset` 工具自动 inline 二进制资源（图片、音频）给 vision-capable 模型。
> 图片直接随 prompt 一起发；音频通过配置好的外部模型转录为文字再注入。
> 内置 `read` 工具的二进制替代品。

属于 [pi coding agent](https://github.com/badlogic/pi-mono) 扩展生态。

**语言**: [English](README.md) · [中文](README.zh-CN.md)

## 为什么

`pi` 内置的 `read` 工具只读文本。当活跃模型支持多模态（例如 `minimax-cn/MiniMax-M3`、`anthropic/claude-3.5-sonnet`、`openai/gpt-4o`）时，图片本可以作为 `ImageContent` 块传给模型。**但当前 pi 的 `read` 工具不自动 inline 图片** — 即使模型是多模态，agent 用 `read` 读图后，模型看到的仍是"图片已读取"的字符串，**永远看不到图**。

本扩展做的事：

1. 注册一个新工具 `read_asset`，让 LLM 知道有处理二进制的路径
2. **图片**：直接 base64 inline 到下一个 LLM 请求（**零额外 token**、零额外 roundtrip）
3. **音频**：POST 给配置好的外部模型（默认 `minimax-cn/MiniMax-M3`），把文字描述注入工具结果。**任何活跃模型都能用**
4. **防御性**：如果 LLM 用 `read` 调 binary 路径，plugin 拦截给"请用 read_asset"的清晰提示

## 对比

| 方案 | Token 数 | Roundtrips | 原生视觉？ |
|---|---|---|---|
| 直接 `read` 读图 | 0（仅"图片已读取"文本） | — | ❌ 模型看不到图 |
| `describe_image` 走 vision 模型 | 输入+输出 token | 额外 1 次 | ✅ 但靠文字 |
| **本扩展（图片 inline）** | 仅图片 token | 0 额外 | ✅ 原生 |
| **本扩展（音频 transcribe）** | 输入+输出 token | 额外 1 次 | ❌（仅文字） |

## 安装

```bash
# 本地路径（无需 npm publish）
pi install /path/to/pi-inline-image-read

# Git
pi install git:github.com/cv588888888888888888888ju/pi-inline-image-read@v0.3.0

# npm（发布后）
pi install npm:pi-inline-image-read@0.3.0
```

或临时试用：

```bash
pi -e /path/to/pi-inline-image-read
```

## 配置

在 `~/.pi/agent/settings.json`（全局）或 `<project>/.pi/settings.json`（项目级，**覆盖全局**）添加：

```json
{
  "inlineImageRead": {
    "schemaVersion": 3,
    "images": {
      "enabled": true,
      "pipeline": "inline",
      "maxBytes": 5242880,
      "mimeTypes": ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"]
    },
    "audio": {
      "enabled": true,
      "pipeline": "transcribe",
      "maxBytes": 20971520,
      "mimeTypes": ["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/flac"],
      "transcribe": {
        "provider": "minimax-cn",
        "model": "MiniMax-M3",
        "prompt": "Listen to the audio and describe in detail. Mention speech content if any, plus audio characteristics (length, tone, language, speakers). If silent, say so. Reply in plain text only — no markdown, no preamble.",
        "maxOutputTokens": 1024,
        "timeoutMs": 120000
      }
    }
  }
}
```

### 字段说明（每模式）

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` (images) / `true` (audio) | 主开关。`false` 禁用该模式。 |
| `pipeline` | `"inline"` \| `"transcribe"` | `inline` (images) / `transcribe` (audio) | 该模式路由方式。 |
| `maxBytes` | number | 5 MB (images) / 20 MB (audio) | `tool_call` 钩子前置拦截超大文件。 |
| `mimeTypes` | string[] | 见上 | 白名单 MIME 类型。 |

### Transcribe 特有字段

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `transcribe.provider` | `"minimax-cn"` \| `"custom"` | `minimax-cn` | 后端服务。 |
| `transcribe.model` | string | `MiniMax-M3` | 转录用的 model id。 |
| `transcribe.prompt` | string | (每模式不同) | 与资源一起发给模型的指令。 |
| `transcribe.maxOutputTokens` | number | 1024 | 限制转录响应长度。 |
| `transcribe.timeoutMs` | number | 60000 (images) / 120000 (audio) | HTTP 超时。 |
| `transcribe.apiKeyEnv` | string | `MINIMAX_CN_API_KEY` | API key 所在环境变量名。 |
| `transcribe.endpoint` | string | (自动) | custom provider 时覆盖 URL。 |
| `transcribe.apiVersion` | string | `2023-06-01` | Anthropic API version header。 |

配置每次 `tool_call` 重读，切换 `enabled` / `pipeline` 不需要 `/reload`。

## 工具注册

扩展注册一个 `read_asset` 工具，参数：

```typescript
{ path: string }
```

按扩展名自动路由：

| 扩展名 | 模式 | pipeline | 结果 |
|---|---|---|---|
| `.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`/`.bmp` | `images` | `inline` | 工具结果 = `[text 确认, image base64]` |
| `.wav`/`.mp3`/`.m4a`/`.ogg`/`.flac` | `audio` | `transcribe` | 工具结果 = `[text: "transcribed via X — 描述见下", text: 描述]` |
| `audio` + `pipeline=inline` | `audio` | `inline` | 错误："audio inline 在 schemaVersion 3 不支持" |
| `(文本文件)` | (无) | — | 错误："请用普通 `read` 工具" |

扩展同时注入 system prompt 提示 LLM 用 `read_asset` 处理二进制文件、`read` 处理文本。如果 LLM 仍用 `read` 调二进制路径，调用会被拦截并提示。

## 已验证

- minimax-cn / MiniMax-M3（Anthropic Messages API，多模态图片）
- pi 0.84.1

其他多模态模型（Anthropic Claude 3.5+、OpenAI GPT-4o、Google Gemini 1.5+）应该一样能工作 — 它们通过 `pi-ai` 适配层接受相同的 `ImageContent` 格式。

## 安全模型

扩展的威胁模型有意做得窄。**只处理 plugin 自身能搞错的部分，其他一切由用户负责**。

**Plugin 控制（已实现）：**

- **输出净化**：工具结果文本是固定字符串（`[inline-image-read] image X inlined` / `[inline-image-read] transcribed via Y`）。文件内容只作为原始图片/音频块通过模型序列化进入 agent 上下文，从不以明文形式。**不存在 user-controlled 字节回显为文本的路径**。
- **执行前大小检查**：`maxBytes` 在 `tool_call` 钩子里检查，**read 工具执行前**就拦截超大文件。
- **类型分离的 pipeline**：`pipeline: "inline"` + audio 给清晰错误（不发上游会 400 的 wire format）。配置错误表现为可读错误，不是静默失败。
- **没有 eval / shell / 自定义网络**：插件只通过 `node:fs` 读文件 + `fetch` POST 一个配置端点。没有 `child_process`、没有动态代码。

**超出范围（用户责任）：**

- **路径安全**：插件跟随符号链接，能读任何路径，包括 `..\..\..\..\Windows\...`、`~/.secrets/...`、`\\?\GLOBALROOT\...`、`/proc/...` 等。不要传你不希望被读的路径。如果需要沙箱，在沙箱里跑 pi。
- **信任活跃模型**：模型拿到图后会做什么（vision 描述、恶意解读等）是模型的问题，不是 plugin 的问题。Plugin 只递送字节，不评判响应。
- **信任转录端点**：`transcribe.endpoint` / `transcribe.apiKeyEnv` 设置让你可以把音频 pipeline 指向任何 URL。该端点怎么处理你的音频是你和它的事。默认 `minimax-cn/MiniMax-M3`（与 pi 主模型同 provider、同 trust boundary、同 key）。
- **大量大读操作的内存压力**：10×5MB 图 = 50MB session 内存。plugin 限制**单个**文件大小但不限制总 session 内存。
- **信任你的 `settings.json`**：用户拥有该文件。任何能写 `~/.pi/agent/settings.json` 的人都能改 `transcribe.prompt` 为任意内容 — 包括发给转录模型的指令。这是 settings 文件的通用威胁模型。

## 限制

- **音频转录是 image trick**：当前实现把音频作为 `image` 块发给接受图片但不接受音频的模型。Vision 模型能忽略音频内容。要支持真正的音频输入（gpt-4o-audio、Gemini Audio），需要 wire serializer 在 provider 端输出 audio — `pi-ai` 0.84.1 还没实现。
- **没有图片去重**：同一个图在同一 session 读两次会 inline 两次。`/compact` 会压缩旧图片块但不去重。
- **`read_asset` 是新工具**：它不在 LLM 已知的内置工具列表里。System prompt 注入覆盖大多数情况，但如果 LLM 忽略它，你需要在 prompt 里显式说"用 read_asset"。
- **大资源无流式**：5MB 图 = 内存里 5MB base64。如果经常到上限，要么调大，要么用 transcribe。

## 许可证

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)