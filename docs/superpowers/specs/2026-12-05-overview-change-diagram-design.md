# 总览变更图设计：自研窄口径的变更图

日期：2026-12-05
状态：阶段 1 与阶段 2 已实现，待实机验证
关联：`2026-11-22-agent-driven-review-design.md`（只读 Agent 审查轮次）；`2026-11-30-findings-single-source-design.md`（finding 单一事实源）

## 1. 背景与问题

总览页的「改动概述」只有文字。看审查结果的人要回答「改了什么、影响传到哪、邻居是谁」，只能自己去翻 diff。

评估过接入 archify（`tt-a1i/archify`）。功能上只用到四件事：门槛判定、证据核对、视图渲染、交互查看。但对应的代码是它的主体：

| 用到的功能 | archify 里的代码 |
|---|---|
| 六种视图的渲染 | 六个渲染器 21,711 行，`renderers/shared` 15,091 行 |
| 交互查看器 | `assets/template.html` 888 KB |
| 门槛判定、证据核对 | `pr/preflight.mjs`、`pr/manifest.mjs`、`repository-evidence.mjs`，约 1,000 行 |

渲染路径合计约 3.7 万行、4.3 MB，而插件全部源码才 1.18 万行。接进来还要背上本机安装、版本漂移、子进程、沙箱 iframe 一整套胶水。

所以自研：只做 PR 变更图需要的三种图，结构极简，面板原生渲染，零外部依赖。archify 只借鉴规则，不照抄代码：按依赖切片选图、合并超集、变更标记、一跳上下文、只报证据不写判定。

## 2. 目标

1. 总览页在「改动概述」与「审查发现」之间增加「变更图」一节，展示本轮 head 的带变更标记的可交互视图。
2. 自动：每轮审查由同一个只读 Agent 在写完结论后出图，host 侧的门槛决定是否出图。
3. 证据：每个带变更的节点或边都指向 PR diff 里真实存在的一行；图里不出现判定字样。
4. 变更图只做定向，不参与 verdict、覆盖率、结论过期和发布评论。
5. 失败显式：门槛未过、未写回、校验不过各有明确状态。
6. 手动：没出图或要重出图时可以触发只出图运行。
7. 零外部依赖：不需要安装任何东西，缓存里只存结构数据。

## 3. 非目标

- 发布到 PR 评论时带图。
- 独立 HTML / SVG 导出；图标、品牌标记、动画、预设。
- architecture / sequence / erd 之外的图种。lifecycle、workflow、dataflow 按需再加。
- ERD 逐列渲染：列的变化写进节点的 `note`。
- 历史轮页签展示变更图。v1 只展示当前轮。
- 让审查 Agent 写文件或执行命令。

## 4. 总体架构

```
runAgentReview(record)
  → prepareReviewContext
  → 门槛（autoDiagram）：按 record.files 判定是否实质改动
      → roundEntry.diagram = { gate: { decision: material | immaterial, … }, status: 'pending', … }
  → createReviewRunner（同一个只读会话）
      任务消息：… → 报告 → 结论 → 变更图步骤（仅 material）
      Agent 调 review_update_diagram，提交极简的图结构
        → host：结构校验、证据核对、判定字样检查 → 写入 roundEntry.diagram
        → 诊断以工具错误返回，Agent 修后重交
  → whenIdle → 缺口检查（文件 / 报告 / 结论 / 变更图）→ follow-up → done | incomplete
面板：OverviewPage → DiagramSection，React 直接画 SVG，交互在面板内完成
手动：面板按钮 / review_generate_diagram → createReviewRunner({ purpose: 'diagram' })
```

## 5. 门槛

评估时机：`runAgentReview` 里 `prepareReviewContext` 成功之后。只用 `record.files`，不依赖 worktree、git 或任何外部命令。结果写到当前轮次条目的 `diagram.gate`。

不评估：`autoDiagram === false` 且本轮没有手动触发过。此时 `diagram` 保持 `null`，面板不显示这一节。

规则是纯函数 `assessMateriality(files)`。先把每个路径归类，先命中的类别优先（顺序：lockfile、test、schema、docs、config、code）：

