# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) and other AI coding agents when working with code in this repository.

## Project Overview

This is a **reverse-engineered / decompiled** version of Anthropic's official Claude Code CLI tool. The goal is to restore core functionality while trimming secondary capabilities. Many modules are stubbed or feature-flagged off. TypeScript strict mode is enforced — **`bun run precheck` 必须零错误通过**（typecheck + lint/format 自动修 + docs 体检 + test + `biome ci` 复核）。

## Git Commit Message Convention

使用 **Conventional Commits** 规范：

```
<type>: <描述>
```

常见 type：`feat`、`fix`、`docs`、`chore`、`refactor`

示例：
- `feat: 添加模型 1M 上下文切换`
- `fix: 修复初次登陆的校验问题`
- `chore: remove prefetchOfficialMcpUrls call on startup`

## Commands

```bash
# Install dependencies
bun install

# Dev mode (runs cli.tsx with MACRO defines injected via -d flags)
bun run dev

# Dev mode with debugger (set BUN_INSPECT=9229 to pick port)
bun run dev:inspect

# Pipe mode
echo "say hello" | bun run src/entrypoints/cli.tsx -p

# Build (Bun.build with code splitting, outputs dist/cli.js + chunk files)
bun run build

# Test
bun test                                    # run all tests
bun test src/utils/__tests__/hash.test.ts   # run single file
bun test --coverage                         # with coverage report

# Lint & Format (Biome) — 日常开发用 precheck 代替单独调用
bun run lint              # lint check (全项目)
bun run lint:fix          # auto-fix lint issues
bun run format            # format all (全项目)
bun run check             # lint + format check (全项目)
bun run check:fix         # lint + format auto-fix
bun run check:ci          # 非改写复核，等同 CI 的 `biome ci .`（precheck 末尾会跑）

# Check unused exports
bun run check:unused

# 产物完整性与架构护栏
bun run check:bundle      # 产物完整性体检（断链、必需产物 functionHooksWorker/ripgrep/workflow、Worker 相对引用、未打包三方依赖、未受保护 import.meta.dir）
bun run check:arch        # 架构适应度护栏（6 项红线：0 packages->src、32 子域 0 SCC + 全局 SCC 棘轮 ≤2、0/0 层间倒挂 + 静态边棘轮、5k 行上限含 packages/ Rust `.rs`、0 stub 残留、0 生产嵌套 as any + AnyKeyword 注解棘轮）
bun run check:mocks       # 部分 mock.module() 污染体检（含收紧 spread 检查与未还原 mock 棘轮，必须 0 新增告警）
bun run typecheck:scripts # 构建与脚本全量类型检查（覆盖 build.ts 与 scripts/**/*.ts）

# Full check (typecheck + lint fix + test + docs) — 任务完成后必须运行
bun run precheck

# 文档站体检（导航完整性 / 代码路径引用 / 行号越界 / 孤儿页 / Feature Flag 同步）
bun run docs:check
bun scripts/docs-check.ts --update-flags   # 自动刷新 docs/internals/feature-flags.mdx 的 Flag 清单表

# Remote Control Server
bun run rcs

# Docs dev server (Mintlify)
bun run docs:dev
```

**注意：`scripts/health-check.ts` / `scripts/production-test.ts` 不存在。**
对应的 `bun run health` / `test:production*` 条目已从 `package.json` 删掉，不要再加回来。

## Architecture

### Runtime & Build

- **Runtime**: Bun (not Node.js). All imports, builds, and execution use Bun APIs.
- **Build**: 单轨 Bun 原生构建（对齐官方，已移除历史 Vite 备选流水线）。`build.ts` 执行 `Bun.build({ target: 'node', splitting: true })`，入口 `src/entrypoints/cli.tsx` 与 `src/utils/plugins/functionHooksWorker.ts`，输出 `dist/cli.js`、`dist/functionHooksWorker.js` + chunk files。Build 默认启用 46 个 feature（见下方 Feature Flag 段）。构建后自动兼容处理 `import.meta.require` 与 `globalThis.Bun` 解构（产物 bun/node 都可运行；生产代码禁止未受保护的 Bun 专用 `import.meta.dir`，路径解析统一使用 `dirname(fileURLToPath(import.meta.url))` 或 `distRoot`，由 `bun run check:bundle` 与 CI Node.js 冒烟门禁强制校验）。构建时会将 `vendor/audio-capture/`、`vendor/ripgrep/`（及可选 `src/utils/vendor/ripgrep/`）、`vendor/clipboard-image/`、`vendor/claude-code-mods/` 与 `src/workflow/bundled/*.js` 复制到 `dist/` 下，存在可选 Windows `win-sandbox`（`srt-win.exe`）时亦复制到 `dist/vendor/win-sandbox/`。原生平台二进制由 `scripts/publish.ts`（`bun build --compile`）生成。
- **Vendor 路径解析**: 构建后 chunk 文件位于 `dist/` 下，vendor 二进制在 `dist/vendor/`。`src/utils/distRoot.ts` 提供共享的 `distRoot` 函数，通过 `import.meta.url` 路径中 `lastIndexOf('dist')` 或 `lastIndexOf('src')` 定位根目录。`ripgrep.ts`、`computerUse/setup.ts`、`claudeInChrome/setup.ts`、`updateCCB.ts` 均使用 `distRoot` 而非内联 `import.meta.url` 路径推算。`packages/audio-capture-napi/src/index.ts` 有独立的 `lastIndexOf('dist')` 逻辑，功能等价。
- **为什么必须保持 `splitting: true`**: Bun/JSC 会全量解析单个大 JS 文件的 bytecode 和 JIT，单文件 17MB 产物导致 RSS 暴涨至 ~1GB（Node/V8 懒解析仅需 ~220MB）。代码分割为小 chunk 后 Bun 按需加载，`--version` RSS 从 966MB 降至 35MB，完整加载从 1GB+ 降至 ~500MB。
- **Dev mode**: `scripts/dev.ts` 通过 Bun `-d` flag 注入 `MACRO.*` defines，运行 `src/entrypoints/cli.tsx`。默认启用全部 feature。
- **Module system**: ESM (`"type": "module"`), TSX with `react-jsx` transform.
- **Monorepo**: Bun workspaces — `packages/*`、`packages/@ant/*`、`packages/@anthropic-ai/*`、`packages/@go-hare/*`，共 **25 个** workspace packages，其中 8 个是 `@go-hare/claude-code-<platform>` 发布产物包（由 `scripts/publish.ts` 生成，不含源码），实际有源码的是 **17 个**（含 `packages/win-sandbox-native`；原 `packages/builtin-tools` 已回迁 `src/tools/`，原历史残留 `packages/agent-tools` 与 `packages/mcp-client` 已回收至 `src/`）。
- **Lint/Format**: Biome (`biome.json`)。覆盖 `src/`、`scripts/`、`packages/` 全项目（含 `packages/@ant/`）。`bun run lint` / `bun run lint:fix` / `bun run format` / `bun run check` / `bun run check:fix`。43 条规则因 decompiled 代码被关闭，仅保留 `recommended` 基线。
- **Pre-commit**: husky + lint-staged。提交时自动对暂存文件执行 `biome check --fix`（TS/JS）和 `biome format --write`（JSON）。
- **Defines**: 集中管理在 `scripts/defines.ts`，`MACRO.VERSION` **从 `package.json` 读取**以避免版本漂移。改版本号只改 `package.json`。
- **CI**: [`.github/workflows/ci.yml`](.github/workflows/ci.yml) 在 `push` / `pull_request` 到 `main` 时使用锁定版本 `bun 1.3.11` 并行执行静态门禁 job（`typecheck` + `typecheck:scripts` + `tests/tsconfig.json` + 14 个独立 workspace package `tsconfig.json`、`bun run check:ci`、`bun run docs:check --quiet`、`bun run check:arch`、`bun run check:mocks`、`bun run build && bun run check:bundle` + Node.js 双运行时冒烟 `node dist/cli.js --version && node dist/cli.js --help`）、Rust 单元测试与 `srt-win` 构建 job（`cargo test` + `cargo build --release --features test-harness`），以及 4 路 `strategy.matrix` 全库分片隔离测试门禁（`bun run test:ci --shard=1..4/4 --randomize`，动态扫描 100% 覆盖全部 **3,125** 个测试文件 / **116** 个子系统隔离批次，杜绝 Bun 进程全局 `mock.module` 跨目录污染）；本地提交前仍应执行 `bun run precheck`。

