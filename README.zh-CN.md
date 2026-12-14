<div align="center">

<img src="image/README/hero-banner.png" alt="Keyhide — 本地 AI 中转代理与密钥保护" width="100%" />

# Keyhide

**本地 AI 中转代理 · 多平台密钥隔离库 · 四协议双向转换网关**

让真实上游 API 密钥彻底远离业务代码与环境变量，通过 `127.0.0.1` 统一聚合多平台额度与自动故障转移，并在 OpenAI Chat、OpenAI Responses、Anthropic Messages 与 Google Gemini 四大协议间无缝互通。

<p>
  <a href="https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview">
    <img src="https://img.shields.io/badge/release-v1.2.0--preview-7c3aed?style=for-the-badge" alt="Release v1.2.0-preview" />
  </a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0ea5e9?style=for-the-badge" alt="Windows x64" />
  <img src="https://img.shields.io/badge/Electron-45-47848f?style=for-the-badge&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-10b981?style=for-the-badge" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/languages-6%20UN%20Official-f59e0b?style=for-the-badge" alt="支持 6 种联合国官方语言" />
</p>

<p>
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.ru.md">Русский</a> ·
  <a href="README.ar.md">العربية</a>
</p>

<p>
  <a href="#为什么选择-keyhide">核心能力</a> ·
  <a href="#四协议双向转换引擎">四协议转换</a> ·
  <a href="#智能路由故障转移与上下文控制">路由与上下文</a> ·
  <a href="#桌面端体验浅色与深色双主题">界面预览</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#v120-preview-核心升级">1.2.0-preview 亮点</a>
</p>

</div>

---

## 为什么选择 Keyhide

在开发 AI 应用或运行编码 Agent 时，把真实 API Key 直接写进 `.env`、客户端配置或测试脚本不仅容易泄露，还会因为单 Key 限流或额度耗尽频繁中断工作流。Keyhide 在本机 `http://127.0.0.1:7860` 运行轻量级中转网关，为你集中解决四大难题：

| 核心支柱 | 解决的问题与能力 |
| :--- | :--- |
| **本地密钥零泄露** | 上下游完全隔离：应用侧仅配置本地伪密钥（`sk-keyhide-...`），真实上游密钥加密保存在本机，仅在发起上游请求时注入。 |
| **四协议双向转换** | 为 **OpenAI Chat**、**OpenAI Responses**、**Anthropic Messages** 与 **Gemini Native** 提供独立入口，双向转换请求、SSE 流式帧、工具调用与推理块。 |
| **多平台与多 Key 容灾** | 单平台支持绑定多枚密钥，内置 `round-robin`、`priority`、`weighted`、`random` 调度策略，以及 `cooldown` / `ignore` / `disable` 故障隔离策略。 |
| **上下文上限与 Agent 适配** | 支持模型别名级 `maxContextTokens` 限制、`auto` / `by-model` / `by-path` 路由模式，并一键生成 Claude Code 上下文环境变量配置。 |

<div align="center">
  <img src="image/README/architecture-flow.png" alt="Keyhide v1.2 技术架构图" width="100%" />
  <br />
  <sub><em>应用与开发工具仅持有一枚本地伪密钥；Keyhide 在本地完成协议桥接、路由选择与加密上游密钥注入。</em></sub>
</div>

---

## 四协议双向转换引擎

Keyhide 将下游接入拆分为四个互不冲突的专用端口前缀，避免各类 SDK 与 Agent 工具在路径和请求体规范上互相干扰。

<div align="center">
  <img src="image/README/protocol-matrix.png" alt="Keyhide 统一 IR 引擎与四协议双向矩阵" width="100%" />
</div>