| 类别 | 判定 |
|---|---|
| `lockfile` | `package-lock.json`、`npm-shrinkwrap.json`、`pnpm-lock.yaml`、`bun.lock` / `bun.lockb`、`go.sum`，以及任何 `*.lock` |
| `test` | `test` / `tests` / `__tests__` / `spec` / `specs` 目录下的文件；文件名里 `.test` / `.spec` / `_test` / `_spec` / `-test` / `-spec` 后接扩展名、`_` 或行尾（如 `a.test.ts`、`a_test.go`、`a-test.js`）；任意目录下的 `test_*` |
| `schema` | `schema` / `schemas` 目录、`schema.sql` / `schema.rb` / `schema.prisma`、`*.schema.json` / `*.schema.sql`、`migrations/` 或 `migration/` 下的 `*.sql`、`*.proto`、`*.graphql`、`*.gql`、`*.prisma` |
| `docs` | 仓库根的 `docs/` / `doc/` / `documentation/` 目录、`*.md` / `mdx` / `rst` / `txt` / `adoc`、以大写 `LICENSE` / `NOTICE` / `COPYING` 开头的文件名（如 `LICENSE-MIT`、`LICENSEfoo`），或整名就是小写的 `license` / `notice` / `copying` |
| `config` | 仓库根的 `.github/` / `.gitlab/` / `config/` 目录、`*.json` / `yaml` / `yml` / `toml` / `ini` / `conf` / `config` / `properties`、常见点文件（`.gitignore`、`.editorconfig`、`.npmrc`、`.env*`、`.dockerignore`，以及 `.eslintrc.js` 这类 `.*rc` 文件）、`Dockerfile*` / `Makefile*`（按原始大小写，`Dockerfile.prod`、`Dockerfile-alpine` 都算），或整名就是小写的 `dockerfile` / `makefile` |
| `code` | 其余。`src/config/`、`internal/docs/` 这类非根目录下的源码仍是 `code` |

再按顺序判定，命中即停：

| 顺序 | 条件 | decision | reasons |
|---|---|---|---|
| 1 | 有 `schema` 类改动，且不是纯重命名 | `material` | `schema-change` |
| 2 | 没有文件 | `immaterial` | `no-changes` |
| 3 | 全是 `docs` / `lockfile` / `test` / `config` | `immaterial` | 含 `test` → `only-tests-and-supporting-files`；否则含 `config` → `only-configuration-and-supporting-files`；否则 `only-docs-and-lockfiles` |
| 4 | 全是纯重命名 | `immaterial` | `rename-only` |
| 5 | 文件 ≤ 2、增删行合计 < 40、且没有「无行数」的文件 | `immaterial` | `small-change` |
| 6 | 其余 | `material` | `material-change` |

重命名：`status === 'renamed'`，或 `previousPath` 非空且不等于 `path`（Codeup 这类平台会把重命名报成 modified）。纯重命名：重命名且增删行都是 0。无行数：增删行都是 0 且不是重命名，可能是二进制、空文件或只改了权限；这类文件不让改动显得小。

同一 head 的同轮重试沿用已有门槛结果。留给阶段 3 的一个角落：`autoDiagram` 在两次同 head 运行之间被关掉时，已有的一张 `pending` 图会被沿用，runner 仍会要求出图；阶段 3 引入 `gate.forced` 后，关闭时应清掉未完成且非手动的图，保留已完成和手动的。

## 6. 变更图结构

Agent 提交、插件存储和校验的都是 `DiagramSpec`。三种图共用 `nodes` / `edges` / `groups`：