### Entry & Bootstrap

1. **`src/entrypoints/cli.tsx`** — True entrypoint。`main()` 函数按优先级处理多条快速路径：
   - `--version` / `-v` — 零模块加载
   - `--dump-system-prompt` — feature-gated (DUMP_SYSTEM_PROMPT)
   - `--claude-in-chrome-mcp` / `--chrome-native-host`
   - `--computer-use-mcp` — 独立 MCP server 模式
   - `--daemon-worker=<kind>` — feature-gated (DAEMON)
   - `remote-control` / `rc` / `remote` / `sync` / `bridge` — feature-gated (BRIDGE_MODE)
   - `daemon` [subcommand] — feature-gated (DAEMON)
   - `ps` / `logs` / `attach` / `kill` / `--bg` — feature-gated (BG_SESSIONS)
   - `self-hosted-runner` — BYOC runner
   - `--tmux` + `--worktree` 组合
   - 默认路径：加载 `main.tsx` 启动完整 CLI
2. **`src/main.tsx`** (~380 行，薄入口) — Commander.js CLI 编排入口。子命令注册已按领域拆至 `src/cli/commands/`（`mcpCommands`、`authCommands`、`pluginCommands`、`agentAutonomyCommands`、`maintenanceCommands`、`index`，在 `-p`/fast path 后惰性加载）；root options、preAction 与默认 `.action()` 阶段拆至 `src/cli/main/`（`rootOptions`、`preAction`、`mcpStartup`、`permissionsAndTools`、`headlessLaunch`、`interactiveSetup`、`remoteAndSshLaunch`、`resumeLaunch`、`defaultAction`）。
3. **`src/entrypoints/init.ts`** — One-time initialization (telemetry, config, trust dialog)。

### Core Loop

- **`src/query.ts`** (~2,100 行 + `src/query/`) — The main API query function. Sends messages to Claude API, handles streaming responses, processes tool calls, and manages the conversation turn loop.
- **`src/engine/hostEngine.ts`** + **`src/engine/queryEngineHostAdapter.ts`** — 统一对话控制面（closed-gate、串行 turn 队列、`interrupt` / `command_lifecycle` 与 sticky 控制 intent：`setModel`、`setPermissionMode`、`setMaxThinkingTokens`、`applyFlagSettings`、`seedReadState`）。交互 REPL（`src/screens/repl/replHostEngine.ts`）与 SDK / headless `print`（`src/QueryEngine.ts` → `createQueryEngineHostControlPlane`）均复用此控制面。
- **`src/QueryEngine.ts`** — 面向 SDK / ACP / headless `print` 的会话编排器，内部由 `HostEngine` 驱动 turn 生命周期与控制 intent，负责消息规范化、压缩、文件快照与归因记账。
- **`src/screens/REPL.tsx`** (~2,390 行 + `src/screens/repl/`) — The interactive REPL screen (React/Ink component). Handles user input, message display, tool permission prompts, and keyboard shortcuts.

### 易混同名索引（避坑）

仓库中存在若干「同名不同物」目录/文件，排查问题前先核对：

| 名称 | A 处（真实职责） | B 处（真实职责） |
|------|------------------|------------------|
| `context` | `src/context.ts` — API prompt 上下文（git status、date、CLAUDE.md、memory） | `src/context/` — React UI Context providers（stats、notifications 等） |
| `Task` / `tasks` | `src/Task.ts` + `src/tasks/` — 后台长跑任务系统（shell / agent / remote / monitor） | `src/utils/tasks.ts` — 团队 todo / TaskCreate 列表 |
| `history` | `src/history.ts` — 输入框 prompt 历史（↑ 键翻页） | `src/utils/sessionStorage/` — 会话 JSONL transcript 持久化 |
| `ink` | `packages/@ant/ink/` — Forked Ink 终端渲染框架（含 `ThemeProvider`） | `src/ink.ts` 与 `src/ink/` 均不存在（旧文档遗留写法） |
| `tools` | `src/tools/` — 所有内置工具实现（对齐官方目录，原 `packages/builtin-tools/` 已回迁删除） | `src/tools.ts` 仅为注册表装配 |
| 已拆大型入口 | `src/main.tsx`、`src/cli/cloudSession.ts`、`src/screens/AgentView.tsx`、`src/utils/attachments.ts`、`src/utils/permissions/permissions.ts` 均已是薄入口 + 导出桶 | 实际实现分别在 `src/cli/{commands,main}/`、`src/cli/cloudSession/`、`src/screens/agentView/`、`src/utils/attachments/`、`src/utils/permissions/` |

### API Layer

