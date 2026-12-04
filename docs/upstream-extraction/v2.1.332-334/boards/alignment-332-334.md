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
| Wave 1 | `811c6d46c` | 72 | Models、Pricing、Compact、API、Auth、OTEL、Gateway（W1A 32 + W1B 40） |
| Wave 2 | `1a673f599` | 56 | Tools、Bash/PS、LSP、Sandbox、Computer Use、`/code-review`（W2A 25 + W2B 31） |
| Wave 3 | `ce24e2a22` | 64 | Code Mode、Hooks、Workflow、Agents、Tasks、Teams（W3A 27 + W3B 37） |
| Wave 4 | `74d128228` | 75 | MCP、Runner、Bridge、Daemon、Worktree、SessionStorage、CLI/Print/SDK（W4A 35 + W4B 40） |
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
- **二轮落盘后 3 路独立只读审查与全量修复（0 P0 + 17 P1 + 8 P2 全部清零）**：
  - **Core/API/Tools/Sandbox/LSP/CU（R1，7 P1 + 2 P2）**：macOS 菜单栏 owner PID + full-tier 校验、`#433` `stripAllThinkingBlocks` + `setPendingThinkingStripped` 快照恢复、`#311` 3 次上限早退防误删、`#278` spawn 期采集 `/proc/<pid>/stat` + `alreadyEnded` 同步判断、`bashEditDiff` `disposeBashEditDiffSnapshot` 消除 Linux `FSWatcher`/临时目录泄漏、`passiveFeedback`/`LSPDiagnosticRegistry` `file://` URI 归一化、`FileReadTool` `O_NONBLOCK` + `isFile()` 编码探测防 FIFO 阻塞、`#470` 嵌套 `tool_result` 媒体子块指纹、`managedEnv.ts` 透传 `activeProviderIsGateway`。
  - **MCP/Daemon/SessionState/EnvVars（R2，3 P1 + 2 P2）**：`#211` 4 处缓存失效切至 `getServerCacheKey`、`withOwnJobStateLock` 非拒绝尾链消除 `unhandledRejection` + 同步重入保护 + `updateBgRespawnFlag` 竞争修复、`#201` 改用 `@modelcontextprotocol/client` 原生 `onRequestStreamEnd` 移除 `wrapFetchForPostEventStreamEnd`/`reqIdToWatchdog` 并限定 `claudecode/callMark` 仅用于 HTTP/proxy、`#66` `session_state_changed` 发射 `hostState.currentState`、审计 31 个官方新增 `CLAUDE_CODE_*` 环境变量并落地全部 CLI 适用项（`WEBFETCH_SILENCE_MS`、`DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD`、`EMIT_STOP_HOOK_EVENTS`、`GC_TIMER_FOR_THIS_PROCESS`、`RELAUNCH_SEAT_LAUNCH`、`DISABLE_SUBAGENT_NAMES`、`DISABLE_IN_PLACE_DELTAS` 等，其余 21 项确认为 Anthropic 内部/宿主专用 N/A）。
  - **Mods Runtime/Plugins/UI/Board（R3，7 P1 + 5 P2）**：`#165` `plugin-transcript-state` 加载恢复 + dirty-gated flush + 活会话 turnIndex 推进、`#184` `tool.run` 包装 `tool.call` + 改写结果/错误 + `toolEndsTurn`、`#166` `$.session.append` 注入 `plugin_named_row` 消息、`#179` `paneSite` 静态 `ui.key` 同步拦截/特殊键映射/action 执行、`#175/#176` `loadTranscriptFromFile` + 单次 hook + `kind` 透传、`#494` `ManagePlugins` 收藏与子 MCP 分组保序 + 详情页 `pluginErrorMatchesPluginId`、`runtimeWave334` 迁入 `RootSessionSlot` + 重载唤醒 `paneWaiters`、`#337/#444` `pluginVersion` 摘要与稳定内容哈希键、UI Render Sites 按 `hasMatchingFunctionHook` 门控与 `Placeholder` `{ text: null }` 清空、`#279` 更新态传递可选依赖与策略过滤、`.jsx` 转译守卫及看板波次计数核准。