```ts
type DiagramType = 'architecture' | 'sequence' | 'erd';
type ChangeStatus = 'added' | 'modified' | 'removed';

interface Evidence {
  path: string;
  line?: number;       // PR diff 新侧的行号
  baseLine?: number;   // PR diff 旧侧的行号；元素被整个删除时用
}                      // line 与 baseLine 必须给一个

interface DiagramNode {
  id: string;              // ^[a-zA-Z][a-zA-Z0-9_-]*$，一张图内唯一
  label: string;           // ≤ 60 字
  sublabel?: string;       // ≤ 80 字
  note?: string;           // ≤ 300 字：改了什么、影响谁；点击节点时显示
  change?: ChangeStatus;   // 省略 = 未改动的上下文
  emphasis?: boolean;
  group?: string;          // groups[].id
  evidence?: Evidence;     // 有 change 时必填
}

interface DiagramEdge {
  from: string;                      // 节点 id
  to: string;
  label?: string;                    // ≤ 40 字
  change?: ChangeStatus;
  kind?: 'sync' | 'async' | 'return'; // 仅 sequence
  evidence?: Evidence;               // 有 change 时必填
}

interface DiagramGroup { id: string; label: string; }   // label ≤ 40 字

interface DiagramSpec {
  type: DiagramType;
  title: string;           // ≤ 80 字
  caption?: string;        // ≤ 300 字：这张图看什么
  nodes: DiagramNode[];    // 1–24
  edges: DiagramEdge[];    // 0–48
  groups?: DiagramGroup[]; // 0–6
}
```

三种图的语义：

| 图种 | 节点 | 边 | 分组 |
|---|---|---|---|
| `architecture` | 服务、模块、存储、外部系统 | 调用或依赖，`from` 调用 `to` | 边界：区域、信任边界 |
| `sequence` | 参与者，按数组顺序从左到右 | 消息，按数组顺序自上而下；`from === to` 是自调用 | 不用 |
| `erd` | 实体：表、模型 | 关系，`label` 写基数（如 `1:N`） | 不用 |

## 7. 任务与写回

### 7.1 任务消息

`review-task.md` 新增一个占位符 `{{diagramSection}}`，位置在第 6 步（写结论）之后：

```
6. 调用 `review_update_conclusion`…

{{diagramSection}}

覆盖率要求：{{coverageRequirement}}
```

| 门槛 | `diagramSection` |
|---|---|
| `material` | 第 7 步「写完结论后产出变更图：门槛已判定本轮为实质改动，默认应当出图。按下面的出图规范选 1–3 张视图，基于已读代码（必要时补读调用方）用 `review_update_diagram` 提交。只有读完相关代码后确认调用关系、数据结构和流程顺序都没有结构性变化，才提交 `applicable: false`，并在理由里写明核对过哪些文件。」，后接规范片段全文；同轮重试且图已完成时换成一句「变更图已写回或已判定不适用，本轮不需要再调用 `review_update_diagram`。」 |
| `immaterial` | 「本轮不产出变更图：改动不满足出图门槛（原因），不需要调用 `review_update_diagram`。」 |
| 未启用（`diagram` 为 `null`） | 空 |

`coverageRequirement` 在 `material` 且图仍未写回时追加「本轮还要求 `review_update_diagram` 写回变更图」。同轮重试且图已完成时，`diagramSection` 换成一句「变更图已写回或已判定不适用，本轮不需要再调用 `review_update_diagram`」，覆盖率要求不再追加。

排在结论之后：结论是主交付，先落盘，再让出图的 JSON 和修复循环占用上下文。

`READONLY_AGENT_PROMPT` 的可写工具清单加入 `review_update_diagram`。

### 7.2 出图规范

`prompts/fragments/diagram-rules.md` 的内容：