| 下游协议入口 | SDK Base URL | 完整请求路径 | 典型适用客户端 |
| :--- | :--- | :--- | :--- |
| **OpenAI Chat Completions** | `http://127.0.0.1:7860/chat/v1` | `/chat/v1/chat/completions` | 标准 OpenAI SDK、NextChat、Open WebUI |
| **OpenAI Responses** | `http://127.0.0.1:7860/responses/v1` | `/responses/v1/responses` | Codex CLI、Responses SDK *(CC Switch 需使用完整 URL 模式)* |
| **Anthropic Messages** | `http://127.0.0.1:7860/claude` | `/claude/v1/messages` | Claude Code、Anthropic Python/TS SDK |
| **Gemini Native** | `http://127.0.0.1:7860/gemini` | `/gemini/v1beta/models/{model}:generateContent` | Google GenAI SDK、Gemini REST *(流式使用 `:streamGenerateContent?alt=sse`)* |

> [!TIP]
> **指定平台直连与旧版兼容**：可在任意入口前加上平台 ID（`/{platformId}/chat/...`、`/{platformId}/responses/...`、`/{platformId}/claude/...`、`/{platformId}/gemini/...`）强制锁定目标平台；同时保留旧版 `/v1/...` 与 `/v1beta/...` 路径兼容。

<details>
<summary><strong>技术细节：统一 IR、同协议直通与兼容边界说明</strong></summary>

- **同协议原生直通优化**：当下游协议与上游目标一致时直接透传请求体，并采用 UTF-8 字节区间精确改写 `model` 字段，避免整包重序列化导致的性能损耗或精度偏移。
- **统一中间表示（IR）双向转换**：跨协议组合通过统一 IR 完整映射系统指令、多轮上下文、多模态图像、工具定义与调用/结果回传、超长工具名映射、推理/思考链块（Thinking/Reasoning）与 Token 统计。
- **流式与非流式容错对齐**：支持将非流式响应合成标准 SSE 事件流、在长推理等待阶段发送 SSE 心跳保活、在多轮工具调用间维护 Gemini `thoughtSignature`，并从压缩 SSE 响应中增量提取 Token 用量。
- **完整兼容性审计矩阵**：如无状态中转对 `previous_response_id` 等有状态特性的边界差异，详见 [docs/PROTOCOL-COMPATIBILITY-REVIEW.md](docs/PROTOCOL-COMPATIBILITY-REVIEW.md)。

</details>

---

## 智能路由、故障转移与上下文控制

<div align="center">
  <img src="image/README/routing-context.png" alt="Keyhide 别名路由、密钥错误隔离与上下文配置" width="100%" />
</div>

- **三种全局路由模式**：可在 `auto`（别名归属平台优先 + 协议智能回退）、`by-model`（跨平台按模型/别名匹配）与 `by-path`（严格按入口协议或 `/{platformId}` 前缀匹配）间自由切换，并自动处理 `[1m]` 上下文后缀。
- **精细化密钥错误隔离**：严格区分上游认证/额度/限流故障（`401`、`403`、`429` 等，触发切换密钥）与调用方请求或上下文超限错误（`400`，保持密钥健康），支持按平台选择 `cooldown`（冷静期切换）、`ignore` 或 `disable`（永久停用）。
- **模型级上下文管控与 Claude Code 配置生成器**：为模型别名配置 `maxContextTokens`（`1`–`100,000,000`，多候选路由时取保守最小值），并一键导出 Claude Code 的 `settings.json` 与 PowerShell 环境变量方案（含 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_CODE_AUTO_COMPACT_WINDOW`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS`、`CLAUDE_CODE_DISABLE_1M_CONTEXT`）。详见 [docs/CLAUDE-CODE-CONTEXT.md](docs/CLAUDE-CODE-CONTEXT.md)。

---

## 桌面端体验：浅色与深色双主题

