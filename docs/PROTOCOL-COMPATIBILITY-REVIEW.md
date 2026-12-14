# 四协议互转检查与优化报告

> 当前验证见「2026-11-13 本轮验证」。后面的「上一轮 1.1.3 联合验证（历史）」保留旧产物证据，不代表当前候选包的验收结果。本轮候选使用独立目录 `release/1.1.3-verified-20261113/`，不覆盖 `release/1.1.3/`。

## 目标与结论边界

上游平台选择真实支持的 API 协议；下游客户端选择自己需要的 API URL。Keyhide 按实际下游生成端点解码请求，转换为上游协议，并将响应转换回下游格式。

例如，上游只支持 Anthropic Messages，下游使用 OpenAI Responses：客户端仍调用 `/responses/v1/responses`；Keyhide 向上游 `/v1/messages` 发送 Messages 请求，再将 JSON 或 SSE 转为 Responses。客户端不必为了上游格式改变自己的 API 格式。

四种协议有 16 种组合：4 种同协议透明转发，12 种跨协议转换。这里的兼容指公共生成能力，不是供应商全部功能的无损互换。

## 下游接入地址

| 客户端协议 | SDK 基础地址路径 | 生成端点 |
| --- | --- | --- |
| OpenAI Chat Completions | `/chat/v1` | `/chat/v1/chat/completions` |
| OpenAI Responses | `/responses/v1` | `/responses/v1/responses` |
| Anthropic Messages | `/claude` | `/claude/v1/messages` |
| Gemini Native | `/gemini` | `/gemini/v1beta/models/{model}:generateContent` |

Gemini 流式动作是 `streamGenerateContent?alt=sse`。以上地址共用本地接入 Key，并支持 `/{platformId}/...` 显式平台路径。旧版 `/v1`、`/v1beta` 保留，但建议使用独立地址。

实际端点决定请求协议；把 Chat 端点放在 Responses 命名空间下，不会将 Chat 请求解释成 Responses。CC Switch 的 Responses 供应商需开启完整 URL 模式并填完整 `/responses/v1/responses`，避免客户端自行拼接 Chat 端点。

## 已落实的修复

### 请求与工具

- 保留 Gemini 显式工具调用和结果 ID，正确处理同名并行调用与乱序返回，不按函数名称或到达顺序猜测对应关系。请求历史预留后续显式 ID；JSON/SSE 响应为缺失 ID 生成 UUID，避免与显式 ID 冲突。
- 接受 Anthropic `type: custom`、成功工具结果 `is_error: false` 与明确的 `strict: false`；仍拒绝无法保证的 `strict: true` 等专属语义。
- 将连续 Responses 工具调用编码为同一 Chat 助手调用组，工具结果必须匹配该组，避免无效的消息顺序。
- Gemini 原生 Schema 的大写类型、nullable 与字符串边界转换为 JSON Schema；向 Gemini 发送 JSON Schema 使用 `parametersJsonSchema`，而不是混用原生 `parameters`。图片工具结果仅在目标能够表达时保留，否则提前报错。
- 校验函数工具参数与重要控制字段；不能等价表达的控制返回带原始字段名称的错误，不再静默删除。
- 跨协议图片输入支持公共 base64 表达；不会自动下载外部图片。无法保留的助手图片、签名思考、服务端工具和供应商专属语义明确拒绝。
- 同协议请求不经过公共结构删减原生字段。别名替换只修改顶层模型字符串的字节范围，保留其他空白、Unicode、转义、嵌套模型字段及数字写法；包含 UTF-8 BOM 的正文补偿三字节偏移。需要改名时拒绝歧义的重复顶层 `model`。
- `low` / `medium` / `high` 等公共定性思考档位按目标协议字段传递，不猜测不同供应商的实际 token 消耗。固定预算与 effort 是不同控制；OpenAI 没有固定预算字段时明确拒绝，Anthropic 预算需至少 1024 且低于最终 `max_tokens`。显式 adaptive 没有档位时，不把它静默丢进 OpenAI 默认值。
- 当前公共输出结构不保留思考摘要及其绑定，因而请求摘要、Gemini 签名工具输出等明确拒绝跨协议转换；同协议原生请求不受该公共结构限制。模型是否支持档位或预算仍由供应商决定。

### 响应与流