- 目的：给看审查结果的人定向——改了什么、影响传到哪、邻居是谁。不是风险判定；`SAFE`、`LOW RISK`、`MERGEABLE`、`NO IMPACT`、`VERIFIED PR`、可以合并、可合并、无风险、没有影响，这些字样会被拒绝。
- 选图，按依赖切片：迁移、表、列、索引 → `erd`；服务、模块、队列的增减与关系 → `architecture`；调用顺序或多了一跳 → `sequence`。一般 1–3 张。
- 合并超集：一张图同时画改动前后。每个元素标一次 `change`，`removed` 留在原位；未改动的只画让改动可读的一跳邻居。
- `emphasis` 标在最先要看的 1–2 个元素上，不叠在带 `change` 的元素上。
- 证据：带 `change` 的节点和边都给 `evidence`，没有 `change` 的元素不写；新增或修改的元素用 `line`，删除的元素优先用 `baseLine`。片段要讲清行号怎么数：`review_get_diff` 返回的是不带行号标注的 unified diff，新侧从 hunk 头的新侧起始行数起，空格行和 `+` 行各占一行、`-` 行不计，旧侧同理。没有 diff 的文件不能作证据。
- 语言跟随审查语言；`label` 写代码里的名字、不翻译。
- 三种图各一个最小示例。示例必须是规范形：过校验后的结果与原文完全相同，拼错的字段不会被静默放过。
- 提交方式：一次整体替换；几张视图都有问题时诊断一次报全；改完重交。

规范只在 `material` 时渲染进任务消息，不做成工具：user message 不会被 tool-result 裁剪。

片段里的示例由单元测试守：测试读出片段中的 JSON 代码块，连同覆盖了示例证据行的 diff 夹具一起过 `validateDiagram`，并断言规范化结果与示例原文相同。规范和校验因此永远同步。

### 7.3 工具 `review_update_diagram`

一次调用整体替换本轮的变更图。

| 参数 | 类型 | 约束 |
|---|---|---|
| `number` | integer | 可选，同其他工具 |
| `revision` | integer | 必填，`review_get` 返回的值 |
| `applicable` | boolean | 必填 |
| `reason` | string | `applicable: false` 时必填，≤ 600 字 |
| `title` | string | `applicable: true` 时必填，1–160 字 |
| `summary` | string | 可选，≤ 1200 字 |
| `views` | array | `applicable: true` 时必填，1–4 项 |
| `views[].id` | string | `^[a-zA-Z][a-zA-Z0-9_-]*$`，不超过 40 字符，本次提交内唯一 |
| `views[].type` | enum | `architecture` / `sequence` / `erd` |
| `views[].title` | string | 1–80 字 |
| `views[].caption` | string | 可选，≤ 300 字 |
| `views[].diagram` | object | §6 的 `DiagramSpec` |

参数 JSON 整体不超过 40000 字符，超出返回 `LIMIT_EXCEEDED`。

### 7.4 执行流程

1. `requireToolReview`。调用方必须是本记录当前的 runner 会话：审查运行看 `record.run.agentSessionId`，只出图运行看 `record.diagramRun.agentSessionId`。否则 `CONFLICT`；阶段 3 接入手动入口后，主对话 Agent 得到的指引是用 `review_generate_diagram`。
2. 门槛必须是 `material`，否则 `CONFLICT`（本轮未计划变更图）。
3. `assertToolRevision`。
4. `applicable === false`：写 `status: 'not-applicable'` 与 `reason`，审计，返回。后面的步骤不再执行。
5. `await ensureDiffFiles(record)`，证据核对要用 diff。
6. `validateDiagramInput`（`diagram-model.js`，纯函数）校验标题和每一张视图，失败返回 `INVALID_ARGS`。每张视图都校验，所有出错的视图一次报出，每条一行，让一轮修复能同时改掉几张。消息定位到元素，例如 `views/flow/nodes[3]（ledger）：evidence.line 120 不在该文件 diff 的新侧 hunk 范围内（12–48、200–260）`。
7. 写 `roundEntry.diagram`（§10），`recordToolAudit`，`scheduleSave`，返回视图清单。

校验内容：

- 结构：类型与长度、数量上限、`id` 的格式与唯一、`from` / `to` / `group` 引用的 id 存在、`groups` 只用于 architecture、`kind` 只用于 sequence、sequence 之外不允许自环。
- 至少一个元素带 `change`。只有上下文的图没有意义。
- 证据：`path` 必须是变更文件，且该文件有可核对的 diff；`line` 必须落在该文件 diff 某个 hunk 的新侧行号范围内，`baseLine` 落在旧侧范围内。hunk 范围由 `diffHunkRanges` 从 `@@ -a,b +c,d @@` 解析。
- 判定字样：任何文本字段命中即拒绝。英文按大写整词匹配（避免误伤 `UNSAFE` 这类标识符），中文按子串匹配。