- **`src/services/api/claude.ts`** — Core API client. Builds request params (system prompt, messages, tools, betas), calls the Anthropic SDK streaming endpoint, and processes `BetaRawMessageStreamEvent` events.
- **10 providers**（`APIProvider` 联合类型，见 `src/utils/model/providers.ts`）: `firstParty`（Anthropic 直连，默认）、`bedrock`、`vertex`、`foundry`、`anthropicAws`、`mantle`、`gateway`、`openai`、`gemini`、`grok`。其中 `firstParty` / `anthropicAws` / `gateway` 共享 Anthropic 风格 API，用 `isAnthropicStyleApiProvider()` 判定，**不要逐个比字符串**。
- Provider 优先级（`getAPIProvider()`，对齐上游 `xn()`，改动前先读代码注释）：
  1. `modelType` 显式为 `openai`/`gemini`/`grok` → 直接钉住，压过一切
  2. `getGatewayAuth()` 有值 → `gateway`
  3. 环境变量依次：`bedrock` → `foundry` → `anthropicAws` → `mantle` → `vertex`
  4. `modelType === 'anthropic'` → **提前返回 `firstParty`**
  5. 环境变量：`openai` → `gemini` → `grok`
  6. 兜底 → `firstParty`
- ⚠️ 第 4 步的提前返回是**刻意**的：OAuth 登录会把 `modelType` 设成 `anthropic`，但常在 `settings.env` 里留下上次 `/login` 写的 `CLAUDE_CODE_USE_OPENAI` 残留。不截断的话用户明明登录了 Anthropic 却会被路由到 OpenAI。**别把它「优化」掉。**

### Tool System

- **`src/Tool.ts`** — Tool interface definition (`Tool` type) and utilities (`findToolByName`, `toolMatchesName`).
- **`src/tools.ts`** — Tool registry. Assembles the tool list from `src/tools/`. Some tools are conditionally loaded via `feature()` flags or `process.env.USER_TYPE`.
- **`src/constants/tools.ts`** — `CORE_TOOLS` 常量（核心工具名集合，供文档/分析等引用）。**defer 策略不再用 CORE_TOOLS 白名单**。
- **`src/tools/SearchExtraToolsTool/prompt.ts`** — densable `TX` `isDeferredTool`（opt-in）：`alwaysLoad` → `eGu`/`non_deferrable_builtins` → MCP always defer → ToolSearch never → Agent+fork / Brief / SendUserFile / PushNotification+remote_trigger / ScheduleWakeup+kairos / EnterWorktree+bg → else `shouldDefer===true`。Foundry 能力门 `$Fe` 在 `src/utils/foundryCapabilities.ts`。
- **`src/tools/`** — 72 个子目录（含 `shared/`、`testing/`、`__tests__/` 等非工具目录，另有 `utils.ts`；已对齐官方从原 `packages/builtin-tools/` 回迁）。主要分类：
  - **文件操作**: FileEditTool, FileReadTool, FileWriteTool, GlobTool, GrepTool
  - **Shell/执行**: BashTool, PowerShellTool, REPLTool
  - **Agent 系统**: AgentTool, TaskCreateTool, TaskUpdateTool, TaskListTool, TaskGetTool
  - **规划**: EnterPlanModeTool, ExitPlanModeV2Tool
  - **Web/MCP**: WebFetchTool, WebSearchTool, MCPTool, McpAuthTool
  - **调度**: CronCreateTool, CronDeleteTool, CronListTool
  - **工具发现**: ToolSearch（`SearchExtraToolsTool`，wire 名 `ToolSearch`）、ExecuteExtraTool（compat core）、SyntheticOutput
  - **其他**: LSPTool, SkillTool, EnterWorktreeTool, ExitWorktreeTool 等（`ConfigTool`、`TeamCreateTool`、`TeamDeleteTool`、`TaskOutputTool` 已按 2.1.328 移除）
- **`src/tools/shared/`** — Tool 共享工具函数。
- **`src/services/searchExtraTools/`** — TF-IDF 工具索引模块（`toolIndex.ts`），为延迟工具提供语义搜索能力。复用 `localSearch.ts` 的 TF-IDF 算法函数（`computeWeightedTf`、`computeIdf`、`cosineSimilarity` 已导出）。修改这些函数时需同步检查工具索引测试。`prefetch.ts` 的 `extractQueryFromMessages` 复用了 `skillSearch/prefetch.ts` 的同名导出函数，修改 skill prefetch 的该函数时需同步检查工具预取行为。工具预取使用独立的 `discoveredToolsThisSession` Set，与 skill prefetch 的去重集合互不影响。

### UI Layer (Ink)

- **`packages/@ant/ink/`** — Custom Ink framework（forked/internal），包含 components、core、hooks、keybindings、theme（含 `ThemeProvider`）、utils。注意：`src/ink.ts` 与 `src/ink/` 均不存在。
- **`src/components/`** — 186 个组件目录/文件（不含 `__tests__/` 为 185 个），渲染于终端 Ink 环境中。关键组件：
  - `App.tsx` — Root provider (AppState, Stats, FpsMetrics)
  - `Messages.tsx` / `MessageRow.tsx` — Conversation message rendering
  - `PromptInput/` — User input handling
  - `permissions/` — Tool permission approval UI
  - `design-system/` — 复用 UI 组件（Dialog, FuzzyPicker, ProgressBar 等；`ThemeProvider` 在 `packages/@ant/ink/src/theme/ThemeProvider.tsx`）
- Components use React Compiler runtime (`react/compiler-runtime`) — decompiled output has `_c()` memoization calls throughout.

### State Management

- **`src/state/AppState.tsx`** — Central app state type and context provider. Contains messages, tools, permissions, MCP connections, etc.
- **`src/state/AppStateStore.ts`** — Default state and store factory.
- **`src/state/store.ts`** — Zustand-style store for AppState (`createStore`).
- **`src/state/selectors.ts`** — State selectors.
- **`src/bootstrap/state.ts`** — Module-level singletons for session-global state (session ID, CWD, project root, token counts, model overrides, client type, permission mode).

### Workspace Packages

| Package | 说明 |
|---------|------|
| `packages/@ant/ink/` | Forked Ink 框架（components、hooks、keybindings、theme） |
| `packages/@ant/computer-use-mcp/` | Computer Use MCP server（截图/键鼠/剪贴板/应用管理） |
| `packages/@ant/computer-use-input/` | 键鼠模拟（dispatcher + darwin/win32/linux backend） |
| `packages/@ant/computer-use-swift/` | 截图 + 应用管理（dispatcher + per-platform backend） |
| `packages/@ant/claude-for-chrome-mcp/` | Chrome 浏览器控制（通过 `--chrome` 启用） |
| `packages/@ant/model-provider/` | Model provider 抽象层 |
| `packages/acp-link/` | ACP 代理服务器（WebSocket → ACP agent 桥接） |
| `packages/remote-control-server/` | 自托管 Remote Control Server（Docker 部署，含 Web UI）— Web UI 已重构为 React + Vite + Radix UI，支持 ACP agent 接入 |
| `packages/cloud-artifacts/` | 独立 Cloudflare Worker + R2 服务：POST `/upload` HTML 上传返回 hash URL，GET `/<7d\|30d>/<id>.html` 由 Worker 代理读取；R2 lifecycle rule 自动 7/30 天过期 |
| `packages/audio-capture-napi/` | 原生音频捕获（已恢复） |
| `packages/color-diff-napi/` | 颜色差异计算（完整实现，11 tests） |
| `packages/image-processor-napi/` | 图像处理（已恢复） |
| `packages/modifiers-napi/` | 键盘修饰键检测（macOS FFI 实现） |
| `packages/url-handler-napi/` | URL scheme 处理（环境变量 + CLI 参数读取） |
| `packages/win-sandbox-native/` | Windows 原生沙箱执行器（Rust `srt-win.exe` + TS wrapper） |
| `packages/workflow-engine/` | Workflow 引擎 |
| `packages/weixin/` | 微信集成 |

