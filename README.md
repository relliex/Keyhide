<div align="center">

<img src="image/README/hero-banner.png" alt="Keyhide — Local AI Relay & API Key Protection" width="100%" />

# Keyhide

**Local AI Relay Proxy, Multi-Platform Key Vault & 4-Protocol Bridge**

Keep upstream API keys off your workspace, balance quota across multiple platforms and keys with automatic failover, and switch seamlessly across OpenAI Chat, OpenAI Responses, Anthropic Messages, and Google Gemini from `127.0.0.1`.

<p>
  <a href="https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview">
    <img src="https://img.shields.io/badge/release-v1.2.0--preview-7c3aed?style=for-the-badge" alt="Release v1.2.0-preview" />
  </a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0ea5e9?style=for-the-badge" alt="Windows x64" />
  <img src="https://img.shields.io/badge/Electron-45-47848f?style=for-the-badge&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-10b981?style=for-the-badge" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/languages-6%20UN%20Official-f59e0b?style=for-the-badge" alt="6 UN Official Languages" />
</p>

<p>
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.ru.md">Русский</a> ·
  <a href="README.ar.md">العربية</a>
</p>

<p>
  <a href="#why-keyhide">Why Keyhide</a> ·
  <a href="#four-protocol-bidirectional-bridge">4-Protocol Bridge</a> ·
  <a href="#smart-routing-failover--context-control">Routing & Context</a> ·
  <a href="#desktop-experience-light--dark">UI Showcase</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#whats-new-in-v120-preview">v1.2.0-preview</a>
</p>

</div>

---

## Why Keyhide

When building AI apps or running coding agents, scattering raw upstream API keys across `.env` files, client configs, and test scripts increases leak risk and makes quota exhaustion painful. Keyhide solves this with one local desktop relay running at `http://127.0.0.1:7860`:

| Pillar | What It Gives You |
| :--- | :--- |
| **Local Key Isolation** | Applications only see a local masked access key (`sk-keyhide-...`). Real upstream API keys stay encrypted locally and are injected only on outbound upstream requests. |
| **4-Protocol Bridge** | Expose dedicated local entry points for **OpenAI Chat**, **OpenAI Responses**, **Anthropic Messages**, and **Gemini Native**, translating requests, SSE streams, tool calls, and reasoning blocks in both directions. |
| **Multi-Key Failover** | Bind multiple API keys per platform with `round-robin`, `priority`, `weighted`, or `random` selection plus `cooldown`, `ignore`, or `disable` error policies when quota or auth fails. |
| **Context Guardrails** | Configure per-model `maxContextTokens`, choose `auto` / `by-model` / `by-path` routing, and export Claude Code context profiles in one click. |

<div align="center">
  <img src="image/README/architecture-flow.png" alt="Keyhide v1.2 Technical Architecture" width="100%" />
  <br />
  <sub><em>Your dev tools authenticate with a single local masked key; Keyhide handles protocol translation, routing, and encrypted upstream key injection.</em></sub>
</div>

---

## Four-Protocol Bidirectional Bridge

Keyhide separates downstream protocols into four dedicated local endpoints so SDKs and coding agents never collide on paths or payload schemas.

<div align="center">
  <img src="image/README/protocol-matrix.png" alt="Keyhide Unified IR and 4-Protocol Matrix" width="100%" />
</div>

| Client Protocol | SDK Base URL | Full Endpoint Path | Best-Fit Clients |
| :--- | :--- | :--- | :--- |
| **OpenAI Chat Completions** | `http://127.0.0.1:7860/chat/v1` | `/chat/v1/chat/completions` | Standard OpenAI SDKs, NextChat, Open WebUI |
| **OpenAI Responses** | `http://127.0.0.1:7860/responses/v1` | `/responses/v1/responses` | Codex CLI, modern Responses SDKs *(CC Switch: Full URL mode)* |
| **Anthropic Messages** | `http://127.0.0.1:7860/claude` | `/claude/v1/messages` | Claude Code, Anthropic Python/TS SDKs |
| **Gemini Native** | `http://127.0.0.1:7860/gemini` | `/gemini/v1beta/models/{model}:generateContent` | Google GenAI SDKs, Gemini REST clients *(SSE via `:streamGenerateContent?alt=sse`)* |

> [!TIP]
> **Platform-pinned paths & legacy endpoints**: Prefix any path with `/{platformId}/chat/...`, `/{platformId}/responses/...`, `/{platformId}/claude/...`, or `/{platformId}/gemini/...` to force routing to a specific platform. Legacy `/v1/...` and `/v1beta/...` paths remain compatible.

<details>
<summary><strong>Deep Dive: IR Engine, Native Passthrough & Compatibility Boundaries</strong></summary>

