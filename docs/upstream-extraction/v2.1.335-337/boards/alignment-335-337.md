# Alignment board — densable 2.1.335–2.1.337

> **全量收口（2.1.335–2.1.337 100% DONE）** · 2026-12-07 · SEA `/tmp/official-337/plat/package/claude`（`2.1.337 (Claude Code)`）· 共 **427** 条
> HAVE **276** / PARTIAL **0** / GAP **0** / UNKNOWN **0** / N/A **151**（以 `official-335-337-checklist.md` 为准）
> 基线：本地 `4d60268c5`（`2.7.312`，`2.1.334` 全量对齐基线）
> 规则：逐条 1:1 对照官方 `2.1.334` → `2.1.337` 解包金版核验；遵守 invent-ban；保留全部既有 `*.NNN.test.ts` 回归；4 路独立全链审计清零全部 37 P0 + 32 P1。

## 桶

| 桶 | 计数 / 范围 |
| -- | ----------- |
| HAVE | 276（Wave 1 `397f16584` + Wave 2 `2a06417ee` 全量对齐 276 条 CLI / Core / Remote Control / Runner / Mods / Skills 项 + Phase 4 收敛修复接线） |
| PARTIAL | 0 |
| GAP | 0 |
| UNKNOWN | 0 |
| N/A | 151（纯非 CLI 宿主侧项 150 条：`[VSCode]` 145 + `[Claude Code on the web]` 5；金版核验确认纯服务端 `claude.ai` Artifacts 模板项 1 条 `#363`） |

## 分版本统计（按正序 2.1.335 → 2.1.337）

| 版本 | 编号范围 | 总计 | HAVE | PARTIAL | GAP | N/A | UNKNOWN | 状态 |
| ---- | -------- | ---- | ---- | ------- | --- | --- | ------- | ---- |
| 2.1.335 | #1–#125 | **125** | 89 | 0 | 0 | 36 | 0 | **DONE** |
| 2.1.336 | #126–#307 | **182** | 94 | 0 | 0 | 88 | 0 | **DONE** |
| 2.1.337 | #308–#427 | **120** | 93 | 0 | 0 | 27 | 0 | **DONE** |

## 执行批次与闭环记录

| 阶段 | 提交 / 基线 | 范围与结果 |
| ---- | ----------- | ---------- |
| Phase 1 | 只读金版审计（基线 `4d60268c5`） | 5 路并行对照 `/tmp/official-337/{extracted,decompressed}/` 完成全部 277 条 CLI/Core 项 1:1 核验（D1A 57 + D1B 56 + D2 27 + D3 61 + D4 76），锁定 `#363` 为纯服务端 Artifacts 模板项（0 行 CLI 代码，N/A），其余 276 条形成完整接线规格 |
| Wave 1 | `397f16584` | Bundled skills（`claude-api` 含 `/claude-api harness-audit` 与 65 份指南同步、`plugin-authoring` 含 `claude-code.d.ts`/`tools-external.d.ts`、`claude-code-docs`、`dataviz`、`design-sync`、`/schedule` 自托管 pool 与 `CRON_TZ`）、Mods Runtime & Plugins CLI/TUI、Self-Hosted Runner / Worktree / Daemon、Computer Use / Artifact / 独立工具与命令（260 文件） |
| Wave 2 | `2a06417ee` | Core / API / Auth / Enterprise Admin Console / Windows Bash 分片 / Auto Mode、Hooks（`Interrupt`、`built_in`）/ Query / Compaction / Skills / Teammates、MCP / Remote Control / Bridge / Print / SessionStorage、Ink / Fullscreen / Click-to-View / Markdown / Diff / REPL / Dialogs / Voice（228 文件） |
| Phase 3 | 4 路独立全链审计（`4d60268c5..2a06417ee`） | 分 A/B/C/D 四域独立审查生产调用链与金版语义，共检出 **37 P0 + 32 P1**（A: 8 P0 + 6 P1；B: 10 P0 + 7 P1；C: 12 P0 + 8 P1；D: 7 P0 + 11 P1） |
| Phase 4 | 收敛修复与终检闭环（基于 `2a06417ee` 工作树） | 4 路并行清零全部 37 P0 + 32 P1，补齐真实生产入口接线并完成 TypeScript、架构适应度门禁（`check:arch`）与集成/回归同步收口（159 文件） |

