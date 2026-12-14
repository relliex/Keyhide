# Claude Code 上下文接入（Keyhide 1.2.0-preview）

## 为什么没有选择 1M，客户端仍可能显示 1M？

有三个独立的值：上游模型的实际容量、Keyhide 返回的用量和容量元数据、Claude Code 根据请求模型名称推断的会话窗口。准确返回 token 用量，并不等于可以改变客户端的内置窗口。Claude Code 对已识别的 Claude 名称使用内置容量；部分型号原生就是 1M，不需要 `[1m]` 后缀。

Claude Code 文档说明会在向提供方发送模型 ID 前移除 `[1m]`。因此 Keyhide 同时兼容“配置了带后缀别名，客户端发送无后缀名称”和相反方向；精确配置的真实名或别名优先，歧义不猜测。不能通过删除任意真实模型后缀来解决问题。

## 第一步：填写实际容量

在「模型目录 → 模型上下文与别名」选择平台，为每个真实模型填写「最大上下文（Token）」。例如，上游明确支持 128000，就填 `128000`，不要根据伪装名称猜测。

- 留空表示未知，不默认 1M；原配置不需要迁移。
- 真实名称和全部别名共用同一容量。即使关闭全局别名，容量仍保存。
- 配置使用整数，范围 1–100000000；这是存储校验范围，不代表所有客户端支持这个范围。
- 多个平台可以处理同一请求名称时，目录仅在全部候选路由容量已知时返回保守的最小值；任何候选未知则不返回容量。显式平台地址只参考该平台。
- OpenAI/Anthropic 风格目录使用 `max_input_tokens`，Gemini 使用 `inputTokenLimit`。客户端是否读取它们由客户端决定。

此功能提供容量元数据和接入配置，不在服务器端精确 tokenize 或强制限制请求长度，也不截断历史、不虚增 usage。`max_tokens` / `max_output_tokens` 是输出上限，不是上下文容量。

## 第二步：生成客户端配置

打开「代理服务 → Claude Code 上下文接入」，选择已经填写容量的模型，并按上游实际限制填写最大输出预留。它必须大于 0 且小于上下文容量；Keyhide 无法凭空知道上游的输出限制。

### 精确窗口：自定义请求别名（推荐）

点击「创建精确窗口别名并启用」。Keyhide 保留原有伪装名，另加 `keyhide-…` 请求别名，并启用别名路由。这个名字不包含 `claude-` 或 `[1m]`，用于避免客户端识别成另一种内置 Claude 模型。

生成配置包含：

- `ANTHROPIC_BASE_URL`：固定到所选平台的 `/{platformId}/claude`，不会跨平台切换容量。
- `ANTHROPIC_MODEL` 和自定义模型选项：新增的请求别名。
- `CLAUDE_CODE_MAX_CONTEXT_TOKENS`：实际容量。
- `CLAUDE_CODE_AUTO_COMPACT_WINDOW`：提前压缩窗口，受实际会话容量与输出预留限制。
- `CLAUDE_CODE_MAX_OUTPUT_TOKENS`：输入的输出预留。
- `autoCompactEnabled: true`：保留自动压缩。

`CLAUDE_CODE_MAX_CONTEXT_TOKENS` 是当前会话的一个值，不是随 `/model` 切换自动更新的逐模型映射。切换到另一种容量时，请使用对应的启动配置并重新启动；多个容量共用启动配置时只能选择保守值。

此控制依赖客户端支持，适用于不解析为已知 Claude 模型、没有裸 `claude-` 前缀和 `[1m]` 的自定义请求名。既有 `modelOverrides`、`behavesAs`、模型白名单或宿主管理配置可能覆盖或过滤该名称。

### 保留伪装名：提前压缩

这种方式保留公开名称，使用 `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` 和压缩窗口。对于已识别的 Claude 名称，它可关闭 1M 推断并保留 200K 内置窗口，但不能使状态栏显示任意真实容量，例如 128K。

它调整压缩时机，不改变状态栏百分比的全部计算依据。压缩窗口支持 100000–1000000；实际容量小于 100000 的模型请使用精确窗口模式。未知名称的显示也由客户端决定，不能承诺一律显示 200K。

## 如何使用片段

将生成的 `env` 和设置项合并到独立 Claude Code 客户端配置，而不是覆盖整个已有文件。将 `YOUR_KEYHIDE_KEY` 替换为 Keyhide 的本地接入 Key，保留真实上游 Key 在 Keyhide 中。重新启动客户端，确认当前请求名称与所选平台。

Windows 用户也可以展开「Windows PowerShell 单次启动方式」，复制片段到独立 PowerShell 会话。片段将单引号作字面转义，不执行模型名称中的字符。它不会替你修改真实客户端配置。嵌入式客户端可能由宿主选择模型和设置，不能保证独立 CLI 环境变量在宿主内生效。

不要使用 `DISABLE_COMPACT` 解决窗口问题：它会关闭全部压缩，包括手动压缩。旧版客户端未必支持所有控制项；本配置使用纯整数字符串，不依赖较新版本的 `k`/`M` 环境变量简写。逐模型 `modelSettings.autoCompactWindow` 属于客户端功能，不是本次生成配置的前提。

## 四种下游地址保持独立

| 下游格式 | SDK 基础路径 | 生成端点 |
| --- | --- | --- |
| Chat Completions | `/chat/v1` | `/chat/v1/chat/completions` |
| Responses | `/responses/v1` | `/responses/v1/responses` |
| Messages | `/claude` | `/claude/v1/messages` |
| Gemini | `/gemini` | `/gemini/v1beta/models/{model}:generateContent` |

上游切换成 Messages，不需要把 Responses 客户端改成 Messages URL。显式平台前缀支持同样的四种路径；精确窗口配置使用固定平台以避免不同容量的故障转移。

## 验证边界

本地测试验证容量保存、别名路由、目录字段、生成配置、PowerShell 解析，以及真实 Electron 到 loopback 模拟上游的四协议生成。没有读取或修改使用者的实际 Claude 配置，没有调用付费供应商，也没有通过本地模拟测试宣称实际 Claude Code 状态栏或自动压缩已端到端验证。

客户端文档参考：

- [模型配置](https://code.claude.com/docs/en/model-config)
- [设置与环境变量](https://code.claude.com/docs/en/settings)
- [LLM 网关](https://code.claude.com/docs/en/llm-gateway)