**`packages/` 下当前没有「非 workspace 辅助目录」**——除 `@ant/` 和 `@go-hare/` 这两个纯命名空间目录外，每个子目录都有 `package.json`。旧文档提到的 `langfuse-dashboard`、`shared-web-ui`、`highlight-code`、`claude-pencil`、`vscode-ide-bridge`、`pokemon` 均已删除。

另有 `packages/@go-hare/claude-code-<platform>/` 共 8 个（darwin/linux/win32 × arch，含 linux musl 变体）：由 `scripts/publish.ts` 生成的**发布产物包**，只含编译后的原生二进制和对应平台的 vendor，**没有源码，不要往里手写代码**。

### Bridge / Remote Control

- **`src/bridge/`** — Remote Control / Bridge 模式。feature-gated by `BRIDGE_MODE`。包含 bridge API、会话管理、JWT 认证、消息传输、权限回调等。Entry: `bridgeMain.ts`。
- **`packages/remote-control-server/`** — 自托管 RCS，支持 Docker 部署，含 Web UI 控制面板（React 19 + Vite + Radix UI）。支持 ACP agent 通过 acp-link 接入（ACP WebSocket handler、relay handler、SSE event stream）。通过 `bun run rcs` 启动。
- CLI 快速路径: `claude remote-control` / `claude rc` / `claude bridge`。
- 详见 `docs/features/remote-control-self-hosting.md`。

### HTML Artifact Hosting

- **`packages/cloud-artifacts/`** — 独立 Cloudflare Worker + R2 服务，类似 `remote-control-server/` 的"独立部署服务"定位，**不被主 CLI import**。Worker 处理 `POST /upload`（Bearer token 鉴权 + text/html 校验 + 10MB 上限 + ttl∈{7,30}）和 `GET /<7d|30d>/<id>.html`（从 R2 读 + Cache-Control: max-age=86400）。R2 用 prefix + lifecycle rule 实现 TTL（`7d/` 删 7 天、`30d/` 删 30 天），Worker 不参与过期处理。ID 默认 `nanoid(21)`（126 bit 熵），可指定 `?hash=` 自定义 ID（覆盖语义：先读并校验 body，拒空 `{error:empty_body}`；PUT 新 `${ttl}d/<id>.html` 成功后再删另一个 TTL prefix 旧 key，同 TTL 原地 PUT）。Worker 用 `wrangler types` 生成的全局 `Env` 类型（`worker-configuration.d.ts`，已 gitignore），不依赖 `@cloudflare/workers-types`。部署用 `npm create cloudflare@latest` 初始化 + `bun run setup`（创建 bucket + lifecycle + secret）+ `bun run deploy`。生产出口经 Deno Deploy 边缘代理（`https://cloud-artifacts.claude-code-best.win`），副作用是 HTTP status code 被抹平为 200（body 的 `{error}` 字段仍保留）。详见 `packages/cloud-artifacts/README.md`。

### ACP Protocol (Agent Client Protocol)

- **`src/services/acp/`** — ACP agent 实现，包含 `agent.ts`（AcpAgent 类）、`bridge.ts`（Claude Code ↔ ACP 桥接）、`permissions.ts`（权限处理）、`entry.ts`（入口）。
- **`packages/acp-link/`** — ACP 代理服务器，将 WebSocket 客户端桥接到 ACP agent。提供 `acp-link` CLI 命令，支持自定义端口/HTTPS/认证/会话管理、RCS 集成（REST 注册 + WS identify 两步流程）、权限模式透传（fallback: 客户端传值 > config > `ACP_PERMISSION_MODE` 环境变量）。
- ACP 权限管道改进：`createAcpCanUseTool` 统一权限流水线，`applySessionMode` 模式同步，`bypassPermissions` 可用性检测（非 root/sandbox 环境）。
- ACP Plan 可视化已支持 `session/update plan` 类型的消息展示（PlanView 组件，含进度条/状态图标/优先级标签）。

### Daemon Mode

- **`src/daemon/`** — Daemon 模式（长驻 supervisor）。feature-gated by `DAEMON`。包含 `main.ts`（entry）和 `workerRegistry.ts`（worker 管理）。

### Context & System Prompt

- **`src/context.ts`** — Builds system/user context for the API call (git status, date, CLAUDE.md contents, memory files).
- **`src/utils/claudemd.ts`** — Discovers and loads CLAUDE.md files from project hierarchy.

### Feature Flag System

Feature flags control which functionality is enabled at runtime. 代码中统一通过 `import { feature } from 'bun:bundle'` 导入，调用 `feature('FLAG_NAME')` 返回 `boolean`。

**启用方式**: 环境变量 `FEATURE_<FLAG_NAME>=1`。例如 `FEATURE_BUDDY=1 bun run dev`。

**Build 默认 features**：**46 个**，唯一来源是 `scripts/defines.ts` 的 `DEFAULT_BUILD_FEATURES`（`build.ts` 和 `scripts/dev.ts` 都从这里 import，不要在别处维护第二份清单）：