- **Native Passthrough Optimization**: When downstream and upstream protocols match, Keyhide forwards requests natively with UTF-8 byte-span model retargeting (without re-encoding unrelated fields or altering whitespace/precision).
- **Bidirectional IR Translation**: Cross-protocol pairs convert through a normalized Intermediate Representation covering system instructions, multi-turn text, multimodal images, tool schemas/calls/results, tool-name mapping, `thinking` / reasoning traces, and usage tokens.
- **Stream & Non-Stream Alignment**: Includes synthetic SSE frame synthesis for non-streaming responses when a client expects streaming, SSE keepalives during long reasoning phases, Gemini `thoughtSignature` preservation, and incremental compressed SSE usage extraction.
- **Full Audit Matrix**: Known upstream boundary differences (such as stateful `previous_response_id` vs stateless relays) are documented in [docs/PROTOCOL-COMPATIBILITY-REVIEW.md](docs/PROTOCOL-COMPATIBILITY-REVIEW.md).

</details>

---

## Smart Routing, Failover & Context Control

<div align="center">
  <img src="image/README/routing-context.png" alt="Keyhide Alias Routing, Key Error Isolation & Context Profile" width="100%" />
</div>

- **Three Route Modes**: Switch globally between `auto` (alias owner precedence with protocol-aware fallback), `by-model` (match by configured model ID/alias across platforms), and `by-path` (strictly match downstream protocol or explicit `/{platformId}` prefix), with clean `[1m]` context-suffix handling.
- **Granular Key Error Isolation**: Separate upstream auth/quota/rate-limit errors (`401`, `403`, `429`, etc.) from caller-side `400` validation or context-overflow errors so valid keys stay healthy. Choose `cooldown`, `ignore`, or `disable` per platform.
- **Per-Model Context Limits & Claude Code Profiles**: Assign `maxContextTokens` (`1`–`100,000,000`) to model aliases (using the conservative minimum when multiple candidates match) and generate `settings.json` / PowerShell environment profiles (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `CLAUDE_CODE_DISABLE_1M_CONTEXT`). See [docs/CLAUDE-CODE-CONTEXT.md](docs/CLAUDE-CODE-CONTEXT.md).

---

## Desktop Experience (Light & Dark)

Keyhide ships as an Electron desktop console with system-adaptive, Light, and Dark themes (with zero-flash first-paint sync), system tray support, keyboard navigation (`Ctrl+K` quick jump, `Alt+1`–`Alt+6` workspace tabs), and unsaved-change guards.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-light.png" alt="Keyhide Dashboard — Light Theme" />
      <br />
      <sub><strong>Workspace Overview (Light)</strong> — Proxy health, active requests, masked keys & traffic status</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-dark.png" alt="Keyhide Dashboard — Dark Theme" />
      <br />
      <sub><strong>Workspace Overview (Dark)</strong> — Live platform inventory, quota posture & quick actions</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-proxy-light.png" alt="Keyhide Proxy Service & Protocol Endpoints" />
      <br />
      <sub><strong>Proxy & Endpoints</strong> — 4-protocol entry cards, route modes, key policy & one-click copy</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-models-dark.png" alt="Keyhide Model Catalog & Alias Routing" />
      <br />
      <sub><strong>Model Catalog</strong> — Alias mapping, `[1m]` variants, context limits & Claude profile output</sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="image/README/ui-logs-dark.png" alt="Keyhide Request Logs & Traceability" width="82%" />
  <br />
  <sub><strong>Request Logs</strong> — Protocol pair, matched route, duration, token accounting & error inspection (configurable retention up to 20,000 entries)</sub>
</div>

---

## Quick Start

### 1. Download Binary Release (Windows x64)

Grab the latest pre-release build from [GitHub Releases (`v1.2.0-preview`)](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview):

| Package | File Name | Size | Best For |
| :--- | :--- | :--- | :--- |
| **Installer** | [`Keyhide-Setup-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Setup-1.2.0-preview.exe) | 118 MB | Standard Windows installation with Start Menu shortcuts |
| **Portable** | [`Keyhide-Portable-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Portable-1.2.0-preview.exe) | 153 MB | Run directly without installing |

<details>
<summary><strong>SHA-256 Checksums (v1.2.0-preview)</strong></summary>

```text
5f05d33cfca2a75f3738d096dfef34a76fc066c881bcbc3c61df5587b694824a  Keyhide-Setup-1.2.0-preview.exe
e710be18979393aa399ef8047e681fa87fe736ba42b8fe90a450a29c7ea1df2f  Keyhide-Portable-1.2.0-preview.exe
```

</details>

### 2. Configure & Connect Your Apps

