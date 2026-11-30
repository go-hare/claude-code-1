# 架构 / 质量审核报告

> 范围：质量与架构（设计问题、技术债、可维护性）  
> 目标：`/Users/apple/work-py/hare-code/claude-code-1`（`@go-hare/claude-code` v2.7.311）  
> 日期：2026-11-29 · Ticket：RAK-6  
> 方法：静态结构度量 + 关键路径精读 + 既有 audit 文档交叉核对（非全量逐行）

## 总览评分

| 维度 | 分数 (1–10) | 一句话 |
|------|-------------|--------|
| 整体可维护性 | **5.5** | 核心循环与工程纪律扎实，但神文件/包边界塌陷/双引擎并存拉低上限 |
| 模块边界 | **4** | `builtin-tools` 名存实亡；`utils/` 是巨型杂物间 |
| 核心领域清晰度 | **7** | `query.ts` → tools → permissions → compact 主链可读且有文档 |
| 工程卫生 | **6.5** | precheck/对齐测试强；文档漂移与无本地 CI 是硬伤 |
| 技术债可控性 | **5** | 反编译遗产（短名、Biome off、stub）是结构性税，短期消不掉 |

**一句话结论**：这是一个**刻意保持上游对齐能力**的反编译重建仓库，不是从零设计的整洁架构。近年对 `hooks/`、`messages/`、`sessionStorage/`、`REPL.tsx` 的拆分是正确方向，但 **`main.tsx` 反向膨胀、workspace 包反向依赖 `src/`、交互/无头双控制面未统一** 仍是最大的架构风险。

---

## 重要发现（按严重度）

### 1. [Important] `packages/builtin-tools` 包边界塌陷（伪 workspace 包）

**证据**

- `packages/builtin-tools` → `src/` 的 `from 'src/...'` 引用约 **1363** 处（含 `src/components/*`、`src/state/AppState`、`src/bootstrap/state`、`src/keybindings/*`）。
- 反向：`src/` → `@claude-code/builtin-tools` 约 **950** 处。
- 示例：`BashTool/UI.tsx` 直接 import Ink UI 组件与 AppState；`ExitWorktreeTool.ts` import bootstrap state + analytics。

**为什么痛**

- 无法独立版本化、测试或复用该「包」。
- 形成应用 ↔ 工具的双向耦合，任何 Tool UI/权限改动都可能牵动 CLI 启动图。
- workspace 带来的「边界保护」几乎为零，却增加路径心智负担（文档还得反复提醒「旧 `src/tools/` 已迁走」）。

**建议方向**

- 短期：把 Tool **UI** 与 **纯执行逻辑** 分层——执行侧只依赖 `Tool` 类型 + 窄接口；UI 留在 `src/components/tools/` 或通过 render prop/registry 注入。
- 中期：抽出 `@claude-code/tool-runtime`（权限/cwd/analytics 端口），禁止工具包 import `src/components` / `src/state`。
- 不要做大爆炸搬家；按 Bash/File*/Agent 三刀切开。

---

### 2. [Important] 神文件集群仍在（部分旧神文件已拆，新的/更大的又长出来）

**当前超大文件（抽样，`wc -l`）**

| 行数 | 文件 | 职责混杂信号 |
|------|------|--------------|
| 8061 | `src/main.tsx` | Commander 定义 + 默认 action + **52+** 子命令注册（mcp/auth/plugin/agents/…） |
| 7152 | `src/cli/cloudSession.ts` | 云会话控制面 |
| 6377 | `src/screens/AgentView.tsx` | Agent UI 巨石 |
| 6225 | `src/utils/attachments.ts` | 附件类型宇宙 + 装配逻辑 |
| 5923 | `src/components/Settings/Config.tsx` | 设置 UI |
| 5858 | `src/utils/permissions/permissions.ts` | 权限规则引擎 |
| 5693 | `…/BashTool/bashPermissions.ts` | Bash 专用权限 |
| 5650 | `src/utils/plugins/marketplaceManager.ts` | 市场管理 |
| 4156 | `src/QueryEngine.ts` | SDK/headless 编排 |
| 3538 | `src/bootstrap/state.ts` | 全局单例（顶部已写 *DO NOT ADD MORE STATE*） |

**对比 HANDOVER（2026-08）**：`REPL.tsx` 8301→**2388**，`print.ts` 7804→**1403**，`hooks`/`messages`/`sessionStorage` 已目录化——拆分有效。但 **`main.tsx` 从 ~6321 涨到 8061**，说明子命令仍在往同一文件堆。