- 基础: `BUDDY`, `BASH_CLASSIFIER`, `TRANSCRIPT_CLASSIFIER`, `POWERSHELL_AUTO_MODE`, `BRIDGE_MODE`, `CCR_AUTO_CONNECT`, `AGENT_TRIGGERS_REMOTE`, `CHICAGO_MCP`, `VOICE_MODE`
- 统计/缓存/遥测: `PROMPT_CACHE_BREAK_DETECTION`, `TOKEN_BUDGET`, `ENHANCED_TELEMETRY_BETA`, `COWORKER_TYPE_TELEMETRY`
- P0 本地: `AGENT_TRIGGERS`, `AGENT_MEMORY_SNAPSHOT`, `HISTORY_PICKER`, `MCP_SKILLS`, `WEB_BROWSER_TOOL`, `NEW_INIT`, `ULTRATHINK`, `BUILTIN_EXPLORE_PLAN_AGENTS`, `LODESTONE`
- P1 API 依赖: `EXTRACT_MEMORIES`, `KAIROS_BRIEF`, `AWAY_SUMMARY`
- P2: `DAEMON`, `ACP`
- 工作流: `WORKFLOW_SCRIPTS`, `MONITOR_TOOL`, `KAIROS`
- 上下文恢复: `REACTIVE_COMPACT`（413/PTL withhold + tryReactiveCompact；对齐 densable SEA；**不含** collapse/snip/legacy `cache_edits`）
- KAIROS 外围: `KAIROS_CHANNELS`, `KAIROS_PUSH_NOTIFICATION`, `KAIROS_GITHUB_WEBHOOKS`
- 多 worker: `COORDINATOR_MODE`, `BG_SESSIONS`
- 本机/LAN 协作: `UDS_INBOX`（inbox/peers/pipes）、`LAN_PIPES`（TCP + UDP beacon；依赖 UDS）— densable 产品面默认 ON（1:1）
- 团队记忆: `TEAMMEM`（`memory/team` 同步；需 OAuth + GitHub remote 运行时门）
- 连接器: `CONNECTOR_TEXT`
- 实验性: `EXPERIMENTAL_SKILL_SEARCH`, `EXPERIMENTAL_SEARCH_EXTRA_TOOLS`
- 模式: `SSH_REMOTE`
- 其他: `AUTOFIX_PR`, `NATIVE_CLIPBOARD_IMAGE`, `AUTO_THEME`

**已注释禁用（6 个）**——每条上方都有注释写明原因，**不要随手加回来**：

`TREE_SITTER_BASH`、`HISTORY_SNIP`、`CONTEXT_COLLAPSE`（后两者 stub 风险会抑制 proactive autoCompact）、`FORK_SUBAGENT`（289 产品门是 `isForkSubagentProductEnabled()`：交互默认开、headless 默认关、coordinator 关；**不读**这个编译旗标）、`REVIEW_ARTIFACT`、`SKILL_LEARNING`

**已彻底拆除的废弃/官方 OFF 旗标（6 个，对应实现与编译旗标均已删除，不要复活）**：`CACHED_MICROCOMPACT`（已废弃 legacy `cache_edits`/`cache_reference` 路径，非官方 `clear_tool_uses_20250919`）、`SHOT_STATS`、`VERIFICATION_AGENT`、`TEMPLATES`、`COMMIT_ATTRIBUTION`、`DIRECT_CONNECT`（均为官方 2.1.328 OFF 或已废弃路径）。

**已产品拆除（不要复活）**：`ULTRAPLAN` **编译旗标**（densable 2.1.222 #21；不是 `FEATURE_ULTRAPLAN=1`）。densable 2.1.289 gold `BZt` slash HAS BODY：`/ultraplan` + 对话框 + ccrSession 已接回，`isEnabled` 是 `jj()` / `isUltraplanProductEnabled()`。ultracode / ultrareview keyword 在 `src/utils/workflowKeyword.ts`。Anthropic Team/Enterprise **远程**控制面（`remoteManagedSettings`、org tips、CRI policy webhook、managed-settings security 对话框）仍拆；机器本地 MDM/file/hkcu **已接回**。`policyLimits` **已接回**：`src/services/policyLimits/` fetch + leftover `Jt` 评测；Team/Enterprise OAuth 或 Console key 才 eligible。

**Dev mode 默认**: 全部启用（见 `scripts/dev.ts`）。

**类型声明**: `src/types/internal-modules.d.ts` 中声明了 `bun:bundle` 模块的 `feature` 函数签名。

**统计口径与自动校验**：唯一真源是 `scripts/defines.ts` 的 `DEFAULT_BUILD_FEATURES`（当前 **46 个**）。`bun run docs:check` 的 `[5] Feature flag 文档同步检查` 会自动比对 `scripts/defines.ts`、`src/`/`packages/` 生产代码调用点、`docs/internals/feature-flags.mdx` 及本文计数；增删 flag 后可运行 `bun scripts/docs-check.ts --update-flags` 刷新文档表。

**新增功能的正确做法**: 保留 `import { feature } from 'bun:bundle'` + `feature('FLAG_NAME')` 的标准模式，在运行时通过环境变量或配置控制，不要绕过 feature flag 直接 import。

### Multi-API 兼容层

所有兼容层均采用流适配器模式：将第三方 API 格式转为 Anthropic 内部格式，下游代码完全不改。通过 `/login` 命令配置。

#### OpenAI 兼容层

通过 `CLAUDE_CODE_USE_OPENAI=1` 启用，支持 Ollama/DeepSeek/vLLM 等任意 OpenAI Chat Completions 协议端点。含 DeepSeek thinking mode 支持。