Keyhide 基于 Electron 构建现代化桌面控制台，默认提供跟随系统（`system`）、浅色（`light`）与深色（`dark`）三态主题与首屏预同步防闪烁加载，支持系统托盘后台驻留、全局快捷键（`Ctrl+K` 快速跳转、`Alt+1`–`Alt+6` 切换工作区）以及未保存更改保护。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-light.png" alt="Keyhide 工作台总览（浅色主题）" />
      <br />
      <sub><strong>工作台总览（浅色主题）</strong> — 代理状态、并发请求、伪密钥复制与快速导航</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-dark.png" alt="Keyhide 工作台总览（深色主题）" />
      <br />
      <sub><strong>工作台总览（深色主题）</strong> — 多平台密钥状态、额度可用性与实时监控</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-proxy-light.png" alt="Keyhide 代理服务与四协议连接详情" />
      <br />
      <sub><strong>代理服务与端口管理</strong> — 四协议入口卡片、路由策略、错误隔离与一键复制</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-models-dark.png" alt="Keyhide 模型目录与上下文配置" />
      <br />
      <sub><strong>模型目录与上下文配置</strong> — 别名映射、`[1m]` 变体、上下文限制与 Claude Code 导出</sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="image/README/ui-logs-dark.png" alt="Keyhide 请求日志与调用追踪" width="82%" />
  <br />
  <sub><strong>请求日志与可观测性</strong> — 清晰记录入站/出站协议、命中路线、耗时、Token 统计与错误详情（支持最高 20,000 条留存）</sub>
</div>

---

## 快速开始

### 1. 下载桌面安装包（Windows x64）

前往 [GitHub Releases（v1.2.0-preview）](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview) 下载最新版预览构建：

| 安装形式 | 文件名 | 体积 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **标准安装包** | [`Keyhide-Setup-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Setup-1.2.0-preview.exe) | 118 MB | 常规 Windows 安装，自动创建开始菜单与快捷方式 |
| **绿色便携版** | [`Keyhide-Portable-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Portable-1.2.0-preview.exe) | 153 MB | 免安装直接运行，便于 U 盘或隔离环境使用 |

<details>
<summary><strong>SHA-256 文件校验摘要（v1.2.0-preview）</strong></summary>

```text
5f05d33cfca2a75f3738d096dfef34a76fc066c881bcbc3c61df5587b694824a  Keyhide-Setup-1.2.0-preview.exe
e710be18979393aa399ef8047e681fa87fe736ba42b8fe90a450a29c7ea1df2f  Keyhide-Portable-1.2.0-preview.exe
```

</details>

### 2. 四步完成配置并接入应用

1. **添加上游平台**：进入 **平台管理**，填入服务商协议类型、接口地址与一枚或多枚上游 API Key，配置负载均衡模式与异常密钥处理策略。
2. **编排模型别名**：在 **模型目录** 中配置对外暴露的模型名称（可选绑定归属平台、`[1m]` 变体与 `maxContextTokens` 上限）。
3. **启动本地中转**：在 **代理服务** 中开启本地监听（默认 `127.0.0.1:7860`），复制本地访问伪密钥 `sk-keyhide-...`。
4. **连接开发工具**：在应用中将 Base URL 指向对应协议入口，填入伪密钥即可开始调用，无需再在代码中接触真实上游密钥。

<details>
<summary><strong>SDK 与命令行调用示例（OpenAI Python、Anthropic Python、Responses API、Gemini Native）</strong></summary>

**OpenAI Chat Completions（Python SDK）**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:7860/chat/v1",
    api_key="sk-keyhide-your-local-access-key",
)

resp = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "你好，Keyhide！"}],
)
print(resp.choices[0].message.content)
```

**Anthropic Messages（Python SDK）**

```python
import anthropic

client = anthropic.Anthropic(
    base_url="http://127.0.0.1:7860/claude",
    api_key="sk-keyhide-your-local-access-key",
)

msg = client.messages.create(
    model="claude-sonnet-4-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "一句话介绍本地 AI 中转网关的优势。"}],
)
print(msg.content[0].text)
```

**OpenAI Responses API（cURL）**

```bash
curl http://127.0.0.1:7860/responses/v1/responses \
  -H "Authorization: Bearer sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4.1",
    "input": "列出本地 AI 中转代理的三项安全收益。"
  }'