## 8. 完成判定、重试与生命周期

- `missingSectionsOf` 在 `gate.decision === 'material'` 且未满足时加入「变更图（review_update_diagram）」。
- 满足：`status` 是 `done` 或 `not-applicable`，且 `headSha` 等于本轮 head。
- 缺口 follow-up 沿用现有循环与 `reviewCoverageRetries`；`gapPrompt` 对变更图追加一段：调用 `review_update_diagram` 提交，确实没有结构性变化就提交 `applicable: false` 并写理由，并把出图规范片段重贴一次（规范在首条任务消息里，是最可能被上下文压缩掉的内容）。
- 次数用完仍缺 → 本轮 `incomplete`，`run.missingSections` 含变更图，错误文案「审查未完成：…变更图未写回」。与报告、结论同一规则，不开例外。
- 同轮重试：同一 head 已完成的图沿用，不重写。
- 新 head：开新轮，重新过门槛。
- 轮次被取消：沿用现有行为。
- 重启：`gate` 与已完成的状态随缓存恢复；只出图运行的 `running` 恢复为 `error`（「应用重启，变更图生成中断。」）。
- 变更图不进入 `staleOf`、`verdictOf`、`coverageOf`，不进发布评论。

## 9. 手动入口

### 9.1 入口

- 工具 `review_generate_diagram`（action，仅主对话；加入 `DANGEROUS_GLOBAL_TOOLS`）。
- 面板按钮 → `POST /pr-review-api/diagram`，请求体 `{ number }`。
- 两者调用同一个启动函数，只作用于当前轮。

| 情况 | 结果 |
|---|---|
| 审查进行中，或只出图运行已在途 | 不启动，返回「等当前运行结束」 |
| 其余 | 门槛置 `material`、`forced: true`，启动只出图运行 |

### 9.2 只出图运行

`createReviewRunner({ purpose: 'diagram' })`：

- 新建 head worktree，同一预设与模型选项，进 `withAgentSlot`。
- 登记在独立的 `diagramRuns` 表。`runAgentReview` 开跑前先取消它，新 head 优先；它不阻塞新一轮审查。
- 任务消息 `prompts/diagram-task.md`：PR、head、工作目录、出图规范；只要求 `review_update_diagram`，不写分析、报告、结论。
- 运行状态写 `roundEntry.diagram.status`：`running` → `done` / `error`。运行对象放进程内的 `record.diagramRun`。不碰 `record.run` 与 `record.status`。
- 缺口 follow-up 沿用 `reviewCoverageRetries`。取消方式只有开新一轮审查，v1 不做单独的取消按钮。

## 10. 数据模型与下发

```ts
type DiagramStatus = 'pending' | 'running' | 'done' | 'not-applicable' | 'error';

interface DiagramView {
  id: string;
  type: DiagramType;
  title: string;
  caption: string;
  spec: DiagramSpec;       // 原样保存 Agent 提交的结构
}

interface Diagram {
  gate: { decision: 'material' | 'immaterial'; reasons: string[]; forced: boolean };
  status: DiagramStatus;
  error: string | null;    // 最近一次失败的摘要
  headSha: string;
  title: string;
  summary: string;
  reason: string;          // not-applicable 的理由
  views: DiagramView[];
  updatedAt: number;
  source: 'model';
}
```

`Round` 增加 `diagram: Diagram | null`。`record` 增加进程内字段 `diagramRun`，`persistedRecord` 剔除。