- **`src/services/api/openai/`** — client、消息/工具转换、流适配、模型映射
- 关键环境变量：`CLAUDE_CODE_USE_OPENAI`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_MODEL`

#### Gemini 兼容层

通过 `CLAUDE_CODE_USE_GEMINI=1` 启用。独立环境变量体系。

- **`src/services/api/gemini/`** — client、模型映射、类型定义
- 关键环境变量：`GEMINI_API_KEY`（必填）、`GEMINI_MODEL`（直接指定）、`GEMINI_DEFAULT_SONNET_MODEL`/`GEMINI_DEFAULT_OPUS_MODEL`（按能力映射）
- 模型映射优先级：`GEMINI_MODEL` > `GEMINI_DEFAULT_*_MODEL` > `ANTHROPIC_DEFAULT_*_MODEL`(已废弃) > 原样返回

#### Grok 兼容层

通过 `CLAUDE_CODE_USE_GROK=1` 启用。自定义模型映射支持 xAI Grok API。

- **`src/services/api/grok/`** — client、模型映射

详见各兼容层的 docs 文档。

### Effort / launch pin（densable 对齐约定）

Effort 解析对齐 densable 2.1.289 的 model-driven 链路：`sessionEffort`（`inherit` / `level` / `default`）+ `settingsEffortTable`（`teSettingsEffortTable()`）经 `pdSessionEffort`（`Pd`）按当前有效模型动态求值，再由 `resolveAppliedEffort`（`iw`/`cme`）结合 env / launch pin / model default 计算最终档位；catalog 在 `src/utils/model/effortCatalog.ts`，UI 经 `getSupportedEffortLevels` 过滤。`AppState.effortValue` 仅保留作兼容快照，新增消费方一律走 `pdSessionEffort` 或 `getEffortValueFromLayers`（`Th`）。`ultracode` **不是** `EffortLevel`，而是 session flag + wire 顶档 + Workflow 编排。

**Launch pin（densable `Ave` / `N9` / `St`·`pr`）**：

- 模型族：`opus-4-7` / `opus-4-8` / `fable-5` 启动时 pin catalog 默认 effort（忽略 session 旧值）。
- 存储：`GlobalConfig.unpinOpus*LaunchEffort`（对齐 densable `St()`/`pr()` 全局配置，**落盘跨会话**；不是 React AppState，也不是进程模块变量）。
- `N9` = `unpinAllEffortLaunchPins()`：用户**真正改 effort** 后释放 pin（写 config）。
- 必须 N9 的本地入口：`/effort`（interactive）、EffortPanel confirm、`ModelPicker` **confirm（Dan）**、settings `effortLevel` 变更、bootstrap CLI effort / ultracode。
- **禁止**在 ModelPicker ←/→ cycle 时 N9（densable `gbp` 只动本地 cursor；Esc 必须保留 pin）。

**densable 有、我们故意不补的 N9 入口（勿发明）**：

| densable 路径 | 含义 | 我们的策略 |
|---------------|------|------------|
| slash skill/command `getEffort` 展开 | 命令自带 effort，交互会话里 N9 | 无对等 `getEffort` 产品 API；**不**造假入口 |
| remote / bridge 下发 `effortLevel` 或 `ultracode` | 云端控制面改会话 effort 时 N9 | 未接 remote 改 effort 协议；**不**在 bridge 硬塞 N9 |

以后若真正接上「skill 可指定 effort」或「remote 可改 effort」，在**写入 session effort 的那一刻**补 `unpinAllEffortLaunchPins()`，不要为 checklist 写死代码。

### Stubbed/Deleted Modules

| Module | Status |
|--------|--------|
| Computer Use (`@ant/*`) | Restored — macOS + Windows + Linux（后端完整度不一） |
| `*-napi` packages | 全部已恢复/实现：`audio-capture-napi`、`image-processor-napi` 已恢复；`color-diff-napi` 完整；`modifiers-napi`（macOS FFI）；`url-handler-napi`（环境变量+CLI） |
| Voice Mode | Restored — Push-to-Talk 语音输入（需 Anthropic OAuth） |
| OpenAI/Gemini/Grok 兼容层 | Restored |
| Remote Control Server | Restored — 自托管 RCS + Web UI |
| `packages/shell/`, `packages/swarm/`, `packages/mcp-server/`, `packages/cc-knowledge/` | Removed — 功能合并或废弃 |
| Analytics / GrowthBook / Sentry | Restored — Datadog/1P/BQ/Sentry/Perfetto/GB remoteEval 管线保留。对齐 densable `Ivt`/`Wlr`：`DISABLE_TELEMETRY` **未设置 → `default`（遥测开）**；任意非空值（含 `"0"`）→ `no-telemetry`。`DO_NOT_TRACK` truthy、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`、`DISABLE_GROWTHBOOK` 仍关。`logEvent` 调用点 + `LOCAL_GATE_DEFAULTS` + 用户 OTEL 保留 |
| Magic Docs / LSP Server | Restored — Magic Docs 自动更新 + LSP 服务器管理器 |
| Plugins / Marketplace | Restored — 插件安装/卸载/启用/禁用 + Marketplace 浏览（`src/services/plugins` + `src/utils/plugins`） |
| MCP OAuth | **完整 densable 客户端**（`src/services/mcp/auth.ts`：浏览器 OAuth、refresh、step-up、XAA 实验路径）。旧文档 “Simplified” 已过时；边角：XAA GA 锁 / IDE lockfile token |

#### Intentional No-Op Stubs（17 个，均带 `// Intentional no-op stub` 标头）

以下模块在源码中保留空操作实现以维持上游对齐、静态 import / 类型契约或测试隔离（不要随意删除，也不要误当成未完成的业务代码）：

| 文件 | 门控条件 | 默认构建态 | 保留原因 / 行为 |
|------|----------|------------|----------------|
| `src/services/contextCollapse/index.ts` | `feature('CONTEXT_COLLAPSE')` | OFF | 空实现（启用会抑制主动 `autoCompact`）；保留 `RootSessionSlot` 态供 `.331` 多 host 测试隔离 |
| `src/services/contextCollapse/operations.ts` | `feature('CONTEXT_COLLAPSE')` | OFF | `projectView` 恒等透传 |
| `src/services/contextCollapse/persist.ts` | `feature('CONTEXT_COLLAPSE')` | OFF | `sessionRestore.ts` 静态 import；`restoreFromEntries` 空操作 |
| `src/memdir/memoryShapeTelemetry.ts` | `feature('MEMORY_SHAPE_TELEMETRY')` | OFF | 内部记忆召回/写入形态遥测空操作 |
| `src/tools/OverflowTestTool/OverflowTestTool.ts` | `feature('OVERFLOW_TEST_TOOL')` | OFF | 内部溢出压测工具空壳（`OVERFLOW_TEST_TOOL_NAME = ''`） |
| `src/hooks/notifs/useAntOrgWarningNotification.ts` | `USER_TYPE === 'ant'` | ant-only | Anthropic 内部 org 警告通知 hook |
| `src/tools/TungstenTool/TungstenTool.ts` | `USER_TYPE === 'ant'` | ant-only | 内部 Tungsten 虚拟终端工具空壳（同目录另有兼容 `.js`） |
| `src/tools/TungstenTool/TungstenLiveMonitor.ts` | `USER_TYPE === 'ant'` | ant-only | 内部 Tungsten 实时监控 UI（返回 `null`） |
| `src/utils/protectedNamespace.ts` | `USER_TYPE === 'ant'` | ant-only | 内部敏感命名空间遥测检测（恒返回 `false`） |
| `src/utils/sdkHeapDumpMonitor.ts` | `USER_TYPE === 'ant'` | ant-only | 内部 headless SDK 堆转储监控空操作 |
| `src/utils/sessionDataUploader.ts` | `USER_TYPE === 'ant'` | ant-only | 内部会话 turn 数据上传器空操作 |
| `src/services/skillSearch/remoteSkillLoader.ts` | `feature('EXPERIMENTAL_SKILL_SEARCH')` | ON（运行时默认 OFF） | 内部远程 `akiBackend` 技能加载器未恢复，返回空结果 |
| `src/services/skillSearch/remoteSkillState.ts` | `feature('EXPERIMENTAL_SKILL_SEARCH')` | ON（运行时默认 OFF） | 远程技能发现状态未恢复，返回 `null`/`undefined` |
| `src/services/skillSearch/telemetry.ts` | `feature('EXPERIMENTAL_SKILL_SEARCH')` | ON（运行时默认 OFF） | 远程技能加载遥测空操作 |
| `src/services/sessionTranscript/sessionTranscript.ts` | `feature('KAIROS')` | ON | Assistant 模式按日精简 transcript 写入未恢复，空操作 |
| `src/types/connectorText.ts` | `feature('CONNECTOR_TEXT')` | ON | 真实导出 `ConnectorTextBlock`/`ConnectorTextDelta` 类型；外部 API 无内部 connector 块，`isConnectorTextBlock` 恒返回 `false` |
| `packages/@ant/ink/src/core/devtools.ts` | `NODE_ENV === 'development'` | dev-only | Ink reconciler 可选 `react-devtools-core` 挂载点，空导出避免缺 dev 依赖报错 |

> 另注：原带 `Auto-generated stub` 注释的 4 个纯类型模块已修正标头——`src/types/messageQueueTypes.ts` 是完整类型定义；`src/types/tools.ts`（含 `workflowProgress` 重导出）、`src/types/utils.ts` 与 `src/services/oauth/types.ts` 为宽松反编译类型 shim，用于解耦循环依赖与兼容调用点。

### Key Type Files

- **`src/types/global.d.ts`** — Declares `MACRO`, `BUILD_TARGET`, `BUILD_ENV` and internal Anthropic-only identifiers.
- **`src/types/internal-modules.d.ts`** — Type declarations for `bun:bundle`, `bun:ffi`, `@anthropic-ai/mcpb`.
- **`src/types/message.ts`** — Message type hierarchy (UserMessage, AssistantMessage, SystemMessage, etc.).
- **`src/types/permissions.ts`** — Permission mode and result types.

## Testing

- **框架**: `bun:test`（内置断言 + mock）
- **单元测试**: 就近放置于 `src/**/__tests__/`，文件名 `<module>.test.ts`
- **集成测试**: `tests/integration/` — 7 个文件（cli-arguments, context-build, message-pipeline, tool-chain, autonomy-lifecycle-user-flow, dependency-overrides, build-and-packaging-gates）
- **规模**: 约 3,110+ 个测试文件（`*.test.ts(x)` / `*.spec.ts(x)`）
- **对齐回归测试**: `*.NNN.test.ts`（`NNN` = densable 版本号，如 `hasReleasedTerminal.238.test.ts`）约 450 个。这些锁的是「官方在 2.1.NNN 的行为」，看起来测得琐碎正是它们的价值，**删不得**
- **共享 mock/fixture**: `tests/mocks/`（api-responses, file-system, fixtures/）
- **命名**: `describe("functionName")` + `test("behavior description")`，英文
- **包测试**: `packages/` 下各包也有独立测试（如 `color-diff-napi` 11 tests）

### Mock 使用规范

**只 mock 有副作用的依赖链，不 mock 纯函数/纯数据模块。**

被迫 mock 的根源：`log.ts` / `debug.ts` → `bootstrap/state.ts`（模块级 `realpathSync` / `randomUUID` 副作用）。必须 mock 的模块：`log.ts`、`debug.ts`、`bun:bundle`、`settings/settings.js`、`config.ts`、`auth.ts`、第三方网络库。

**`log.ts` 和 `debug.ts` 使用共享 mock**（`tests/mocks/log.ts` / `tests/mocks/debug.ts`），不要在测试文件中内联 mock 定义。使用方式：

```ts
import { logMock } from "../../../tests/mocks/log";
mock.module("src/utils/log.ts", logMock);