**建议方向**

- `main.tsx`：把子命令树迁到 `src/cli/commands/{mcp,auth,plugin,agents,…}.ts`，`run()` 只组装；默认 action 也可抽到 `cli/defaultAction.ts`（HANDOVER 已点出 `registerCliHostCommands` 死 import 可作为重构入口）。
- `attachments.ts`：类型定义与 `getAttachments*` 装配拆开（已有部分类型区，可物理分文件）。
- `permissions.ts` + `bashPermissions.ts`：共享匹配内核 vs 工具特化策略分层。
- `bootstrap/state.ts`：严格执行「不再新增」；新会话态进 `sessionHost` / `sessionSlots`。

---

### 3. [Important] 双对话控制面：`HostEngine`（REPL）vs `QueryEngine`（print/SDK）

**证据**

- `src/screens/REPL.tsx` 持有 `HostEngine`，经 `runHostEngineTurn` / `runTurn` 注入进入 `query()`。
- `src/cli/print.ts` 直接依赖 `QueryEngine`。
- `hostEngine.ts` 注释明确：*「Host/print can wire QueryEngine later without inventing a QueryEngine-only sham」* —— 统一尚未完成。
- 两者最终都打到 `query.ts`，但 **turn 队列、中断、lifecycle、permission sticky** 在两侧分别维护。

**为什么痛**

- 行为漂移风险：interactive 修了 interrupt/cancel，headless 漏修（或反之）。
- 新人按「一个引擎」心智读代码会迷路（HANDOVER §15.4 已警告「REPL 不走 QueryEngine」）。

**建议方向**

- 完成注释里的目标：print/SDK 也走 `HostEngine`，`QueryEngine` 降为 `runTurn` 实现或薄适配层。
- 在合并前加 **parity 测试**（已有 `wave2aQueryParity` 等，可扩展 interrupt/permission-mode/sticky）。

---

### 4. [Important] `src/utils/` 杂物间化（~637 顶层条目）

**证据**

- `src/utils` 下大量 3k–6k 行单文件：`attachments`、`worktree`、`auth`、`config`、`collapseReadSearch`、`bgCheckpoint`、`messageQueueManager`…
- 同时已有较好的子域目录（`hooks/`、`messages/`、`sessionStorage/`、`permissions/`、`plugins/`、`bash/`）——风格不一致。

**建议方向**

- 约定：`utils/` 顶层只放真正跨域的 <500 行叶子；域逻辑必须进子目录或 `src/services/<domain>`。
- 下一刀优先：`attachments.ts`、`auth.ts`、`worktree.ts`、`config.ts`。

---

### 5. [Important] 同名异物的认知陷阱（文档有写，结构未消解）

| 碰撞 | 含义 A | 含义 B |
|------|--------|--------|
| `src/context.ts` | API prompt 上下文 | `src/context/` React UI context |
| `src/Task.ts` | 后台长跑任务 | `src/tasks.ts` / `src/tasks/` 团队 todo 等 |
| `history.ts` | ↑ 提示历史 | session transcript（另一套） |
| Ink | `packages/@ant/ink` | 不存在 `src/ink/` |

**建议方向**：重命名成本高（对齐锚点），至少在目录 README / CLAUDE.md 顶部加「易混索引」，并在 IDE 路径别名上避免再引入第三套 `context`。

---

### 6. [Important] 文档与仓库漂移（可维护性放大器）

**证据**

- `docs/HANDOVER.md`（2026-08，基线 2.7.45）中的「最大文件」表与现状严重不符（见上）。
- 工作树 **无 `.github/`**，HANDOVER/CLAUDE 描述的 CI workflow 本地不存在——质量门完全依赖开发者自觉跑 `bun run precheck`。
- `AGENTS.md` 已正确降级为指向 `CLAUDE.md` 的指针（好事）。
- Feature 数量：`scripts/defines.ts` 实测 **46** 个 `DEFAULT_BUILD_FEATURES`（与当前 CLAUDE.md 一致）。

**建议方向**

- 刷新 HANDOVER §1.3 文件表，或标注「历史快照，以 `wc`/CLAUDE.md 为准」。
- 恢复最小 CI（typecheck + `biome ci` + 子集 test），否则回归只能靠人对齐 pack。

---

### 7. [Suggestion] 三层开关体系认知成本高

**证据**