- 整份变更图是几 KB 的 JSON，随轮次条目持久化。没有文件产物，`pruneReviews` 不需要额外清理。
- `makeRoundEntry` 与 `rollNewRound` 的新条目 `diagram` 为 `null`。
- `sanitizeRoundEntry` 调 `sanitizeDiagram`：丢弃结构不合法的视图（字段缺失、类型不符，或 `id` 与前一张重复）；状态不在枚举内时置为 `error`，已有 `error` 文本就保留，否则给「变更图状态未知」；一个视图都不剩时给「变更图数据损坏」，两种都保留 `gate` 并把 `status` 置为 `error`。缺 `gate` 时按 `material` 读：未启用的数据是 `null`，一个对象缺 `gate` 只说明门槛结果丢了，不能让出图要求随之消失。恢复时不重跑证据核对，校验规则以后收紧也不会让已完成的图失效。
- 恢复出来的视图里，元素的内容不检查：可能缺 `label`、`evidence` 可能不是对象。消费方必须兜底——变更清单跳过证据不完整的元素，渲染器在 `label` 缺失时回退到 `id`。

下发：`serializeReview` 顶层增加 `diagram`（当前轮条目的那份），每个视图附带服务端派生的 `changes` 清单，由 `diagramChanges(spec)` 从带 `change` 的节点和边得出：

```ts
interface DiagramChange {
  subject: string;         // 节点的 label，或边两端的 label
  change: ChangeStatus;
  path: string;
  line: number;
  side: 'head' | 'base';   // 证据在新侧还是旧侧
  nodeId: string | null;   // 来自节点时
}
```

节点在前、边在后，各按数组顺序。客户端不做这个推导。`/prs` 增加 `autoDiagram`。

## 11. 面板

新 chunk `client.diagram.js`（area `diagram`，依赖 `core`；`views` 增加对它的依赖），导出 `DiagramSection` 与 `layoutDiagram`。`OverviewPage` 在「改动概述」与「审查发现」之间渲染它。

| 情况 | 显示 | 控件 |
|---|---|---|
| `autoDiagram: false` 且 `diagram` 为 `null` | 整节不显示 | 无 |
| `done` | §11.1 | 「重新生成」 |
| `running` | 「正在生成变更图…」 | 无 |
| 门槛 `immaterial` | 「改动不涉及架构、流程或数据结构，未出图」 | 「生成变更图」 |
| `error` | `error` 的摘要 | 「重试」 |
| `not-applicable` | Agent 写的 `reason` | 「重新生成」 |
| `pending` 且审查进行中 | 「本轮审查收尾时生成」 | 无 |
| 其余（本轮已结束，没有图） | 「本轮没有变更图」 | 「生成变更图」 |

判断顺序自上而下。审查进行中时，所有启动按钮禁用。

### 11.1 完成态

- 视图页签（按 `views[].title`），一次只渲染当前页签的一张。
- 图是 React 渲染的 `<svg>`，宽度撑满所在列。
- 布局是纯函数 `layoutDiagram(type, spec, measure)`，在客户端计算。`measure(text)` 用 canvas 量文字宽度；容器宽度变化时重排。
  - architecture：分层。按有向边的最长路径定列，成环时按首次到达的层级；列内按邻居的平均位置排序后均分高度；边画成水平方向进出的三次贝塞尔曲线；分组画成包住成员的圆角底框。
  - sequence：参与者一排，消息每条一行；自调用画小回环；`async` 用实线开箭头，`return` 用虚线。
  - erd：实体卡片按网格排，列数随容器宽度；关系线连卡片边缘，`label` 放在中点。
- 视觉：节点是圆角矩形，两行文字。`change` 用颜色和线型区分：`added` 用强调色实线，`modified` 加粗描边，`removed` 虚线并降低不透明度。`emphasis` 再加粗一档。未改动的节点和边用中性色。图例固定在图下方。
- 交互：
  - 悬停节点：高亮它和直接邻居。
  - 单击节点：聚焦。一跳上下游保持高亮，其余变淡；图下方显示它的 `note` 与证据链接。点空白取消。
  - 工具条：放大、缩小、重置；按住拖拽平移。不做滚轮缩放，避免劫持总览的滚动。