- **Phase 5（对抗复审与根因闭环，`4d60268c5..6fb4e9b15`）**：4 路独立只读对抗复审覆盖全量变更，共检出 **18 P0 + 24 P1 + 19 P2**，并核验 22/22 个被修改既有回归测试均未弱化；随后 4 路互不重叠根因闭环修复全部 18 P0、24 P1 及关键 P2 项。
- **Phase 6（二轮 4 路深度 Bug Hunt 与根因闭环）**：4 路独立只读深挖全量生产链路，共检出 **22 P0 + 20 P1 + 8 P2**（覆盖 v2 `remoteBridgeCore`、`#337` `_signInEra`、`#24` 流式高亮守卫、`#4` `pathGuard`、`#364` Mantle `model.ts`、`#52` `.marketplaces.json` 原子写入、`#41` 真实 `sessionState`、`#14` `/model` 通知、`#172` 12 位哈希与字符串标志、`#341` `concurrentSessions`、`#214` MCP stdio 与凭证辅助进程剥离、`#385` mods `session.start`、`#26`/`#42` 等）；随后 4 路互不重叠完成全部根因闭环修复。
- **Phase 7（全量 276/276 穷举逐条审计与根因闭环）**：4 路并行穷举核验剩余全部 197 条未单审 `HAVE` 项，达成 276/276（100%）逐条独立审计覆盖，最终检出 **22 P0 + 14 P1**（涵盖 `#10/#40/#60/#62/#136/#152/#163/#176/#182/#189/#195/#199/#202/#203/#216/#217/#218/#219/#376/#384/#390/#398` 及 14 项 P1）；随后 4 路互不重叠完成全部根因闭环修复。

### Phase 3 → Phase 4 关键收敛摘要（37 P0 + 32 P1 全量清零）