- 校验原生完成证据、JSON/SSE 结构和事件生命周期，不把缺失结束标记、畸形事件或上游错误补成成功。
- Responses 输出补齐事件序号、稳定 ID、输出和内容索引关联，按输出索引而非完成顺序组织结果。
- 函数参数只有合法且已完成时才能作为完整工具调用输出；不将损坏或截断参数替换为可执行的空对象。Responses 明确未完成的工具项不能运行；整体 incomplete 中只有明确 completed 的工具项可以保留。
- 各协议收到有效生成终态后结束转换，不等待 HTTP EOF；后续连接心跳不会阻止下游完成。带 Gemini thoughtSignature 的可见不支持输出不会被当作隐藏思考而丢弃。
- 流式解析和聚合设有缓冲边界；传输继续尊重下游背压。关闭内容块后释放编码器冗余参数字符串，但保留生命周期校验。
- gzip/deflate/br 压缩流的上游重置、意外中断和超时传播给解压与转换消费者，防止无限等待。

### 路由、凭证与统计

- 只有 POST 生成端点进入跨协议转换。GET、DELETE、Gemini `countTokens` / `embedContent` 等仍按原生请求转发；原生模型查询路径、Messages `count_tokens` 的模型字段及 Gemini 模型动作路径会按配置解析别名，仅修改必要的模型位置，不将辅助操作转换为生成请求。
- 已配置别名只在其所属候选平台中路由，不向无关默认平台或空模型目录透传伪装名称。支持 Claude Code 去除 `[1m]` 后的请求名，以及其他客户端保留该后缀的请求；精确声明优先，歧义映射不猜测。
- 每个真实模型可配置最大上下文，与公开别名共享。目录元数据与生成路由使用同一候选算法：所有可能路由都有已知容量时才给出最小值；存在未知容量则省略。Claude Code 的本地窗口规则与配置方式另见 [上下文接入说明](CLAUDE-CODE-CONTEXT.md)。
- Gemini query Key 按解码后的参数名识别并剥离，覆盖百分号编码与大小写，保留其他 query 段的原始编码和重复参数。
- 修正转换后的输入/输出统计：输入包含相应缓存输入，输出包含生成 token；配额合计不重复计入输出。
- Gemini `thoughtsTokenCount` 计入输出，作为推理子集而非额外重复收费项；编码回 Gemini 时从候选 token 中拆出推理部分。
- HTTP 成功但正文明确失败的原生响应保持原始响应字节，同时日志与 Key 故障状态记为失败。已有 HTTP 400/429 等保留原来的分类；HTTP 400 参数错误不会被改记为 502 而误禁用 Key。
- 转换失败仍保留已观察到的部分用量，不再因提前标记 Key 已记录而跳过故障统计。用量观察支持 LF、CRLF、CR 单独换行及跨 chunk 换行。
- 重试使用独立的尝试用量：已观察的 token 只计入实际产生用量的 Key，连接失败的新 Key 不继承前一次用量；请求日志保留各次尝试用量合计。
- 转换路径拒绝 302、499 等非生成 HTTP 状态前关闭并释放上游响应，避免心跳连接残留。
- `idempotency-key` 不能证明任意上游和凭证共享幂等域，故超时、连接重置、5xx 或畸形响应不能授权重放可能已完成的 POST。保留 401/403/429 明确拒绝、安全方法及已知连接建立前失败的切换路径。
- 原生 gzip/deflate/Brotli SSE 使用增量、受背压约束的用量观察，不捕获整段解压文本；响应结束前排空观察器，错误与中断保留已观察用量。配额错误检测独立限制为 128 KiB，支持受限解压，不改变原生响应字节。
- 有效冷却状态通过凭证、诊断与错误次数验证；并发完成的成功或 HTTP 400 不清除未来期限，后续短退避不缩短旧期限。手动禁用、重新启用、凭证替换及配置重置仍有优先权。

## 兼容能力与限制

公共路径覆盖文本生成、系统指令、公共采样/输出限制、支持目标的停止控制、base64 用户图片、客户端函数工具及工具历史，以及 JSON/SSE 输出。具体模型是否支持图片、工具或某个采样参数，仍由上游决定；格式转换不会赋予模型不存在的能力。

以下能力不能笼统声称可跨协议保留：服务端会话与引用、供应商内置工具、签名或加密推理、音视频输出、供应商专属控制、多候选结果等。转换器在关键语义无法表达时拒绝，而不是制造替代值。原生同协议路径仍可使用上游自身支持的字段与接口。