- 证据链接：节点的「打开 diff」走 `onOpenFile(path, line)`；旧侧证据只打开文件，不定位行。边不响应点击，边上的证据从变更清单进入。
- 变更清单：服务端派生的 `changes` 列在图下面，每行 `subject · 变更 · 路径:行`，点击打开 diff，节点和边都在里面。
- 「重新生成」调 `POST /pr-review-api/diagram`。
- v1 只展示当前轮；恢复出来的当前轮图可能对应较早的 head（应用重启后、新提交尚未开新一轮时），阶段 2 用 `diagram.headSha` 与 `pull.headSha` 比对，不一致时提示这张图对应较早的 head。历史轮的原始图保留在缓存里，但不在 `/review` 载荷里下发。
- 主题用面板现有的 CSS 变量，跟随宿主主题，不需要额外读取。

## 12. 配置

| 字段 | 取值 | 默认 | 作用 |
|---|---|---|---|
| `autoDiagram` | 布尔 | `true` | 审查轮次是否过门槛并自动出图。关闭后只能手动生成 |

进 `Config` schema、`cordis.patch.yml` 和两份 README。

## 13. 安全与权限

- 写图只对 runner 会话开放。`isReviewRunnerAgent` 同时识别只出图运行，它调不了 `review_publish`。只出图运行的会话去写分析、报告、结论，会被 `assertActiveRunnerWrite` 拒绝。
- `review_generate_diagram` 加入 `DANGEROUS_GLOBAL_TOOLS`。
- 没有子进程，没有外部资源。图里的文字由模型写入，经校验后作为 React 文本节点渲染，不经过 `innerHTML`。
- 变更图结构是模型输出，按不可信数据处理：数量与长度有上限，引用必须闭合。

## 14. 测试策略

- `tests/diagram-model.test.js`（新）：路径归类与门槛规则的每一行；`diffHunkRanges` 的新侧与旧侧范围；`validateDiagram` 的每条约束，含证据落在 hunk 内与外、旧侧 `baseLine`、中英文判定字样；`diagramChanges` 的派生；`sanitizeDiagram`；出图规范片段里的示例全部通过校验。
- `tests/review-runner.test.js`：material / immaterial / 未启用三种情况下的任务消息；`material` 时缺口含变更图，写回后不再缺；同轮重试沿用；次数用尽 → incomplete；`purpose: 'diagram'` 只要求变更图且不写 `record.run`。
- `tests/index.test.js`：工具的权限与乐观锁；未计划时的拒绝；`applicable: false`；校验失败时记录不变；成功写入 `roundEntry.diagram` 并下发 `changes`；`diagram` 的持久化与恢复；`POST /diagram`。
- `tests/client.test.js`：`layoutDiagram` 用假的 `measure`（architecture 的分层顺序、sequence 的行列、erd 的网格、节点不重叠）；`DiagramSection` 各状态的渲染；单击聚焦。
- `tests/chunks.test.js`、`tests/prompts.test.js`：新 chunk 与新占位符的契约；`diagram-task` 与 `diagram-rules` 进名单。

## 15. 分阶段

实现顺序：先做 host 侧，再做实机探针，最后做面板和手动入口。探针需要 host 侧的门槛、任务消息和写工具已经能跑，所以出图质量的探针排在阶段 1 之后。

### 阶段 1：host 侧

`diagram-model.js`、门槛、`review_update_diagram`、runner 的出图步骤与完成判定、持久化与下发、`diagram-rules.md`、`autoDiagram`、测试。

### 探针：需要 DSH 实机

- **出图质量**，在阶段 1 之后做，是 go / no-go：DeepSeek 在一个真实的实质 PR 上，用 §7.2 的规范完成内联出图。记录修复循环次数、轮次耗时增量、图是否可读。修复循环经常打满或图不可读，就停下来调整规范或结构，再进阶段 2。
- **runner 会话身份**，在阶段 1 之后做：确认工具执行上下文里的 `exec.agent` 能取到 session id。`review_update_diagram` 在取不到时 fail closed，会拒绝真正的 runner，每个 material 轮次都以缺图收尾；若宿主不暴露，需要一个不会放行主会话的兜底。
- **面板可读性**，在阶段 2 之后做：侧栏宽度（约 320px）和展开宽度（约 900px）下实际看一眼。

探针结论写回本节。

门槛的已知局限，探针时留意误判率：