- **Domain A（Core / API / Auth / Enterprise / Windows / Computer Use / Artifact，8 P0 + 6 P1）**：将 `GatewayIdpLoginController` 全链接入 `/login`、`ConsoleOAuthFlow` 与 `claude auth login`（`#5/#128/#164/#331`）；接入 Windows Bash 长命令分片与 `disableWindowsBashCommandSplit`（`#13/#68/#219/#335`）；在 `wrapCommands.ts` 规范化 macOS 沙箱 `git` CA PEM 去除空行（`#56`）；全链打通 Computer Use macOS 安全规则、`UCKeyTranslate` 非拉丁快捷键重映射与 2h/30m/24h 授权过期（`#74/#79/#197/#212/#358`）；回写 `restoreArtifactStateOnResume` 结果至 `appState`（`#51`）；将 Enterprise Admin Console 策略分层、可执行设置、3P Base URL、`allowedAdminConsoleOrgUUIDs` 与 `/status` 来源分类接入生产路径（`#126/#127/#129/#139/#196/#395`）；接入 Mantle `--model default` 回退（`#364`）与 Auto Mode 审查/降级/诊断（`#217/#369/#380`）；补齐子进程 `ANTHROPIC_BASE_URL` 剥离（`#214`）、WebFetch 域名预检（`#147`）、Artifact 外部组织/发布可见性/网关登录报错（`#22/#313/#357`）、GovCloud FIPS 提示（`#213`）及网关消费限额预警（`#370`）。
- **Domain B（Hooks / Query / Compaction / Skills / Teammates / Context，10 P0 + 7 P1）**：将 `'Interrupt'` 合入规范 `HOOK_EVENTS` 并全量标注中断源（`#11`）；将 Advisor 模型拒绝重试迁入 API 适配/重试层并显式屏蔽实验回落（`#362`）；为 Code Mode 内调 MCP 标注 `innerCall: true` 生效持久化上限（`#389`）；全链接入克隆会话 cron 去重（`#320`）、云端/自托管重启工作流可恢复提示（`#324`）、Monitor 结束唤醒驻留后台子代理（`#336`）、限额下任务通知去重（`#169`）、只读侧聊屏蔽误报 `CLAUDE.md` 删除（`#353`）、RC 审批进程内队友权限透传 `agent_id`（`#130`）与运行中技能后台化门控（`#312`）；补齐 `built_in` 大小写兼容（`#311`）、压缩后 MCP 工具恢复读取 `addedNames` 并覆盖主动/响应式/手动压缩（`#382`）、自动压缩放弃原因透传（`#135`）、云端插件 `../` 越界阻断升级为 `blocking`（`#4`）、非全屏旧 `toolUseResult` 释放（`#156`）、`getGitStatusWithBudget` 短预算接入（`#142`）及 `claude-api` `Agent(web-fetch)` 协调器分支保留（`#167`）。
- **Domain C（MCP / Bridge / Print / SessionStorage / Daemon / Runner / Worktree，12 P0 + 8 P1）**：将 `wave337PrintRuntime.ts` 全部 6 组运行态机制（`InterruptedResultWait` 对齐 2000/1000/500ms、`StopRetirementTracker`、`PreTurnInterruptSparesTracker`、`session_start` 标题帧、`isSandboxedEnterprisePrintSkip`、`CloudUsageLimitNotificationGuard`）接入真实 `streamingSession`/`controlLoop`/`turnDrain`/`sessionBootstrap`（`#18/#26/#144/#152/#153/#203/#329/#356`）；修复 `headlessHost.ts` 实态 `isResumeLoadPhase`（`#171`）与 `bgManager.ts` 真实附着卡顿阈值（`#318`）；补齐 `claude stop <id>` 入口分派（`#27`）、`/background` 父对话快照落盘（`#60`）、单文件 diff `:(literal)` 路径规范（`#365`）、`sessionStorage` 5 项休眠助手上线（`#42/#66/#161/#192/#323/#361`）、`--allowedTools`/`--tools` 软告警与恢复命令转义（`#328`）、macOS 短路径 scratchpad 恢复（`#172`）、`teleportResumeCodeSession` 空桥接拦截（`#351`）与实时 OAuth 组织校验（`#393`）；补齐 `auto_mode_unchecked` 选项透传与文本输出（`#396`）、`SendNowAndDrainLatch` `finally` 复位（`#176/#202`）、非 ASCII 附件 `plainName` 映射（`#339`）、`turnEndPendingHold` 完整详情/元数据/入站恢复（`#50`）、Mod 工具心跳续期（`#182`）、Computer Use 首次弹窗 `turn_off` 与小终端守卫（`#80`）、嵌套 `-p` 跳过后台状态探测（`#185`）及单文件 diff `suppressBlankEmpty=false`（`#43`）。
- **Domain D（Ink / Fullscreen / Click-to-View / Diff / REPL / Dialogs / Mods UI / Plugins，7 P0 + 11 P1）**：在 `ReplDiffSidebarController` 实现并挂载点击文件侧栏视图、`Pane` 焦点与 `ctrl+x tab` 键盘滚动、仅对可打开仓库文件加下划线（`#3/#375/#383`）；向 `StructuredDiffList` 透传 `verbose` 恢复 `ctrl+o` 展开超大 diff（`#140`）；修复 `/help` 搜索框可聚焦与按键流转（`#131`）；为 `/mcp` 与 `/plugin` 补齐 `getArgumentCompletions`（`#2`）；外部安装插件检测自动重载并触发 `SessionStart` hooks（`#385`）；在 `BashTool` 截断链路接入 `sliceWithoutPartialAnsi`（`#173`）；接线 Mod 面板空态守卫、`placement: "full"` 保留及重绘输入/焦点路由器（`#62/#374`）；补齐 VS Code `settings.json` JSONC 更新（`#31`）、IDE 重连与诊断重置协调器（`#367`）、一次性自动压缩提示搜索态守卫与跨终端轮询（`#64/#189`）、Terminal.app 附着后台会话免 `osascript` 通知（`#330`）、对话级 `∷` 标记与防伪剥离（`#391`）、`plugin eval` 托管锁定检测（`#165`）、插件更新源刷新失败上报（`#184`）、市场 URL 查询参数信任归一化（`#186`）与流式 Markdown CSS 高亮 `streamed` 透传（`#24`）。
