<div align="center">

<img src="image/README/1782339203856.png" alt="Keyhide"/>

<h1>Keyhide</h1>

<h3>Local AI Relay & API Key Protection Service</h3>

<h3>本地 AI 中转服务 · API 密钥保护 · 多平台聚合代理</h3>

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.2.0--preview-purple.svg)](https://github.com/relliex/Keyhide/releases)
[![Electron](https://img.shields.io/badge/Electron-45-47848F.svg)](https://www.electronjs.org)
[![Platform](https://img.shields.io/badge/platform-Windows-blue.svg)](https://github.com/relliex/Keyhide/releases)

</div>

---

## 📖 目录 / Table of Contents

- [中文说明](#中文说明)
- [English Documentation](#english-documentation)

---

## 中文说明

### 这是什么？

Keyhide 是一个运行在本地的 AI 中转代理服务。它为你生成一组**伪装的 URL 和 API Key**，你的开发项目使用这组伪装凭证调用 Keyhide，Keyhide 再转发请求到你真实的上游 AI 平台（OpenAI、Anthropic 或任何兼容的中转站）。

**核心价值**：当你把项目上传到 GitHub 时，代码里只有伪装凭证，真实的 API Key 永远留在本地，不会泄露。

### 🆕 1.2.0 Preview 更新

- **四个独立下游入口**：新增 `/chat/v1`、`/responses/v1`、`/claude`、`/gemini` 独立路径前缀（旧版 `/v1` 继续兼容），避免 OpenAI Chat 与 Responses 共用路径混淆；以实际请求端点识别协议，并支持 `/{platformId}/...` 显式平台绑定。
- **四协议转换算法全面优化**：深度加固 Anthropic Messages、OpenAI Chat Completions、OpenAI Responses、Gemini Native generateContent 双向转换引擎：
  - **多轮工具与并发对齐**：自动合并相邻同角色消息并规范角色交替（`tool_result` 置前、`role: "tool"` 紧跟助手调用、Gemini 首轮自动补 `user`），37 字符规范调用 ID（`keyhide_call_<24hex>`）与超长/特殊字符 ID 无碰撞映射，超长工具名（如 MCP 工具）双向映射与还原，空参数/空 Schema 自动归一化。
  - **主流 Coding Agent 与推理控制兼容**：跨协议剥离外源思考历史块；支持 `tool_result.is_error`、工具结果图片转译、合法 `cache_control` 提示兼容、`parallel_tool_calls`、`tools.strict`、`verbosity`、`image.detail` 与 JSON Schema 结构化输出；自适应降级思考档位（`max`/`xhigh`/Gemini 2.5 `thinkingBudget`/OpenAI 推理模型 `max_completion_tokens` 与采样参数冲突剥离/Anthropic 强制工具选择自动避让）；支持 Gemini `thoughtSignature` 有界 LRU 缓存还原与省略 `functionResponse.id` 时按函数名 FIFO 配对。
  - **流式（SSE）稳健性与压缩传输**：兼容 `finish_reason: "stop"` 伴随 `tool_calls`、重复工具名去重、Chat 续帧可空 `null` 元数据、尾部 usage 分片与无 `[DONE]` 正常结束；Anthropic `message_delta` 不覆盖输入/缓存正数计数；长思考/工具缓冲期间发送安全 SSE 心跳并防写链竞态；前置解压校验、聚合流超时保护与非标准 `Content-Type` 的 SSE 嗅探。
  - **辅助端点模型改名**：`count_tokens`、单模型查询路径与 Gemini 模型动作同步改写别名（基于 UTF-8 字节区间替换并补偿 BOM），不将辅助操作转成生成请求。
- **全新桌面界面与原生明暗主题**：重塑六页面信息架构与工作台布局（按工作空间 / 资源管理 / 系统分组，工作台首屏直达接入信息与最近请求），新增 **浅色 / 深色 / 跟随系统** 三种外观模式，同步覆盖页面、弹窗、模型编辑器与原生窗口控件；操作反馈迁入布局槽位，不再遮挡保存栏；统一全尺寸品牌图标。
- **模型别名路由、最大上下文与 Claude Code 上下文助手**：修复别名抢占与默认空目录平台误路由问题，支持 Claude Code 剥离 `[1m]` 的名称匹配（精确声明优先）；支持逐真实模型配置「最大上下文（Token）」并对外公布保守最小值；在「代理服务 → 调用示例与指引」内置 Claude Code 上下文接入配置生成（精确窗口别名模式与提前压缩模式，附 JSON 片段与 PowerShell 启动命令）；详见[上下文接入说明](docs/CLAUDE-CODE-CONTEXT.md)与[兼容检查报告](docs/PROTOCOL-COMPATIBILITY-REVIEW.md)。
- **错误分类、安全重试与架构优化**：上下文超限、参数错误与本地转换错误不再误禁用健康上游 Key（覆盖 HTTP 200 SSE 流内错误与 Responses 顶层错误）；禁止对可能已完成的生成 POST 按 `idempotency-key` 重放；压缩流使用增量背压观察并按次独立统计尝试用量；HTTP 框架（Fastify / CORS）延迟至首次启动代理时加载，优化打包体积与启动速度。

### 🆕 1.1.0 更新

- 四种生成接口双向适配：Anthropic Messages、OpenAI Chat Completions、OpenAI Responses、Gemini Native generateContent。上游选择实际支持的一种，下游可使用任意一种，转换自动完成。
- 模型别名：为真实模型配置多个公开名称，并可选择是否继续显示原名；下游请求别名时自动替换为真实模型。
- Key 故障处理提供三档策略：暂时冷却、完全忽略错误、出错即禁用；普通限流不会再一律标记为额度耗尽。
- 改进了 Claude `thinking`、助手历史图片、Responses reasoning 等常见字段的跨协议兼容性。

### 🎯 适用场景

| 场景                     | 说明                                                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **密钥保护**       | 开发 AI 应用或使用需要外接 URL 与 API Key 的 AI 工具时，通过 Keyhide 中转调用，真实 Key 永不暴露在项目代码中                                  |
| **聚合统一调用**   | 将所有平台的 URL 和 API Key 聚合到本地统一入口，Keyhide 根据模型名自动路由到对应平台，单平台多 Key 额度用完自动接力切换，全程无需改配置改代码 |
| **开发/生产隔离**  | 切换上游平台只需改 Keyhide 配置，无需修改应用代码，开发环境用便宜模型、生产环境用强模型一键切换                                               |
| **请求日志与监控** | 自动记录每次调用的耗时、Token 用量、成功/失败状态，方便排查问题和统计成本                                                                     |

### ✨ 功能特性

| 功能                    | 说明                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| **密钥保护**      | 生成伪装 URL 和 API Key，真实密钥永不暴露给项目代码                                                      |
| **多平台聚合**    | 同时接入多个 AI 平台（Anthropic / OpenAI Chat / OpenAI Responses / Gemini），统一入口 |
| **多 Key 轮询**   | 单个平台配置多个 Key，支持轮询 / 优先级 / 加权 / 随机策略                                                |
| **自动故障转移**  | 明确拒绝或连接建立前失败时可切换 Key；不自动重放可能已完成的生成 POST。支持冷却、忽略或禁用三档策略 |
| **协议自动转换**  | 下游与上游生成接口不同时自动转换公共能力；不能保留的关键语义明确报错，不把所有供应商专属功能称为无损兼容 |
| **模型别名**      | 为真实模型设置多个公开名称，并可选是否继续公开原名                                                        |
| **四种生成接口**  | 支持 Anthropic Messages、OpenAI Chat Completions、OpenAI Responses、Gemini generateContent 的公共生成能力 |
| **流式响应**      | 支持 SSE 原生转发与公共文本、函数工具调用的跨协议增量转换                                                |
| **加密存储**      | 配置数据加密保存在本机；请勿分享数据目录或包含真实凭证的导出文件                                          |
| **模型列表**      | 自动获取上游模型列表，支持搜索和一键复制                                                                 |
| **请求日志**      | 记录每次请求的状态、耗时、Token 用量，支持筛选和统计                                                     |
| **数据管理**      | 支持重置统计数据和清除所有数据，灵活管理本地存储                                                         |
| **批量 Key 操作** | 一键全部启用 / 禁用某个平台的所有 Key                                                                    |

### 🚀 快速上手

#### 方式一：下载安装包（推荐普通用户）

1. 前往 [Releases](../../releases) 页面下载最新版本
2. 运行 `Keyhide-Setup-1.2.0-preview.exe` 安装，或使用 `Keyhide-Portable-1.2.0-preview.exe` 免安装运行
3. 打开 Keyhide，进入「上游平台」页面
4. 点击「添加平台」，填写：
   - **平台名称**：例如 `OpenAI 官方`
   - **认证方式**：选择 `Bearer`、`x-api-key` 或自定义请求头
   - **上游接口格式**：选择上游实际支持的生成接口
   - **Base URL**：例如 `https://api.openai.com`（可带或不带 `/v1`）
   - **API Key**：填入你的真实 Key
5. 点击「获取模型」拉取可用模型列表；需要伪装模型名时，在「模型目录」配置别名
6. 进入「代理服务」页面，启动代理服务
7. 复制**伪装 URL** 和**伪装 API Key**，用它们替换你项目中的真实凭证

#### 方式二：从源码构建（推荐开发者）

```bash
# 1. 克隆仓库
git clone https://github.com/relliex/Keyhide.git
cd Keyhide

# 2. 安装依赖
npm install

# 3. 开发模式运行
npm run dev

# 4. 打包构建
npm run build:win    # Windows
npm run build:mac    # macOS
npm run build:linux  # Linux
```

### 🛠 在项目中使用

配置好 Keyhide 后，只需把项目中的 API 配置改为伪装凭证：

**Python (OpenAI SDK)**

```python
from openai import OpenAI

client = OpenAI(
    api_key="sk-keyhide-xxxxxxxxxxxx",  # Keyhide 生成的伪装 Key
    base_url="http://127.0.0.1:7860/chat/v1"  # OpenAI Chat 独立入口
)

response = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Hello!"}]
)
```

**Python (Anthropic SDK)**

```python
from anthropic import Anthropic

client = Anthropic(
    api_key="sk-keyhide-xxxxxxxxxxxx",
    base_url="http://127.0.0.1:7860/claude"
)

message = client.messages.create(
    model="claude-sonnet-4-20250514",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}]
)
```

**Node.js**

```javascript
import OpenAI from 'openai'

const client = new OpenAI({
  apiKey: 'sk-keyhide-xxxxxxxxxxxx',
  baseURL: 'http://127.0.0.1:7860/chat/v1'
})
```

#### 🔌 四种独立接入地址

| 协议 | SDK base URL | 实际请求端点 |
| --- | --- | --- |
| OpenAI Chat Completions | `http://127.0.0.1:7860/chat/v1` | `/chat/v1/chat/completions` |
| OpenAI Responses | `http://127.0.0.1:7860/responses/v1` | `/responses/v1/responses` |
| Anthropic Messages | `http://127.0.0.1:7860/claude` | `/claude/v1/messages` |
| Gemini Native | `http://127.0.0.1:7860/gemini` | `/gemini/v1beta/models/{model}:generateContent` |

旧版 `/v1` 入口继续兼容，但 OpenAI Chat 与 Responses 共用 `/v1` 时，客户端可能自行拼接 `/v1/chat/completions`。建议使用上表的独立地址。入口前缀只用于选择接入地址和模型列表格式；实际请求端点决定下游格式，四种输入格式都会自动转换到平台配置的上游协议。

**CC Switch 接入**：OpenAI Responses 供应商必须在「高级选项」开启「完整 URL 模式」，端点填写 `http://127.0.0.1:7860/responses/v1/responses`。否则 CC Switch 默认会在 base URL 后拼接 `/v1/chat/completions`，Keyhide 只能按 Chat 处理。OpenAI Chat 供应商的 base URL 使用 `http://127.0.0.1:7860/chat`。

#### 四种协议字段对照

| 能力 | Anthropic Messages | OpenAI Chat | OpenAI Responses | Gemini Native |
| --- | --- | --- | --- | --- |
| 系统指令 | `system` | `messages` 中的 `system` / `developer` | `instructions` | `systemInstruction` |
| 消息角色 | user / assistant | user / assistant / system / developer / tool | user / assistant / system / developer | user / model |
| 文本 | `content[].text` | `messages[].content` | `input_text` / `output_text` | `parts[].text` |
| 图片 | base64 `image` 块 | `image_url` data URL | `input_image` data URL | `inlineData` |
| 工具声明 | `input_schema` | `function.parameters` | `parameters` | `functionDeclarations.parameters` |
| 工具调用 | `tool_use` | `tool_calls` | `function_call` | `functionCall` |
| 工具结果 | `tool_result` | `role: tool` | `function_call_output` | `functionResponse` |
| 用量 | input / output_tokens | prompt / completion_tokens | input / output_tokens | promptTokenCount / candidatesTokenCount |

Keyhide 先把四种格式归一化为统一的内部结构，再编码成目标协议。这是**公共生成能力互转**，不是不同供应商全部功能的无损互换：服务端会话、内置工具、签名/加密推理、音视频与供应商专属控制不能凭空转换；会改变请求语义的参数应返回字段级 400。相同协议保留原生转发，不通过公共结构删减供应商字段。

详见 [四协议兼容性检查与优化报告](docs/PROTOCOL-COMPATIBILITY-REVIEW.md)，其中区分已验证能力、修复结果与未验证边界。

### ⚙️ 高级配置

#### 路由模式

| 模式                        | 说明                                               |
| --------------------------- | -------------------------------------------------- |
| **自动 (auto)**       | 优先使用默认平台，若不支持该模型则自动查找其他平台 |
| **按模型 (by-model)** | 严格根据模型名查找支持该模型的平台                 |
| **按路径 (by-path)**  | 所有请求都使用默认平台                             |

你也可以在请求路径中指定平台：`http://127.0.0.1:7860/{platformId}/chat/v1/chat/completions`，其他协议同样支持 `/{platformId}/responses/...`、`/{platformId}/claude/...` 和 `/{platformId}/gemini/...`。

#### 容错配置

- **Key 故障处理方式**：可选择暂时冷却、完全忽略错误或出错即禁用 Key
- 暂时冷却会在冷却结束后自动重试；出错即禁用需要到「上游平台」页面手动恢复
- 请求参数类错误不会改变 Key 状态

#### 数据存储位置

配置数据加密保存在本机。请勿分享数据目录或包含真实凭证的导出文件。

### 🏗 技术栈

- **Electron 45** — 跨平台桌面应用框架
- **React 18 + TypeScript** — 前端 UI
- **Vite 8** — 构建工具
- **Fastify 5** — HTTP 代理服务器
- **Tailwind CSS 3** — 样式
- **Zustand** — 状态管理

### 📁 项目结构

```
Keyhide/
├── electron/
│   ├── main/
│   │   ├── database.ts       # 加密数据存储
│   │   ├── model-body.ts     # UTF-8 字节级模型改名
│   │   ├── proxy-server.ts   # 代理服务器（Fastify 延迟加载）
│   │   ├── ipc.ts            # IPC 通信
│   │   ├── window.ts         # 窗口与原生主题管理
│   │   ├── index.ts          # 主进程入口
│   │   ├── protocols/        # 四协议转换、推理控制与 SSE 流式引擎
│   │   └── upstream/
│   │       ├── errors.ts     # 上游错误提取与分类
│   │       ├── http.ts       # 上游请求、URL 拼接与安全重试
│   │       ├── manager.ts    # 负载均衡与故障冷却
│   │       └── usage.ts      # 增量用量与流式错误观察
│   ├── preload/
│   │   └── index.ts          # 预加载脚本与首帧主题同步
│   └── shared/
│       ├── types.ts          # 共享类型与主题快照校验
│       ├── models.ts         # 模型别名规则
│       ├── model-routing.ts  # 共享候选路由解析
│       ├── model-context.ts  # 共享最大上下文计算
│       ├── claude-context.ts # Claude Code 上下文配置生成
│       ├── protocols.ts      # 协议路径与端点识别
│       └── version.ts        # 统一版本号常量
├── src/
│   ├── components/            # UI 组件（接入详情、分组、反馈、上下文配置）
│   ├── lib/                   # 主题同步、模型工作区状态与工具函数
│   ├── pages/                 # 页面（工作台/平台/模型/代理/日志/设置）
│   ├── stores/                # Zustand 状态管理
│   ├── styles/                # 明暗主题令牌与模型工作区样式
│   └── main.tsx               # 渲染进程入口
├── resources/
│   ├── icon.png               # 应用主图标
│   ├── icon.ico               # Windows 多尺寸品牌图标
│   └── icon-mac.png           # macOS 高分辨率图标
└── package.json
```

### 🔒 安全说明

- 默认绑定 `127.0.0.1`，**仅本机访问**，不暴露到公网
- 配置数据加密保存在本机；请勿分享数据目录或导出文件
- 伪装 API Key 仅存在于本地配置中
- 上游真实 Key 不会通过代理响应泄露给调用方

> ⚠️ 如果将监听地址改为 `0.0.0.0` 以共享给局域网，请注意 API Key 会以 HTTP 明文传输，建议配合防火墙使用。

### 📄 许可证

[MIT License](LICENSE)

---

## English Documentation

### What is this?

Keyhide is a local AI relay proxy service. It generates a pair of **masked URL and API Key** for your development projects. Your projects use these masked credentials to call Keyhide, which then forwards requests to your real upstream AI platforms (OpenAI, Anthropic, or any compatible relay service).

**Core value**: When you upload your project to GitHub, the code only contains masked credentials — your real API keys never leave your local machine.

### 🆕 What's New in 1.2.0 Preview

- **Four dedicated downstream entries**: added `/chat/v1`, `/responses/v1`, `/claude`, and `/gemini` (with legacy `/v1` kept compatible) so OpenAI Chat and Responses never collide; actual request endpoints determine protocol handling, with `/{platformId}/...` explicit platform pinning.
- **Four-protocol conversion overhaul**: strengthened bidirectional conversion across Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, and Gemini Native generateContent:
  - **Multi-turn tools & role alignment**: merges adjacent same-role turns and enforces target message ordering (`tool_result` ahead of user content, Chat `role: "tool"` contiguous after `tool_calls`, Gemini initial `user` turn padding); 37-char generated call IDs (`keyhide_call_<24hex>`) and collision-free normalization for oversized/special-character IDs; bidirectional mapping for long/special tool names (such as MCP tools); automatic normalization of empty args and schemas.
  - **Coding Agent & reasoning compatibility**: strips foreign signed thinking blocks across protocols; converts `tool_result.is_error`, tool-result images, valid Anthropic `cache_control` hints, `parallel_tool_calls`, `tools.strict`, `verbosity`, `image.detail`, and JSON Schema structured outputs; maps and gracefully degrades reasoning effort (`max`/`xhigh`, Gemini 2.5 `thinkingBudget`, OpenAI `max_completion_tokens` with conflicting sampling-parameter stripping, Anthropic forced `tool_choice` conflict handling); restores Gemini `thoughtSignature` via bounded LRU cache and matches omitted `functionResponse.id` FIFO by function name.
  - **Streaming (SSE) & compression robustness**: promotes `finish_reason: "stop"` when accompanied by `tool_calls`, deduplicates repeated tool names, accepts nullable Chat continuation metadata, handles trailing usage chunks and clean EOF without `[DONE]`, preserves Anthropic `message_start` input/cache counts against zero `message_delta`, emits safe SSE keepalives during long thinking/buffering without write-chain races, validates decompression before sending headers, guards aggregated stream timeouts, and sniffs SSE payloads served with non-standard `Content-Type`.
  - **Supporting endpoint retargeting**: retargets `count_tokens`, single-model queries, and Gemini model actions using UTF-8 byte-span replacement (with BOM handling) without converting auxiliary calls into generation requests.
- **Commercial desktop UI redesign & native light/dark themes**: redesigned six-page workspace with task-focused Dashboard, Proxy, Logs, Platforms, Models, and Settings tabs; added **Light / Dark / System** theme modes synced across pages, dialogs, model editors, and native window controls; moved toast feedback into inline layout slots so save bars are never obscured; unified multi-size brand icons.
- **Model alias routing, context limits & Claude Code profiles**: fixes alias hijacking by default/wildcard platforms and handles Claude Code `[1m]`-stripped names (exact declarations win); adds per-model `maxContextTokens` metadata and a built-in **Claude Code context profile** generator under Proxy → Examples (exact-window custom alias mode and early-compaction mode with JSON and PowerShell snippets); see the [context guide](docs/CLAUDE-CODE-CONTEXT.md) and [compatibility review](docs/PROTOCOL-COMPATIBILITY-REVIEW.md).
- **Error classification, safe retries & startup optimization**: prevents context-limit, validation, and local conversion errors (including HTTP 200 SSE errors and Responses top-level errors) from penalizing healthy upstream keys; refuses unsafe `idempotency-key` POST replays; adds incremental backpressure-safe usage tracking for compressed streams and per-attempt usage accounting; defers Fastify/CORS loading until proxy start and removes duplicated bundled renderer dependencies.

### 🆕 What's New in 1.1.0

- Bidirectional support for four generation APIs: Anthropic Messages, OpenAI Chat Completions, OpenAI Responses and Gemini Native generateContent. Choose one for the upstream and use any of them downstream.
- Model aliases: publish multiple names for a real upstream model and optionally keep the original name visible.
- Three key error policies: temporary cooldown, fully ignore errors, or disable the key.
- Improved cross-protocol compatibility for Claude `thinking`, assistant-history images and Responses reasoning.

### 🎯 Use Cases

| Use Case                               | Description                                                                                                                                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Key Protection**               | When developing AI apps or using AI tools that require external URL and API key, relay through Keyhide to keep your real keys out of project code                                                                                          |
| **Unified Aggregation**          | Aggregate all platform URLs and API keys into a single local entry point. Keyhide auto-routes requests to the correct platform by model name, and auto-relays across multiple keys when quota runs out — no config or code changes needed |
| **Dev/Prod Isolation**           | Switch upstream platforms by simply changing Keyhide config — no code changes needed. Use cheap models in dev, powerful models in prod with one click                                                                                     |
| **Request Logging & Monitoring** | Automatically records duration, token usage, and success/failure status for each call — easy debugging and cost tracking                                                                                                                  |

### ✨ Features

| Feature                          | Description                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Key Protection**         | Generates masked URL and API Key; real keys are never exposed to project code                                       |
| **Multi-Platform**         | Connect multiple AI platforms (Anthropic / OpenAI Chat / OpenAI Responses / Gemini) with a unified entry point       |
| **Multi-Key Rotation**     | Configure multiple keys per platform with round-robin / priority / weighted / random strategies                     |
| **Auto Failover**          | Retries explicit rejections or known pre-connect failures; never replays a possibly completed generation POST. Supports cooldown, ignore and disable policies |
| **Protocol Conversion**    | Converts common generation capabilities; rejects unrepresentable semantics instead of silently changing the request |
| **Model Aliases**          | Publish multiple public names for one real model and optionally keep the original name visible                       |
| **Four Generation APIs**   | Supports the common generation subset of Anthropic Messages, OpenAI Chat, OpenAI Responses and Gemini generateContent |
| **Streaming Support**      | Native SSE passthrough and incremental conversion of common text and function-tool calls                             |
| **Encrypted Storage**      | Configuration data is encrypted on the local machine; do not share the data directory or exported config files      |
| **Model List**             | Auto-fetches upstream model lists with search and one-click copy                                                    |
| **Request Logging**        | Records status, duration, and token usage for each request with filtering and statistics                            |
| **Data Management**        | Reset statistics or clear all data with confirmation dialogs                                                        |
| **Bulk Key Operations**    | Enable / disable all keys for a platform with one click                                                             |

### 🚀 Quick Start

#### Option 1: Download Installer (Recommended for users)

1. Go to the [Releases](../../releases) page and download the latest version
2. Run `Keyhide-Setup-1.2.0-preview.exe` to install, or use `Keyhide-Portable-1.2.0-preview.exe` for portable mode
3. Open Keyhide and navigate to the **Upstream Platforms** page
4. Click **Add Platform** and fill in:
   - **Platform Name**: e.g., `OpenAI Official`
   - **Authentication**: `Bearer`, `x-api-key`, or custom headers
   - **Upstream Protocol**: the generation API the upstream actually supports
   - **Base URL**: e.g., `https://api.openai.com` (with or without `/v1`)
   - **API Key**: Enter your real key
5. Click **Fetch Models**; configure aliases in **Models** if you want to mask real model names
6. Go to the **Proxy Service** page and start the proxy
7. Copy the **masked URL** and **masked API Key** — use them to replace real credentials in your project

#### Option 2: Build from Source (Recommended for developers)

```bash
# 1. Clone the repository
git clone https://github.com/relliex/Keyhide.git
cd Keyhide

# 2. Install dependencies
npm install

# 3. Run in development mode
npm run dev

# 4. Build and package
npm run build:win    # Windows
npm run build:mac    # macOS
npm run build:linux  # Linux
```

### 🛠 Usage in Your Projects

After configuring Keyhide, simply replace your project's API credentials with the masked ones:

**Python (OpenAI SDK)**

```python
from openai import OpenAI

client = OpenAI(
    api_key="sk-keyhide-xxxxxxxxxxxx",  # Masked key from Keyhide
    base_url="http://127.0.0.1:7860/chat/v1"  # Dedicated OpenAI Chat entry
)

response = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Hello!"}]
)
```

**Python (Anthropic SDK)**

```python
from anthropic import Anthropic

client = Anthropic(
    api_key="sk-keyhide-xxxxxxxxxxxx",
    base_url="http://127.0.0.1:7860/claude"
)

message = client.messages.create(
    model="claude-sonnet-4-20250514",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}]
)
```

**Node.js**

```javascript
import OpenAI from 'openai'

const client = new OpenAI({
  apiKey: 'sk-keyhide-xxxxxxxxxxxx',
  baseURL: 'http://127.0.0.1:7860/chat/v1'
})
```

#### 🔌 Four Dedicated Entries

| Protocol | SDK base URL | Actual endpoint |
| --- | --- | --- |
| OpenAI Chat Completions | `http://127.0.0.1:7860/chat/v1` | `/chat/v1/chat/completions` |
| OpenAI Responses | `http://127.0.0.1:7860/responses/v1` | `/responses/v1/responses` |
| Anthropic Messages | `http://127.0.0.1:7860/claude` | `/claude/v1/messages` |
| Gemini Native | `http://127.0.0.1:7860/gemini` | `/gemini/v1beta/models/{model}:generateContent` |

The legacy `/v1` entry remains compatible, but OpenAI Chat and Responses can collide there because clients may append `/v1/chat/completions`. Prefer the dedicated entries above. The entry prefix only selects the connection address and model-list shape; the actual endpoint determines the downstream format, and all four input formats are converted to the platform's configured upstream protocol.

**CC Switch**: for an OpenAI Responses provider, enable **Full URL mode** under Advanced Options and enter `http://127.0.0.1:7860/responses/v1/responses`. Otherwise CC Switch appends `/v1/chat/completions` to the base URL, and Keyhide can only treat the request as Chat. For an OpenAI Chat provider, use `http://127.0.0.1:7860/chat` as the base URL.

#### Protocol field mapping

| Capability | Anthropic Messages | OpenAI Chat | OpenAI Responses | Gemini Native |
| --- | --- | --- | --- | --- |
| System prompt | `system` | `system` / `developer` messages | `instructions` | `systemInstruction` |
| Message roles | user / assistant | user / assistant / system / developer / tool | user / assistant / system / developer | user / model |
| Text | `content[].text` | `messages[].content` | `input_text` / `output_text` | `parts[].text` |
| Images | base64 `image` block | `image_url` data URL | `input_image` data URL | `inlineData` |
| Tool declarations | `input_schema` | `function.parameters` | `parameters` | `functionDeclarations.parameters` |
| Tool calls | `tool_use` | `tool_calls` | `function_call` | `functionCall` |
| Tool results | `tool_result` | `role: tool` | `function_call_output` | `functionResponse` |
| Usage | input / output_tokens | prompt / completion_tokens | input / output_tokens | promptTokenCount / candidatesTokenCount |

Keyhide normalizes common generation capabilities into an internal representation, then encodes the target protocol. This is **common-subset conversion**, not lossless interchange of every vendor feature: server-side state, built-in tools, signed/encrypted reasoning, audio/video and vendor-specific controls cannot be fabricated. Semantic-changing parameters should return field-level 400 errors. Same-protocol traffic uses native forwarding rather than dropping vendor fields through the common representation.

See the [protocol compatibility review](docs/PROTOCOL-COMPATIBILITY-REVIEW.md) for verified capabilities, fixes and unverified boundaries.

### ⚙️ Advanced Configuration

#### Routing Modes

| Mode               | Description                                                                         |
| ------------------ | ----------------------------------------------------------------------------------- |
| **Auto**     | Uses default platform first; auto-finds other platforms if the model is unsupported |
| **By Model** | Strictly finds platforms that support the requested model                           |
| **By Path**  | All requests use the default platform                                               |

You can also specify a platform in the request path: `http://127.0.0.1:7860/{platformId}/chat/v1/chat/completions`. The other protocols also support `/{platformId}/responses/...`, `/{platformId}/claude/...` and `/{platformId}/gemini/...`.

#### Fault Tolerance

- **Key error policy**: temporary cooldown, fully ignore errors, or disable the key on error
- Cooldown retries automatically after expiry; disabled keys must be re-enabled in the **Upstream Platforms** page
- Validation errors never change key state

#### Data Storage Location

Configuration data is encrypted on the local machine. Do not share the data directory or exported config files.

### 🏗 Tech Stack

- **Electron 45** — Cross-platform desktop framework
- **React 18 + TypeScript** — Frontend UI
- **Vite 8** — Build tool
- **Fastify 5** — HTTP proxy server
- **Tailwind CSS 3** — Styling
- **Zustand** — State management

### 📁 Project Structure

```
Keyhide/
├── electron/
│   ├── main/
│   │   ├── database.ts       # Encrypted data storage
│   │   ├── model-body.ts     # UTF-8 byte-span model retargeting
│   │   ├── proxy-server.ts   # Proxy server (lazy-loaded Fastify)
│   │   ├── ipc.ts            # IPC communication
│   │   ├── window.ts         # Window & native theme management
│   │   ├── index.ts          # Main process entry
│   │   ├── protocols/        # Four-protocol conversion, reasoning & SSE engine
│   │   └── upstream/
│   │       ├── errors.ts     # Upstream error extraction & classification
│   │       ├── http.ts       # Upstream transport, URL joining & safe retries
│   │       ├── manager.ts    # Load balancing & cooldown management
│   │       └── usage.ts      # Incremental usage & SSE error observation
│   ├── preload/
│   │   └── index.ts          # Preload script & first-paint theme sync
│   └── shared/
│       ├── types.ts          # Shared types & theme snapshot validation
│       ├── models.ts         # Model alias rules
│       ├── model-routing.ts  # Shared route candidate resolution
│       ├── model-context.ts  # Shared context-capacity calculation
│       ├── claude-context.ts # Claude Code context profile builder
│       ├── protocols.ts      # Protocol paths & endpoint detection
│       └── version.ts        # Unified version constant
├── src/
│   ├── components/            # UI components (ConnectionDetails, PageSections, etc.)
│   ├── lib/                   # Theme sync, model workspace & helpers
│   ├── pages/                 # Pages (Dashboard/Platforms/Models/Proxy/Logs/Settings)
│   ├── stores/                # Zustand state management
│   ├── styles/                # Light/dark theme tokens & model workspace CSS
│   └── main.tsx               # Renderer process entry
├── resources/
│   ├── icon.png               # Primary application icon
│   ├── icon.ico               # Multi-size Windows icon
│   └── icon-mac.png           # High-res macOS icon
└── package.json
```

### 🔒 Security Notes

- Binds to `127.0.0.1` by default — **localhost only**, not exposed to the public internet
- Configuration data is encrypted on the local machine; do not share the data directory or exported files
- Masked API Key exists only in local configuration
- Upstream real keys are never leaked through proxy responses

> ⚠️ If you change the listen address to `0.0.0.0` to share with your LAN, note that API keys will be transmitted in HTTP plaintext. Use with firewall protection.

### 📄 License

[MIT License](LICENSE)

---

<div align="center">

**Made with care for developers who value security.**

</div>