```

**Gemini Native（cURL）**

```bash
curl "http://127.0.0.1:7860/gemini/v1beta/models/gemini-2.5-pro:generateContent" \
  -H "x-goog-api-key: sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "简述四协议统一 IR 转换机制。"}]}]
  }'
```

</details>

### 3. 从源码构建与运行

环境要求：**Node.js 20+** 与 **npm**：

```bash
git clone https://github.com/relliex/Keyhide.git
cd Keyhide
npm install

# 启动开发环境（Vite + Electron）
npm run dev

# 类型检查并构建生产产物
npm run build

# 运行后端与协议转换单元测试
npm run test:backend

# 打包 Windows x64 安装包与便携版至 release/
npm run build:win
```

---

## v1.2.0-preview 核心升级

- **四协议统一 IR 与直通引擎**：重构 `/chat/v1`、`/responses/v1`、`/claude` 与 `/gemini` 四大入口，支持 UTF-8 字节区间直通改写、工具调用/推理块双向转换、Gemini `thoughtSignature` 留存、伪流式合成与 SSE 心跳保活。
- **智能路由与故障隔离**：新增 `auto` / `by-model` / `by-path` 路由模式、别名归属平台优先逻辑、`[1m]` 后缀识别，以及 `cooldown` / `ignore` / `disable` 三档密钥错误隔离，防止调用方 `400` 错误误伤健康密钥。
- **上下文限额与 Claude Code 适配**：支持 `maxContextTokens` 配置与多候选保守最小值计算，内置 Claude Code JSON 与 PowerShell 启动配置导出器。
- **桌面界面与运行时优化**：全新亮/暗/系统三态主题（含 preload 首帧防闪烁同步）、`Ctrl+K` 与 `Alt+1..6` 快捷键、Fastify 延迟加载、压缩 SSE 用量解析与防抖批量持久化。

完整变更说明请参阅 [GitHub Releases — v1.2.0-preview](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview)。

---

## 安全与架构说明

- **仅限本机访问默认策略**：默认绑定 `127.0.0.1`，提供 `/health` 本地健康探针，对本地访问密钥采用恒定时间校验，并在请求日志中自动脱敏敏感凭证。
- **本地加密持久化**：平台配置与上游密钥使用与当前机器绑定的密钥通过 `AES-256-GCM` 算法加密存储于本地。请勿向他人分享本地数据目录或未加密的配置导出文件。

<details>
<summary><strong>项目结构与技术栈</strong></summary>

- **技术栈**：Electron 45 · React 18 · TypeScript · Vite 8 · Fastify 5 · Tailwind CSS 3 · Zustand · Zod 4

```text
Keyhide/
├── electron/
│   ├── main/                 # 主进程生命周期、AES-256-GCM 加密存储、Fastify 代理服务
│   │   ├── protocols/        # 统一 IR、请求/响应/流式双向转换器与推理签名状态
│   │   └── upstream/         # 上游 HTTP 传输、密钥调度、错误分类与压缩 SSE 用量跟踪
│   ├── preload/              # 安全上下文桥接与首帧主题同步
│   └── shared/               # 版本号、协议工具、模型路由、上下文配置与共享类型
├── src/
│   ├── components/           # 侧边栏、连接详情面板、Claude Code 上下文配置与 UI 基础件
│   ├── pages/                # 工作台、平台管理、模型目录、代理服务、请求日志、系统设置
│   └── stores/               # Zustand 状态管理
├── docs/                     # 四协议兼容性矩阵与 Claude Code 上下文指南
└── tests/                    # 协议转换矩阵、路由调度、本地存储与桌面端打包验收测试
```

</details>

---

## 开源许可

本项目基于 [MIT License](LICENSE) 开源，由 [relliex](https://github.com/relliex) 独立开发与维护。
