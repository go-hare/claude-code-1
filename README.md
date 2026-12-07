# Claude Code（go-hare）

[English README](./README_EN.md)

[![GitHub Stars](https://img.shields.io/github/stars/go-hare/claude-code-1?style=flat-square&logo=github&color=yellow)](https://github.com/go-hare/claude-code-1/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/go-hare/claude-code-1?style=flat-square&color=orange)](https://github.com/go-hare/claude-code-1/issues)
[![Last Commit](https://img.shields.io/github/last-commit/go-hare/claude-code-1?style=flat-square&color=blue)](https://github.com/go-hare/claude-code-1/commits/main)
[![Bun](https://img.shields.io/badge/runtime-Bun-black?style=flat-square&logo=bun)](https://bun.sh/)
[![npm](https://img.shields.io/npm/v/@go-hare/claude-code?style=flat-square&logo=npm)](https://www.npmjs.com/package/@go-hare/claude-code)

基于官方 Claude Code CLI 的**源码还原 / 工程化重建**项目。目标是在保留 Claude Code 终端交互体验的同时，补齐多模型接入、自托管 Remote Control、ACP、daemon / 后台会话、MCP、插件与本地自动化等能力。

> 本仓库**不是** Anthropic 官方产品。商标与官方 Claude Code 权利归 [Anthropic](https://www.anthropic.com/) 所有；本项目仅供学习与研究。
>
> 当前源码 / 构建版本：**`2.7.312`**（对齐 densable 2.1.334）。npm 安装：`npm i -g @go-hare/claude-code`。

| 能力 | 说明 |
| ---- | ---- |
| **多模型** | `/login` 配置 Anthropic / OpenAI / Gemini / Grok 兼容端点 |
| **Remote Control** | 自托管 RCS + Web UI；`claude remote-control` / bridge |
| **ACP** | Agent Client Protocol，可对接 IDE / 代理宿主 |
| **Agents / Daemon** | `claude agents` dashboard、daemon job、后台会话 resume / fork |
| **Fullscreen** | 对齐 densable 滚轮、Jump-to-bottom、alt-screen 等交互 |
| **KAIROS / Buddy** | 常驻助手与终端 buddy（feature 可开关） |
| **Computer Use / Chrome** | 截图键鼠、Chrome MCP（平台完整度不一） |
| **Artifacts** | HTML 上传托管（独立 Cloudflare Worker 包） |
| **Voice** | 语音输入（含豆包 ASR 路径） |
| **Web Search** | 内置搜索工具 |
| **Langfuse** | Agent loop 可观测（可选） |

部分能力由 **feature flag** 控制（见下方）。Analytics / GrowthBook / Sentry 发送管线保留，对齐官方 `Ivt`：`DISABLE_TELEMETRY` 未设置 → `default`（遥测开）；任意非空值（含 `"0"`）→ `no-telemetry`。

---

## 项目定位

这是 **CLI-first** 的 Claude Code 兼容运行时：

- 主交互宿主：`src/screens/REPL.tsx` + `src/main.tsx` / `src/entrypoints/cli.tsx`
- 查询主链：`src/query.ts` / `src/QueryEngine.ts`
- 工具：`src/tools/`（对齐官方内嵌目录结构，由 `src/tools.ts` 装配注册）
- 远程 / 守护：`src/bridge/`、`src/daemon/`、`packages/remote-control-server/`
- ACP：`src/services/acp/`、`packages/acp-link/`

仓库里**没有**独立的 `src/core` / `src/hosts` / `src/runtime` 包级 Agent Core 分层；旧文档里的 `createAgent from 'claude/core'`、`./core` 子路径描述已过时，请勿依赖。

近期主线已收口 **densable 2.1.211 → … → 2.1.229 → 2.1.231 → 2.1.232 → 2.1.233 → 2.1.234 → 2.1.235 → 2.1.236 → 2.1.237 → 2.1.238 → 2.1.239 → 2.1.243 → 2.1.246 → 2.1.247 → 2.1.248 → 2.1.251 → 2.1.252 → 2.1.283 → 2.1.289 → 2.1.290…2.1.328 → 2.1.331 → 2.1.332–2.1.334** 产品对齐（229 REACTIVE_COMPACT + **231 OAuth FLv** + **232 HAVE 43 / PARTIAL 2 / N/A 4** + **233 MCP v2 单栈 HAVE 14** + **234 quota auto-resume** + **235 HAVE 15 + analog 3 / N/A 1** + **236 HAVE 32 / N/A 1** + **237 HAVE 3** + **238 HAVE 39** + **239 HAVE 59** + **243 HAVE 49 / N/A 11** + **246 HAVE 59 / N/A 2** + **247 HAVE 31 / N/A 2** + **248 HAVE 47 / N/A 2** + **251 HAVE 65 / N/A 6** + **252 hotfix #1/#2/#4 HAVE / #3 N/A** + **283 leftover DualInk / plugin-eval fence / unique cloud+headless / gold `h1`/`yi`** + **289 classifier fail-open copy cleared (not a whole-tree English diff) / wrapable extras·paint empty / 遥测 BODY + Ivt 默认开** + **290–328 CLI/Ink/query/MCP/权限/沙箱/Code Mode/自动更新** + **331 工具注册表 / win-sandbox `srt-win` / embedded ALS·xproc / `Tool.create(deps)`** + **332–334 HAVE 443 / PARTIAL 0 / GAP 0（Mods Worker IPC·流式模型·内置插件、Tap Voice、Code Mode 334 preludes、`--instruction-dirs`、`plugin list --locked-off`、bundled skills 全量同步）**；官方无 2.1.230 / 无 240·241 bullets；**284–288 不单独 pack**）。**源码 / 构建版本以 `package.json` 为准**（当前 **2.7.312**；二进制 `MACRO.VERSION` 与包版本一致）；npm 已发布版本以 registry 为准，与 git tag 可能不同步。分 pack 金标以各 `official-*-checklist.md` 与 `cross-pack-residuals.md` 为准（README 计数过期时以那两份为准）。

#### densable 2.1.334（2.7.312）

**2.7.312**：全量对齐 densable **2.1.332 → 2.1.334**（443 HAVE / 0 PARTIAL / 0 GAP）——覆盖 Models/Compact/API/Gateway 与 4xx 探活、Tools/BashEditDiff/macOS Keychain 沙箱 CA、Code Mode 334 preludes 与批量编辑守卫、MCP/Daemon/Bridge/Session/CLI（`--instruction-dirs`、`plugin list --locked-off`）、Tap Voice 与 `placement: 'full'` 全屏渲染、Mods Worker IPC 流式调用/`$.model.stream`/`$.process.spawn`/内置插件（`cc-plugin-keep-awake`、`cc-plugin-hipaa-default`、`ui.tip` 等）及 `claude-api`/`claude-code-docs` 全量 bundled skills 资产同步。**不是** minify 1:1。

#### densable 2.1.331（2.7.311）

**2.7.311**：对齐 densable **2.1.290 → 2.1.331** 主线——CLI/slash、内置工具注册表、SettingsSchema、MCP OAuth/安全门、Ink/TUI、query/API/compact、权限与沙箱、CCR v2 / Bridge API v2、daemon/tasks、Windows `srt-win` 沙箱、多租户 embedded ALS/xproc 与 `Tool.create(deps)`；并加固 5 大引擎模块化、ComputerUse/SSH/Daemon Node 兼容、传输层/gateway/XAA、StorageV5 与 win-sandbox 生命周期。**不是** minify 1:1。

#### densable 2.1.289（2.7.289 / 2.7.290 / 2.7.291 / 2.7.292 / 2.7.293 / 2.7.294 / 2.7.295 / 2.7.296 / 2.7.297 / 2.7.298 / 2.7.299 / 2.7.300 / 2.7.301 / 2.7.302 / 2.7.303 / 2.7.304 / 2.7.305 / 2.7.306 / 2.7.307 / 2.7.308 / 2.7.309 / 2.7.310）

**2.7.310**：对齐运行时状态宿主与控制器模块化（`AppState`、`SessionEngine`、`SubmitController`、`TurnController`、`mainBootstrap`、`HeadlessControlPlane`、`query`/`hooks`/`api`/`mcp`）；移除非官方 `/poor` 与 `VaultHttpFetch`；补齐 `FileIndex`（`buildGen` + basename 索引）、`@ant/ink` `AppCallbacks`/`Dialog` keybindings 与 `BAT_THEME`、`prompts`（`memory_static` + `subagent_steer_delegation`）、`getNextPermissionMode` + `bypassPermissionsKillswitch` 与 `/provider` 切换修复。

**2.7.309**：Headless 控制面、sessionEffort、会话命令与构建检查对齐 2.1.289；补齐 `ui.render` 宿主、消息渲染、插件输入包裹与 TUI 面板；远程工具审批、Detached 排空、子 Agent 权限层与内置工具；Hooks 容错、插件宿主、MCP 身份边界与跨会话信封；后台任务注册表、GetTask 投递与 Monitor 流生命周期；`@ant/ink` Cursor、SearchBox 与 Vim 引擎。**不是** minify 1:1。

**2.7.308**：hooks、配置热更新与消息 UI 对齐 2.1.289。MCP 工具 hook / `postToolOutput` / Prompt·Agent·HTTP 执行器与 `AsyncHookRegistry`；settings 热更新 catch-up、managed drop-in、`fsWatchProbe`；`/resume` 无 uuid 不再崩溃，`<agent-message>` 信封只按行首剥离（避免用户粘贴误画成 Message from @agent），MCP 客户端优先 live、输入框按官方三门挂载、inbound 可点开。**不是** minify 1:1。

**2.7.307**：压缩耗时计时对齐 2.1.289：开始时间与耗时计算统一使用 `Date.now()`，修复 `Compacting conversation…` 始终显示 `0s`；重复开始事件保留首次起点，结束时清空。新增真实组件渲染与状态生命周期回归，普通回复的暂停计时保持原有行为。同时修正 Linux x64 / ARM64 musl 包的编译目标，生成使用 musl 加载器的二进制。

**2.7.306**：远程工具 this-send（hold/upload、`_host` 转发拒绝）与 inbound serve leftover（本机 announced worker：`tr`/`wAt`/`ye` extras、qoe 信封、Ze 生命周期、sequence 写回）；Host SDK 控制面 extras 与 ui_prompt.read/fill。print Host 仍拒 `remote_tool_call`。**不是** minify 1:1。

**2.7.305**：弹窗、设置页与工具卡片对齐 2.1.289。`/resume` 每次加载（含 Ctrl+A）都卸掉列表，只留 `Resume session` 和 `Loading conversations…`，数据到齐再换上列表；空列表用官方空态；搜索粘贴按光标插入；转圈跟随「减少动态效果」。**不是** minify 1:1。

**2.7.304**：全量深度对齐 2.1.289——Ink 渲染器与全屏虚拟滚动（`ScrollBox`/`VirtualMessageList` 视口锚点与空白帧消除）、对话流渲染管线与流式引擎、PromptInput/状态栏/Spinner/LogoV2、内置工具 UI/AgentView Fleet 面板/后台任务弹窗、权限审批弹窗/DialogHost/AskUserQuestion、斜杠命令与设置选择器、启动与退出/Onboarding/Trust/Feedback、插件管理 UI/Mods `functionHooks` 渲染宿主/权限规则/用量提示、Agent Team/子代理/防休眠与空闲返回/AwaySummary/Loop/Cron/Monitor 调度、Chrome Native Host 与 ACP 协议权限/流桥接、以及主系统与动态提示词/记忆/内置 Agent/Coordinator/Bundled Skills/21 个内置工具提示词 1:1 对齐；并修复 Gemini 1M 上下文超限（PTL）识别、流式 usage 回写与压缩重试截断。**不是** minify 1:1。

**2.7.303**：`/resume` 第一次加载只显示 `Resume session` 和转圈，会话列表等数据到齐再一次换上；没有会话时留在列表框里；已打开后再刷新不回到加载态。**不是** minify 1:1。

**2.7.302**：弹窗分隔线右端不再画通知后面的 `▔`。没有这个字形的字体会把它画成方块；通知文字仍留在蓝线上。**不是** minify 1:1。

**2.7.301**：提示行通知与插件 toast 对齐 2.1.289——effort / 剪贴板提示留在提示行，不再进角落盒子；全屏插件 toast 只进栈；更新成功提示在 compact 警告出现时让位；`/resume` 在 worktree 查找期间按 Esc 不再继续加载。**不是** minify 1:1。

**2.7.300**：2.7.299 重编。包版本与二进制里的 `MACRO.VERSION` 都是 `2.7.300`。内容与 2.7.299 相同。

**2.7.299**：289 leftover wrap——受管插件 Ejo 只有从 extraKnownMarketplaces 声明的目录原地读取才进 managed、`$.fs` LSe 按跨根判定拒绝网络路径、plugin agent 加载失败走 tengu_feature_bad、tool.call `settingsHooksOff` 跳过模块处理器、信任对话框 cancelFirst 默认停在 `No, exit`。**不是** minify 1:1。

**2.7.298**：289 leftover wrap——Lon heuristic quoted `&`、Ask `fge()` 提到 highlight Suspense 外、Cmy/tyy leftover Request `$e` Select、Host `yv` tot.scrollable `bJ` + `variant:"bottom"` vh、W7/wne elicitation Host + Dhr `place`/`holdsTop`。**不是** minify 1:1。

**2.7.297**：289 leftover wrap——DualInk jye 队列 send-now、`/ultraplan` slash + jj/C$t screening、DualInk `a()`/`FPe` + MDM mee/Asr、workshop `A().authoringProgress`、YOLO 17/72/1、bash Cmy/Xs、leftoverQrr 槽位迁 `le().clientDataCacheSlots`、leftover `Rh` QKr/g4o/E6t、zu/Tqe modelFacts、plugin VLr + inbound D7 @202257989。**不是** minify 1:1。

**2.7.296**：server-classifier 产品面——`RequestLatches` nte/tao、`YOe`/`_po`/`TZe` 解析袋、`Lj` 运输 + `MV` provider、`T6e`/`R6e`/`UTt` safeguards 重试、`Ya` 上下文与 query/claude 接线、`Y7o` 连续 unavailable hold + `O7o` 计费 notice。**不是** minify 1:1。

**2.7.295**：全屏 `tot` 对齐官方只 `$l(qe)`（`$e` / `abovePrompt` 高度）。2.7.294 extra 的 `void useMeasured(readScrollBoxYogaHeight)` 在 spinner 每帧 yoga 时把 float 余高抖起来，leftoverGs 清掉 `flexGrow:1` 空白区。**不是** minify 1:1。

**2.7.294**：DualInk `fullRepaint` live getter + leftoverGs `R` 损伤标记 + write-after `prevFrameContaminated=!1`、FleetView `ads()` `WT_SESSION` 全量重绘、全屏 `tot` `$l`（`useMeasured`）测量钩子并在弹窗（如 `/resume`）收起时同步 `ScrollBox` Yoga 视口高度。**不是** minify 1:1。

**2.7.293**：289 UI 目录/选择器/slash 面——`/config` Gi/qi + Auto-compact W2 + remoteHomeSettings gcn、Settings Stats、`/agents` 移除向导、slash 隐藏 `/mode` `/monitor`、历史搜索范围、模型选择器 Enter 默认 / `s` 仅会话 / `[1m]`、Effort 面板、Help、主题勾选、全屏 upsell、轮次动词哈希 + 本地命令 ANSI、空框 `?` 与 liveValue 拒绝写入；另加本地流式预览孤 ● 裁切（`●` 绝对定位 + overflow 按列高裁，官方到 2.1.312 仍会画）。**不是** minify 1:1。

**2.7.292**：leftover 289 wrap——Agent kLo + Co `lucky_cerf`、writeGuard 去掉 unique English、refreshTools 后不重建 systemPrompt、Goal 产品拆除、spinner Next keep-previous（`#k` 读失败保上一份 + `Cn` 主会话 trim/`truncate-end`）。**不是** minify 1:1。

**2.7.291**：对话流 first-paint 对齐 gold `wb`/`qd`/`Ab`——`onLayout:ut` + `subscribeLayout` LayoutPass（yoga 之后），拆掉 analog `needsViewportWake` microtask。整棵 VML **不是** minify 1:1（overscan `l0` / `ja=300` / `$a` 仍 extra）。

**2.7.290** hotfix：`ReplDiffPanel` Obe latch `useEffect` 漏 import，resume 挂侧栏时 `RootREPLBoundary` 报 `useEffect is not defined`。

对照 gold SEA `/tmp/official-289/package/claude`。classifier fail-open copy cleared（**不是**全树 unique English 核对）；wrapable extras/paint **empty**。含 print extras / poll_events / agent.spawn、Mods functionHooks+panes+viewport、Ink DualInk/Tyn、MCP reconnect-all、artifact `D()` withhold、遥测发送管线 **HAVE** + **`Ivt` 默认开**（未设置 `DISABLE_TELEMETRY` → `default`；非空含 `"0"` → `no-telemetry`）。**不是** minify 1:1。N/A / Drop：Desktop overlay、`registerBandFieldBridge`、minify 公开名、enterprise 控制面。不 pack 284–288。

#### densable 2.1.251 leftover（2.7.53 / 2.7.54 / 2.7.55 / 2.7.56 / 2.7.57 / 2.7.58）

叠在已入库的 **2.1.248** + **2.7.52 #13 `GMt` hotfix** 上。对照 `docs/upstream-extraction/v2.1.251/official-251-checklist.md`（**HAVE 65 / PARTIAL 0 / GAP 0 / N/A 6**）。含 daemon attach probe（Rlt/bv）+ KW detach / per-screen `#s`、eBt/`Mn=200`、file-tool O_NOFOLLOW、RC `policy_disabled`、Chrome 权限管道、teleport `startupFailure` 等。N/A：Desktop / 云 / 体积 / VSCode。不 invent `onAttachRequest` / `BackgroundGesture` / fd 祖先循环 / `Jh`/`cT`。

#### densable 2.1.251 #13 hotfix（2.7.52）

叠在已入库的 **2.1.248** 上，**当时不是** 251 leftover 整包。thinking off + xhigh/max **不再 client throw**；gold `GMt` 钳 outgoing `{type:"disabled"}`；`Du`/`Ln`/`i5n`；mechanical `sX` / MCP host。不 invent `artifact_comment_triage` / classifier `Vm`。`Ge` persist writer 不在该 hotfix。

#### densable 2.1.248 对齐说明（2.7.51）

对照文档：`docs/upstream-extraction/v2.1.248/official-248-checklist.md`（**HAVE 47 / PARTIAL 0 / GAP 0 / N/A 2**）、`cross-pack-residuals.md`。叠在已入库的 **2.1.247** 上。**勿折入 249+**；不 invent 云容器凭证 / VSCode 宿主 / `workflow-authoring` skill 正文。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **#1 restricted** | `--restricted` / `CLAUDE_CODE_RESTRICTED` + leftover LaunchOptions / SettingsSource bags | `Cwn`/`GC` ≠ `Yk`；不 invent Yt / pinned wrappers |
| **#16 / #23 / #24** | AgentView.refresh + Fh 缺字段；官方 Claude.ai connector 分类；headersHelper 401 重跑 | 不 invent 第二份 Fh/rp；不 invent oauth toast |
| **#40 workflow-authoring** | SEA `pXt` + playbook slim；bundled skill 注册 | 不 invent skill 正文 |
| **#32 / #39** | N/A 云凭证 / VSCode | 同缺 = 对齐 |
| **其余 #2–#31 #33–#38 #41–#49** | HAVE（以已锁 SEA 体为准） | changelog 超卖不 invent |

#### densable 2.1.247 对齐说明（2.7.50）

对照文档：`docs/upstream-extraction/v2.1.247/official-247-checklist.md`（**HAVE 31 / PARTIAL 0 / GAP 0 / N/A 2**）、`cross-pack-residuals.md`。叠在已入库的 **2.1.246** 上。已随 **2.7.50** 发；现叠进 **2.7.51**。**勿折入 249+**；不 invent 云宿主 / hook MB / `/share` alias。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **#1 SendFeedback** | leftover `/feedback`/`/bug` 拆开 + `jr`/`Dfs`/`Ri`/`Nfs` + `Lfs` `DE`=`validateStorageKey` | `ye`/`Ht`/`Jt` 无体 = 对齐；不偷官方 `share` alias |
| **#8 / #19 / #25** | `lre` leftover；`Yjo` aside；`n0c`/`k` 打印 | 不 invent MB / stderr cap |
| **#23 / #24** | N/A 云宿主 | 同缺 = 对齐 |
| **其余 #2–#22 #26–#33** | HAVE（以已锁 SEA 体为准） | changelog 超卖不 invent |

#### densable 2.1.246 对齐说明（2.7.48 / 2.7.49）

对照文档：`docs/upstream-extraction/v2.1.246/official-246-checklist.md`（**HAVE 59 / PARTIAL 0 / GAP 0 / N/A 2**）、`cross-pack-residuals.md`。叠在已入库的 **2.1.243** 上。**2.7.48** 收 246 CLI 产品面，**2.7.49** 全平台重编；官方无 2.1.244 bullets，**勿折入 245 glibc**。247 进 **2.7.50**，248 进 **2.7.51**；**勿折入 249+**。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **#1 / #42** | wildcard allow `valid:true`+warning；dangling `&&`/`\|\|` → ERROR → ask | 不改成 deny |
| **#4 / #6** | `rg`：`F` 中止并 `x=null`；sticky / 大距离滚动只清 freeze | 勿改 `MAX_MOUNTED` / overscan；sticky 中止不清 `x` |
| **#16 / #18** | worktree 无 `CLAUDE_BASE` / 锁读失败 keep；plugin cache SHA 去重 | `blu` 不调 `Slu` |
| **#22 / #52** | `/reload-plugins` 计 `skills/*/SKILL.md`；`/cd` apply-now；官方 false 点传 `applyStagedInstalls: false` | `/cd` `ft` 不传 replace |
| **#44 / #45 / #54 / #55** | withhold misrouted cred；`decodeJwtExpiry`；abort 仍 yield `max_turns_reached`；GJn 已 yield `server_error` | 勿 invent JWT `jp` / 第二条 yield |
| **storageV5** | `qb` 空壳 + pin `UF(e=qb)` | CLI 不自动 `qF` |
| **N/A 2** | #39 #59 官方 installer | 同缺 = 对齐；不 invent |

#### densable 2.1.243 对齐说明

对照文档：`docs/upstream-extraction/v2.1.243/official-243-checklist.md`（**HAVE 49 / PARTIAL 0 / GAP 0 / N/A 11**）、`cross-pack-residuals.md`。已入库，与 246 同发 **2.7.49**，现随 **2.7.51** 继续发。官方无 2.1.240/241 bullets，**勿折入 245+**。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **#24 WIF** | `y`/`pe`/`me`/`H`/`Ee`/`lt`：user_oauth fail-closed；OIDC env-quad fail-open；`lt` 清 TokenCache + 记 last-issued（非 disk） | 不 invent JWT-org / Sentry / `jwo` |
| **#11 MCP `-p`** | 远程 MCP 断线 peek/detach 后重连；`peekSettled===w` 才 apply | 不与 239 #15 混 |
| **#13 / #14 auto-mode** | 空 cache `gb-before-mode`；disk killswitch recheck；xml_s1 每次 fetch 重置墙钟 | latch `ASe=$O=null` 永不命中 |
| **#55 / #56 RC** | poll 404 remint ≤3（同 `environment_id`）；`BridgeFatalError` rejected | crash+idle 404 走 `yt`，不 invent sticky `crashedSessionIds` |
| **#19 / #33 / #53** | urlOutdent 前几列；Ctrl+[ vim ESC；macOS Finder `request_access` | — |
| **#26 / #35 / #36** | hook-if 命令替换回退；sandbox exit 0 仍带 violations；usage persist 无 invent ISO 窗 | — |
| **#39 / #44 / #57** | Chrome 稳定 launcher；org env pin（无 JWT）；inbox 首行 30s deadline | — |
| **N/A 11** | VSCode 四条 + Desktop CIMD + 云 mid-turn + 官方 installer / heap_gc | 同缺 = 对齐；不 invent |

#### densable 2.1.239 leftover 对齐说明（2.7.47）

对照文档：`docs/upstream-extraction/v2.1.239/official-239-checklist.md`（**HAVE 59 / PARTIAL 0 / GAP 0**）、`cross-pack-residuals.md`。叠在 **2.7.46**（236–238）之上。**2.7.47** 把 239 leftover 与 236/234 收口一并进仓：`@synced` hydrate、artifact auto-react、NMs permission Host、plan-resume 硬门、核心壳 + 账本；另含本机 Multi-API 窗口表与 Win32 标题解粘（**不是** densable 1:1）。官方无 2.1.240/241 bullets，勿折入。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **#4 云同步插件** | `@synced` + 磁盘 hydrate + `setSyncedPluginDirs` | 默认 `CLAUDE_CODE_SYNC_PLUGINS` OFF（官方 opt-in）；不 invent cowork 店 |
| **#13 plan resume** | resume 跑 `y_u` / `applyPlanModeResume`；**continue 硬门不跑**（`skipPlanModeResumeBecauseContinue` / `Jqy`）；print `--continue` 不调 `applyPrintPlanModeResume` | 不 invent 云端 CCR E2E / `EaT` / RCS store |
| **artifact auto-react** | watch / reply / relay + parse5 + `MonitorWsTask` | 不 invent 云端 artifact host |
| **NMs permission** | permission Host 拆分（`NMs`） | 不 invent VSCode host |
| **#44 / #56 CRI** | `createCriPolicyPrecheck` 接 `buildFetch`；`Ohu`/`G1s` NO_PROXY | 官方无本地 cri writer / `KFy` hosted MITM — 同缺 = 对齐 |
| **#59 VSCode usage** | CLI SEA 0 hits | 不 invent VSCode banner |
| **236 收口** | 删 tip invent `goalIdleArmGeneration`（cancel = `clearTimeout` only） | 不把 generation gate 加回来 |
| **234 leftover** | anthropic profile / OIDC / oRr「Run /login」 | 不 invent storageV5 |
| **本机（非 densable）** | Win32 Terminal 标题 40ms 解粘；DeepSeek / Grok / Kimi 上下文窗口表 + 国内 DeepSeek vision-exp 行 | 官方 SEA 无此 delay / 无 Multi-API 表 |

#### densable 2.1.236–2.1.238 对齐说明（2.7.46）

对照文档：

- `docs/upstream-extraction/v2.1.236/official-236-checklist.md`（**HAVE 32 / PARTIAL 0 / N/A 1**）
- `docs/upstream-extraction/v2.1.237/official-237-checklist.md`（**HAVE 3**）
- `docs/upstream-extraction/v2.1.238/official-238-checklist.md`（**HAVE 39 / PARTIAL 0 / GAP 0**）

叠在 **2.7.45**（235 + 234 quota）之上。**2.7.46** 一次收口 **236–238** CLI 产品面，并把官方 238 SEA 仍保留的 **234 leftover**（stale Enter `qvm`/`hSl`、SendMessage `to` 300/`searchTruncated`、sessionRestore `GGc`、session persist、markdown `d0l`、marketplace allowlist）按金标接回。发版时 README 曾写 236 PARTIAL 12 / 238 PARTIAL 5；**之后本机合同收口为 HAVE**（live E2E / chrome UI 不另开缺口）。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **236** | `ANTHROPIC_DEFAULT_MODEL`、SendMessage `notify_when_idle`、sandbox `**/.env` deny、fullscreen 单次失败回退 classic、goal idle check-in（已删 tip invent `goalIdleArmGeneration`）、`/model` `LFh`/`sgM`、slash `Did you mean`、REPL SIGTERM | **#33 VSCode host a11y N/A**；`#10/#24` 与官方同缺独立针 = 对齐 |
| **237** | gateway/custom baseURL `canMarkApiSystem`；内置 **Concise** output style；`isOutputLineTruncated` `r7` typeof+wrap | **不** invent Proactive |
| **238** | `keybindingFlavor` readline、marketplace/MCP `headersHelper`、runner defer-shutdown / Proxy-Authorization、isolation `work-tree-elsewhere`、RC Stop/sign-out/403、update check 10s、`⊘ Disabled` 等 39 HAVE | live E2E / chrome UI 不 invent；**不** leftover #3 `identity_changed` / G0S / storageV5 |
| **234 leftover** | stale Enter 续跑、`to` 单行+300、`searchTruncated`、UNC/NT 拒 chdir、session persist + `permissionRecheck`、markdown href/表/HR | 不 invent G0S unknowable-rescan |

#### densable 2.1.234–2.1.235 对齐说明（2.7.45）

对照文档：

- `docs/upstream-extraction/v2.1.235/official-235-checklist.md`（**HAVE 15 + analog 3 / N/A 1**；官方 19 条。analog = 注脚，不是缺口）
- `docs/upstream-extraction/v2.1.235/changelog-2.1.235.md`、`progress.md`
- 邻版：`docs/upstream-extraction/v2.1.235/changelog-2.1.234-neighbor.md`（quota auto-resume 等 tip 已有）

叠在 **2.1.233**（npm **2.7.40–2.7.44**）之上。**2.7.45** 一次收口 **2.1.235** CLI 产品面（#1–#18）+ tip 已有 **2.1.234** quota auto-resume，并补 adversarial 残留：**C1** Edit/Write `contentWithheld`、**I1** cloud-session RC 门；另含 CLI IDE bridge `uSm` 与 quota rearm `HEv=2`（非 checklist 主行）。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **输入 / 渲染** | #1 `settings.spellcheck` underline-as-you-type；#3 md-list OIl=32 + hanging；#4 multiline highlight 偏移；#8 slash `oX` 解 `&amp;|&lt;|&gt;`；#15 vim `savedCursorOffset`；#16 dialog `getFocusedValue` 同 tick | spawn env / cleanup residual 见 checklist |
| **权限 / Agent** | #5 Shift+Tab `confirm:cycleMode`（comment 开→折叠字段）；#6 omit `subagent_type` + GP 不可用明确错误；#7 notebook `contentWithheld`；#12 `suppressAlwaysAllowRule` + grant 覆盖一致；**C1** Edit/Write B7S withhold（`GFt`/`sRe`，one-time-only） | UNC network withhold 仍 Windows-only（同 #7 residual） |
| **工具 / 上下文** | #2 LSP `hasEverConnected` latch；#9 update footer `failureHint`；#10 `showExpandedTodos` 持久化；#11 cloud bg delta poll；#13 embedded rg **15.0.x 新于** SEA 14.1.1（patho fail-fast + `-m/-A/-C`）；#14 autocompact-off hint；#17 SendMessage `message_too_large` | **禁止** rg 15→14 / JS fake fail-fast；sidecar≠SEA argv0 仅笔记 |
| **RC / IDE** | #18 `claude rc`↔interactive enterprise-gateway 同门；**I1** `CLAUDE_CODE_REMOTE`/`mX` cloud-session 拒绝串；**uSm** CLI IDE bridge 14 gates + survey/nudge 路由 | **#19 VSCode host focus N/A**（invent-ban）；不 invent gateway / Desktop·cloud handoff |
| **234 邻版 / rearm** | tip **2.1.234** quota auto-resume；rearm `REARM_CAP=2` + xxi same-family | 不 invent storageV5 / overage_included 客户端 |

#### densable 2.1.231–2.1.233 对齐说明（2.7.40 → 2.7.43；2.7.44 产品补丁）

对照文档：

- `docs/upstream-extraction/v2.1.231/official-231-checklist.md`（**HAVE 1** + cup/r8o residual）
- `docs/upstream-extraction/v2.1.232/official-232-checklist.md`（**HAVE 43 / PARTIAL 2 / N/A 4**；官方 49 条。`#14/#43` = 233 回滚账，tip=现行官方）
- `docs/upstream-extraction/v2.1.233/official-233-checklist.md`（**HAVE 14** + verify-only/pre-exist；**N/A 3**）

叠在 **2.1.229**（npm **2.7.39**）之上。**2.7.40** 一次收口 231→233（含 232 review residual：G7 `cse_*`、thinking-only re-stream、ERA 探测、remint 接线）。**2.7.41** 补齐 MCP v2 残留类型迁移：全量 method+params `setNotificationHandler`（channel/IDE/VSCode/print）、`ctx.mcpReq`、elicitation complete 守卫顺序、以及 `mock.module` 进程全局污染隔离。**2.7.42** 收口 tools/list 边界与 residual cast：`listToolsResult`、`createSdkMcpServer`/`tools/call` densable 路径、`k0i` implements、channel origin。**2.7.43** 审查收口：thinking-only cost credit、G7 `cse_*` abandon clear、`epoch_stale`-only Ot；OpenAI/Grok/Gemini catch 走 `getAssistantMessageFromError` 使 PTL 进 reactive compact。**2.7.44** teammate 默认模型：unset/null 跟随 leader / `ANTHROPIC_MODEL`（Opus 仅兜底），并转发 Anthropic 模型 env pin。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **231 OAuth** | MCP 预注册 client（Slack 等）redirect：**JFr=`localhost`**（listen 仍 `127.0.0.1`）；preferred-port 复用；`preserveClientRegistration`；custom `redirectUri` 不启 localhost listener | **覆盖 229 #12** 的 `127.0.0.1` 主机名。**redirect host ≠ listen host** 故意分离；勿按 229 清单回写 |
| **232 Agent / 跨会话** | fork 产品默认 ON（runtime gate，非 compile `FORK_SUBAGENT`）；`@` peer mention；SendMessage 裸名直达；本机 session 名唯一；Dialog expiry / 跨会话 inbound 策略 | 完整 cloud sessions / inProcess team-file 不 invent |
| **232 安全 / 市场** | GitLab token 家族脱敏 + `glab` 路径保护；marketplace 别名；GitLab nested subgroup clone；PS `PSDefaultParameterValues`；nested git 独立 trust；UDS socket dir 硬化 | **#10/#11/#22 gateway、#45 Cowork N/A** |
| **232 RC / 流** | remint ~30min / Ls+Hde/gzp；G7 teleported + `cse_*` 失败重连保留；thinking-only re-stream（Po=1/sr=2）；stream idle→`api_timeout`；mTLS 热更；region sanitize | 真网 e2e remint harness 非默认 |
| **232 其它** | MCP connect timeout（y0/Obf/ERA/probe）；sandbox.ripgrep 仅 user/managed/`--settings`；plugin install 先 refresh；`/code-review` high+ bg；OpenAI/Grok max prompt length→PTL | — |
| **233 MCP v2** | 产品路径 **`@modelcontextprotocol/client@2` + `server@2` 单栈**（listen reopen/park、BVa probe、string handlers、`mcpServerKeyHash`）；类型 re-export v2；auth 结构守卫 | **不 invent apps gateway**；agent-sdk 传递依赖仍可能带 sdk 1.x |
| **233 硬化 / UX** | cgroup `TOOL_MEMORY_LIMIT`；`WEBFETCH_CACHE_TTL_MS`；参数二次展开哨兵；`\??\` UNC；bare skills validate；`/effort` 读屏列表；Todo/Tds opt-in；GitHub tip 非 GH 隐藏；`cd && >` discard 目标 | — |
| **233 官方回滚** | **回滚 232 Cygwin symlink 写门 + Bash `< file` 产品门**；`TREE_SITTER_BASH` 不进 DEFAULT；`validateInputRedirections` residual 保留勿产品调用 | 待 densable narrower 版再接；**勿为 checklist 默认开回** |
| **Feature 默认** | 继承 229：**REACTIVE_COMPACT** + UDS/LAN/TEAMMEM/KAIROS 外围 ON | collapse/snip 仍 OFF；`ULTRAPLAN` 已产品拆除；`FORK_SUBAGENT` compile 仍 optional |

#### densable 2.1.229 对齐说明（2.7.39，已并入）

对照文档：`docs/upstream-extraction/v2.1.229/official-229-checklist.md`（**HAVE 27 / N/A 5 / GAP 0**）、`changelog-2.1.229.md`。叠在 **2.1.228** 之上。**2.7.39** 在 229 产品线上补了 **DEFAULT_BUILD `REACTIVE_COMPACT`**（长会话 413/PTL withhold + try 恢复；**不含** CONTEXT_COLLAPSE / HISTORY_SNIP）与 densable **ex / Jsa / Rhe** 门控。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **上下文 / PTL** | #20 messages-only >32MB `request_body_over_limit`；#25 Ysa/bua「automatic compaction failed」；**`REACTIVE_COMPACT` 产品默认 ON**；try 经 densable **ex()**（=`isAutoCompactEnabled`）+ **Jsa**（source/$Ir/yAt）+ **Rhe**（remote GB） | **CONTEXT_COLLAPSE / HISTORY_SNIP** 仍 OFF；precompute swap 未 ship |
| **OAuth / 归因 / 1M** | #12 本 pack 曾落 MCP OAuth `127.0.0.1` 主机名；**tip 现码 = 231 `localhost`**（listen 仍 `127.0.0.1`）；#10 attribution `ignoreEnvOptOut` + auto-mode force；#11 subscriber 1M 仅 first-party/unix socket | 勿按 229 行把 tip 改回 `127.0.0.1` |
| **SHR / Windows** | #2 server launcher hooks；#23 GCM fail-fast；#29 win32 强制 `--base-dir`；#22 managed-mcp exclusive soft-skip | — |
| **插件 / 列表 / 流** | #4 marketplace `command`+`link`；#5 ListAgents offline/cloud；#6 VirtualMessageList keys；#16 plugin in-use markers | — |
| **工具 / 路径 / 空白** | #7 safeToolInput non-string；#8 ProgressBar/MarkdownTable clamp；#9 Windows `\\?\`/UNC strip；#19 stream-json blank gate | — |
| **工作流 / 其它** | #17 host cores 并发；#24 prefix stagger；#26 IPv6 doctor；#27 login OAUTH 复告；#28 commit-push-pr deny；#13/#14/#15/#18 RC/GH/diagnostics/cron | **#3** SSE host ping、**#21** Desktop OTEL、**#30–#32** VSCode **N/A** invent-ban |
| **Feature 默认** | **REACTIVE_COMPACT** + UDS/LAN/TEAMMEM/KAIROS 外围 ON | collapse/snip 仍 OFF；`ULTRAPLAN` 已产品拆除 |

#### densable 2.1.228 对齐说明（2.7.37，已并入）

对照文档：`docs/upstream-extraction/v2.1.228/official-228-checklist.md`（**HAVE 17 + PARTIAL 1 / GAP 0**；#12 core-only）、`changelog-2.1.228.md`、`cross-pack-residuals.md`。叠在 **2.1.227** 之上（中间 223–227 已并入 git；本 npm 线一次收口到 228）。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **Ink / 输入** | layout fault 立即 re-layout + reportLayoutFault*；**kTd** text 仅 whole-token SGR/X10 re-ESC；incomplete CSI 在 tokenizer buffer / NORMAL_TIMEOUT flush | 不 invent pendingSgr/absorbMm/2-param KE empty；KE progressive sinks = local delta |
| **Windows / SHR** | `uio` parent-of-Git where 过滤；checkout hook 非 push 跳过 + warn；follow-up hold + `countNonMonitorTasks`；emit→clear densable 序 | 不 invent clear-first / re-arm idle |
| **UDS / LAN / RC** | `key_publish_failed` 启动硬失败 + `CLAUDE_CODE_MESSAGING_TOKEN`；LAN TCP pre-auth + timing-safe；RC reattach owner meta / noHistoryBackfill；left-arrow stash bridge | 不 invent dual UDS token / pairing code |
| **技能 / 工具 / 云** | syncedSkills harden core（shadow/sanitize/no `!`/`@`）；Write/Edit Jqy/MCt + l8t `errorCode:13`（validateInput+call）；Vertex fail-fast + Bedrock GKd 接线；St mid-turn attachments | #12 **core only**（无完整 claude.ai ingest）；#3 `/tui` 仅 Bxa `--model` pin |
| **其它** | cleanup 保 memory；plugin symlink 不 orphan；marketplace ssn whole-entry；title ◐/◑；auto-mode 去掉 expensive 句；cross-session from-name；PR 本地订阅 store | **223 #3 teleport** invent-ban；**221 #12** DEP-HAVE（srt） |
| **Feature 默认** | **UDS_INBOX / LAN_PIPES / TEAMMEM / KAIROS 外围** DEFAULT_BUILD **ON** | `ULTRAPLAN` 已产品拆除；`tengu_ccr_bridge` 不默认 true |

#### densable 2.1.222 对齐说明（2.7.36，已并入）

对照文档：`docs/upstream-extraction/v2.1.222/official-222-checklist.md`（**HAVE 21 / GAP 0**）、`changelog-2.1.222.md`。叠在 **2.1.221** 之上。**2.7.36** 在 222 发布线上修了 streaming residual：collapsed 工具组后的空 `●`（`hasContentAfter` 去掉 invent 的 `||streamingPreview`；whitespace / strip-empty 不画 XEl）。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **worktree / 权限** | 全会话 worktree isolation fences（file edits + Bash）；PreToolUse auto-allow 不绕过 `requireCanUseTool`；SendMessage auto-mode classifier；`disable-model-invocation` 请用户跑 skill | — |
| **流式 UI / 可靠性** | UNf/BNf/WNf/Qci streaming store；salvage 在 pH.clear 保留；close-after-complete 不误报 mid-response；gateway keep-alive ping；preflight proxy + 10s 超时；file watcher error teardown；SR EOL 删除；**2.7.36：空 streaming `●` / 假 past-tense “Ran N…”** | — |
| **RC / 设置 / host** | `remoteControlAtStartup`：project/local 不能开、可关；`flagSettings` + `projectSettingsAliasesUserSettings`；host model overlay 优先于 stale managed-settings | — |
| **工具 / 成本 / git** | MCP 份额仅计真消费；SendMessage summary 截断；tool-gone 仍展示；post-push PR link；raw git diff `--no-textconv`/`--no-ext-diff`；agent 族别名 step-down | — |
| **Feature 默认** | **ULTRAPLAN** 产品拆除（命令 / 对话框 / ccrSession 已删，不是 `FEATURE_ULTRAPLAN=1` 残留门） | **UDS_INBOX / LAN_PIPES / TEAMMEM** 默认 ON（2026-08-12）；**KAIROS 外围** channels/push/webhook 默认 ON |

#### densable 2.1.219–2.1.221 对齐说明（2.7.37，已并入）

对照文档：
- `docs/upstream-extraction/v2.1.219/official-219-checklist.md`（**HAVE 24 / GAP 0**）
- `docs/upstream-extraction/v2.1.220/official-220-checklist.md`（public 1 行 N/A + SEA residual **HAVE**）
- `docs/upstream-extraction/v2.1.221/official-221-checklist.md`（**HAVE 35 / GAP 2 / N/A 2**）

叠在 **2.1.218** 之上。**历史 snapshot 叙述（见下表「故意不扩」列）**：旧文曾写 #10 constructor / #12 large-upload TLS 为 GAP。**现状**见 `docs/upstream-extraction/v2.1.221/official-221-checklist.md` 与 `cross-pack-residuals.md`：**#10 HAVE**（API-request null-proto/hasOwn；registry plain densable 1:1）；**#12 DEP-HAVE**（sandbox-runtime，非 CLI invent）。#1 VSCode Focus view / #38 gateway model 400 仍为 **N/A**。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **2.1.219 模型 / caps** | Opus 5 catalog（EHl/ON）+ 1M picker「Opus (1M context)」；nest depth 默认 3（hazel_trellis）；`workflowSizeGuideline`；stream-json nested `--forward-subagent-text`；Fable credits stale cache | — |
| **2.1.219 权限 / hooks / UX** | `sandbox.network.strictAllowlist`；`DirectoryAdded` hook；init `mcp_server_errors`；GIT_BASH basename 校验；Vim ← empty→agent view；SR 后缀 append；RC endpoint 点名；MCP policy `${VAR}` | — |
| **2.1.220 residual** | `isEntitlementOverlayUnavailable` / entitlement deny-set；`entitlement_blind` 遥测；blind opus-5 → opus-4-8 替身 | 官方 public 无逐条 product list（N/A） |
| **2.1.221 安全 / 权限** | sandbox credential `mode:"mask"`；zsh `[[ ]]` unquoted `&`；**PowerShell 引号路径 pWo fail-closed ask**；Bash U5e/cle `bareAssignmentNames` 全量（for 危险集 / declaration 旗标 / Pws·uVu）+ ZRu 只读 bare 字段；**#10 constructor API-request HAVE**（null-proto/hasOwn） | **#12 large-upload TLS** = **DEP-HAVE**（srt，非 CLI locus）；勿当 open GAP invent CLI handler |
| **2.1.221 会话 / 插件 / UI** | prompt-audit；session title sanitize；Vim yank 共享 / undo-to-empty；plugin install catalog refresh + reload 清 notice；`/status` session kind；Stats cache 分解；ultrareview no-branches；bg commit/draft-PR policy；Vertex ToolSearch native wire | **#1 VSCode Focus** N/A；**#38 gateway** N/A |
| **Feature 默认** | 构建默认 feature 集见 `build.ts` | **UDS_INBOX / LAN_PIPES / TEAMMEM** 默认 ON（2026-08-12）；**KAIROS 外围** channels/push/webhook 默认 ON；**ULTRAPLAN** 仍 OFF |

#### densable 2.1.218 对齐说明（2.7.33，已并入）

对照文档：`docs/upstream-extraction/v2.1.218/official-218-checklist.md`（**HAVE 35 / N/A 1 / GAP 0**）、`changelog-2.1.218.md`。叠在 **2.1.217** 之上。**禁止**写「36/36 solid HAVE」— #9 官方 gateway spend metering 为 **N/A**（go-hare 不发 gateway）；CLI cousin `application-inference-profile` 另计 HAVE。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **code-review / ultrareview** | `/code-review` bg subagent + stacked slash；`/code-review ultra` 非交互 cloud；`/ultrareview` 描述性参数 + 无效参数反馈 | — |
| **a11y / 输入** | SR 删除播报；VoiceOver 末尾空格；plugin/settings `declareCursor`；多行粘贴 Ctrl+J→换行；← 确认 + AgentView Esc 回原会话 | — |
| **权限 / auto-mode / sandbox** | dangerous-rm/`&`/Win path circuitBreaker；plan+auto RO Bash→classifier；sandbox IDE 命令 fail-closed；agent frontmatter hooks 需 workspace trust | — |
| **会话 / 引擎** | Host teardown phantom turn + sticky permissionLayers；假 interrupt 抑制；fork `logical_parent_uuid`；prompt history race；overflow 重试 + Ctrl+B shell caps | — |
| **云 / 远程 / IDE** | Bedrock setup assume-role/partition/proxy；CCR closed-gate 停 heartbeat；IDE selection mid-emoji + sibling_context_error；PR link flush 2s | — |
| **frontmatter / 技能 / 信任** | agent 名禁 `:`；fork skill 默认 background；布尔 yes/no/on/off/1/0；plugin `--config KEY=VALUE`；`/deep-research` 仅手动；trust 标 repository root + RC multi-env Add-server | **#9 gateway metering** N/A |
| **Ink / Agent Views（发版加固）** | skipSyncMarkers；unmount 不写 paused previous-output；无 empty-frame skip；Esc= densable JH done + O7 `suppressResumeHint`（不 attach-origin 黑屏） | UDS/LAN/TEAMMEM 默认 OFF |

#### densable 2.1.217 对齐说明（2.7.32，已并入）

对照文档：`docs/upstream-extraction/v2.1.217/official-217-checklist.md`（**HAVE 20 / GAP 0**）、`changelog-2.1.217.md`。叠在 **2.1.216** 之上。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **Caps / 预算** | concurrent subagents 默认 20；nested depth 默认 1（`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` / hazel_trellis）；`--max-budget-usd` halt bg subagents | — |
| **paths brace** | frontmatter brace budget（Xug=1000 / Jug=4MB）；超限 unexpanded + warn | — |
| **Hyperlink / tips / login** | `FORCE_HYPERLINK`；frontend-design tip 终身 ≤3；login-expiry 警告 3 天 | — |
| **emoji** | shortcode typeahead + `emojiCompletionEnabled` | — |
| **bg isolation #5** | cwd 符号链接 canonicalize（`eq`/`N6g`/`XNe`/`hsr`）；Shell `context_lost`→`worktree_gone`→VRu→bash ZRu；`bareAssignmentNames`+YPg/FJi/tLg；Write e7 / Edit·Notebook e12 | **U5e 解析失败本地更严**（`parse-unavailable` fail-closed，非 densable 空 simple） |
| **可靠性** | transcript writer ENOSPC；MCP truncate 不回灌 full；Opus 4.8 Bedrock 1M；SR 启动 quiet；managed OTEL endpoint 统管；malformed attachment resume；attach footer gap；Win absolute taskkill | UDS/LAN/TEAMMEM 默认 OFF |

#### densable 2.1.216 对齐说明（2.7.31，已并入）

对照文档：`docs/upstream-extraction/v2.1.216/official-216-checklist.md`（**HAVE 38 / N/A 1 / GAP 0**）、`pack-report.md`、各 extract。叠在 **2.1.214/215** 之上。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **Sandbox** | `sandbox.filesystem.disabled`（跳过 FS 隔离、保留网络 egress）；credentials 一等公民 | — |
| **长会话 / 归一化** | message normalize 二次方优化（Map + cursor）；`/context` 超窗警告；失败 compact 标 error | — |
| **Auth / auto mode** | OAuth 401 sideQuery 重试；AskUser free-text 中立措辞；Chrome 缺 scope 403 循环；MCP re-auth 不提前吊销 | — |
| **worktree / bg** | git 隔离（防 `git -C`/`GIT_DIR` 指回 shared checkout）；foreign-repo resume；无 git worktree 可删；daemon `stop --any` 不误杀；resume agent identity；bg startup cancel 免疫 interrupt | — |
| **权限 / Shell / PS** | list/negation redirect；Win 网络路径 RO 弹窗；非 ASCII 词边界；PS 不可见 Unicode；git/gh 参数加强 | — |
| **UI / 会话 UX** | @-mention/hooks/vim paste/statusline/resume-picker；Esc-Esc rewind；agent list Ctrl+X 删除；GUI 编辑器 handoff；fullscreen dialog/config/footer；skill 菜单热刷新；plugin skill 前缀；fork 一行确认 | — |
| **其它** | `/rewind` 不经 symlink/hardlink；ultrareview 体积/empty-diff；spend-limit reason；telemetry user_abort；needs-input park；dataviz palette；cloud interrupted turn re-run | **#39 VSCode RTL** N/A；UDS/LAN/TEAMMEM 默认 OFF |

#### densable 2.1.215 对齐说明（已并入 2.7.31）

对照文档：`docs/upstream-extraction/v2.1.215/official-215-checklist.md`（**HAVE 2 / N/A 1 / GAP 0**）。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **Skills 策略** | `/verify`、`/code-review`：`disableModelInvocation: true` + 用户仍可 `/` 调用 | **不**误改 `/simplify`（仍可被模型调用）；verification agent 文案 N/A |

#### densable 2.1.214 对齐说明（2.7.30，已并入）

对照文档：`docs/upstream-extraction/v2.1.214/official-214-checklist.md`（**HAVE 47 / GAP 0**）、各 batch extract。在 **2.1.212** 收口之上叠 214 安全阀 / EndConversation / PS·Bash / bg daemon / RC ready-push 等。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **权限 / Bash / PS** | 单段 `dir/` allow cwd-only；PS 5.1 bypass；fd redirect fail-closed；>10k prompt；zsh `[[ ]]`；help/man；docker daemon-redirect；PS stdin/encoding/where·fc·diff | — |
| **会话 / 工具** | EndConversation；长工具 progress heartbeat；stream cost 双计修复；advisor network stall；hooks exit 2 优先 | — |
| **GrowthBook / OAuth** | null/畸形 payload 不崩不清缓存；OAuth 轮换后 refresh flags | — |
| **bg daemon** | yield 不删继任 control socket；idle retire；`claude rm`/AgentView deleteJob；非 git force 删；transcript 目录伪命中 | — |
| **RC ready-push** | 仅显式 RC + GB nudge；拒绝 outbound/reattach/bg/agentId；impression 计数；`onInteraction` 活动闩 | 不扩 KAIROS 其它产品面 |
| **OTel / MCP / 其它** | message.uuid / client_request_id / tool_source；OTEL content max；out-of-context trace；MCP list_changed 保留；flag settings plugins；ultrareview empty-tree；SessionStart `source:"fork"` 等 | — |
| **Feature 默认** | 构建默认 feature 集见 `build.ts` | **UDS_INBOX / LAN_PIPES / TEAMMEM / KAIROS 外围** 默认 ON（2026-08-12）；**ULTRAPLAN** 仍 OFF |

#### densable 2.1.212 对齐说明（2.7.29，已并入）

对照文档：`docs/upstream-extraction/v2.1.212/official-212-checklist.md`（**HAVE 44 + N/A 1，0 GAP**）、`pack-report.md` closeout、`residual-qre-jes-2026-08-06.md`。

| 面 | 已 1:1 落地 | 故意不扩 / 不动 |
| -- | ----------- | --------------- |
| **会话安全阀** | WebSearch / subagent 默认 200 + env；`/clear` 重置；MCP 长调用自动后台（默认 2min / env） | — |
| **`/fork` · `/subtask`** | `/fork` = 后台会话副本 + keepParent；原会话内 full-context 工人 = `/subtask` | 不把 legacy in-session 仍叫 `/fork` |
| **Agents UX** | agent-view `/resume` picker→bg；重开 stopped；冷 attach transcript；footer `N done`；**Needs input** | — |
| **`claude auto-mode reset`** | 确认提示 + `--yes` | — |
| **可靠性 / UX 批次** | plan bash 写权限、worktree 符号链接、hook `continue:false`、print SIGTERM 143、Win PS7 bg、shell `!` 路径、btw 重开、SendMessage 预览、Web 529、mid-conv cache 等（见 checklist） | 不补 **2.1.210** collapsed-tool 实时 elapsed（邻版） |
| **ultrareview / teleport** | Qre 创建仍 `POST /v1/sessions`；OTe/KLc/H8/F1g/nts 走 `/v1/code/sessions`；o9t token、payload wrap、archive=kill | 主 CLI 不发明 densable 未注册的 `--project/--ref/--on-branch` 旗标（中间层 rts 已就绪） |
| **Feature 默认** | 构建默认 feature 集见 `build.ts` | **UDS_INBOX / LAN_PIPES / TEAMMEM / KAIROS 外围** 默认 ON（2026-08-12）；**ULTRAPLAN** 仍 OFF |

### 近期更新（2.7.5 → 2.7.58）

| 版本 | 要点 |
| ---- | ---- |
| **2.7.58** | **densable 2.1.283 leftover wrap** + **gold `h1`/`yi` 流式预览**：plugin-eval sandbox fence（`af` Te..Zn）、DualInk 权限、leftover unique/cloud/headless、print/tools 接线。wrap-stream **测高先减最后一行**（短句高度 0）；`yi` 内层 row 把 ● 裁到正文高度，不再画孤点。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.57** | **wrap-stream 空首行 skip** + **densable 2.1.252 hotfix**：未换行第一行不再画空 `●`（`hideTrailingLine && !displayedHasNewline`）。252 #1 `Fk` pinWriteTarget Mac realpath 同 inode alias + recover 句；#2 `di` 空 `settings.local.json` 当缺失；#4 `Sn`/`ap` task-notification 10 万字 cap + hysteresis。#3 Desktop/VS Code RC stall **N/A**。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.56** | **hide visually empty streaming preview ●**：空白 / 纯 XML / `(no content)` 不再画单独子弹（`isEmptyMessageText` 门加回 `resolveStreamingDisplay` + `StreamingTextPreview`）。2.7.55 的 falsy-only 门会让空预览挂 `●` 盖住 Cooking。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.55** | **streaming empty-content 显示路径**：空 content 流式消息保留完整列表 + salvage / placeholder bridge，**不含** function-hook compositor（画板停在 `feat/plugin-function-hooks-282`）。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.54** | **sticky virtual-scroll clamp 对齐 gold `cn = un && !yt`**：sticky 时跳过 APPLY leftover range clamp，**不删除** `scrollClampMin/Max`。修空白 transcript + Jump to bottom（unsticky 滚轮仍要这些 bounds）。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.53** | **densable 2.1.251 leftover**（叠在 2.7.52 / 248+#13 上）：HAVE **65** / N/A **6**。daemon Rlt/bv + KW detach / `#s`、eBt/`Mn=200`、file-tool O_NOFOLLOW、RC `policy_disabled`、Chrome 权限管道、teleport `startupFailure` 等。N/A：Desktop / 云 / 体积 / VSCode。不 invent `BackgroundGesture` / fd 祖先循环。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.52** | **densable 2.1.251 #13 `GMt` hotfix**（叠在 2.7.51 / 248 上）：thinking off + xhigh/max 不再 client throw；钳 outgoing `{type:"disabled"}`；`Du`/`Ln`/`i5n`；mechanical helper / artifact `sX` / MCP host。当时不 invent leftover 整包 / triage / classifier `Vm`。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.51** | **densable 2.1.248**（叠在已入库 243+246+247 上）：HAVE **47** / N/A **2**。`--restricted`、agent `cacheTtl`、runner `--client-label`、managed-settings 加载诊断、官方 Claude.ai connector 分类、headersHelper 401、`workflow-authoring` skill、PR Not-Modified、`/loop` 三方、SendMessage 父会话回复等。N/A：云容器凭证 / VSCode。不 invent 云宿主 / VSCode 插件体 / skill 正文 / 249+。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.50** | **densable 2.1.247**（叠在已入库 243+246 上）：HAVE **31** / N/A **2**。SendFeedback leftover、`fallbackModel` 进 REPL、hook `lre`、sandbox 清 settings 软链、PTY `EHOSTDEAD`（含 Node/Windows 适配）、marketplace `strip-ansi`、preflight 失败无条件退出。不 invent 云宿主 / hook MB / `/share` alias / 248+。全平台重编 8 个 `@go-hare/claude-code-*`。 |
| **2.7.49** | 全平台二进制重编（8 个 `@go-hare/claude-code-*`）。产品面仍是 **2.7.48** 落地的 243+246；不折入 244/245。247 未进本版。 |
| **2.7.48** | **densable 2.1.246**（叠在已入库 243 上）：HAVE **59** / N/A **2**。#1 wildcard allow warn、#4/#6 `rg` freeze abort、#16 worktree 不扫用户树、#22 skills 计数、#42 dangling `&&`/`\|\|`、#44 withhold、#52 `/cd` apply-now、#54 abort+maxTurns、storageV5 `qb` 空 pin。N/A：官方 installer。不折入 244/245/247+；不 invent `blu`←`Slu` / 自动 `qF` / JWT-org。243 HAVE 49 同发。 |
| **2.7.47** | **densable 2.1.239 leftover 收口**（叠在 2.7.46 / 236–238 上）：`@synced` 磁盘 hydrate（`CLAUDE_CODE_SYNC_PLUGINS` 默认 OFF）；artifact auto-react（watch/reply/relay + parse5）；NMs permission Host 拆分；plan resume **continue 硬门**（resume 跑 `y_u`，print `--continue` 不跑）；CRI `createCriPolicyPrecheck` + NO_PROXY。**236** 删 invent `goalIdleArmGeneration`。**234 leftover** anthropic profile / OIDC / oRr「Run /login」。本机：Win32 标题 40ms 解粘；DeepSeek/Grok/Kimi 上下文窗口 + 国内 vision-exp。不 invent cowork / CCR E2E / VSCode banner / 240·241。 |
| **2.7.46** | **densable 2.1.236–2.1.238**：236 HAVE **32** / N/A 1（`ANTHROPIC_DEFAULT_MODEL`、`notify_when_idle`、sandbox deny、fullscreen fallback、goal check-in、`/model` `LFh`/`sgM`）；237 HAVE 3（`canMarkApiSystem`、Concise、`r7` truncate）；238 HAVE **39**（`keybindingFlavor`、marketplace/MCP `headersHelper`、runner defer-shutdown / Proxy-Authorization、isolation pin、RC Stop/sign-out/403、update check 10s）。并接回官方 238 仍保留的 **234 leftover**（stale Enter、SendMessage `to`/truncated、`GGc`、session persist、markdown `d0l`）。发版时曾写 PARTIAL，之后本机合同收口。不 invent leftover #3 / G0S / chrome UI。 |
| **2.7.45** | **densable 2.1.235（HAVE 15 + analog 3 / N/A 1）** + tip **2.1.234** quota auto-resume：spellcheck / LSP latch / md-list / highlight / Shift+Tab cycleMode / Agent GP 门 / notebook+**Edit/Write contentWithheld** / slash oX / update footer / tasklist expand / cloud CPU / suppressAlways / rg 15.x / autocompact-off / vim cursor / dialog race / SendMessage size / rc gateway + **cloud-session mX 门**；CLI IDE bridge `uSm`；quota rearm `HEv=2`。**#19 VSCode host focus N/A**。analog 是注脚，不是缺口。 |
| **2.7.44** | **teammate 默认模型跟随 leader**：`teammateDefaultModel` unset/null 经 leader → `mainLoopModel` / `ANTHROPIC_MODEL` 解析，硬编码 Opus 仅最后兜底；Config/ModelPicker 文案对齐；向 teammate 转发 `ANTHROPIC_MODEL` 与 `ANTHROPIC_DEFAULT_*_MODEL`。 |
| **2.7.43** | **densable 1:1 审查收口 + 兼容层 PTL**：thinking-only re-stream 前 credit session cost；G7 mint-time `cse_*` 放弃/teardown 清理（reattach 暂态保留）；`epoch_stale`-only Ot（`epoch_conflict` 不进 Ba remint）；OpenAI/Grok/Gemini catch 经 `getAssistantMessageFromError`，`maximum prompt length` 可进 reactive compact。 |
| **2.7.42** | **MCP tools/list 边界 + residual cast 收口**：`listToolsResult` 统一 wire 边界（chrome/weixin `as unknown as ListToolsResult`）；`createSdkMcpServer` densable `cr4` registerTool 无 cast；`entrypoints/mcp.ts` tools/call 对齐 `coerceInput`→`safeParse`→`validateInput`→`call`；`DensableAjvJsonSchemaValidator implements jsonSchemaValidator`；channel enqueue `origin` 无 `as any`。 |
| **2.7.41** | **MCP v2 residual 收口**：全量 densable string `setNotificationHandler`（channel/IDE/VSCode/print enable+reconnect）；`ctx.mcpReq` / elicitation complete 守卫顺序；type residual（deny source keys、callTool 二元、GB boolean）；测试隔离 process-global `mock.module`/env。 |
| **2.7.40** | **densable 2.1.231–2.1.233 收口**（无官方 2.1.230）：**231** MCP OAuth 预注册 redirect FLv（`localhost` + port 复用 + preserveClient；**覆盖 229 #12** 主机名）；**232** 发版时 HAVE 45，**之后 #14/#43 → PARTIAL**（233 回滚，tip=现行官方）/ N/A 4 — fork 默认、@mention/SendMessage 裸名、session 名唯一、GitLab token/marketplace、PS/nested-git、MCP connect timeout、RC remint/G7 `cse_*`、thinking-only re-stream、OpenAI/Grok PTL、sandbox.ripgrep 源限制等；**233** HAVE 14 — MCP **client@2/server@2 产品单栈**、cgroup 内存、WebFetch TTL、`\??\` UNC、Todo/Tds、`/effort` a11y；**官方回滚 232 Cygwin + Bash `<` 产品门**（residual 保留，勿复活）。N/A：gateway / Desktop Notification / Cowork。 |
| **2.7.39** | **densable 2.1.229（HAVE 27 / N/A 5 / GAP 0）** + 产品默认 **`REACTIVE_COMPACT`**：长会话 413/PTL withhold + try 恢复（Ysa/bua #25；messages >32MB unrecoverable #20）；try 门控 densable **ex/Jsa/Rhe**；OAuth **本 pack 曾落 `127.0.0.1` 主机名，tip 现码 = 231 `localhost`**（listen 仍 `127.0.0.1`）、attribution force、SHR launcher hooks/GCM/base-dir、plugin command 源、ListAgents offline/cloud、safeToolInput、UNC path、workflow host 并发/prefix stagger、IPv6 doctor、commit-push-pr deny 等。N/A：#3 SSE host、#21 Desktop OTEL、#30–32 VSCode。**不含** collapse/snip。 |
| **2.7.38** | **Grok 4.6 推理档 catalog**：按模型 ID 最长匹配加 `grok-4.6` 行（不按厂商启发式）。官方 [xAI reasoning](https://docs.x.ai/developers/model-capabilities/text/reasoning)（2026-08-12）：`grok-4.6` 为 `low \| medium \| high \| xhigh`（默认 `high`）；`grok-4.5` 仍三档（xhigh 当 high）。另有 `grok-4.20-reasoning` 三档、`grok-4.20-multi-agent` 含 xhigh（agent count）。`queryModelGrok` 对**映射后** id 发 Chat Completions `reasoning_effort`。不加裸 `grok-4` / `grok-4.20` 行。 |
| **2.7.37** | **densable 2.1.228（HAVE 17 + PARTIAL 1 / GAP 0；#12 core-only）** + 已并入 223–227：Ink layout recover；kTd whole-token re-ESC + incomplete buffer；Windows `uio`；SHR checkout skip + follow-up hold；UDS `key_publish` fail-closed + LAN TCP auth；RC reattach owner / left-arrow；syncedSkills harden core；Write/Edit Jqy/MCt+l8t；Vertex fail-fast + Bedrock GKd；St mid-turn；cross-session from-name；cleanup memory / plugin symlink / marketplace ssn；`/tui` model pin；title ◐/◑；auto-mode 去 expensive；DEFAULT_BUILD **UDS/LAN/TEAMMEM/KAIROS 外围 ON**；221 #10 null-proto + createSdkMcpServer。跨 pack 残差见 `cross-pack-residuals.md`（teleport invent-ban）。 |
| **2.7.36** | **streaming 空 `●` hotfix（densable 222 residual）**：`hasContentAfter` 对齐 densable `y\|\|aem`（去掉 invent `\|\|streamingPreview`）；whitespace / strip-empty 不画 XEl；`Qci` trim-empty 清 `STREAM_FLAG_DISPLAYED`。避免 collapsed 工具组后假 past-tense「Ran N…」+ Cooking 前 lone bullet。 |
| **2.7.35** | **densable 2.1.222 全量 1:1（21/21 HAVE）** + 已并入 219–221：全会话 worktree isolation；streaming UNf/WNf/Qci + salvage clear 契约；RC `remoteControlAtStartup` 源限制（flag/aliases）；host model overlay；ULTRAPLAN 产品 OFF；preflight proxy 超时；MCP 份额归因；SendMessage classifier/截断；tool-gone 展示；post-push PR link；raw git diff；agent 族 step-down；SR EOL 删除；file watcher teardown 等。并入 219 **24/24** / 220 residual / 221（发版时 snapshot **HAVE 35 / GAP 2 / N/A 2**；**之后** #10→HAVE、#12→DEP-HAVE，见 checklist / cross-pack-residuals，**勿当现状 GAP**）。UDS/LAN/TEAMMEM 发版时默认 OFF（后翻 ON）。 |
| **2.7.33** | **densable 2.1.218 全量 1:1（35 HAVE / 1 N/A / 0 GAP）**：code-review bg + ultra cloud；ultrareview 描述/无效参数；SR a11y / Ctrl+J / ←确认 / AgentView Esc；Host teardown + permissionLayers；auto-mode/sandbox IDE；fork lineage；Bedrock wizard；CCR heartbeat；frontmatter 布尔/`--config`/禁 `:`；`/deep-research` 仅手动；RC multi-env trust。**#9 gateway metering N/A**。发版加固：Ink skipSyncMarkers/unmount/alt-screen；Agent Views Esc 不 attach-origin 黑屏 + O7 退出。UDS/LAN/TEAMMEM 默认 OFF。 |
| **2.7.32** | **densable 2.1.217 全量 1:1（20/20 HAVE）**：subagent concurrent 20 / nest depth 1；brace budget；`FORCE_HYPERLINK`；emoji shortcode typeahead；tip lifetime 3；login 3d；transcript ENOSPC；MCP truncate；Opus 4.8 Bedrock 1M；SR startup quiet；managed OTEL；malformed attachment；attach footer gap；Win taskkill；bg isolation `eq`/`N6g`/`ZRu` bare+YPg（ZRu 仅 Shell.exec）。**故意更严**：parse-unavailable fail-closed。UDS/LAN/TEAMMEM 默认 OFF。 |
| **2.7.31** | **densable 2.1.215 + 2.1.216 收口**：215 `/verify`·`/code-review` 禁止模型自启（HAVE 2）；216 **HAVE 38 / N/A 1 / GAP 0**（sandbox.filesystem.disabled、长会话 normalize、auto-mode 401、worktree git 隔离、daemon stop --any、bg/agents UX、Win 网络路径、fullscreen UI、skill 菜单热刷新、`/rewind` symlink 安全等）。故意不扩 UDS/LAN/TEAMMEM；VSCode RTL N/A。 |
| **2.7.30** | **densable 2.1.214 全量 1:1（47/47 HAVE）**：权限/Bash/PS 安全阀；EndConversation；tool heartbeat；GrowthBook null payload + OAuth flag refresh；bg daemon control-socket/retire/deleteJob；RC session-ready push 门闩；stream cost / advisor stall / hooks exit2 / OTel / MCP list_changed 等。故意不扩 UDS/LAN/TEAMMEM。 |
| **2.7.29** | **densable 2.1.212 收口**：官方 48 条 0 GAP；`/fork` keepParent + `/subtask`；会话 caps / MCP auto-bg / auto-mode reset；ultrareview + Qre/code-sessions（OTe/KLc/H8/F1g/nts）1:1。故意不扩 UDS/LAN/TEAMMEM。 |
| **2.7.28** | **Win 打包剪贴板贴图**：`bun --compile` 下 sharp 原生模块不可用时改走 System.Drawing 缩放/JPEG；dev 仍用 sharp。 |
| **2.7.27** | **Prompt 通知条高度**：绝对定位区 height 2→1，避免最新通知盖住 prompt 顶边框（如剪贴板图片 `alt+v` 提示）。 |
| **2.7.26** | **Win 剪贴板图片粘贴**：Git Bash 下 PowerShell `shell:false` argv；空 paste 开 Windows；优先 PNG 流；客户端 ≥8px 拦截 1×1；Buddy/KAIROS 文档对齐 densable 211。 |
| **2.7.25** | **Host densable 211 生产路径**：永久 `model_not_found` → `system/model_fallback`；`system/background_tasks_changed`（REPLACE live set）；mid-bg `didBackground` 真 flip；eviction 保 Host progress 事件。 |
| **2.7.24** | **Official 2.1 Host 流/控制 + bypass 1g**：`command_lifecycle` / `thinking_tokens` / `task_updated` / `task_summary` / `background_tasks`（Ctrl+B）对齐；mid-bg 发 `task_updated`；`backgroundAll` 排除 main-session；bypass 下 `classifierApprovable` safetyCheck 可过（densable 1g）。 |
| **2.7.23** | **Tasks dual-emit**：agent/shell/monitor/dream/workflow 终止时 once-gated 发 `system/task_notification` bookend（含 ISO `timestamp`），Host Tasks 可按 densable Jp 结算；print residual 再发一次-gated，不再只靠 TaskOutput 冒充生命周期。 |
| **2.7.22** | **REPL 更新提示 / go-hare 自动升级路径**：去掉 `ENABLE_AUTOUPDATER` 默认关闭；`autoUpdates=false` 仍 toast「Update available」；Notifications 挂载 AutoUpdater；npm 包二进制识别为 `npm-global`；`claude update` 使用 `@go-hare/claude-code`。 |
| **2.7.21** | **Workflow / ultracode densable 对齐**：完整 playbook 挂在 Workflow 工具 prompt（ONLY-call-when opt-in）；`/ultracode` 改为 `disableModelInvocation` 用户只读，去掉宽 whenToUse 自举路径。 |
| **2.7.20** | **Workflow host densable 对齐**：`/workflows` 改为历史浏览器（GsK）；live 监控走 Tasks `WorkflowDetailDialog`（fv_）+ `task.workflowProgress`；删除双栏 `WorkflowsPanel`；补 progress fold / SDK `task_progress` 桥接与 history 导航键位修复。 |
| **2.7.19** | **Provider 优先级修复**：`modelType=anthropic` 不再被残留 `USE_OPENAI` / `USE_GEMINI` / `USE_GROK` 等环境变量抢优先级。 |
| **2.7.18** | **Chrome multi-browser 无 OAuth**：无 OAuth 时也暴露并支持本地 multi-browser 工具（对齐 densable 本地 Chrome MCP 能力）。 |
| **2.7.17** | **Claude in Chrome 扩展链路**：默认放行 agent-extension fork ID、可追加扩展白名单；本地扩展下载改走 go-hare/agent-extension release；Install local 打开仓库页；`/chrome` 去掉 (Beta) 后缀。 |
| **2.7.16** | **Host effort 元数据**：`get_settings.applied` 增加 `effortLevels` / `ultracodeOfferable`，桌面端可据此渲染可用 effort 档位与 ultracode 入口。 |
| **2.7.15** | **Host Effort/Ultracode 链路**：densable Host `get_settings.ultracode` + `apply_flag` 直写；`eee` 剥 fence 再 parse，fenced JSON 不再刷 ERROR。 |
| **2.7.14** | **贴图降级修复**：图片 resize 失败时降级为文本提示，不再整轮吞消息。 |
| **2.7.13** | **贴图 Enter 抢键修复**：贴图时清 footer，避免两个 shell 同时响应 Enter 吞消息；Fable consent 拒绝时不再错误写入 sticky effort / N9。 |
| **2.7.12** | **贴图后打字吞消息修复**：共享 live ref，避免贴图 pill 后被同 tick 键入冲掉；Enter 路径进一步对齐。 |
| **2.7.11** | **Effort densable 对齐**：模型驱动 effort resolve、ultracode 会话模式、ModelPicker pin 约定、effort pin 落盘；粘性滚动白屏与 effort toast 同 key 刷新修复；文字+图片同 tick Enter 吞消息修复。 |
| **2.7.10** | **Shell 对话框 hooks 崩溃修复**：打开 BackgroundTasksDialog 时 PromptInput 的 `onKeyDownBefore` useCallback 位于 early return 之后导致 "Rendered fewer hooks than expected"；钩子上移 + onDoneEvent 延后触发。 |
| **2.7.9** | 全平台二进制重编发布（含 2.7.8 Enter 吞消息修复等当前 main）。 |
| **2.7.8** | **Enter 偶发吞消息修复**：对齐 densable Enter 路径（typeahead / history search / PromptInput），避免提交键在部分状态下丢输入。 |
| **2.7.7** | **OpenAI 兼容流多 ● 修复**：坏代理对每个 chunk 重发全文并带 `finish_reason` 时，不再反复开闭 text block（`normalizeMessages` 一行一个 ●）；累计全文 delta 只 emit 后缀；assemble 侧合并相邻相同 text block 作防御。 |
| **2.7.6** | densable streaming 对齐：Esc 仅 salvage thinking；streaming / final 双 ● 渲染修复；daemon lifecycle 只 log 不写 stderr；agents handoff 期间 quiet daemon takeover。 |
| **2.7.5** | densable FileEdit/FileWrite 结果渲染；spinner 用主线程队列长度（避免 subagent 假转）；idle-return 不清草稿；OSe 剪枝不写 paste ref。 |

---

## 安装（npm）

发布包名：**`@go-hare/claude-code`**（平台二进制在 `@go-hare/claude-code-<os>-<arch>` optionalDependencies）。

```sh
npm i -g @go-hare/claude-code

# Windows 若 claude.exe 被占用导致 EBUSY，先结束占用进程再装
# taskkill /F /IM claude.exe

claude                 # 启动（postinstall 落到 bin/）
claude --version
claude agents          # 后台会话 dashboard（需 daemon）
claude update          # 更新

# 自托管 Remote Control 示例（按你的 RCS 改 URL / token）
CLAUDE_BRIDGE_BASE_URL=https://your-rcs.example/ \
CLAUDE_BRIDGE_OAUTH_TOKEN=your-token \
claude --remote-control
```

安装失败时：`npm rm -g @go-hare/claude-code` 后再装 `@latest`（可钉版本 `@2.7.58`）。  
旧文档里的全局包名 `claude-code` **不再**对应本仓库发布流。

---

## 源码开发

### 环境

需要较新的 [Bun](https://bun.sh/)（建议 ≥ 1.3.11）：

```bash
curl -fsSL https://bun.sh/install | bash   # macOS / Linux
# Windows: powershell -c "irm bun.sh/install.ps1 | iex"
bun upgrade
```

### 安装与运行

在**仓库根目录**（含本 `package.json` 的目录）：

```bash
bun install
bun run dev          # 开发模式（MACRO.* 由 scripts/dev.ts 注入）
bun run build        # 代码分割产物 → dist/cli.js + chunks
bun run precheck     # typecheck + biome fix + 全量测试（改完请跑）
```

跨平台二进制与发布：

```bash
bun run build:compile                          # 仅编译当前/指定平台二进制
bun run scripts/publish.ts --build-only        # 同上（publish 脚本路径）
bun run scripts/publish.ts --dry-run           # 构建 + npm publish --dry-run
bun run scripts/publish.ts --with-main         # 含主包 @go-hare/claude-code
```

> 平台包内的 `claude` 二进制由 build 生成，**不应**长期提交进 git。

### `/login` 配置模型

REPL 中 `/login` 可选 Anthropic Compatible / OpenAI / Gemini 等：

| 字段 | 说明 | 示例 |
| ---- | ---- | ---- |
| Base URL | API 地址 | `https://api.example.com/v1` |
| API Key | 密钥 | `sk-xxx` |
| Haiku / Sonnet / Opus | 模型 ID 映射 | 按你的上游填写 |

Tab / Shift+Tab 切字段，Enter 确认。

### Feature Flags

```bash
FEATURE_BUDDY=1 bun run dev
```

构建默认会打开一批 flag（见 `build.ts` / `scripts/defines.ts`）。**现默认 ON**：`UDS_INBOX` / `LAN_PIPES` / `TEAMMEM` / `KAIROS`+外围（channels/push/webhook）。仍默认关闭：`FORK_SUBAGENT`、`ULTRAPLAN` 等。

### VS Code 调试

TUI 需真实终端，用 attach：

```bash
bun run dev:inspect   # 输出 ws://localhost:… 
```

VS Code F5 → **Attach to Bun (TUI debug)**。

### Teach Me

```text
/teach-me Claude Code 架构
/teach-me React Ink 终端渲染 --level beginner
```

进度在 `.claude/skills/teach-me/`（若已安装该 skill）。

---

## 仓库结构（精简）

| 路径 | 作用 |
| ---- | ---- |
| `src/entrypoints/cli.tsx` | 真入口与快速路径 |
| `src/main.tsx` | Commander CLI 与启动装配 |
| `src/screens/REPL.tsx` | 交互 REPL |
| `src/query.ts` / `QueryEngine.ts` | API 查询与 turn 编排 |
| `src/tools/` | 内置工具 |
| `packages/@ant/ink/` | 终端 Ink 框架 |
| `src/bridge/` / `packages/remote-control-server/` | Remote Control |
| `src/daemon/` | 长驻 daemon |
| `src/services/acp/` / `packages/acp-link/` | ACP |
| `scripts/publish.ts` | 平台二进制编译与 npm 发布 |
| `CLAUDE.md` | 给 agent / 贡献者的详细工程说明 |

更完整的架构与测试约定见 [`CLAUDE.md`](./CLAUDE.md)。

---

## Contributors

<a href="https://github.com/go-hare/claude-code-1/graphs/contributors">
  <img src="contributors.svg" alt="Contributors" />
</a>

## Star History

<a href="https://www.star-history.com/?repos=go-hare%2Fclaude-code-1&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/image?repos=go-hare/claude-code-1&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/image?repos=go-hare/claude-code-1&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/image?repos=go-hare/claude-code-1&type=date&legend=top-left" />
  </picture>
</a>

## 致谢

- [doubaoime-asr](https://github.com/starccy/doubaoime-asr) — 豆包 ASR，Voice Mode 可选路径

## 许可证

仅供学习研究。Claude Code 相关权利归 Anthropic。请遵守上游与依赖的许可条款。
