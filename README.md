# dsh-plugin-dsml-recover

[![CI](https://github.com/R3cordarse/dsh-plugin-dsml-recover/actions/workflows/ci.yml/badge.svg)](https://github.com/R3cordarse/dsh-plugin-dsml-recover/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-plugin-dsml-recover)](https://www.npmjs.com/package/dsh-plugin-dsml-recover)

Recovers DeepSeek DSML tool calls that leak into assistant text. A DeepSeek
Harness (DSH) Host plugin migrated from
[`opencode-plugin-dsml-recover`](https://github.com/frank321/opencode-plugin-dsml-recover)
v1.2.0.

## 功能

与原 OpenCode 插件逐层对应，所有原有配置项均保留：

1. **解析泄漏的 DSML 工具调用**：同一套容错语法（完整块、孤立 invoke、错位
   parameter、裸 JSON、wrapped tool、裸值孤儿参数、marker 噪声、跨 chunk 标签）。
2. **清理历史**：请求重放时在内存里移除历史助手文本中的旧泄漏，留下简短说明
   note；不修改会话日志，也不会把历史泄漏重新变成调用（避免重复执行）。
3. **修复实时响应**：通过 DSH `llm/stream` waterfall 将实时文本里的泄漏转换为
   真正的 `tool-call` block，并把 `stop` 结束原因改为 `tool-calls`。
4. **重试卡住的回合**：通过 `agent/turn-stopping` 检测未恢复/被清理/循环的回合，
   发送一次纠正提示（system 或 user 通道）并唤醒会话；同一消息只唤醒一次。
5. **打破复读循环**（`loopGuard`，默认关闭）：折叠退化重复文本并发送
   action-demand 唤醒。

DSH 实现映射见 [`docs/MIGRATION.md`](./docs/MIGRATION.md)，语法目录见
[`docs/PATTERNS.md`](./docs/PATTERNS.md)。

## 安装

在 DSH GUI 的 **Plugins** 页面使用 **Add plugin** 安装包名
`dsh-plugin-dsml-recover`（或让 `plugin_manager` 以该包名为 `target` 调用
`install_bundle`）。安装后插件行 id 为 `dsml-recover`，默认配置即可工作；建议在
新会话中验证，并在 **Plugins** 中确认该行已启用。

## 配置

默认配置（`providers` 默认 `["*"]`，即匹配所有 provider）：

```yaml
- id: dsml-recover
  name: dsh-plugin-dsml-recover
  config: {}
```

在 profile 的 `cordis.patch.yml` 中覆盖该行即可（覆盖会替换整个 `config`，请写全
需要的字段）。例如只对 `yeta` provider 生效，并开启循环守卫和调试日志：

```yaml
- id: dsml-recover
  name: dsh-plugin-dsml-recover
  config:
    providers: ["yeta"]       # 空数组 = 禁用插件；["*"] = 所有 provider
    parse:
      wrappedTool: true
      bareValueKeys: { shell: command, websearch: query }
    history:
      sanitize: true
    responseFix:
      enabled: true
      bufferLimit: 65536
    retry:
      enabled: true
      nudge: true
      channel: system        # system | user
    loopGuard: false
    debug: false
    capture: false
```

### 选项

| 选项 | 默认 | 含义 |
|---|---|---|
| `providers` | `["*"]` | 生效的 provider ID 列表，`"*"` 匹配全部；空数组禁用插件 |
| `parse.orphanInvoke` | `true` | 无外层块的孤立 invoke |
| `parse.looseParameters` | `true` | 容忍错位 closer 的重新扫描 |
| `parse.rawJsonBody` | `true` | 裸 JSON invoke body |
| `parse.wrappedTool` | `true` | 外层 parameter 包含完整内部参数的 wrapped tool |
| `parse.bareValueTool` | `true` | 裸值孤儿 parameter；参数键从本请求的实时工具 schema 推导 |
| `parse.bareValueKeys` | `{shell:"command", websearch:"query"}` | 静态兜底键映射，实时 schema 优先 |
| `history.sanitize` | `true` | 清理重放的助手历史泄漏 |
| `responseFix.enabled` | `true` | 实时响应修复总开关 |
| `responseFix.bufferLimit` | `65536` | 流式缓冲上限（字符） |
| `retry.enabled` | `true` | 卡住回合唤醒总开关，每消息最多一次 |
| `retry.nudge` | `true` | 历史末尾存在未恢复 DSML 时注入 system 纠正 |
| `retry.channel` | `"system"` | `"system"` = 最小唤醒 ping + 瞬时 system 纠正；`"user"` = 完整纠正作为合成用户消息 |
| `loopGuard` | `false` | 退化复读检测/折叠/唤醒 |
| `debug` | `false` | 在 DSH logger 与 `/tmp/opencode/dsml-plugin.log` 输出每回合摘要 |
| `capture` | `false` | NDJSON 捕获每个流决策到 `/tmp/opencode/dsml-capture.log` |

## 日志与诊断

`debug: true` 时每个请求/响应 attempt 都会记录一行，例如：

```text
[dsml] request ses_abc/msg_xyz tools=12 sanitized=2msgs/3parts nudge=no
[dsml] response ses_abc/msg_xyz#1 recovered=1
[dsml] response ses_abc/msg_xyz#2 passthrough
```

`passthrough`、`held-candidate-no-call`、`redacted-no-call`、`recovered=N` 与原插件
含义一致；`capture` 会写入可能包含会话文本的本地文件，用完请删除。

## 开发与测试

```bash
pnpm test
```

测试覆盖解析语法、流式 chunk 状态机、历史清理、nudge/唤醒决策、loopGuard 与 9 个
真实泄漏形态 golden fixture（共 63 项，全部通过）。

## 发布

### 手动发布

```bash
pnpm login --registry=https://registry.npmjs.org
pnpm test
pnpm publish --access public --no-git-checks --registry=https://registry.npmjs.org
```

账号开启 2FA（`auth-and-writes`）时，交互终端会提示 OTP 或打开浏览器验证；也可以
先在 npmjs 创建一个 **Automation** 或带 **Bypass 2FA** 的 Granular publish token，
写入本地认证配置后免验证码发布。

### GitHub Actions 自动发布

使用 npm Trusted Publishing（OIDC，无需 `NPM_TOKEN` secret）：

1. 在 npmjs 打开 `dsh-plugin-dsml-recover` 的 **Settings → Trusted Publisher**，
   选择 GitHub Actions，填写：
   - Owner：`R3cordarse`
   - Repository：`dsh-plugin-dsml-recover`
   - Workflow filename：`publish.yml`
   - Environment：留空
2. 推送 `main`（或在 Actions 页面手动运行 **Publish to npm** workflow）。

workflow 会检查当前 `package.json` 版本是否已发布；未发布时执行
`npm publish --provenance --access public --registry=https://registry.npmjs.org/`。
发布前会通过 `prepublishOnly` 自动运行测试。

## 与 OpenCode 版本的差异

- DSH 的 provider 路由由用户配置，因此 `providers` 默认改为 `["*"]`（原 OpenCode
  默认是 `["opencode-go","opencode"]`）；仍支持空数组禁用和显式列表。
- 原插件的 AI-SDK middleware 与 SSE 改写两条传输路径，在 DSH 中合并为统一的
  `llm/stream` `StreamChunk` 路径。
- “每消息只唤醒一次”状态保存在插件内存中（插件重载后重置）；原 OpenCode 版本使用
  `ctx.storage`。会话日志本身不被修改。
- 唤醒触发改为 `agent/turn-stopping` + `agent.followup`；带有真实/已恢复
  `tool-call` 的回合不视为卡住。
- 带显式 `purpose` 的辅助模型调用（session-title、compaction 等）直接透传，不参与
  历史清理/唤醒统计；主对话请求的 `purpose` 为空。
- 原 `stalledStepSession()` 辅助函数保留导出以保持兼容。

## 许可与来源

MIT。原项目由 bendtherules 设计（`opencode-plugin-dsml-fix`），frank321 fork 增加
eager-flush 修复、schema-aware 裸值救援、捕获诊断与 loopGuard。本目录仅做 DSH 迁移；
详见 [`LICENSE`](./LICENSE)。