1. **Add a Platform**: Open **Platforms**, add your upstream endpoint and one or more API keys, and pick a load-balancing strategy (`round-robin`, `priority`, `weighted`, or `random`) plus error policy (`cooldown`, `ignore`, or `disable`).
2. **Add Models / Aliases**: Map public model names (including optional `[1m]` variants and `maxContextTokens`) in **Models**.
3. **Start the Proxy**: Open **Proxy Service**, enable the server (`127.0.0.1:7860` by default), and copy your `sk-keyhide-...` access key.
4. **Point Your SDK or Agent**: Use the matching protocol base URL below (never paste upstream keys into client code).

<details>
<summary><strong>SDK & CLI Quick Examples (OpenAI Python, Anthropic Python, Responses API, Gemini Native)</strong></summary>

**OpenAI Chat Completions (Python SDK)**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:7860/chat/v1",
    api_key="sk-keyhide-your-local-access-key",
)

resp = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Hello from Keyhide!"}],
)
print(resp.choices[0].message.content)
```

**Anthropic Messages (Python SDK)**

```python
import anthropic

client = anthropic.Anthropic(
    base_url="http://127.0.0.1:7860/claude",
    api_key="sk-keyhide-your-local-access-key",
)

msg = client.messages.create(
    model="claude-sonnet-4-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Summarize Keyhide in one line."}],
)
print(msg.content[0].text)
```

**OpenAI Responses API (cURL)**

```bash
curl http://127.0.0.1:7860/responses/v1/responses \
  -H "Authorization: Bearer sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4.1",
    "input": "List 3 security benefits of a local AI proxy."
  }'
```

**Gemini Native (cURL)**

```bash
curl "http://127.0.0.1:7860/gemini/v1beta/models/gemini-2.5-pro:generateContent" \
  -H "x-goog-api-key: sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "Explain protocol IR translation."}]}]
  }'
```

</details>

### 3. Build From Source

Requires **Node.js 20+** and **npm**:

```bash
git clone https://github.com/relliex/Keyhide.git
cd Keyhide
npm install

# Run in development mode (Vite + Electron)
npm run dev

# Type-check & build production bundles
npm run build

# Run backend unit & protocol test suite
npm run test:backend

# Package Windows x64 Setup + Portable builds into release/
npm run build:win
```

---

## What's New in v1.2.0-preview

- **4-Protocol Unified IR & Native Passthrough**: Dedicated `/chat/v1`, `/responses/v1`, `/claude`, and `/gemini` entry points with UTF-8 byte-span model retargeting, bidirectional tool/reasoning translation, `thoughtSignature` tracking, synthetic streaming, and SSE keepalives.
- **Smart Routing & Key Isolation**: `auto` / `by-model` / `by-path` routing, alias owner precedence, `[1m]` suffix resolution, and per-platform `cooldown` / `ignore` / `disable` key error handling without penalizing keys for client `400` context errors.
- **Context Control & Claude Code Profiles**: Per-model `maxContextTokens`, conservative candidate context reporting, and one-click Claude Code JSON / PowerShell profile generation.
- **Modernized Desktop UI & Performance**: Light/Dark/System theme system with zero-flash preload sync, `Ctrl+K` / `Alt+1..6` shortcuts, lazy Fastify loading, compressed SSE usage parsing, and batched local storage writes.

Read the complete release notes on [GitHub Releases — v1.2.0-preview](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview).

---

## Security & Architecture Notes

- **Local-Only Surface**: Binds to `127.0.0.1` by default, exposes `/health` for local health checks, uses timing-safe comparison for local access keys, and redacts sensitive secrets from request logs.
- **Encrypted Local Storage**: Platform configs and upstream API keys are encrypted on your machine (`AES-256-GCM`) using a machine-bound key. Never share your local data folder or unencrypted exported configs.

<details>
<summary><strong>Project Structure & Core Tech Stack</strong></summary>

- **Tech Stack**: Electron 45 · React 18 · TypeScript · Vite 8 · Fastify 5 · Tailwind CSS 3 · Zustand · Zod 4

```text
Keyhide/
├── electron/
│   ├── main/                 # App lifecycle, AES-256-GCM storage, Fastify proxy
│   │   ├── protocols/        # Unified IR, request/response/stream translators, reasoning state
│   │   └── upstream/         # HTTP client, key manager, error isolation, SSE usage tracker
│   ├── preload/              # Context bridge & zero-flash theme pre-sync
│   └── shared/               # Version, protocol helpers, routing, context profiles, types
├── src/
│   ├── components/           # Sidebar, ConnectionDetails, ClaudeContextProfile, UI primitives
│   ├── pages/                # Dashboard, Platforms, Models, Proxy, Logs, Settings
│   └── stores/               # Zustand application state
├── docs/                     # Protocol compatibility matrix & Claude Code context guide
└── tests/                    # Backend protocol matrix, routing, storage & desktop acceptance suites
```

</details>

---

## License

Released under the [MIT License](LICENSE). Maintained by [relliex](https://github.com/relliex).
