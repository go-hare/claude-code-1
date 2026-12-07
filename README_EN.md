# Claude Code (go-hare)

[![GitHub Stars](https://img.shields.io/github/stars/go-hare/claude-code-1?style=flat-square&logo=github&color=yellow)](https://github.com/go-hare/claude-code-1/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/go-hare/claude-code-1?style=flat-square&color=orange)](https://github.com/go-hare/claude-code-1/issues)
[![Last Commit](https://img.shields.io/github/last-commit/go-hare/claude-code-1?style=flat-square&color=blue)](https://github.com/go-hare/claude-code-1/commits/main)
[![Bun](https://img.shields.io/badge/runtime-Bun-black?style=flat-square&logo=bun)](https://bun.sh/)
[![npm](https://img.shields.io/npm/v/@go-hare/claude-code?style=flat-square&logo=npm)](https://www.npmjs.com/package/@go-hare/claude-code)

[中文 README](./README.md)

A **source restoration / engineering rebuild** of Anthropic’s official Claude Code CLI. The goal is to keep the Claude Code terminal experience while adding multi-provider models, self-hosted Remote Control, ACP, daemon / background sessions, MCP, plugins, and local automation.

> This is **not** an Anthropic product. Claude Code trademarks and rights belong to [Anthropic](https://www.anthropic.com/). This project is for learning and research.
>
> Current source / build version: **`2.7.312`** (aligned to densable 2.1.334). Install from npm: `npm i -g @go-hare/claude-code`.

| Capability | Notes |
| ---------- | ----- |
| **Multi-provider** | Configure Anthropic / OpenAI / Gemini / Grok-compatible endpoints via `/login` |
| **Remote Control** | Self-hosted RCS + Web UI; `claude remote-control` / bridge |
| **ACP** | Agent Client Protocol for IDE / proxy hosts |
| **Agents / Daemon** | `claude agents` dashboard, daemon jobs, background session resume / fork |
| **Fullscreen** | densable-aligned wheel, Jump-to-bottom, alt-screen behavior |
| **KAIROS / Buddy** | Persistent assistant and terminal buddy (feature-gated) |
| **Computer Use / Chrome** | Screenshot + input, Chrome MCP (platform coverage varies) |
| **Artifacts** | HTML upload hosting (standalone Cloudflare Worker package) |
| **Voice** | Speech input (including Doubao ASR path) |
| **Web Search** | Built-in search tool |
| **Langfuse** | Optional agent-loop observability |

Some capabilities are **feature-flagged** (see below). Analytics / GrowthBook / Sentry send pipelines stay and follow official `Ivt`: unset `DISABLE_TELEMETRY` → `default` (telemetry on); any non-empty value (including `"0"`) → `no-telemetry`.

---

## Positioning

This is a **CLI-first** Claude Code–compatible runtime:

- Interactive host: `src/screens/REPL.tsx` + `src/main.tsx` / `src/entrypoints/cli.tsx`
- Query loop: `src/query.ts` / `src/QueryEngine.ts`
- Tools: `src/tools/` (matching official in-tree layout, assembled by `src/tools.ts`)
- Remote / daemon: `src/bridge/`, `src/daemon/`, `packages/remote-control-server/`
- ACP: `src/services/acp/`, `packages/acp-link/`

There is **no** package-level Agent Core split at `src/core`, `src/hosts`, or `src/runtime`, and no `createAgent` / `claude/core` export. Older docs that claim those paths are outdated.

Recent work closed **densable 2.1.211 → … → 2.1.229 → 2.1.231 → 2.1.232 → 2.1.233 → 2.1.234 → 2.1.235 → 2.1.236 → 2.1.237 → 2.1.238 → 2.1.239 → 2.1.243 → 2.1.246 → 2.1.247 → 2.1.248 → 2.1.251 → 2.1.252 → 2.1.283 → 2.1.289 → 2.1.290…2.1.328 → 2.1.331 → 2.1.332–2.1.334** product alignment (229 REACTIVE_COMPACT + **231 OAuth FLv** + **232 HAVE 43 / PARTIAL 2 / N/A 4** + **233 MCP v2 single-stack HAVE 14** + **234 quota auto-resume** + **235 HAVE 15 + analog 3 / N/A 1** + **236 HAVE 32 / N/A 1** + **237 HAVE 3** + **238 HAVE 39** + **239 HAVE 59** + **243 HAVE 49 / N/A 11** + **246 HAVE 59 / N/A 2** + **247 HAVE 31 / N/A 2** + **248 HAVE 47 / N/A 2** + **251 HAVE 65 / N/A 6** + **252 hotfix #1/#2/#4 HAVE / #3 N/A** + **283 leftover DualInk / plugin-eval fence / unique cloud+headless / gold `h1`/`yi`** + **289 classifier fail-open copy cleared (not a whole-tree English diff) / wrapable extras·paint empty / telemetry BODY + Ivt default-on** + **290–328 CLI/Ink/query/MCP/permissions/sandbox/Code Mode/auto-update** + **331 tool registry / win-sandbox `srt-win` / embedded ALS·xproc / `Tool.create(deps)`** + **332–334 HAVE 443 / PARTIAL 0 / GAP 0 (Mods Worker IPC·streaming model·built-in plugins, Tap Voice, Code Mode 334 preludes, `--instruction-dirs`, `plugin list --locked-off`, full bundled skills sync)**; no public **2.1.230** / no 240·241 bullets; **do not pack 284–288**). **The source / build version comes from `package.json`** (currently **2.7.312**; binary `MACRO.VERSION` matches the package). Published npm versions come from the registry and may not match git tags. Per-pack gold is the `official-*-checklist.md` files plus `cross-pack-residuals.md` (those win if this README drifts).

#### densable 2.1.334 (2.7.312)

**2.7.312**: Full alignment to densable **2.1.332 → 2.1.334** (443 HAVE / 0 PARTIAL / 0 GAP) — Models/Compact/API/Gateway with 4xx access probes, Tools/BashEditDiff/macOS Keychain sandbox CAs, Code Mode 334 preludes & batch-edit guards, MCP/Daemon/Bridge/Session/CLI (`--instruction-dirs`, `plugin list --locked-off`), Tap Voice & `placement: 'full'` fullscreen rendering, Mods Worker streaming IPC/`$.model.stream`/`$.process.spawn`/built-in plugins (`cc-plugin-keep-awake`, `cc-plugin-hipaa-default`, `ui.tip`, etc.), and full `claude-api`/`claude-code-docs` bundled skill assets. **Not** minify 1:1.

#### densable 2.1.331 (2.7.311)

**2.7.311**: Aligned densable **2.1.290 → 2.1.331** — CLI/slash, built-in tool registry, SettingsSchema, MCP OAuth/security gates, Ink/TUI, query/API/compact, permissions & sandbox, CCR v2 / Bridge API v2, daemon/tasks, Windows `srt-win` sandbox, multi-tenant embedded ALS/xproc, and `Tool.create(deps)`; also hardened the five core engines' modularization, ComputerUse/SSH/Daemon Node compat, transport/gateway/XAA, StorageV5, and win-sandbox lifecycle. **Not** minify 1:1.

#### densable 2.1.289 (2.7.289 / 2.7.290 / 2.7.291 / 2.7.292 / 2.7.293 / 2.7.294 / 2.7.295 / 2.7.296 / 2.7.297 / 2.7.298 / 2.7.299 / 2.7.300 / 2.7.301 / 2.7.302 / 2.7.303 / 2.7.304 / 2.7.305 / 2.7.306 / 2.7.307 / 2.7.308 / 2.7.309 / 2.7.310)

**2.7.310**: Aligned runtime state hosts & controller modularization (`AppState`, `SessionEngine`, `SubmitController`, `TurnController`, `mainBootstrap`, `HeadlessControlPlane`, `query`/`hooks`/`api`/`mcp`); removed non-official `/poor` & `VaultHttpFetch`; added `FileIndex` (`buildGen` + basename index), `@ant/ink` `AppCallbacks`/`Dialog` keybindings & `BAT_THEME`, `prompts` (`memory_static` + `subagent_steer_delegation`), `getNextPermissionMode` + `bypassPermissionsKillswitch`, and `/provider` fixes.

**2.7.309**: Headless control, sessionEffort, session commands, and build checks aligned to 2.1.289; `ui.render` hosts, message rendering, plugin input wrappers, and TUI panels; remote tool approvals, Detached draining, subagent permission layers, and built-in tools; hook fault tolerance, plugin hosts, MCP identity boundaries, and cross-session envelopes; background task registry, GetTask delivery, and Monitor stream lifecycle; `@ant/ink` Cursor, SearchBox, and Vim engine. **Not** minify 1:1.

**2.7.308**: hooks, live settings watch, and message UI aligned to 2.1.289. MCP tool hook / `postToolOutput` / Prompt·Agent·HTTP executors and `AsyncHookRegistry`; settings watch catch-up, managed drop-ins, `fsWatchProbe`; `/resume` no longer crashes without a uuid; `<agent-message>` envelopes strip only at line start (pasted review text is not painted as Message from @agent); MCP clients prefer live; prompt input uses the official three gates; inbound rows are clickable. **Not** minify 1:1.

**2.7.307**: compaction elapsed time aligned to 2.1.289: both the start timestamp and elapsed calculation use `Date.now()`, fixing `Compacting conversation…` staying at `0s`; repeated start events preserve the first timestamp, and completion clears it. Adds real component rendering and state lifecycle regressions while preserving ordinary response pause timing. Also corrects the Linux x64 / ARM64 musl build targets so these binaries use the musl loader.

**2.7.306**: remote-tool this-send (hold/upload, `_host` forward refuse) and inbound serve leftover (this machine as announced worker: `tr`/`wAt`/`ye` extras, qoe envelope, Ze lifecycle, sequence writeback); Host SDK control extras and ui_prompt.read/fill. Print Host still rejects `remote_tool_call`. **Not** minify 1:1.

**2.7.305**: dialogs, settings, and tool cards aligned to 2.1.289. `/resume` unmounts the list on every load (including Ctrl+A) and shows only `Resume session` plus `Loading conversations…` until the logs arrive; the empty list uses the official empty state; search paste inserts at the cursor; the spinner follows reduced motion. **Not** minify 1:1.

**2.7.304**: full deep alignment to 2.1.289 — Ink renderer & fullscreen virtual scroll (`ScrollBox`/`VirtualMessageList` viewport anchoring and blank-frame elimination), transcript stream pipeline & engine, PromptInput/StatusLine/Spinner/LogoV2, built-in tool UIs/AgentView Fleet panel/BackgroundTasksDialog, permission approval dialogs/DialogHost/AskUserQuestion, slash commands & settings pickers, startup & exit/Onboarding/Trust/Feedback, Plugin management UI/Mods `functionHooks` host/permission rules/usage notices, Agent Team/subagents/sleep prevention & idle return/AwaySummary/Loop/Cron/Monitor scheduling, Chrome Native Host & ACP protocol permission/stream bridge, and 1:1 alignment across main/dynamic system prompts, memory, built-in Agents, Coordinator, Bundled Skills, and 21 built-in tool prompts; plus fixes for Gemini 1M context PTL detection, streaming usage writeback, and compaction retry truncation. **Not** minify 1:1.

**2.7.303**: the first `/resume` load shows only `Resume session` and the spinner; the session list mounts once the logs arrive. An empty project stays in the list frame, and a later refresh does not drop back to the loading frame. **Not** minify 1:1.

**2.7.302**: the modal divider no longer draws `▔` after the notice. Fonts without that glyph rendered it as a box; the notice text stays on the bar. **Not** minify 1:1.

**2.7.301**: prompt-row notices and plugin toasts aligned to 2.1.289 — effort / clipboard hints stay on the prompt row instead of the corner stack; fullscreen plugin toasts go only to the stack; the update-success line yields when the compact warning is showing; Esc during the `/resume` worktree lookup no longer starts another load. **Not** minify 1:1.

**2.7.300**: rebuild of 2.7.299. Package version and the `MACRO.VERSION` baked into the binary are both `2.7.300`. Same contents as 2.7.299.

**2.7.299**: leftover 289 wrap — managed plugins seat only when read in place from an extraKnownMarketplaces directory, `$.fs` LSe refuses a network path that crosses the project root, plugin-agent load failure emits tengu_feature_bad, tool.call `settingsHooksOff` skips module handlers, trust dialog cancelFirst focuses `No, exit`. **Not** minify 1:1.

**2.7.298**: leftover 289 wrap — Lon heuristic quoted `&`, Ask `fge()` outside highlight Suspense, Cmy/tyy leftover Request `$e` Select, Host `yv` tot.scrollable `bJ` + `variant:"bottom"` vh, W7/wne elicitation Host + Dhr `place`/`holdsTop`. **Not** minify 1:1.

**2.7.297**: leftover 289 wrap — DualInk jye queued send-now, `/ultraplan` slash + jj/C$t screening, DualInk `a()`/`FPe` + MDM mee/Asr, workshop `A().authoringProgress`, YOLO 17/72/1, bash Cmy/Xs, leftoverQrr slots on `le().clientDataCacheSlots`, leftover `Rh` QKr/g4o/E6t, zu/Tqe modelFacts, plugin VLr + inbound D7 @202257989. **Not** minify 1:1.

**2.7.296**: server-classifier product surface — `RequestLatches` nte/tao, `YOe`/`_po`/`TZe` parse bag, `Lj` transport + `MV` provider, `T6e`/`R6e`/`UTt` safeguards retry, `Ya` context wired through query/claude, `Y7o` consecutive-unavailable hold + `O7o` billing notice. **Not** minify 1:1.

**2.7.295**: fullscreen `tot` matches gold `$l(qe)` only (`$e` / `abovePrompt` height). The 2.7.294 extra `void useMeasured(readScrollBoxYogaHeight)` re-rendered tot on every yoga pass (spinner clock); leftoverGs then dirty-cleared the `flexGrow:1` blank. **Not** minify 1:1.

**2.7.294**: DualInk `fullRepaint` live getter + leftoverGs `R` damage + write-after `prevFrameContaminated=!1`, FleetView `ads()` `WT_SESSION` full repaint, and fullscreen `tot` `$l` (`useMeasured`) hook syncing `ScrollBox` Yoga viewport height when modals (e.g., `/resume`) close. **Not** minify 1:1.

**2.7.293**: 289 UI catalog/picker/slash surfaces — `/config` Gi/qi + Auto-compact W2 + remoteHomeSettings gcn, Settings Stats, `/agents` wizard removed, slash hides `/mode` `/monitor`, history-search scopes, model picker Enter-as-default / `s` session-only / `[1m]`, Effort panel, Help, theme tick, fullscreen upsell, turn-verb hash + local-command ANSI, empty-box `?` + liveValue reject; plus a local streaming lone-● clip (absolute `●` + overflow by column height; official through 2.1.312 still paints it). **Not** minify 1:1.

**2.7.292**: leftover 289 wrap — Agent kLo + Co `lucky_cerf`, writeGuard drop unique English, no systemPrompt rebuild after refreshTools, Goal product cut, spinner Next keep-previous (`#k` keep previous on read fail + `Cn` main-session trim/`truncate-end`). **Not** minify 1:1.

**2.7.291**: transcript first-paint lands gold `wb`/`qd`/`Ab` — `onLayout:ut` + `subscribeLayout` LayoutPass after yoga; analog `needsViewportWake` microtask removed. Whole VML is **not** minify 1:1 (`l0` overscan / `ja=300` / `$a` still extra).

**2.7.290** hotfix: `ReplDiffPanel` Obe latch `useEffect` missing import; resume mounts the sidebar and `RootREPLBoundary` throws `useEffect is not defined`.

Gold SEA `/tmp/official-289/package/claude`. Classifier fail-open copy cleared (**not** a whole-tree unique-English diff); wrapable extras/paint **empty**. Includes print extras / poll_events / agent.spawn, Mods functionHooks+panes+viewport, Ink DualInk/Tyn, MCP reconnect-all, artifact `D()` withhold, telemetry send **HAVE** + **`Ivt` default-on** (unset `DISABLE_TELEMETRY` → `default`; any non-empty value including `"0"` → `no-telemetry`). **Not** minify 1:1. N/A / Drop: Desktop overlay, `registerBandFieldBridge`, minify public names, enterprise control plane. Do not pack 284–288.

#### densable 2.1.251 leftover (2.7.53 / 2.7.54 / 2.7.55 / 2.7.56 / 2.7.57 / 2.7.58)

Stacked on landed **2.1.248** + **2.7.52 #13 `GMt` hotfix**. Source of truth: `docs/upstream-extraction/v2.1.251/official-251-checklist.md` (**HAVE 65 / PARTIAL 0 / GAP 0 / N/A 6**). Includes daemon attach probe (Rlt/bv) + KW detach / per-screen `#s`, eBt/`Mn=200`, file-tool O_NOFOLLOW, RC `policy_disabled`, Chrome permission pipeline, teleport `startupFailure`, etc. N/A: Desktop / cloud / install size / VSCode. Do not invent `onAttachRequest` / `BackgroundGesture` / fd ancestor loops / `Jh`/`cT`.

#### densable 2.1.251 #13 hotfix (2.7.52)

Stacked on landed **2.1.248**. **At ship time this was not** the 251 leftover pack. thinking off + xhigh/max no longer client-throws; gold `GMt` clamps outgoing `{type:"disabled"}`; `Du`/`Ln`/`i5n`; mechanical `sX` / MCP host. Do not invent `artifact_comment_triage` / classifier `Vm`. `Ge` persist writers were out of that hotfix.

#### densable 2.1.248 alignment (2.7.51)

Source of truth: `docs/upstream-extraction/v2.1.248/official-248-checklist.md` (**HAVE 47 / PARTIAL 0 / GAP 0 / N/A 2**), `cross-pack-residuals.md`. Stacked on landed **2.1.247**. **Do not fold 249+**; do not invent cloud-container credentials / VSCode host / `workflow-authoring` skill body.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **#1 restricted** | `--restricted` / `CLAUDE_CODE_RESTRICTED` + leftover LaunchOptions / SettingsSource bags | `Cwn`/`GC` ≠ `Yk`; no Yt / pinned-wrapper invent |
| **#16 / #23 / #24** | AgentView.refresh + Fh missing fields; official Claude.ai connector classify; headersHelper 401 retry | no second Fh/rp invent; no oauth toast invent |
| **#40 workflow-authoring** | SEA `pXt` + playbook slim; bundled skill registration | do not invent skill body |
| **#32 / #39** | N/A cloud credentials / VSCode | same-missing = aligned |
| **rest #2–#31 #33–#38 #41–#49** | HAVE (locked SEA bodies) | changelog oversell is not a contract |

#### densable 2.1.247 alignment (2.7.50)

Source of truth: `docs/upstream-extraction/v2.1.247/official-247-checklist.md` (**HAVE 31 / PARTIAL 0 / GAP 0 / N/A 2**), `cross-pack-residuals.md`. Stacked on landed **2.1.246**. Shipped in **2.7.50**; continues under **2.7.51**. **Do not fold 249+**; do not invent cloud hosts / hook MB / `/share` alias.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **#1 SendFeedback** | leftover `/feedback`/`/bug` split + `jr`/`Dfs`/`Ri`/`Nfs` + `Lfs` `DE`=`validateStorageKey` | `ye`/`Ht`/`Jt` no body = aligned; do not steal official `share` alias |
| **#8 / #19 / #25** | `lre` leftover; `Yjo` aside; `n0c`/`k` print | do not invent MB / stderr caps |
| **#23 / #24** | N/A cloud host | same-missing = aligned |
| **rest #2–#22 #26–#33** | HAVE (locked SEA bodies) | changelog oversell is not a contract |

#### densable 2.1.246 alignment (2.7.48 / 2.7.49)

Source of truth: `docs/upstream-extraction/v2.1.246/official-246-checklist.md` (**HAVE 59 / PARTIAL 0 / GAP 0 / N/A 2**), `cross-pack-residuals.md`. Stacked on landed **2.1.243**. **2.7.48** landed the 246 CLI product surface; **2.7.49** rebuilds all platform binaries. No official 2.1.244 bullets — **do not fold 245 glibc**. 247 ships in **2.7.50**, 248 in **2.7.51**; **do not fold 249+**.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **#1 / #42** | wildcard allow `valid:true`+warning; dangling `&&`/`\|\|` → ERROR → ask | do not turn that into deny |
| **#4 / #6** | `rg`: `F` aborts and `x=null`; sticky / large unpinned scroll only clears freeze | do not change `MAX_MOUNTED` / overscan; sticky abort does not null `x` |
| **#16 / #18** | keep worktree if no `CLAUDE_BASE` / lock unread; plugin cache SHA dedupe | `blu` does not call `Slu` |
| **#22 / #52** | `/reload-plugins` counts `skills/*/SKILL.md`; `/cd` apply-now; official hosts pass `applyStagedInstalls: false` | `/cd` `ft` still omits replace |
| **#44 / #45 / #54 / #55** | withhold misrouted cred; `decodeJwtExpiry`; abort still yields `max_turns_reached`; GJn already yields `server_error` | no JWT `jp` / second yield invent |
| **storageV5** | empty `qb` + pin `UF(e=qb)` | CLI does not auto-call `qF` |
| **N/A 2** | #39 #59 official installer | same-missing = aligned; do not invent |

#### densable 2.1.243 alignment

Source of truth: `docs/upstream-extraction/v2.1.243/official-243-checklist.md` (**HAVE 49 / PARTIAL 0 / GAP 0 / N/A 11**), `cross-pack-residuals.md`. Already landed; shipped with 246 as **2.7.49**, and continues in **2.7.51**. No official 2.1.240/241 bullets — **do not fold 245+**.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **#24 WIF** | `y`/`pe`/`me`/`H`/`Ee`/`lt`: user_oauth fail-closed; OIDC env-quad fail-open; `lt` clears TokenCache and records last-issued (not disk) | no JWT-org / Sentry / `jwo` invent |
| **#11 MCP `-p`** | remote MCP disconnect peek/detach then reconnect; apply only when `peekSettled===w` | do not mix with 239 #15 |
| **#13 / #14 auto-mode** | empty cache `gb-before-mode`; disk killswitch recheck; xml_s1 resets wall clock per fetch | latch `ASe=$O=null` never hits |
| **#55 / #56 RC** | poll 404 remint ≤3 (same `environment_id`); `BridgeFatalError` rejected | crash+idle 404 uses `yt`; no sticky `crashedSessionIds` invent |
| **#19 / #33 / #53** | urlOutdent leading cols; Ctrl+[ vim ESC; macOS Finder `request_access` | — |
| **#26 / #35 / #36** | hook-if command-subst fallback; sandbox exit 0 still annotates violations; usage persist without invent ISO window | — |
| **#39 / #44 / #57** | Chrome stable launcher; org env pin (no JWT); inbox first-line 30s deadline | — |
| **N/A 11** | four VSCode + Desktop CIMD + cloud mid-turn + official installer / heap_gc | same-missing = aligned; do not invent |

#### densable 2.1.239 leftover alignment (2.7.47)

Source of truth: `docs/upstream-extraction/v2.1.239/official-239-checklist.md` (**HAVE 59 / PARTIAL 0 / GAP 0**), `cross-pack-residuals.md`. Stacked on **2.7.46** (236–238). **2.7.47** ships the 239 leftover plus 236/234 closeout: `@synced` hydrate, artifact auto-react, NMs permission Host, plan-resume hard gate, core shell + ledger; plus local Multi-API window tables and Win32 title unstick (**not** densable 1:1). No official 2.1.240/241 bullets — do not fold them in.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **#4 cloud-synced plugins** | `@synced` + disk hydrate + `setSyncedPluginDirs` | default `CLAUDE_CODE_SYNC_PLUGINS` OFF (official opt-in); no cowork store invent |
| **#13 plan resume** | resume runs `y_u` / `applyPlanModeResume`; **continue is hard-gated off** (`skipPlanModeResumeBecauseContinue` / `Jqy`); print `--continue` does not call `applyPrintPlanModeResume` | no cloud CCR E2E / `EaT` / RCS store invent |
| **artifact auto-react** | watch / reply / relay + parse5 + `MonitorWsTask` | no cloud artifact host invent |
| **NMs permission** | permission Host split (`NMs`) | no VSCode host invent |
| **#44 / #56 CRI** | `createCriPolicyPrecheck` on `buildFetch`; `Ohu`/`G1s` NO_PROXY | official has no local cri writer / hosted `KFy` MITM — same-missing = aligned |
| **#59 VSCode usage** | CLI SEA 0 hits | no VSCode banner invent |
| **236 closeout** | drop tip invent `goalIdleArmGeneration` (cancel = `clearTimeout` only) | do not restore the generation gate |
| **234 leftover** | anthropic profile / OIDC / oRr “Run /login” | no storageV5 invent |
| **Local (not densable)** | Win32 Terminal title 40ms unstick; DeepSeek / Grok / Kimi context-window tables + China DeepSeek vision-exp row | official SEA has neither the delay nor Multi-API tables |

#### densable 2.1.236–2.1.238 alignment (2.7.46)

Sources of truth:

- `docs/upstream-extraction/v2.1.236/official-236-checklist.md` (**HAVE 32 / PARTIAL 0 / N/A 1**)
- `docs/upstream-extraction/v2.1.237/official-237-checklist.md` (**HAVE 3**)
- `docs/upstream-extraction/v2.1.238/official-238-checklist.md` (**HAVE 39 / PARTIAL 0 / GAP 0**)

Stacked on **2.7.45** (235 + 234 quota). **2.7.46** ships **236–238** CLI product surface and restores **234 leftovers** still present in official 238 SEA (stale Enter `qvm`/`hSl`, SendMessage `to` 300/`searchTruncated`, sessionRestore `GGc`, session persist, markdown `d0l`, marketplace allowlist). Ship-time README said 236 PARTIAL 12 / 238 PARTIAL 5; **local contracts later closed to HAVE** (live E2E / chrome UI are not extra gaps).

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **236** | `ANTHROPIC_DEFAULT_MODEL`, SendMessage `notify_when_idle`, sandbox `**/.env` deny, fullscreen single-fail fallback to classic, goal idle check-in (tip invent `goalIdleArmGeneration` removed), `/model` `LFh`/`sgM`, slash `Did you mean`, REPL SIGTERM | **#33 VSCode host a11y N/A**; `#10/#24` same-missing independent needle = aligned |
| **237** | gateway/custom baseURL `canMarkApiSystem`; built-in **Concise** output style; `isOutputLineTruncated` `r7` typeof+wrap | **no** Proactive invent |
| **238** | `keybindingFlavor` readline, marketplace/MCP `headersHelper`, runner defer-shutdown / Proxy-Authorization, isolation `work-tree-elsewhere`, RC Stop/sign-out/403, update check 10s, 39 HAVE | no live E2E / chrome UI invent; **no** leftover #3 `identity_changed` / G0S / storageV5 |
| **234 leftover** | stale Enter resume, `to` single-line+300, `searchTruncated`, UNC/NT refuse chdir, session persist + `permissionRecheck`, markdown href/table/HR | no G0S unknowable-rescan invent |

#### densable 2.1.234–2.1.235 alignment (2.7.45)

Sources of truth:

- `docs/upstream-extraction/v2.1.235/official-235-checklist.md` (**HAVE 15 + analog 3 / N/A 1**; 19 official rows. analog = footnote, not a gap)
- `docs/upstream-extraction/v2.1.235/changelog-2.1.235.md`, `progress.md`
- Neighbor: `docs/upstream-extraction/v2.1.235/changelog-2.1.234-neighbor.md` (quota auto-resume already on tip)

Stacked on **2.1.233** (npm **2.7.40–2.7.44**). **2.7.45** ships **2.1.235** CLI product surface (#1–#18) plus tip **2.1.234** quota auto-resume, and closes adversarial residuals: **C1** Edit/Write `contentWithheld`, **I1** cloud-session RC gate; also CLI IDE bridge `uSm` and quota rearm `HEv=2` (extras, not checklist primary rows).

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **input / render** | #1 `settings.spellcheck` underline-as-you-type; #3 md-list OIl=32 + hanging; #4 multiline highlight shift; #8 slash `oX` for `&amp;|&lt;|&gt;`; #15 vim `savedCursorOffset`; #16 dialog `getFocusedValue` same-tick | spawn env / cleanup residuals per checklist |
| **permissions / Agent** | #5 Shift+Tab `confirm:cycleMode` (comment open → collapse field); #6 omit `subagent_type` + GP-unavailable clear error; #7 notebook `contentWithheld`; #12 `suppressAlwaysAllowRule` + grant coverage match; **C1** Edit/Write B7S withhold (`GFt`/`sRe`, one-time-only) | UNC network withhold still Windows-only (same #7 residual) |
| **tools / context** | #2 LSP `hasEverConnected` latch; #9 update footer `failureHint`; #10 `showExpandedTodos` persist; #11 cloud bg delta poll; #13 embedded rg **15.0.x newer than** SEA 14.1.1 (patho fail-fast + `-m/-A/-C`); #14 autocompact-off hint; #17 SendMessage `message_too_large` | **no** rg 15→14 / JS fake fail-fast; sidecar≠SEA argv0 notes only |
| **RC / IDE** | #18 `claude rc`↔interactive enterprise-gateway same gate; **I1** `CLAUDE_CODE_REMOTE`/`mX` cloud-session denial; **uSm** CLI IDE bridge 14 gates + survey/nudge routing | **#19 VSCode host focus N/A** (invent-ban); no gateway / Desktop·cloud handoff invent |
| **234 neighbor / rearm** | tip **2.1.234** quota auto-resume; rearm `REARM_CAP=2` + xxi same-family | no storageV5 / overage_included client invent |

#### densable 2.1.231–2.1.233 alignment (2.7.40 → 2.7.43; 2.7.44 product patch)

Sources of truth:

- `docs/upstream-extraction/v2.1.231/official-231-checklist.md` (**HAVE 1** + cup/r8o residual)
- `docs/upstream-extraction/v2.1.232/official-232-checklist.md` (**HAVE 43 / PARTIAL 2 / N/A 4**; 49 official rows. `#14/#43` = 233 revert ledger; tip = current official)
- `docs/upstream-extraction/v2.1.233/official-233-checklist.md` (**HAVE 14** + verify-only/pre-exist; **N/A 3**)

Stacked on **2.1.229** (npm **2.7.39**). **2.7.40** closes 231→233 in one ship line (including 232 review residuals: G7 `cse_*`, thinking-only re-stream, ERA probe, remint wiring). **2.7.41** finishes residual MCP v2 migration: full method+params `setNotificationHandler` (channel/IDE/VSCode/print), `ctx.mcpReq`, elicitation-complete guard order, plus process-global `mock.module` isolation. **2.7.42** closes tools/list boundary and residual casts: `listToolsResult`, densable `createSdkMcpServer`/`tools/call` path, `k0i` implements, channel origin. **2.7.43** review close-out: thinking-only cost credit, G7 `cse_*` abandon clear, `epoch_stale`-only Ot; OpenAI/Grok/Gemini catch via `getAssistantMessageFromError` so PTL reaches reactive compact. **2.7.44** teammate default model: unset/null follows leader / `ANTHROPIC_MODEL` (Opus last-resort only), and forwards Anthropic model env pins.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **231 OAuth** | MCP pre-registered clients (e.g. Slack) redirect: **JFr=`localhost`** (listen still `127.0.0.1`); preferred-port reuse; `preserveClientRegistration`; custom `redirectUri` skips localhost listener | **Overrides 229 #12** `127.0.0.1` hostname. **redirect host ≠ listen host** on purpose; do not write tip back to 229 |
| **232 agent / cross-session** | fork product default ON (runtime gate, not compile `FORK_SUBAGENT`); `@` peer mention; SendMessage bare-name delivery; unique live session names; dialog expiry / inbound policy | full cloud sessions / inProcess team-file not invented |
| **232 security / marketplace** | GitLab token-family redaction + `glab` path protection; marketplace aliases; GitLab nested-subgroup clone; PS `PSDefaultParameterValues`; nested git trust; UDS socket-dir harden | **#10/#11/#22 gateway, #45 Cowork N/A** |
| **232 RC / stream** | remint ~30min / Ls+Hde/gzp; G7 teleported + keep `cse_*` across failed reconnect; thinking-only re-stream (Po=1/sr=2); stream idle → `api_timeout`; mTLS hot-reload; region sanitize | live remint e2e harness not default |
| **232 other** | MCP connect timeout (y0/Obf/ERA/probe); sandbox.ripgrep only user/managed/`--settings`; plugin install refreshes marketplace first; `/code-review` high+ bg; OpenAI/Grok max prompt length → PTL | — |
| **233 MCP v2** | product path **`@modelcontextprotocol/client@2` + `server@2` single stack** (listen reopen/park, BVa probe, string handlers, `mcpServerKeyHash`); v2 type re-exports; structural auth guards | **no apps gateway invent**; transitive agent-sdk may still pull sdk 1.x |
| **233 harden / UX** | cgroup `TOOL_MEMORY_LIMIT`; `WEBFETCH_CACHE_TTL_MS`; argument double-expand sentinels; `\??\` UNC; bare skills validate; `/effort` screen-reader list; Todo/Tds opt-in; hide GitHub tip on non-GH remotes; `cd && >` discard targets | — |
| **233 official reverts** | **Revert 232 Cygwin symlink write gate + Bash `< file` product gate**; `TREE_SITTER_BASH` not in DEFAULT; keep `validateInputRedirections` residual, do not call from product path | wait for densable narrower gate; **do not re-enable by default for checklist** |
| **Feature defaults** | inherit 229: **REACTIVE_COMPACT** + UDS/LAN/TEAMMEM/KAIROS periphery ON | collapse/snip still OFF; `ULTRAPLAN` product-cut; compile `FORK_SUBAGENT` still optional |

#### densable 2.1.229 alignment (2.7.39, included)

Source of truth: `docs/upstream-extraction/v2.1.229/official-229-checklist.md` (**HAVE 27 / N/A 5 / GAP 0**), `changelog-2.1.229.md`. Stacked on **2.1.228**. **2.7.39** also ships **DEFAULT_BUILD `REACTIVE_COMPACT`** (long-session 413/PTL withhold + try recovery; **not** CONTEXT_COLLAPSE / HISTORY_SNIP) with densable **ex / Jsa / Rhe** gates.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **context / PTL** | #20 messages-only >32MB `request_body_over_limit`; #25 Ysa/bua “automatic compaction failed”; **`REACTIVE_COMPACT` product default ON**; try gated by densable **ex()** (`isAutoCompactEnabled`) + **Jsa** (source/$Ir/yAt) + **Rhe** (remote GB) | **CONTEXT_COLLAPSE / HISTORY_SNIP** still OFF; precompute swap not shipped |
| **OAuth / attribution / 1M** | #12 this pack once landed MCP OAuth `127.0.0.1` hostname; **tip now = 231 `localhost`** (listen still `127.0.0.1`); #10 attribution `ignoreEnvOptOut` + auto-mode force; #11 subscriber 1M only first-party/unix socket | do not revert tip to `127.0.0.1` from the 229 row |
| **SHR / Windows** | #2 server launcher hooks; #23 GCM fail-fast; #29 win32 requires `--base-dir`; #22 managed-mcp exclusive soft-skip | — |
| **plugins / peers / stream** | #4 marketplace `command`+`link`; #5 ListAgents offline/cloud; #6 VirtualMessageList keys; #16 plugin in-use markers | — |
| **tools / paths / blank** | #7 safeToolInput non-string; #8 ProgressBar/MarkdownTable clamp; #9 Windows `\\?\`/UNC strip; #19 stream-json blank gate | — |
| **workflow / other** | #17 host-core concurrency; #24 prefix stagger; #26 IPv6 doctor; #27 login OAUTH re-warn; #28 commit-push-pr deny; #13/#14/#15/#18 RC/GH/diagnostics/cron | **#3** SSE host ping, **#21** Desktop OTEL, **#30–#32** VSCode **N/A** invent-ban |
| **Feature defaults** | **REACTIVE_COMPACT** + UDS/LAN/TEAMMEM/KAIROS periphery ON | collapse/snip still OFF; `ULTRAPLAN` product-cut |

#### densable 2.1.228 alignment (2.7.37, included)

Source of truth: `docs/upstream-extraction/v2.1.228/official-228-checklist.md` (**HAVE 17 + PARTIAL 1 / GAP 0**; #12 core-only), `changelog-2.1.228.md`, `cross-pack-residuals.md`. Stacked on **2.1.227** (223–227 already on git; this npm line closes through 228).

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **Ink / input** | layout fault immediate re-layout + reportLayoutFault*; **kTd** text whole-token SGR/X10 re-ESC only; incomplete CSI in tokenizer buffer / NORMAL_TIMEOUT flush | no pendingSgr/absorbMm/2-param KE empty invent; KE progressive sinks = local delta |
| **Windows / SHR** | `uio` parent-of-Git where filter; checkout hook skip on non-push + warn; follow-up hold + `countNonMonitorTasks`; emit→clear densable order | no clear-first / re-arm idle invent |
| **UDS / LAN / RC** | `key_publish_failed` hard-fail start + `CLAUDE_CODE_MESSAGING_TOKEN`; LAN TCP pre-auth + timing-safe compare; RC reattach owner meta / noHistoryBackfill; left-arrow stash bridge | no dual UDS token / pairing invent |
| **skills / tools / cloud** | syncedSkills harden core (shadow/sanitize/no `!`/`@`); Write/Edit Jqy/MCt + l8t `errorCode:13` (validateInput+call); Vertex fail-fast + Bedrock GKd wiring; St mid-turn attachments | #12 **core only** (no full claude.ai ingest); #3 `/tui` Bxa `--model` pin only |
| **other** | cleanup keeps memory; plugin symlink not orphaned; marketplace ssn whole-entry; title ◐/◑; auto-mode drop expensive sentence; cross-session from-name; local PR subscription store | **223 #3 teleport** invent-ban; **221 #12** DEP-HAVE (srt) |
| **Feature defaults** | **UDS_INBOX / LAN_PIPES / TEAMMEM / KAIROS periphery** DEFAULT_BUILD **ON** | `ULTRAPLAN` product-cut; `tengu_ccr_bridge` not default true |

#### densable 2.1.222 alignment (2.7.36, included)

Source of truth: `docs/upstream-extraction/v2.1.222/official-222-checklist.md` (**HAVE 21 / GAP 0**), `changelog-2.1.222.md`. Stacked on **2.1.221**. **2.7.36** is a 222-line hotfix for the empty streaming `●` after collapsed tool groups (`hasContentAfter` drops invent `||streamingPreview`; whitespace / strip-empty does not paint XEl).

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **worktree / permissions** | every-session worktree isolation fences (file edits + Bash); PreToolUse auto-allow cannot bypass `requireCanUseTool`; SendMessage auto-mode classifier; `disable-model-invocation` asks user to run skill | — |
| **streaming UI / reliability** | UNf/BNf/WNf/Qci streaming store; salvage survives pH.clear; close-after-complete no false mid-response; gateway keep-alive ping; preflight proxy + 10s timeout; file watcher error teardown; SR EOL delete; **2.7.36: empty streaming `●` / false past-tense “Ran N…”** | — |
| **RC / settings / host** | `remoteControlAtStartup`: project/local cannot enable (can disable); `flagSettings` + `projectSettingsAliasesUserSettings`; host model overlay beats stale managed-settings | — |
| **tools / cost / git** | MCP usage only when tools truly consumed; SendMessage summary truncate; tool-gone still rendered; post-push PR link; raw git diff `--no-textconv`/`--no-ext-diff`; agent family alias step-down | — |
| **Feature defaults** | **ULTRAPLAN** product-cut (command / dialogs / ccrSession deleted; not a `FEATURE_ULTRAPLAN=1` residual gate) | **UDS_INBOX / LAN_PIPES / TEAMMEM** ON since 2026-08-12; **KAIROS periphery** channels/push/webhook ON |

#### densable 2.1.219–2.1.221 alignment (2.7.37, included)

Sources of truth:
- `docs/upstream-extraction/v2.1.219/official-219-checklist.md` (**HAVE 24 / GAP 0**)
- `docs/upstream-extraction/v2.1.220/official-220-checklist.md` (public 1-liner N/A + SEA residual **HAVE**)
- `docs/upstream-extraction/v2.1.221/official-221-checklist.md` (**HAVE 35 / GAP 2 / N/A 2**)

Stacked on **2.1.218**. **Historical snapshot** in older tables may still say GAP for #10/#12 — **current** status in checklist / `cross-pack-residuals.md`: **#10 HAVE** (API-request null-proto/hasOwn); **#12 DEP-HAVE** (sandbox-runtime, not CLI invent). #1 VSCode Focus / #38 gateway model 400 remain **N/A**.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **2.1.219 models / caps** | Opus 5 catalog (EHl/ON) + 1M picker “Opus (1M context)”; nest depth default 3 (hazel_trellis); `workflowSizeGuideline`; stream-json nested `--forward-subagent-text`; Fable credits stale cache | — |
| **2.1.219 permissions / hooks / UX** | `sandbox.network.strictAllowlist`; `DirectoryAdded` hook; init `mcp_server_errors`; GIT_BASH basename validate; Vim left-on-empty → agent view; SR suffix append; RC endpoint naming; MCP policy `${VAR}` | — |
| **2.1.220 residual** | `isEntitlementOverlayUnavailable` / entitlement deny-set; `entitlement_blind` telemetry; blind opus-5 → opus-4-8 substitute | Official public has no per-bullet product list (N/A) |
| **2.1.221 security / permissions** | sandbox credential `mode:"mask"`; zsh `[[ ]]` unquoted `&`; **PowerShell quote-path pWo fail-closed ask**; Bash U5e/cle full `bareAssignmentNames` (for danger set / declaration flags / Pws·uVu) + ZRu reads bare only; **#10 constructor API-request HAVE** | **#12 large-upload TLS** = **DEP-HAVE** (srt); do not invent CLI handler |
| **2.1.221 session / plugins / UI** | prompt-audit; session title sanitize; Vim yank share / undo-to-empty; plugin install catalog refresh + reload clears notice; `/status` session kind; Stats cache breakdown; ultrareview no-branches; bg commit/draft-PR policy; Vertex ToolSearch native wire | **#1 VSCode Focus** N/A; **#38 gateway** N/A |
| **Feature defaults** | Build default feature set in `build.ts` | **UDS_INBOX / LAN_PIPES / TEAMMEM** ON since 2026-08-12; **KAIROS periphery** channels/push/webhook ON; **ULTRAPLAN** still OFF |

#### densable 2.1.218 alignment (2.7.33, included)

Source of truth: `docs/upstream-extraction/v2.1.218/official-218-checklist.md` (**HAVE 35 / N/A 1 / GAP 0**), `changelog-2.1.218.md`. Stacked on **2.1.217**. Do **not** claim “36/36 solid HAVE” — official **#9 gateway spend metering** is **N/A** (go-hare does not ship a gateway); CLI cousin `application-inference-profile` cost resolve is a separate HAVE.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **code-review / ultrareview** | `/code-review` bg subagent + stacked slash; `/code-review ultra` non-interactive cloud; `/ultrareview` descriptive args + invalid-arg feedback | — |
| **a11y / input** | SR delete announce; VoiceOver trailing space; plugin/settings `declareCursor`; multi-line paste Ctrl+J→newline; left-arrow confirm + AgentView Esc return | — |
| **Permissions / auto-mode / sandbox** | dangerous-rm/`&`/Win path circuitBreaker; plan+auto RO Bash→classifier; sandbox IDE commands fail-closed; agent frontmatter hooks need workspace trust | — |
| **Session / engine** | Host teardown phantom turn + sticky permissionLayers; suppress false interrupt; fork `logical_parent_uuid`; prompt history race; overflow retry + Ctrl+B shell caps | — |
| **Cloud / remote / IDE** | Bedrock setup assume-role/partition/proxy; CCR closed-gate stops heartbeat; IDE selection mid-emoji + sibling_context_error; PR link flush 2s | — |
| **Frontmatter / skills / trust** | agent name ban `:`; fork skill default background; bool yes/no/on/off/1/0; plugin `--config KEY=VALUE`; `/deep-research` manual-only; trust shows repository root + RC multi-env Add-server | **#9 gateway metering** N/A |
| **Ink / Agent Views (ship hardening)** | skipSyncMarkers; unmount skips paused previous-output; no empty-frame skip; Esc = densable JH done + O7 `suppressResumeHint` (no attach-origin black screen) | UDS/LAN/TEAMMEM default OFF |

#### densable 2.1.217 alignment (2.7.32, included)

Source of truth: `docs/upstream-extraction/v2.1.217/official-217-checklist.md` (**HAVE 20 / GAP 0**), `changelog-2.1.217.md`. Stacked on **2.1.216**.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **Caps / budget** | concurrent subagents default 20; nested depth default 1 (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` / hazel_trellis); `--max-budget-usd` halts bg subagents | — |
| **paths brace** | frontmatter brace budget (Xug=1000 / Jug=4MB); over budget → unexpanded + warn | — |
| **Hyperlink / tips / login** | `FORCE_HYPERLINK`; frontend-design tip lifetime ≤3; login-expiry warning 3 days | — |
| **emoji** | shortcode typeahead + `emojiCompletionEnabled` | — |
| **bg isolation #5** | symlink cwd canonicalize (`eq`/`N6g`/`XNe`/`hsr`); Shell `context_lost`→`worktree_gone`→VRu→bash ZRu; `bareAssignmentNames`+YPg/FJi/tLg; Write e7 / Edit·Notebook e12 | **stricter parse failure** (`parse-unavailable` fail-closed vs densable empty simple) |
| **Reliability** | transcript writer ENOSPC; MCP truncate no full rehydrate; Opus 4.8 Bedrock 1M; SR startup quiet; managed OTEL endpoint supremacy; malformed attachment resume; attach footer gap; Win absolute taskkill | UDS/LAN/TEAMMEM default OFF |

#### densable 2.1.216 alignment (2.7.31, included)

Source of truth: `docs/upstream-extraction/v2.1.216/official-216-checklist.md` (**HAVE 38 / N/A 1 / GAP 0**), `pack-report.md`, batch extracts. Stacked on **2.1.214/215**.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **Sandbox** | `sandbox.filesystem.disabled` (skip FS isolation, keep network egress); first-class credentials | — |
| **Long session / normalize** | quadratic message-normalize fix (Map + cursor); `/context` over-limit warning; failed compact as error | — |
| **Auth / auto mode** | OAuth 401 sideQuery retry; AskUser free-text neutral wording; Chrome missing-scope 403 loop; MCP re-auth without early revoke | — |
| **worktree / bg** | git isolation (block `git -C`/`GIT_DIR` into shared checkout); foreign-repo resume; deletable no-git worktree; daemon `stop --any` no mis-kill; resume agent identity; bg startup cancel immune to interrupt | — |
| **Permissions / Shell / PS** | list/negation redirect; Win network-path RO prompt; non-ASCII word boundaries; PS invisible Unicode; stronger git/gh args | — |
| **UI / session UX** | @-mention/hooks/vim paste/statusline/resume-picker; Esc-Esc rewind; agent list Ctrl+X delete; GUI editor handoff; fullscreen dialog/config/footer; skill menu hot refresh; plugin skill prefix; one-line fork confirm | — |
| **Other** | `/rewind` no symlink/hardlink; ultrareview size/empty-diff; spend-limit reason; telemetry user_abort; needs-input park; dataviz palette; cloud interrupted-turn re-run | **#39 VSCode RTL** N/A; UDS/LAN/TEAMMEM default OFF |

#### densable 2.1.215 alignment (included in 2.7.31)

Source of truth: `docs/upstream-extraction/v2.1.215/official-215-checklist.md` (**HAVE 2 / N/A 1 / GAP 0**).

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **Skills policy** | `/verify`, `/code-review`: `disableModelInvocation: true` + user `/` still works | Do **not** disable `/simplify` (still model-invocable); verification-agent copy N/A |

#### densable 2.1.214 alignment (2.7.30, included)

Source of truth: `docs/upstream-extraction/v2.1.214/official-214-checklist.md` (**HAVE 47 / GAP 0**), batch extracts. Stacked on the **2.1.212** closeout: safety valves, EndConversation, PS/Bash, bg daemon, RC ready-push, etc.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **Permissions / Bash / PS** | single-segment `dir/` allow cwd-only; PS 5.1 bypass; fd redirect fail-closed; >10k prompt; zsh `[[ ]]`; help/man; docker daemon-redirect; PS stdin/encoding/where·fc·diff | — |
| **Session / tools** | EndConversation; long-tool progress heartbeat; stream cost double-count fix; advisor network stall; hooks exit 2 priority | — |
| **GrowthBook / OAuth** | null/malformed payload no crash/no cache wipe; OAuth rotation refreshes flags | — |
| **bg daemon** | yield keeps successor control socket; idle retire; `claude rm`/AgentView deleteJob; non-git force delete; transcript directory false hits | — |
| **RC ready-push** | explicit RC + GB nudge only; reject outbound/reattach/bg/agentId; impression counters; `onInteraction` activity latch | No further KAIROS product surface |
| **OTel / MCP / other** | message.uuid / client_request_id / tool_source; OTEL content max; out-of-context trace; MCP list_changed keep-previous; flag settings plugins; ultrareview empty-tree; SessionStart `source:"fork"`; etc. | — |
| **Feature defaults** | Build default feature set in `build.ts` | **UDS_INBOX / LAN_PIPES / TEAMMEM / KAIROS periphery** ON since 2026-08-12; **ULTRAPLAN** still OFF |

#### densable 2.1.212 alignment (2.7.29, included)

Source of truth: `docs/upstream-extraction/v2.1.212/official-212-checklist.md` (**HAVE 44 + N/A 1, 0 GAP**), `pack-report.md` closeout, `residual-qre-jes-2026-08-06.md`.

| Surface | Landed 1:1 | Intentionally out of scope |
| ------- | ---------- | -------------------------- |
| **Session safety valves** | WebSearch / subagent default 200 + env; `/clear` resets; MCP long-call auto-background (default 2min / env) | — |
| **`/fork` · `/subtask`** | `/fork` = background session copy + keepParent; in-session full-context worker = `/subtask` | Do not keep legacy in-session path named `/fork` |
| **Agents UX** | agent-view `/resume` picker → bg; reopen stopped; cold attach transcript; footer `N done`; **Needs input** | — |
| **`claude auto-mode reset`** | confirm prompt + `--yes` | — |
| **Reliability / UX batch** | plan bash writes, worktree symlink guard, hook `continue:false`, print SIGTERM 143, Win PS7 bg, shell `!` paths, bare `/btw`, SendMessage preview, Web 529, mid-conv cache, etc. (see checklist) | No **2.1.210** collapsed-tool live elapsed (adjacent) |
| **ultrareview / teleport** | Qre create stays `POST /v1/sessions`; OTe/KLc/H8/F1g/nts on `/v1/code/sessions`; o9t token, payload wrap, archive=kill | Do not invent main-CLI `--project/--ref/--on-branch` flags densable never registers (rts middle layer already ready) |
| **Feature defaults** | Build default feature set in `build.ts` | **UDS_INBOX / LAN_PIPES / TEAMMEM / KAIROS periphery** ON since 2026-08-12; **ULTRAPLAN** still OFF |

### Recent updates (2.7.5 → 2.7.58)

| Version | Highlights |
| ------- | ---------- |
| **2.7.58** | **densable 2.1.283 leftover wrap** + **gold `h1`/`yi` streaming preview**: plugin-eval sandbox fence (`af` Te..Zn), DualInk permissions, leftover unique/cloud/headless, print/tools wiring. wrap-stream **measure subtracts the last visual row first** (short open sentence height 0); `yi` inner row clips the ● to leftover height so a lone bullet is not painted. All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.57** | **wrap-stream empty first-line skip** + **densable 2.1.252 hotfix**: do not paint a lone `●` for an open first line (`hideTrailingLine && !displayedHasNewline`). 252 #1 `Fk` pinWriteTarget Mac realpath same-inode alias + recover clause; #2 `di` empty `settings.local.json` treated as missing; #4 `Sn`/`ap` task-notification 100k-char cap + hysteresis. #3 Desktop/VS Code RC stall **N/A**. All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.56** | **hide visually empty streaming preview ●**: whitespace / strip-only XML / `(no content)` no longer paint a lone bullet (`isEmptyMessageText` restored on `resolveStreamingDisplay` + `StreamingTextPreview`). 2.7.55's falsy-only gate mounted an empty `●` over Cooking. All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.55** | **streaming empty-content display path**: keep the full deferred-message list + salvage / placeholder bridge for empty-content streams; **does not** ship the function-hook compositor (parked on `feat/plugin-function-hooks-282`). All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.54** | **sticky virtual-scroll clamp aligned to gold `cn = un && !yt`**: skip APPLY of leftover range clamp when sticky; **do not delete** `scrollClampMin/Max`. Fixes blank transcript + Jump to bottom (unsticky wheel still needs those bounds). All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.53** | **densable 2.1.251 leftover** (on 2.7.52 / 248+#13): HAVE **65** / N/A **6**. Daemon Rlt/bv + KW detach / `#s`, eBt/`Mn=200`, file-tool O_NOFOLLOW, RC `policy_disabled`, Chrome permission pipeline, teleport `startupFailure`, etc. N/A: Desktop / cloud / install size / VSCode. No `BackgroundGesture` / fd ancestor-loop invent. All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.52** | **densable 2.1.251 #13 `GMt` hotfix** (on 2.7.51 / 248): thinking off + xhigh/max no longer client-throws; clamp outgoing `{type:"disabled"}`; `Du`/`Ln`/`i5n`; mechanical helpers / artifact `sX` / MCP host. At the time: no leftover pack / triage / classifier `Vm` invent. All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.51** | **densable 2.1.248** (on landed 243+246+247): HAVE **47** / N/A **2**. `--restricted`, agent `cacheTtl`, runner `--client-label`, managed-settings load diagnostics, official Claude.ai connector classify, headersHelper 401, `workflow-authoring` skill, PR Not-Modified, `/loop` 3P, SendMessage parent-session reply, etc. N/A: cloud-container credentials / VSCode. No cloud host / VSCode extension body / skill body / 249+ invent. All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.50** | **densable 2.1.247** (on landed 243+246): HAVE **31** / N/A **2**. SendFeedback leftover, REPL `fallbackModel`, hook `lre`, sandbox settings-symlink scrub, PTY `EHOSTDEAD` (including Node/Windows adapter), marketplace `strip-ansi`, unconditional preflight exit. No cloud host / hook MB / `/share` alias / 248+ invent. All-platform rebuild of 8 `@go-hare/claude-code-*` targets. |
| **2.7.49** | All-platform binary rebuild (8 `@go-hare/claude-code-*` targets). Product surface is still the **2.7.48** 243+246 landing. No 244/245. 247 is not in this release. |
| **2.7.48** | **densable 2.1.246** (on landed 243): HAVE **59** / N/A **2**. #1 wildcard allow warn, #4/#6 `rg` freeze abort, #16 keep user worktrees, #22 skill counts, #42 dangling `&&`/`\|\|`, #44 withhold, #52 `/cd` apply-now, #54 abort+maxTurns, storageV5 empty `qb` pin. N/A: official installer. No 244/245/247+; no `blu`←`Slu` / auto `qF` / JWT-org invent. 243 HAVE 49 ships in the same version. |
| **2.7.47** | **densable 2.1.239 leftover closeout** (on 2.7.46 / 236–238): `@synced` disk hydrate (`CLAUDE_CODE_SYNC_PLUGINS` default OFF); artifact auto-react (watch/reply/relay + parse5); NMs permission Host split; plan resume **continue hard gate** (resume runs `y_u`; print `--continue` does not); CRI `createCriPolicyPrecheck` + NO_PROXY. **236** drops invent `goalIdleArmGeneration`. **234 leftover** anthropic profile / OIDC / oRr “Run /login”. Local: Win32 title 40ms unstick; DeepSeek/Grok/Kimi context windows + China vision-exp. No cowork / CCR E2E / VSCode banner / 240·241 invent. |
| **2.7.46** | **densable 2.1.236–2.1.238**: 236 HAVE **32** / N/A 1 (`ANTHROPIC_DEFAULT_MODEL`, `notify_when_idle`, sandbox deny, fullscreen fallback, goal check-in, `/model` `LFh`/`sgM`); 237 HAVE 3 (`canMarkApiSystem`, Concise, `r7` truncate); 238 HAVE **39** (`keybindingFlavor`, marketplace/MCP `headersHelper`, runner defer-shutdown / Proxy-Authorization, isolation pin, RC Stop/sign-out/403, update check 10s). Restores **234 leftovers** still in official 238 SEA (stale Enter, SendMessage `to`/truncated, `GGc`, session persist, markdown `d0l`). Ship-time README said PARTIAL; local contracts later closed. No leftover #3 / G0S / chrome UI invent. |
| **2.7.45** | **densable 2.1.235 (HAVE 15 + analog 3 / N/A 1)** + tip **2.1.234** quota auto-resume: spellcheck / LSP latch / md-list / highlight / Shift+Tab cycleMode / Agent GP gate / notebook+**Edit/Write contentWithheld** / slash oX / update footer / tasklist expand / cloud CPU / suppressAlways / rg 15.x / autocompact-off / vim cursor / dialog race / SendMessage size / rc gateway + **cloud-session mX gate**; CLI IDE bridge `uSm`; quota rearm `HEv=2`. **#19 VSCode host focus N/A**. analog is a footnote, not a gap. |
| **2.7.44** | **teammate default model follows leader**: unset/null `teammateDefaultModel` resolves via leader → `mainLoopModel` / `ANTHROPIC_MODEL`, with hardcoded Opus only as last resort; Config/ModelPicker copy aligned; forward `ANTHROPIC_MODEL` and `ANTHROPIC_DEFAULT_*_MODEL` to teammates. |
| **2.7.43** | **densable 1:1 review close-out + compat PTL**: credit session cost before thinking-only re-stream; clear G7 mint-time `cse_*` on abandon/teardown (keep on reattach); `epoch_stale`-only Ot (`epoch_conflict` does not enter Ba remint); OpenAI/Grok/Gemini catch via `getAssistantMessageFromError` so `maximum prompt length` reaches reactive compact. |
| **2.7.42** | **MCP tools/list boundary + residual cast close-out**: `listToolsResult` wire boundary (chrome/weixin `as unknown as ListToolsResult`); densable `cr4` `createSdkMcpServer` registerTool without cast; `entrypoints/mcp.ts` tools/call `coerceInput`→`safeParse`→`validateInput`→`call`; `DensableAjvJsonSchemaValidator implements jsonSchemaValidator`; channel enqueue `origin` without `as any`. |
| **2.7.41** | **MCP v2 residual close-out**: full densable string `setNotificationHandler` (channel/IDE/VSCode/print enable+reconnect); `ctx.mcpReq` / elicitation-complete guard order; type residuals (deny source keys, binary callTool, GB boolean); hermetic tests vs process-global `mock.module`/env. |
| **2.7.40** | **densable 2.1.231–2.1.233 closeout** (no public 2.1.230): **231** MCP OAuth pre-registered redirect FLv (`localhost` + port reuse + preserveClient; **overrides 229 #12** hostname); **232** shipped HAVE 45, **later `#14/#43` → PARTIAL** (233 revert; tip = current official) / N/A 4 — fork default, @mention/SendMessage bare name, unique session names, GitLab tokens/marketplace, PS/nested-git, MCP connect timeout, RC remint/G7 `cse_*`, thinking-only re-stream, OpenAI/Grok PTL, sandbox.ripgrep source limits, etc.; **233** HAVE 14 — MCP **client@2/server@2 product single-stack**, cgroup memory, WebFetch TTL, `\??\` UNC, Todo/Tds, `/effort` a11y; **official revert of 232 Cygwin + Bash `<` product gates** (residuals kept; do not revive). N/A: gateway / Desktop Notification / Cowork. |
| **2.7.39** | **densable 2.1.229 (HAVE 27 / N/A 5 / GAP 0)** + product-default **`REACTIVE_COMPACT`**: long-session 413/PTL withhold + try recovery (Ysa/bua #25; messages >32MB unrecoverable #20); try gates densable **ex/Jsa/Rhe**; OAuth **this pack once landed `127.0.0.1` hostname; tip now = 231 `localhost`** (listen still `127.0.0.1`), attribution force, SHR launcher hooks/GCM/base-dir, plugin command sources, ListAgents offline/cloud, safeToolInput, UNC path, workflow host concurrency/prefix stagger, IPv6 doctor, commit-push-pr deny, etc. N/A: #3 SSE host, #21 Desktop OTEL, #30–32 VSCode. **No** collapse/snip. |
| **2.7.38** | **Grok 4.6 effort catalog**: add a `grok-4.6` row via longest-substring model-id match (not a vendor heuristic). Official [xAI reasoning](https://docs.x.ai/developers/model-capabilities/text/reasoning) (2026-08-12): `grok-4.6` is `low \| medium \| high \| xhigh` (default `high`); `grok-4.5` stays 3-tier (xhigh treated as high). Also `grok-4.20-reasoning` 3-tier and `grok-4.20-multi-agent` with xhigh (agent count). `queryModelGrok` sends Chat Completions `reasoning_effort` on the **mapped** id. No bare `grok-4` / `grok-4.20` rows. |
| **2.7.37** | **densable 2.1.228 (HAVE 17 + PARTIAL 1 / GAP 0; #12 core-only)** + 223–227 included: Ink layout recover; kTd whole-token re-ESC + incomplete buffer; Windows `uio`; SHR checkout skip + follow-up hold; UDS `key_publish` fail-closed + LAN TCP auth; RC reattach owner / left-arrow; syncedSkills harden core; Write/Edit Jqy/MCt+l8t; Vertex fail-fast + Bedrock GKd; St mid-turn; cross-session from-name; cleanup memory / plugin symlink / marketplace ssn; `/tui` model pin; title ◐/◑; auto-mode drop expensive; DEFAULT_BUILD **UDS/LAN/TEAMMEM/KAIROS periphery ON**; 221 #10 null-proto + createSdkMcpServer. Residuals: `cross-pack-residuals.md` (teleport invent-ban). |
| **2.7.36** | **Empty streaming `●` hotfix (densable 222 residual)**: `hasContentAfter` matches densable `y\|\|aem` (drop invent `\|\|streamingPreview`); whitespace / strip-empty does not paint XEl; `Qci` trim-empty clears `STREAM_FLAG_DISPLAYED`. Stops false past-tense “Ran N…” after collapsed tools + lone bullet before Cooking. |
| **2.7.35** | **densable 2.1.222 full 1:1 (21/21 HAVE)** + 219–221 included: every-session worktree isolation; streaming UNf/WNf/Qci + salvage clear contract; RC `remoteControlAtStartup` source limits (flag/aliases); host model overlay; ULTRAPLAN product OFF; preflight proxy timeout; MCP usage attribution; SendMessage classifier/truncate; tool-gone display; post-push PR link; raw git diff; agent family step-down; SR EOL delete; file watcher teardown; etc. Includes 219 **24/24** / 220 residual / 221 (ship-time snapshot **HAVE 35 / GAP 2 / N/A 2**; **later** #10→HAVE, #12→DEP-HAVE — see checklist / cross-pack-residuals). UDS/LAN/TEAMMEM were OFF at ship (later ON). |
| **2.7.33** | **densable 2.1.218 full 1:1 (35 HAVE / 1 N/A / 0 GAP)**: code-review bg + ultra cloud; ultrareview descriptive/invalid args; SR a11y / Ctrl+J / left-arrow confirm / AgentView Esc; Host teardown + permissionLayers; auto-mode/sandbox IDE; fork lineage; Bedrock wizard; CCR heartbeat; frontmatter bool/`--config`/ban `:`; `/deep-research` manual-only; RC multi-env trust. **#9 gateway metering N/A**. Ship hardening: Ink skipSyncMarkers/unmount/alt-screen; Agent Views Esc no attach-origin black screen + O7 exit. UDS/LAN/TEAMMEM default OFF. |
| **2.7.32** | **densable 2.1.217 full 1:1 (20/20 HAVE)**: concurrent subagents 20 / nest depth 1; brace budget; `FORCE_HYPERLINK`; emoji shortcode typeahead; tip lifetime 3; login 3d; transcript ENOSPC; MCP truncate; Opus 4.8 Bedrock 1M; SR startup quiet; managed OTEL; malformed attachment; attach footer gap; Win taskkill; bg isolation `eq`/`N6g`/`ZRu` bare+YPg (ZRu Shell.exec-only). **Intentionally stricter**: parse-unavailable fail-closed. UDS/LAN/TEAMMEM default OFF. |
| **2.7.31** | **densable 2.1.215 + 2.1.216 closeout**: 215 `/verify`·`/code-review` no model auto-invoke (HAVE 2); 216 **HAVE 38 / N/A 1 / GAP 0** (`sandbox.filesystem.disabled`, long-session normalize, auto-mode 401, worktree git isolation, daemon stop --any, bg/agents UX, Win network paths, fullscreen UI, skill menu hot refresh, `/rewind` symlink safety, etc.). Intentionally off: UDS/LAN/TEAMMEM; VSCode RTL N/A. |
| **2.7.30** | **densable 2.1.214 full 1:1 (47/47 HAVE)**: permission/Bash/PS safety valves; EndConversation; tool heartbeat; GrowthBook null payload + OAuth flag refresh; bg daemon control-socket/retire/deleteJob; RC session-ready push gate; stream cost / advisor stall / hooks exit2 / OTel / MCP list_changed; etc. Intentionally off: UDS/LAN/TEAMMEM. |
| **2.7.29** | **densable 2.1.212 closeout**: official 48 rows 0 GAP; `/fork` keepParent + `/subtask`; session caps / MCP auto-bg / auto-mode reset; ultrareview + Qre/code-sessions (OTe/KLc/H8/F1g/nts) 1:1. Intentionally off: UDS/LAN/TEAMMEM. |
| **2.7.28** | **Windows packaged clipboard paste**: when `bun --compile` cannot load sharp natives, fall back to System.Drawing resize/JPEG; dev still uses sharp. |
| **2.7.27** | **Prompt notification strip height**: absolute box height 2→1 so the latest notice does not paint over the prompt top border (e.g. clipboard image `alt+v` hint). |
| **2.7.26** | **Windows clipboard image paste**: PowerShell argv `shell:false` under Git Bash; empty paste on Windows; prefer PNG stream; client ≥8px floor rejects 1×1; Buddy/KAIROS docs aligned to densable 211. |
| **2.7.25** | **Host densable 211 production path**: permanent `model_not_found` → `system/model_fallback`; `system/background_tasks_changed` (REPLACE live set); mid-bg `didBackground` true flip; eviction keeps Host progress events. |
| **2.7.24** | **Official 2.1 Host stream/control + bypass 1g**: `command_lifecycle` / `thinking_tokens` / `task_updated` / `task_summary` / `background_tasks` (Ctrl+B); mid-bg emits `task_updated`; `backgroundAll` skips main-session agents; bypass allows `classifierApprovable` safetyChecks (densable 1g). |
| **2.7.23** | **Tasks dual-emit**: once-gated `system/task_notification` bookends (with ISO `timestamp`) when agent/shell/monitor/dream/workflow terminate so Host Tasks can settle on densable Jp; print residual re-emit once-gated — do not invent lifecycle from TaskOutput alone. |
| **2.7.22** | **REPL update banner / go-hare upgrade path**: drop default-off `ENABLE_AUTOUPDATER`; toast "Update available" even when `autoUpdates=false`; mount AutoUpdater in Notifications; treat npm-shipped binaries as `npm-global`; `claude update` targets `@go-hare/claude-code`. |
| **2.7.21** | **Workflow / ultracode densable alignment**: full playbook on the Workflow tool prompt (ONLY-call-when opt-in); `/ultracode` is user-only (`disableModelInvocation`), no wide whenToUse bootstrap. |
| **2.7.20** | **Workflow host densable alignment**: `/workflows` is history browser (GsK); live monitor is Tasks `WorkflowDetailDialog` (fv_) on `task.workflowProgress`; remove dual-pane `WorkflowsPanel`; add progress fold / SDK `task_progress` bridge and history navigation keybinding fix. |
| **2.7.19** | **Provider priority fix**: `modelType=anthropic` is no longer overridden by leftover `USE_OPENAI` / `USE_GEMINI` / `USE_GROK` env vars. |
| **2.7.18** | **Chrome multi-browser without OAuth**: expose and support local multi-browser tools even without OAuth (local Chrome MCP path). |
| **2.7.17** | **Claude in Chrome extension pipeline**: allow agent-extension fork ID by default with optional extra whitelist; local extension download via go-hare/agent-extension release; Install local opens the repo page; drop (Beta) suffix from `/chrome`. |
| **2.7.16** | **Host effort metadata**: `get_settings.applied` now includes `effortLevels` / `ultracodeOfferable` so the desktop host can render available effort tiers and the ultracode entry. |
| **2.7.15** | **Host Effort/Ultracode pipeline**: densable Host `get_settings.ultracode` + `apply_flag` direct write; `eee` strips fences before parsing so fenced JSON no longer spams ERROR. |
| **2.7.14** | **Paste fallback fix**: when image resize fails, fall back to a text notice instead of swallowing the whole turn. |
| **2.7.13** | **Paste Enter race fix**: clear footer on image paste so two shells no longer fight over Enter and drop the message; Fable consent rejection no longer writes sticky effort / N9. |
| **2.7.12** | **Post-paste typing dropped-message fix**: shared live ref so same-tick typing no longer overwrites an image paste pill; further Enter path alignment. |
| **2.7.11** | **Effort densable alignment**: model-driven effort resolve, ultracode session mode, ModelPicker pin convention, effort pin persistence; sticky-scroll blank-screen and effort toast same-key refresh fixes; text+image same-tick Enter dropped-message fix. |
| **2.7.10** | **Shell dialog hooks crash fix**: opening BackgroundTasksDialog skipped PromptInput's `onKeyDownBefore` useCallback after an early return ("Rendered fewer hooks than expected"); moved the hook before early returns and deferred onDoneEvent. |
| **2.7.9** | Full multi-platform binary rebuild/publish of current main (includes 2.7.8 Enter fix, etc.). |
| **2.7.8** | **Enter dropped-message fix**: densable-aligned Enter path (typeahead / history search / PromptInput) so submit no longer drops input in some states. |
| **2.7.7** | **OpenAI-compatible multi-bullet fix**: broken proxies that re-emit the full sentence with `finish_reason` on every chunk no longer open/close a new text block each time (`normalizeMessages` → one ● per block). Cumulative full-text deltas emit only the suffix; assemble collapses adjacent identical text blocks as a safety net. |
| **2.7.6** | densable streaming alignment: Esc salvages thinking only; streaming/final dual-● render fix; daemon lifecycle logs only (no stderr); quiet daemon takeover during agents handoff. |
| **2.7.5** | densable FileEdit/FileWrite result rendering; spinner uses main-thread queue length (no fake spin from subagents); idle-return keeps draft; OSe pruning does not write paste refs. |

---

## Install (npm)

Published name: **`@go-hare/claude-code`** (platform binaries as `@go-hare/claude-code-<os>-<arch>` optionalDependencies).

```sh
npm i -g @go-hare/claude-code

# Windows: if install hits EBUSY, kill the locked binary first
# taskkill /F /IM claude.exe

claude                 # start (postinstall places the native binary under bin/)
claude --version
claude agents          # background-session dashboard (needs daemon)
claude update

# Self-hosted Remote Control example (use your RCS URL / token)
CLAUDE_BRIDGE_BASE_URL=https://your-rcs.example/ \
CLAUDE_BRIDGE_OAUTH_TOKEN=your-token \
claude --remote-control
```

On install failure: `npm rm -g @go-hare/claude-code`, then install `@latest` again (or pin e.g. `@2.7.58`).  
Legacy docs that say `npm i -g claude-code` do **not** match this fork’s publish stream.

---

## Develop from source

### Prerequisites

Use a recent [Bun](https://bun.sh/) (recommended ≥ 1.3.11):

```bash
curl -fsSL https://bun.sh/install | bash   # macOS / Linux
# Windows: powershell -c "irm bun.sh/install.ps1 | iex"
bun upgrade
```

### Install & run

From the **repo root** (directory with this `package.json`):

```bash
bun install
bun run dev          # dev mode (MACRO.* injected by scripts/dev.ts)
bun run build        # code-split output → dist/cli.js + chunks
bun run precheck     # typecheck + biome fix + full test suite
```

Cross-platform binaries and publish:

```bash
bun run build:compile                          # compile platform binary only
bun run scripts/publish.ts --build-only        # same via publish script
bun run scripts/publish.ts --dry-run           # build + npm publish --dry-run
bun run scripts/publish.ts --with-main         # include main @go-hare/claude-code
```

> The `claude` binary inside platform packages is **build output** and should not live in git long-term.

### `/login` model config

In the REPL, `/login` can select Anthropic Compatible / OpenAI / Gemini / etc.:

| Field | Example |
| ----- | ------- |
| Base URL | `https://api.example.com/v1` |
| API Key | `sk-xxx` |
| Haiku / Sonnet / Opus | model IDs for your upstream |

Tab / Shift+Tab moves fields; Enter confirms.

### Feature flags

```bash
FEATURE_BUDDY=1 bun run dev
```

The build enables a default set of flags (see `build.ts` / `scripts/defines.ts`). **ON by default**: `UDS_INBOX` / `LAN_PIPES` / `TEAMMEM` / `KAIROS`+periphery (channels/push/webhook). Still off: `FORK_SUBAGENT`, `ULTRAPLAN`, and others.

### VS Code debugging

TUI needs a real terminal — attach:

```bash
bun run dev:inspect   # prints ws://localhost:…
```

VS Code F5 → **Attach to Bun (TUI debug)**.

### Teach Me

```text
/teach-me Claude Code architecture
/teach-me React Ink terminal rendering --level beginner
```

Progress lives under `.claude/skills/teach-me/` when the skill is installed.

---

## Layout (short)

| Path | Role |
| ---- | ---- |
| `src/entrypoints/cli.tsx` | True entry + fast paths |
| `src/main.tsx` | Commander CLI and startup |
| `src/screens/REPL.tsx` | Interactive REPL |
| `src/query.ts` / `QueryEngine.ts` | API query and turn orchestration |
| `src/tools/` | Built-in tools |
| `packages/@ant/ink/` | Terminal Ink framework |
| `src/bridge/` / `packages/remote-control-server/` | Remote Control |
| `src/daemon/` | Long-lived daemon |
| `src/services/acp/` / `packages/acp-link/` | ACP |
| `scripts/publish.ts` | Platform binary compile + npm publish |
| `CLAUDE.md` | Detailed engineering notes for agents / contributors |

More architecture and testing rules: [`CLAUDE.md`](./CLAUDE.md).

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

## Acknowledgments

- [doubaoime-asr](https://github.com/starccy/doubaoime-asr) — Doubao ASR for optional Voice Mode path

## License

For learning and research only. Claude Code rights belong to Anthropic. Respect upstream and dependency licenses.