跨协议请求优先向上游索取 SSE；下游要求 JSON 时再聚合。仅返回 JSON 的上游仍可转换，并可向流式下游输出合成事件，但这不等同于真实逐 token 生成。

## 验证记录

### 基线

- 原有后端回归：65 / 65 通过。
- 原有 TypeScript 检查与生产构建：通过。
- 原有真实 Electron 桌面检查：22 / 22 通过。
- 浏览器驱动实际后端与四个本地上游：16 组合分别验证 JSON/SSE，32 / 32 通过。

独立严格矩阵首次执行为 176 / 388 通过、212 失败。这些是回归用例失败数，不是 212 个独立缺陷；原有简单成功用例未覆盖的工具、生命周期、语义与统计边界由此暴露。

### 2026-11-13 本轮验证

- 完整后端回归：986 / 986 通过，0 失败、0 跳过（`test-results/1.1.3-recovery-backend-final.log`）。包括新增的 48 项独立 HTTP 思考档位线格式检查。
- 界面状态回归：6 / 6 通过（`test-results/1.1.3-recovery-ui.log`）。Node / Web TypeScript 检查与生产构建通过（`test-results/1.1.3-recovery-build.log`）。
- 源码构建真实 Electron 界面验收：25 / 25 通过（`test-results/desktop-smoke-Vqnj7x/results.json`）。包含四种地址的真实系统剪贴板、复制反馈及稳定无障碍名称，毫秒超时、六页窄窗口布局、托盘行为与实际代理启停。
- 源码构建真实 Electron 协议验收：50 个高层检查、59 次本地生成请求通过（`test-results/protocol-desktop-8ll01a/results.json`）。包括 16 种 JSON、16 种 SSE 组合，Responses 命名空间中的实际 Chat 请求诊断，以及切换上游后保持同一 Responses 下游地址。renderer / mock / cleanup 错误均为空，临时 profile 已移除。
- 源码构建启动生命周期：5 / 5 通过（`test-results/startup-lifecycle-2KswV6/results.json`）。空闲时未加载 Fastify/CORS；首次代理启动、并发启停、加密配置自动启动、退出释放监听均验证通过。
- 两次首次验收失败均保留原始证据：完整后端暴露压缩 SSE 用量收尾时序，修复后重跑全套通过；桌面脚本在主进程剪贴板检查之后等待 1.8 秒复制提示，可能错过提示，改为点击同时监听反馈后通过，保留剪贴板内容与无障碍断言。
- Windows 候选使用 `release/1.1.3-verified-20261113/`，保留旧的 `release/1.1.3/`。`win-unpacked`、安装包提取程序和便携文件的 21 个构建 / 资源文件均与最终构建逐字节一致，三份 `app.asar` 哈希一致，内嵌 package 与 PE 产品版本正确。证据为 `test-results/v1.1.3-package-inspection-recovery-{win-unpacked,installer,portable}.json`。
- 三种 Windows 启动路径均通过每轮 50 项高层检查、59 次生成请求（含 16 种 JSON 与 16 种 SSE 组合）。结果为 `test-results/protocol-desktop-QqkqQG/results.json`、`test-results/protocol-desktop-W46PSR/results.json`、`test-results/protocol-desktop-ah7DhC/results.json`；renderer / mock / cleanup 错误均为空，临时 profile 已移除。便携验收确认实际启动器为本轮候选，安装版仅提取并启动应用，未执行安装器。
- `win-unpacked` 的界面检查 25 / 25 通过（`test-results/desktop-smoke-69I0Qm/results.json`）。三种 Windows 启动路径的生命周期各 5 / 5 通过，证据为 `test-results/startup-lifecycle-OJoE3M/results.json`、`test-results/startup-lifecycle-aiFiWI/results.json`、`test-results/startup-lifecycle-3mH1XB/results.json`。
- 最终打包程序顺序启动 5 次：首个新 profile 工作台可见约 2265 ms；4 次合成 4 平台 / 20 Key / 2000 日志加密配置的工作台可见中位数约 979 ms，首次内容绘制约 872 ms，页面导航约 88 ms（`test-results/startup-recovery-final-FsT9t4/results.json`）。未清除 OS 缓存，包含调试器观察开销，不作为所有机器冷启动保证，也不宣称未经同条件对照的提升百分比。
- 交付文件、实际 SHA-256 与验收摘要见 `release/1.1.3-verified-20261113/RELEASE-NOTES.md`、`SHA256SUMS.txt`、`VERIFICATION.json`。安装版和便携版均未签名；未提交、推送、上传发布或修改用户原有安装。
- 本轮浏览器预览工具多次因安全分类服务超时而无法启动，未验证通过；真实 Electron 证据不替代浏览器预览工具结果。没有修改权限或绕过该工具失败。