- 仓库根 `config/` 目录下的源码（例如 `config/default.ts`）仍归为配置，只改它的 PR 不出图。
- 非根目录的 `docs/`、`config/` 下扩展名不在清单里的文件归为 code，方向是多出图。
- 图片等二进制资产没有行数，一律按实质改动处理。
- Alembic、Rails 迁移这类用代码写的迁移不会被识别为 schema 改动。
- GitHub 把复制文件报成 `copied`，没有行数时按纯重命名处理。

面板布局的已知取舍：列内按数组序排布，未做邻居平均排序；成环时按最长路径分层而非首次到达的层级；变更清单一行的顺序是「变更 tag · subject · 路径:行」；门槛 `immaterial` 先于 `done` 判断（服务端不会产出 done 加 immaterial 的组合）。

### 阶段 2：面板与文档

`client.diagram.js`（布局、渲染、交互）、总览接入、i18n、README（中英）；`cordis.patch.yml` 的配置在阶段 1 已加，版本在阶段 1 已升到 0.6.0，阶段 2 都不重复改。

### 阶段 3：手动入口

`review_generate_diagram`、`POST /diagram`、runner 的 `purpose: 'diagram'`、`prompts/diagram-task.md`、面板按钮、`review-data.md` 的对应说明。

## 16. 风险与取舍

- **观感朴素**：没有图标、品牌标记、动画和预设，首版是干净的框和线。接受，换取零依赖和与面板的原生整合。
- **布局质量**：分层布局在 15 个以上节点或边密集时会拥挤。节点上限 24、边上限 48，靠缩放和聚焦缓解；不够再迭代布局。
- **轮次变长**：这是在同一会话里出图的直接后果。门槛挡住非实质改动，出图排在结论之后，探针记录耗时增量。增量不可接受时改成「轮次结束后另起会话出图」，写工具与面板可以原样复用。
- **出图失败拖成 incomplete**：与报告、结论同一规则。`applicable: false` 是合法出口，面板可手动重试。
- **证据核对依赖 diff**：某文件没有可核对的 diff 时，引用它的证据会被拒绝，Agent 换一个文件。这是有意的。

## 17. 验收标准

1. `autoDiagram: true` 时，实质性改动的轮次结束后总览显示可交互的变更图；非实质改动显示原因。
2. 变更图由审查 Agent 经 `review_update_diagram` 写回；每个带变更的元素指向 PR diff 里真实存在的一行；含判定字样的提交被拒绝。
3. 计划出图而未写回时，本轮 incomplete 并列出缺口。
4. 不依赖 archify 或任何外部进程；缓存里只有结构数据。
5. 变更图不改变 verdict、覆盖率、stale 和发布评论。
6. 图随列宽重排，主题跟随宿主；单击节点可以聚焦并打开证据所在的 diff。
7. `pnpm test` 全绿；README 与设计文档同步，版本 0.6.0。

## 18. 模块边界

| 文件 | 变化 |
|---|---|
| `diagram-model.js`（新） | `DIAGRAM_TYPES`、`assessMateriality`、`validateDiagram`、`diagramChanges`、`sanitizeDiagram`。纯函数，不依赖宿主 |
| `diff.js` | 新增 `diffHunkRanges`：unified diff 每个 hunk 在新侧和旧侧显示的行范围 |
| `review-runner.js` | 出图步骤、`missingSectionsOf` 与 `gapPrompt` 扩展、`purpose: 'diagram'`、`READONLY_AGENT_PROMPT` |
| `index.js` | 门槛评估、两个工具、`POST /diagram`、序列化、持久化清洗、配置项 |
| `prompts/review-task.md`、`prompts/review-data.md` | 新占位符与手动入口的说明 |
| `prompts/diagram-task.md`、`prompts/fragments/diagram-rules.md`（新） | 只出图任务、出图规范 |
| `client.diagram.js`（新）、`client.js`、`client.views.js`、`client.workspace.js`、`client.i18n.js` | 布局、渲染、交互、面板一节 |
| `cordis.patch.yml`、`README.md`、`README.zh-CN.md`、`package.json` | 配置、文档、版本 |