- 编译期 `feature()`：~**882** 处调用，46 个默认 ON 旗标。
- 运行时 GrowthBook / 环境变量 / `USER_TYPE==='ant'` 再切一刀。
- 另有「故意注释禁用」与「已拆除勿复活」清单——纪律好，但 onboarding 曲线陡。

**建议方向**

- 维护一张机器生成的 *flag → 调用点计数 → 默认值 → 运行时二次门* 表（可挂 `bun run docs:check`）。
- 新功能禁止再引入第四种开关机制。

---

### 8. [Suggestion] 仍存 21 个 `Auto-generated stub` 文件

**抽样**

- `src/services/contextCollapse/{index,persist,operations}.ts`（对应已禁用的 `CONTEXT_COLLAPSE`——合理 stub）
- `src/memdir/memoryShapeTelemetry.ts`
- `src/services/skillSearch/{telemetry,remoteSkillLoader,remoteSkillState}.ts`
- ant-only：`TungstenTool`、`OverflowTestTool` 等

**建议方向**

- 对「旗标 OFF 且短期不复活」的 stub：集中到 `src/stubs/` 并在 CLAUDE.md 列表化，避免在业务目录里看起来像半成品。
- 对「应实现却仍 stub」的：立 ticket 或删除导出，防止误用空实现。

---

### 9. [Suggestion] 双构建流水线（Bun.build + Vite）

**现状**：`DEFAULT_BUILD_FEATURES` 已统一到 `scripts/defines.ts`（好）。仍有两套打包与 post-build（`build.ts` vs `vite.config.ts` + `scripts/post-build.ts`），vendor/`distRoot` 路径逻辑需两边对齐。

**建议方向**：文档化「何时用哪条」；长期只保留一条主线（Vite splitting 若是 RSS 方案的真身，就让 Bun 路径成为 thin wrapper 或退役）。

---

### 10. [Suggestion] 既有 audit 债务残留（质量，非本次全量复验）

| 文档 | 状态印象 |
|------|----------|
| `docs/memory-leak-audit.md` | TODO 项均标 ✅；属历史验证资产 |
| `docs/ink-tui-deep-audit.md` | 曾报 WT `TERM_PROGRAM` 问题——代码现已用 `WT_SESSION` 映射，**部分可能已修**；`stylePool.none` 路径仍在，需对照 P0 清单逐项关闭 |
| `docs/acp-compliance-audit.md` | `session/resume` 仍会 `replaySessionHistory`（`sessionLifecycle.ts`）；若规范 MUST NOT 重放，则 P0 仍开——需产品/规范裁决后改或改文档 |
| `docs/telemetry-remote-config-audit.md` | 描述性审计；远程 managed settings 已拆除 |

---

## 做得好的地方（避免只唱衰）

1. **主对话循环文档化充分**：`query.ts` + HANDOVER 时序图 + CLAUDE.md 架构段，是反编译项目里少见的可导航性。
2. **神文件拆分有实绩**：`hooks/`、`messages/`、`sessionStorage/`、REPL/print 瘦身证明团队知道怎么拆且敢拆。
3. **对齐回归测试文化**：大量 `*.NNN.test.ts` 锁定 densable 行为；query/daemon/provider 测试密度不差。
4. **Feature 清单单一来源**：`scripts/defines.ts`，避免 build/vite 双清单漂移。
5. **危险区有注释刹车**：`bootstrap/state`、cache breakpoint、effort N9、`feature()` 只能放条件位等。

---

## 建议的 90 天改进序列（可执行）

| 优先级 | 动作 | 预期收益 |
|--------|------|----------|
| P0 | 拆 `main.tsx` 子命令注册 | 降 CLI 改动冲突与 review 成本 |
| P0 | 刷新 HANDOVER 过期表 + 最小 CI | 止住文档/质量门漂移 |
| P1 | Tool UI 与执行解耦（先 Bash + File*） | 开始修复包边界 |
| P1 | HostEngine 统一 print/SDK turn 控制面 | 消双引擎漂移 |
| P2 | `attachments.ts` / `permissions.ts` 目录化 | 延续已验证的拆分模式 |
| P2 | stub 收纳 + flag 机器表 | 降 onboarding 噪音 |

---

## 范围外说明

- 未做安全渗透或依赖 CVE 扫描（本次用户选定质量/架构）。
- 未跑全量 `precheck` / 覆盖率报告；测试「形状」来自文件布局抽样。
- 分数反映**可维护性**，不反映产品功能完整度（功能面实际上非常宽）。

---

*生成自 RAK-6 代码审核。*