### 上一轮 1.1.3 联合验证（历史）

- 1.1.3 完整后端回归：779 / 779 通过，0 失败（`test-results/v1.1.3-verified-backend.log`）。首次完整运行仅健康检查仍断言旧版本 1.1.2；更新为实际版本 1.1.3 后重跑全套通过。
- Node / Web TypeScript 检查与生产构建：通过（`test-results/v1.1.3-final-build.log`）。
- 真实 Electron 源码构建验收：58 次生成请求全部通过，40 个高层检查通过。包含 16 种组合的 JSON、16 种组合的 SSE、2 次切换上游后保持 Responses URL 的请求，以及 24 次伪装名 / 去后缀名 / 精确窗口别名请求；还验证容量 UI 保存与重载、配置片段生成、实际代理启停。结果见 `test-results/protocol-desktop-HyTpKl/results.json`；renderer、mock 与清理错误均为空，临时 profile 已移除。
- 浏览器预览验证配置生成、输出预留校验和窄屏无横向溢出；控制台与预览服务器未报告错误。预览仅使用模拟数据，真实代理证据来自 Electron 验收。
- Windows x64 1.1.3 安装版与便携版已生成，使用 `--publish never`，产物位于 `release/1.1.3/`，没有覆盖历史发布目录。内嵌 package 与三个 PE 可执行文件的产品版本均为 1.1.3；安装包提取程序的全部 22 个构建与资源文件和最终构建逐字节一致。
- 打包后的 `win-unpacked/Keyhide.exe`：58 次生成请求、40 项检查通过（`test-results/protocol-desktop-96vOfj/results.json`）。
- 从安装包提取的实际程序：58 次生成请求、40 项检查通过（`test-results/protocol-desktop-ryw3WC/results.json`）。仅提取并启动应用，没有执行安装器或覆盖用户安装。
- 实际便携版启动器：58 次生成请求、40 项检查通过（`test-results/protocol-desktop-CkLOZ7/results.json`）。结果确认 `PORTABLE_EXECUTABLE_FILE` 指向本次 1.1.3 便携文件，版本正确、主程序与最终构建一致，数据目录为本轮临时 profile。首次直接使用 Playwright Electron 启动器因无法捕获 NSIS 转发的调试输出而超时；改用 loopback 调试端口连接实际便携应用后通过，没有修改生产程序。
- 上述三轮打包应用验收的 renderer / mock / cleanup 错误均为空，profile 均已移除。测试未停止或修改仍在运行的用户 1.1.2 实例。
- 本地构建未配置代码签名证书，安装版和便携版均未签名。文件大小与 SHA-256 见 `release/1.1.3/RELEASE-NOTES.md`；Windows 可能提示未知发布者。

可复现命令：

```bash
npm run test:backend
```

```bash
npm run typecheck
```

```bash
npm run build
```

```bash
npm run test:protocols:desktop
```

后端测试命令包含原后端用例、独立协议矩阵与传输回归，串行执行。桌面验收启动真实 Electron、通过平台编辑器配置四个模拟上游、通过 UI 启停代理，再发送 16 组合的 JSON/SSE 请求；还验证同一个模型改成 Messages 上游后，Responses 下游 URL 不变。

所有 API 测试仅使用本机 loopback 模拟服务器、合成凭证和隔离临时数据；没有调用真实供应商，也没有产生付费 API 请求。测试证明本地实现和约定的线格式，不证明所有供应商部署、SDK 版本或真实模型行为均兼容。

## 依赖检查

- `npm audit --omit=dev`：运行时依赖无已知漏洞报告。
- 完整 `npm audit`：构建依赖链的 minimatch globparts 放大问题产生 6 条中等报告，包含受影响依赖链，不是 6 个独立漏洞。参考 [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)。
- 未执行 `npm audit fix --force`；当时建议涉及跨主版本降级 electron-builder，与本次协议修复无关。此处只记录检查结果，不宣称已消除构建依赖风险。

## 交付边界

源码、回归测试、界面说明与文档留在工作目录。未提交、未推送、未发布；未修改用户实际平台或密钥配置。临时桌面 profile 在测试结束后清理，截图与结果使用独立 `test-results/protocol-desktop-*` 目录。
