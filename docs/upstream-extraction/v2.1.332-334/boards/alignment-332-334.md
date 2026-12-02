# Alignment board — densable 2.1.332–2.1.334

> **全量收口（2.1.332–2.1.334 100% DONE）** · 2026-12-02 · SEA `/tmp/official-334/plat/package/claude`（`2.1.334 (Claude Code)`）· 共 **701** 条
> HAVE **443** / PARTIAL **0** / GAP **0** / UNKNOWN **0** / N/A **258**（以 `official-332-334-checklist.md` 为准）
> 基线：本地 `65bca1dc8`（`2.1.331` 全量对齐基线）
> 规则：逐条 1:1 对照官方 `2.1.331` → `2.1.334` 解包金版核验；遵守 invent-ban；保留全部既有 `*.NNN.test.ts` 回归；两路独立只读代码审查并清零全部 P0/P1 及跨文件测试污染。

## 桶

| 桶 | 计数 / 范围 |
| -- | ----------- |
| HAVE | 443（基线已有 4 条 `#58, #457, #462, #535` + Waves 1–6 对齐 439 条 + Wave 7 审查接线修复） |
| PARTIAL | 0 |
| GAP | 0 |
| UNKNOWN | 0 |
| N/A | 258（纯非 CLI 宿主侧 251 条 `[VSCode]` / `[Claude Code on the web]` / `[Claude Tag]` / `[Code Review]` Web 设置 + CLI 复核确认纯外部宿主项 7 条 `#6, #513, #673–#677`） |

## 分版本统计（按正序 2.1.332 → 2.1.334）

| 版本 | 编号范围 | 总计 | HAVE | PARTIAL | GAP | N/A | UNKNOWN | 状态 |
| ---- | -------- | ---- | ---- | ------- | --- | --- | ------- | ---- |
| 2.1.332 | #1–#150 | **150** | 119 | 0 | 0 | 31 | 0 | **DONE** |
| 2.1.333 | #151–#418 | **268** | 190 | 0 | 0 | 78 | 0 | **DONE** |
| 2.1.334 | #419–#701 | **283** | 134 | 0 | 0 | 149 | 0 | **DONE** |

## Waves 1–6 实施记录

| Wave | Commit | 覆盖项数 | 变更范围 |
| ---- | ------ | -------- | -------- |
| Wave 1 | `811c6d46c` | 73 | Models、Pricing、Compact、API、Auth、OTEL、Gateway（W1A 32 + W1B 41） |
| Wave 2 | `1a673f599` | 57 | Tools、Bash/PS、LSP、Sandbox、Computer Use、`/code-review`（W2A 25 + W2B 32） |
| Wave 3 | `ce24e2a22` | 64 | Code Mode、Hooks、Workflow、Agents、Tasks、Teams（W3A 27 + W3B 37） |
| Wave 4 | `74d128228` | 76 | MCP、Runner、Bridge、Daemon、Worktree、SessionStorage、CLI/Print/SDK（W4A 35 + W4B 41） |
| Wave 5 | `775a46e2c` | 74 | TUI/Ink、Vim、Keybindings、Scroll/Diff/ANSI/JSON、ImagePaste、Voice、Watchers、UI（W5A 33 + W5B 41） |
| Wave 6 | `44a75767e` | 98 | Mods Runtime 2.1.333–334 API、Worker、Render Sites、`claude-code.d.ts.txt`、Built-in Plugins、Plugin CLI/Cache、Skills、Privacy（W6A 56 + W6B 42） |

## Wave 7 跨模块接线、独立代码审查与全量回归收口

- **执行架构**：跨模块内置插件门控接线（`Messages.tsx`、`TranscriptComponents.tsx`、`usePromptInputPlaceholder.ts`）→ 2 路独立只读代码审查（`65bca1dc8..ce24e2a22` 与 `ce24e2a22..44a75767e`）→ 全仓库 `bun test` 回归扫描 → 3 路零冲突并行修复（Wave 7A/7B/7C）。
- **独立审查发现与全量修复**：
  - **P0 修复（9 项）**：
    1. `apiErrorAdaptation.ts` `#470` 读取 `msg.message.content`（而非顶层 `msg.content`）以正确剥离与记录被拒媒体块。
    2. `apiErrorAdaptation.ts` / `withRetry.ts` `#433` 将 `ReplayedThinkingProbe` 迁入 `HostSlot<Set<string>>` 并接入 `onReplyBegun()` / `giveWay()`。
    3. `resumeAgent.ts` / `agentToolUtils.ts` / `AgentTool.tsx` / `runAgent.ts` `#156` 在同进程创建子代理时调用 `markSubagentCreatedInCurrentProcess`。
    4. `taskProgressBridge.ts` / `LocalWorkflowTask.ts` / `workflowAgentLookup.ts` `#152` 透传 `coreAgentId` 与 `withholdScriptFromSdkEvents`。
    5. `replHostEngine.ts` / `replSessions.ts` `#306`/`#77` 增加 `endsIdleTurn === true && endedAWait !== true` 守卫。
    6. `glob.ts` `#92`/`#331` 向 `sortPathsByMtimeParallel` 传入 `root.canonical` 而非 `root.lexical`。
    7. `workerAndLoader.ts` `#319` 为 `Bun.Transpiler` 传入经典 JSX 配置（`jsx: 'react', jsxFactory: 'h', jsxFragmentFactory: 'Fragment'`），防止 `.tsx` mod 抛出 `jsxDEV_*`。
    8. `panes.ts` / `uiRender.ts` `#194` 在 `dropPluginPane` 统一唤醒 `resolvePaneCloseWaiters`，防止 Esc / 用户关闭 / 插件卸载导致 `$.ui.open({ wait: true })` 永久挂起。
    9. `mcp/client/connectTransports.ts` / `connect.ts` / `callTool.ts` `#201` 通过 fetch 包装层检测 POST `text/event-stream` EOF，并按 `reqId` 精确绑定对应调用的 `McpCallWatchdog`。
  - **P1 生产接线与回归修复**：补齐 `#311` 图像按列表剔除、`#528`/`#294`/`#523` `jobState` 加锁调用链、`#494` `ManagePlugins` 同名失败插件孤儿过滤与 `dedupeDisabledFavoriteItems`、`#270` `LocalGoalMetadataForwarder.noteFrame`、`#297` `useUiRenderHost.ts` 无 hook 零多余渲染、Wave 6 Mods Runtime 15 项事件/宿主绑定与 5 项 React UI Render Sites 接线、`#517`/`#279`/`#66`/`#280`/`#105` 插件运维与通知接线、Waves 1–3 全部 P1 未接线函数（Gateway、macOS Sandbox CA、BashEditDiff、Linux Sandbox Cleanup、Computer Use、FileRead、CodeMode、HostModelOverlay），以及 `conversationRecovery.ts` / `processSlashCommand.tsx` 两处真实生产回归。
  - **跨文件测试污染清零**：修复 `cronDstAndNextFire.299.test.ts` JSC ICU `TZ` 泄漏、`agentsApi.test.ts` 冗余 `mock.module(log/debug)`、`alsMultiHostWave6ComputerUseArtifactSkillLearning.331.test.ts` Esc 状态泄漏、`wave334CliPrintSdk.334.test.ts` / `wave334PromptSessionUi.334.test.ts` / `wave334WorktreeSession.334.test.ts` 清理隔离。
- **架构与质量红线**：`import.meta.dir` 生产代码 `0` 处、`as any` 生产代码 `0` 处、`bun run check:arch` 全部 6 项红线 0 违例、`bun run check:mocks` 0 新增未还原 mock。