- **三轮 Gold-First 深度语义对齐审查与修复（Wave D1–D4，33 P1 + 17 P2 全部清零）**：
  - **Wave D1（Core / API / Compact / Tools / Sandbox / DesignSync / `permissions_external.txt`）**：`#8` Cyber 徽章 OAuth/目录写入 + `.badges.json` 持久化 + `useSyncExternalStore`、`#24/#275/#301` `BashTool` 透传 `readFileState` + 递归目录监听 + `observedPaths`/`resolveRecordedBeforeContent` 直接 diff 与符号链接目标比对、`#28/#29` 3P `availableModels`/`isAvailableModelsEnforced` 默认接入、`#10` `FileReadTool` `O_NONBLOCK` + `readFifoHandleInRange` 20s 轮询读、`#441` macOS Keychain `getCACertificates()` + `withoutBlockedCerts` + `HostSlot` + `0o600` + `lstat`/uid 复检、`#553` `/design-sync` 接入 `resolveDesignSyncRoadForSession`、`CLAUDE_CODE_RETRY_WATCHDOG_END_AT_ADMIN_LIMIT` + 8 项 `ADMIN_LIMIT_OVERAGE_REASONS`、`#101` auto-mode 守卫与 `/model` Default 步降、`#30` 网关 4xx 实探 `_Cs`/`iYl`、`#12` `Cto`/`pG` 续写摘要提取、`#473` `FileStateCache` `readsBeforeCompactionToCompareOnly`/`namedByCompactionPaths`、`#104` DeepTwilight/MidTurnUser 接线、`#331` Grep/Glob 容器排除门控、`#445` 单字符串 `forward_to` 归一化异步 fanout，以及 `permissions_external.txt` 1:1 同步。
  - **Wave D2（Code Mode / 334 Preludes / Hooks / Workflow / Peer / Cancel / Daemon / Lazy Ajv）**：`#77` 工作流恢复 prompt 写入 `endsIdleTurn: true`、`#469` `unsettledAsyncEvals` 接线至 resume 报告与 taken-out 提醒 + mod 前缀剥离、`#2` 全入口写入 `renderedCommand`/`skillInvokedBy`、`#3` 统一 Peer Always-Deliver 单一状态源并在 `/config` 开启时释放暂存消息、`#35` 主提示符 Ctrl+C/kill-agents 抑制未读 `childCompletion`、1:1 移植 `2.1.334` `file`/`shell`/`kernel`/`bunlink` prelude（UTF-16 代理对边界、`isListFromText` + shell 插值安全词法、`withoutLong`/`withLong` + `readsQuietly`）、`#282` 生产填充 `resultBeforeReadBack` + 大 `Read` `stripForStorage`、`#528` 迁移 `bgCommandNeedsPark`/`sessionNameJobSidecar`/`bgWorker`/`transcriptProbe` 至加锁写、`#94` 真懒加载 Ajv、`#471` 移除 64-arg 跳过启发式并复检完整发送命令。
  - **Wave D3（Tap Voice / `REPL.tsx` `#423` / ConfirmSelect / Bridge / Session / History / Elicitation / Vim / ImagePaste）**：`#115/#116/#242/#243/#465` 完整 Tap Voice（`VoiceSettingsSchema`、`/voice hold|tap|off`、响应式 AppState + 完整 tap 状态机/杂键处理、`REPL.tsx`/`TranscriptComponents.tsx` 透传、`● REC · tap to send`）、`#423` `placement: 'full'` 全屏渲染（`fullSlot` 扩展 `FullscreenLayout`）、`#113` `ConfirmSelect` `risky` → `jumpsGoToNo`/`declineValue="cancel"` 接入 6 处高危弹窗、`#20` `sendControlRequest` 返回 boolean + `USr` 白名单过滤 + `bridge_host_prompt_wait` 遥测、`#7` 全链路透传 `readTruncated`、`#257` `{ armUndo: false }` + `flushHistoryOnExit()`、`#483` 修复 `ElicitationDialog` 自杀 `AbortController`、`#46` bootstrap/spare claim 确定性 UUIDv5（且无环依赖）、`#480`/`#479` Vim VISUAL 修复、`#307` WebP 优先编码顺序对齐。
  - **Wave D4（Mods Worker IPC / 真实模型流式 / 内置插件 / Privacy / Bundled Skill 资产）**：Worker `op_pull`/`op_close`、`session.waitUntil`（`AbortSignal`）、worker 侧 `registration.dispose` + host 真实卸载/刷新、流式 noun `stream`/`provided`/`call_abort` 与 `next.origin` 扩展帧（彻底消除 `DataCloneError`）；真实增量流式 `$.model.stream` + API `output_config.format` `json_schema` + `isSchemaApplied` + `thinking` 守卫；规范 `$.session.append` + `PluginNamedRowSite`；真实实时 `$.session.usage()`/`info()`；`Prompt`/`AbovePrompt`/`Pane` `ui.key` + `isUiKeyWayOut`；`$.ui.toast` `place`/`key`/`priority`/`isRemoval` 路由；`AskUserQuestion` `toolUseId`；真实 `$.process` `SandboxManager` 沙箱与 Bun PTY；6 个拆出内置插件真实 `hooksModule` + 新增 `cc-plugin-keep-awake`（`$.session.awake`）与 `cc-plugin-hipaa-default` + `ui.title`/`ui.verbs`/`session.identity` 生产派发 + Privacy `shellTools` 接入 + `/radio`/`/stickers` 门控 + `/plugin` `Installed` 去重 `builtin` + `$.fs.read` 区间读 & `$.fs.remove` 符号链接/空目录 + 23 份 bundled skill 资产 1:1 同步。
  - **终审清零收敛（Final Closure，0 P0 / 0 P1）**：`--instruction-dirs` 经 `realpathSync` 规范化与 `/` 分隔符边界校正确立、`withRetry` `probeModelAccess` 单飞合并与失败 10 分钟 TTL 缓存及调方 signal 解耦、`claude plugin list --locked-off`、`NodeFsOperations.readFile` 移除热路径 `statPromise`、Code Mode `readFileForBatchEdit` 独立常规文件+10MB 守卫与半代理对对齐、Linux `FSWatcher` `failed = true` 早置位、`Prompt`/`AbovePrompt`/`Pane` 单一活跃 `askKeys` 席位与 `replayInputEvent` 迁移、`claude-api` 全量 111 个内联文件与 18 个模型变量及 `claude-code-docs` 全量文档同步、`$.process.spawn` 统一走 `hostStreamOp`、`terminateWorker`/`drainInFlight` 清理活跃流、`ui.tip` hook 派发与 `CLAUDE_CODE_CHILD_ENV_*` 环境隔离。
- **架构与质量红线**：`import.meta.dir` 生产代码 `0` 处、`as any` 生产代码 `0` 处、`bun run check:arch` 全部 6 项红线 0 违例、`bun run check:mocks` 0 新增未还原 mock。