import { debugMock } from "../../../../tests/mocks/debug";
mock.module("src/utils/debug.ts", debugMock);
```

源文件导出变更时只需更新 `tests/mocks/` 下的对应文件，不需要逐个修改测试。

不要 mock：纯函数模块（`errors.ts`、`stringUtils.js`）、mock 值与真实实现相同的模块、mock 路径与实际 import 不匹配的模块。

路径规则：统一用 `.ts` 扩展名 + `src/*` 别名路径，禁止双重 mock 同一模块。

#### 跨文件 mock 污染（process-global `mock.module`）

**Bun 的 `mock.module` 是进程全局的（last-write-wins），不是 per-file 隔离的。** 一个测试文件的 `mock.module` 会污染同一进程中所有其他测试文件的 `require`/`import`。

**关键事实（Bun 1.x 实测验证）：**
- 测试文件执行顺序**不是严格字母序**，不要假设文件 A 一定在文件 B 之前执行。
- `mock.module` 在 `beforeAll` 内部调用时**不会被提升**（hoist），但仍会污染后续加载的文件。
- `require()` 和 `import()` 共享同一模块注册表，`mock.module` 对两者都生效。
- 一个模块一旦被某个文件的 `mock.module` 替换，同一进程中所有后续 `require`/`import` 都会返回 mock 值，即使调用方使用不同的 specifier 路径。

**核心规则：不要 mock 被测模块的上层业务模块。**

错误做法（会污染同目录的 `api.test.ts`）：
```ts
// launchSchedule.test.ts — 直接 mock 源 API 模块 ❌
mock.module('src/commands/schedule/triggersApi.js', () => ({
  listTriggers: listTriggersMock,
  // ...
}))
```

正确做法（mock 底层 HTTP 层，不污染业务模块）：参考 `launchSkillStore.test.ts`、`launchVault.test.ts` 的模式。
```ts
// launchSchedule.test.ts — mock axios 而非 triggersApi ✅
import { setupAxiosMock } from '../../../../tests/mocks/axios.js'

const axiosHandle = setupAxiosMock()
axiosHandle.stubs.get = axiosGetMock
axiosHandle.stubs.post = axiosPostMock

beforeAll(() => { axiosHandle.useStubs = true })
afterAll(() => { axiosHandle.useStubs = false })
```

**判断标准：** 如果目录下同时有 `launch*.test.ts`（集成测试）和 `api.test.ts`（回归测试），`launch*.test.ts` 必须 mock axios 而非源 API 模块。`api.test.ts` 需要测试真实 API 模块的 HTTP 方法/URL/错误处理逻辑，被 mock 后就无法测试。

**排查 mock 污染的方法：**
1. 单独运行可疑文件确认其通过：`bun test path/to/suspect.test.ts`
2. 与同目录其他文件一起运行定位污染源：`bun test path/to/__tests__/`
3. 在两个文件中各加 `console.error('[file] milestone')` 追踪实际执行顺序
4. 检查 `mock.module` 的 specifier 是否与同目录其他测试的 `require`/`import` 路径解析到同一模块

### 类型检查

项目使用 TypeScript strict 模式，**tsc 必须零错误**。每次修改后运行：

```bash
bun run precheck
```

**类型规范**：
- 生产代码禁止 `as any`（以及嵌套 `any` 断言/satisfies）；测试文件中 mock 数据可用 `as any`
- 类型不匹配优先补充精确 interface、泛型约束或类型守卫（type guard）收窄；不要盲目使用无依据的 `as unknown as SpecificType` 双重强转（仅在反编译/外部边界确实无法表达时才局部使用并核对运行时不变量）
- 未知结构对象用 `Record<string, unknown>` 替代 `any`
- 联合类型用类型守卫（type guard）收窄，不要强转
- `msg.request` 属性访问：`const req = msg.request as Record<string, unknown>`
- Ink `color` prop：用 `as keyof Theme` 而非 `as any`

## Working with This Codebase

- **precheck must pass** — `bun run precheck`（typecheck + `check:fix` + `docs:check` + test + `check:ci`）必须零错误，任何修改都不能引入新的类型/lint/格式/文档/测试错误。最后那步 `check:ci`（= `biome ci .`）是**非改写**的复核，跑在 `bun test` 之后：`check:fix` 会顺手改文件，所以它自己"通过"不代表工作树最终是干净的。有它兜底，precheck 就不可能放过一个 `biome ci` 会拒的状态。
- **Feature flags** — **runtime** 无 env 时 `feature()` 返回 `false`；**dev/build** 注入 `DEFAULT_BUILD_FEATURES`（46 个默认 ON），含 `BASH_CLASSIFIER`/`HISTORY_PICKER`/`MCP_SKILLS`/`WEB_BROWSER_TOOL`/`CCR_AUTO_CONNECT`/`POWERSHELL_AUTO_MODE`/`UDS_INBOX`/`LAN_PIPES`/`TEAMMEM`/KAIROS 外围等，见上文 Feature Flag System 与 `scripts/defines.ts`。不要写成「本地默认全 OFF」。不要在 `cli.tsx` 中重定义 `feature` 函数——它从 `bun:bundle` 导入。
- **React Compiler output** — Components have decompiled memoization boilerplate (`const $ = _c(N)`). This is normal.
- **`bun:bundle` import** — `import { feature } from 'bun:bundle'` 是 Bun 内置模块，由运行时/构建器解析。不要用自定义函数替代它。**`feature()` 只能直接用在 `if` 语句或三元表达式的条件位置**（Bun 编译器限制），不能赋值给变量、不能放在箭头函数体里、不能作为 `&&` 链的一部分。正确：`if (feature('X')) {}` 或 `feature('X') ? a : b`。
- **`src/` path alias** — tsconfig maps `src/*` to `./src/*`. Imports like `import { ... } from 'src/utils/...'` are valid.
- **MACRO defines** — 集中管理在 `scripts/defines.ts`。Dev mode 通过 `bun -d` 注入，build 通过 `Bun.build({ define })` 注入。修改版本号等常量只改这个文件。
- **构建产物兼容 Node.js** — `build.ts` 会自动后处理 `import.meta.require` 与 `globalThis.Bun` 解构，产物可直接用 `node dist/cli.js` 运行。生产代码禁止使用 Bun 专用 `import.meta.dir`（Node.js 下为 `undefined`），路径解析必须使用 `dirname(fileURLToPath(import.meta.url))` 或共享 `distRoot`（`src/utils/distRoot.ts`），并由 `bun run check:bundle` 门禁永久守卫。
- **Biome 配置** — 43 条 lint 规则因 decompiled 代码被关闭，仅保留 `recommended` 基线。格式化覆盖全项目（`src/`、`scripts/`、`packages/`，含 `packages/@ant/`）。`.tsx` 文件用 120 行宽 + 强制分号；其他文件 80 行宽 + 按需分号。JSON 格式化已启用。`.editorconfig` 与 Biome 配置对齐（2-space 缩进）。修改任何代码后应运行 `bun run precheck` 确认无类型/lint/格式/测试问题，pre-commit hook 会自动拦截不合格提交。
- **tsc 与 Biome 冲突处理** — 当 tsc 要求声明属性（赋值使用）但 biome 报 `noUnusedPrivateClassMembers`（只写不读）时，用 `// biome-ignore lint/correctness/noUnusedPrivateClassMembers: <原因>` 抑制 lint 警告，保留类型声明。`biome ci` 必须零 warnings。
- **`@ts-expect-error` 维护** — 只在下方代码确实有类型错误时保留 `@ts-expect-error`。如果类型系统已更新导致 directive 变为 unused（TS2578），直接移除注释。MACRO 替换产生的永假比较（如 `'production' === 'development'`）仍需保留 `@ts-expect-error`。
- **Ink 框架在 `packages/@ant/ink/`** — 不是 `src/ink/`（该目录不存在）。Ink 相关的组件、hooks、keybindings 都在 packages 中。
- **Provider 优先级** — 见上文 API Layer 段的 6 级链条（`modelType` 第三方钉住 > gateway > 云厂商 env > `modelType === 'anthropic'` 提前返回 > 第三方 env > 兜底）。新增 provider 需在 `src/utils/model/providers.ts` 注册，并想清楚插在哪一格。
- **搬迁代码时同步改文档** — `docs/` 下有 900+ 处形如 `` `src/xxx.ts` `` 的代码路径引用。挪动或改名文件后跑 `bun run docs:check`，它会列出所有解析不到的路径和越界的行号引用。`precheck` 已包含这一步，所以不跑就提交会被拦。
- **哪些文档不该跟随代码改** — `docs/upstream-extraction/`（逐版本 densable 提取快照）和 `docs/superpowers/`（带日期的设计/评审记录）是**冻结归档**，里面的旧路径是历史事实，不要"修正"。`docs-check.ts` 已把它们排除。

## Design Context

Impeccable 设计上下文保存在 `.impeccable.md` 中。设计 Web UI（RCS 控制面板、文档站、着陆页）时必须参考该文件。

### 核心设计原则

1. **Considered over clever** — 每个设计选择都应感觉有意为之，而非追逐潮流
2. **Warmth through subtlety** — 通过橙色色调的中性色、留白布局、有温度的文案来传达温暖
3. **Density with clarity** — 技术用户需要信息密度，但不能混乱
4. **Community voice** — 设计应感觉是由使用者创造的，而非遥远的设计团队
5. **Anthropic's shadow** — 遵循 Anthropic 的设计直觉：干净的布局、充足的间距、温暖的色温

### 品牌色

- 主色：Claude Orange `#D77757`（terra cotta）
- 辅色：Claude Blue `#5769F7`
- 暗色模式使用温暖的深色表面（非冷蓝黑色）

### 目标用户

技术团队/企业，在专业工作流中使用 AI 辅助编程。友好的开源社区氛围，非企业 SaaS 风格。

### 视觉参考

Anthropic 公司的设计风格 — 干净、考究、温暖的底色。大量留白，以排版为核心。避免 AI 产品常见的设计套路（渐变文字、玻璃态、霓虹色）。
