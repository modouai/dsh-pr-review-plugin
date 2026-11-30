# 审查数据模型统一设计：finding 单一事实源

日期：2026-11-30
状态：设计定稿，待实施
关联：`2026-11-22-agent-driven-review-design.md`（Agent 驱动架构）；`docs/design/review-semantics.architecture.json`（verdict × 意见语义）

## 1. 背景与问题

当前审查数据把同一语义存了多份：

- 逐文件 `explanation.issues[].severity` 与最终结论 `conclusion.blockers / suggestions` 各写一份；
- `explanation.verdict`、`report.verdict`、`conclusion.verdict` 三处各写一份；
- `report.risks` 与逐文件 issues 是两套问题清单；
- 发布评论正文列 blockers/suggestions，附录再列一遍 risks/findings。

这些副本之间没有派生关系，也没有一致性校验。典型症状：结论里有阻塞项，总览的「审查发现」全是建议；文件行圆点显示阻塞，点进去意见全是建议。

代码上的直接原因：

- `sanitizeToolItem`（`index.js:2316`）、`findingsOf`（`llm.js:335`）、客户端 `findingsOf`（`client.views.js:162`）都把非 `block` 的 severity 静默降级为 `suggest`；
- `review_update_conclusion`（`index.js:2934`）不校验 blockers 是否在 findings 中存在；
- 任务提示（`prompts/review-task.md`）不要求结论与逐文件意见一致；
- 复审 `baselinePrompt`（`review-runner.js:31-45`）要求把上一轮条目原样带入结论，但不要求同步到 findings；
- 总览不渲染 `report.risks`（`client.views.js:591-596`），只有结论页附录渲染；
- `previousVerdicts` 按 index 存（`index.js:277`），finding 没有跨轮 id，delta 只能靠文本相似度（`llm.js:416`）；
- 作者反馈由 `index.js:2059` 的直连 LLM 解析，Agent 复审不读；
- `humanItemIds` 只写不读（`index.js:409/3005/3188`），删除的误报下一轮会重报；
- `pull.body` 被 provider 取回（`provider-github-gitea.js:83`），但从未进入提示或面板。

## 2. 目标

1. finding 是唯一的问题清单；severity 只存在于 finding 上。
2. verdict 全部派生，不再独立存储。
3. 结论引用 finding，可改写/排序/隐藏，但不复制问题清单。
4. 跨轮判定按 findingId；作者反馈进入 Agent 复审。
5. 误报可 dismiss，并在下一轮 baseline 中保留。
6. 发布评论与历史只从冻结快照渲染。
7. 客户端不做推导，服务端下发 resolved view。
8. PR 意图（title/body）进入审查输入。

## 3. 非目标

- 平台逐行 inline comment；产品形态仍是一条总结评论。
- 多审核人协作、分配、审批流。
- confidence / evidence / unverified 中间态；只存核实过的 finding。
- 事件流或完整审计日志。
- 插件聊天框的直连 LLM 解析；只改它的 ops 契约。
- provider、worktree、平台适配。
- 视觉改版；只做模型变化要求的页面职责调整。

## 4. 产品语义

### 4.1 审核人工作流

| 步骤 | 审核人要回答的 | 模型提供 |
|---|---|---|
| W1 定向 | 这个 PR 改了什么？先看哪？审查完整吗？ | 改动概述、阅读顺序、覆盖率、派生 verdict |
| W2 理解文件 | 这个文件原来做什么、这次改了什么、为什么 | logic + walkthrough + diff |
| W3 判断发现 | 这条是真的吗？在哪？什么输入下会坏？怎么改？ | finding：file/line/severity/problem/fix |
| W4 决定 | 能合并吗？ | verdict 由 findings 派生 |
| W5 沟通 | 怎么跟作者说？先说哪条？哪些不发？ | entries：顺序/改写/隐藏 + summary + nextSteps |
| W6 跟踪 | 作者改了什么？哪些修了？哪些还在？ | 上一轮 baseline + 逐项 resolution + 作者反馈 |
| W7 信任 | 没发现问题=干净还是没看？结论是否过期？ | coverage + stale + incomplete |

审核人最需要的五件事：能不能合、先看哪、具体在哪为什么怎么改、上次之后变了什么、这份审查可不可信。

### 4.2 Finding

一条 finding 是一个已核实的、原子的、可定位的问题：

- `file` / `line`：问题位置；整体性问题 `file: ''`、`line: 0`。
- `severity`：`block`（必须修复才能合并）/ `suggest`（可以不修）。
- `problem`：什么输入/状态下会坏，影响是什么。
- `fix`：怎么改；允许为空。

一条 finding 只写一个核心问题；不写未验证的怀疑；不写本次改动之前就存在的问题；linter/类型检查能直接抓到的不写。问题定位到“造成问题的变更行”，调用方写进 `problem`。

### 4.3 Verdict

`verdictOf(findings)`：

- 有 `block` → `block`
- 否则有 `suggest` → `suggest`
- 否则 `pass`

总体、文件、PR 列表、结论标题同一实现。

语义后果：只要有一条 `suggest`，verdict 就是 `suggest`；`pass` 只代表零 finding。不再有“通过但附带建议”。

### 4.4 结论

结论是“给作者的沟通层”，不是第二份问题清单：

- `summary`：最终判断（能不能合并、为什么），不复述 findings。
- `nextSteps`：下一步。
- `entries`：引用 `findingId`，可改写发布措辞（`text`）、可隐藏（`hidden`）、可排序（数组顺序）。
- `entries` 省略 = 默认全量，按 severity 降序、阅读顺序、行号、id 排序；`[]` = 明确没有条目。
- 排序只在同一个 severity 组内生效；发布评论里阻塞项始终在建议项之前。

### 4.5 隐藏、删除、否决

- `hidden`：只影响发布渲染，不影响 verdict。
- `remove`：从当前轮删除，影响 verdict；不写墓碑。
- `dismiss`：删除并写墓碑；下一轮 baseline 带着它，Agent 不得重报，除非代码变化让它重新成立并说明原因。

### 4.6 发布

发布评论是快照的投影：

- 正文：verdict、summary、阻塞项、修改建议、nextSteps，每条带 `file:line`。
- 页脚：覆盖率说明（未分析文件）、生成标记。
- 不再重复列 findings 附录，不再放阅读顺序。
- `includeIds` 是一次性选择，只能缩小非 hidden 条目的范围。
- `stale` 或 `incomplete` 时禁止发布。

## 5. 数据模型

```ts
type Severity = 'block' | 'suggest';
type Verdict = 'block' | 'suggest' | 'pass';

interface Finding {
  id: string;            // f-<8 hex>
  file: string;          // '' = 整体性问题
  line: number;          // 0 = 不定位到行
  severity: Severity;
  problem: string;       // 触发条件 + 影响
  fix: string;           // 修法，可为空
}

interface Analysis {
  status: 'pending' | 'done' | 'error';
  error: string | null;
  summary: string;       // 该文件的一句话结论
  logic: string;
  walkthrough: WalkthroughStep[];
  chat: ChatMessage[];
  updatedAt: number;
}

interface Report {
  summary: string;       // 改动概述
  order: { file: string; reason: string }[]; // 阅读顺序
}

interface ConclusionEntry {
  findingId: string;
  text?: string;         // 发布措辞覆盖
  hidden?: boolean;      // 不发布；不影响 verdict
}

interface Conclusion {
  summary: string;       // 最终判断
  nextSteps: string[];
  entries: ConclusionEntry[] | null; // null = 默认全量
}

interface Resolution {
  previousFindingId: string;
  status: 'fixed' | 'still-open' | 'undetermined';
  currentFindingId?: string;
  evidence?: string;
}

interface DismissedFinding {
  id: string;
  file: string;
  line: number;
  problem: string;
  dismissedAt: number;
  reason?: string;
}

interface Coverage {
  analyzed: number;
  total: number;
  unanalyzed: string[];
}

interface RoundSnapshot {
  version: number;
  createdAt: number;
  source: 'model' | 'human';
  findings: Finding[];
  report: Report;
  conclusion: Conclusion;
  verdict: Verdict;
  coverage: Coverage;
  resolutions: Resolution[];
}

interface PublishedEntry {
  id: number;
  url: string;
  round: number;
  snapshotVersion: number;
  includeIds: string[] | null;
  publishedAt: number;
  itemCount: number;
}

interface Round {
  round: number;
  headSha: string;
  startedAt: number;
  finishedAt: number;
  snapshots: RoundSnapshot[];
  published: PublishedEntry[];
  feedback: Feedback | null;
}

interface Feedback {
  fetchedAt: number;
  lastCommentId: number;
  comments: { id: number; author: string; createdAt: string; body: string }[];
}

interface ReviewRecord {
  number: number;
  status: 'reviewing' | 'done' | 'incomplete' | 'error';
  headSha: string;
  pull: { number: number; title: string; body: string; headSha: string };
  analyses: Map<string, Analysis>;
  findings: Finding[];
  report: Report;
  conclusion: Conclusion;
  dismissed: DismissedFinding[];
  rounds: Round[];
  revision: number;
  findingsUpdatedAt: number;
  analysesUpdatedAt: number;
  reportUpdatedAt: number;
  conclusionUpdatedAt: number;
  migration: { from: number; at: number; defaultedSeverity: number } | null;
}
```

`WalkthroughStep` / `ChatMessage` 沿用现有形状。全局发布列表由 `rounds[].published` 推导；当前轮的 resolutions 只存在于该轮最新快照，不单独存一份。

### 5.1 Finding 身份与匹配

- `id = 'f-' + FNV-1a(file + '\u0000' + normalize(problem)) 的 8 位十六进制`（与现有 `itemId` 同一哈希族；id 对用户不透明，只要求稳定），`normalize` 为小写、折叠空白、去首尾空白。
- 单文件重写按顺序匹配已有 finding：
  1. 显式 `id` 且存在于该文件 → 复用；
  2. 同文件 `normalize(problem)` 完全相同 → 复用；
  3. 文本相似度 ≥ 0.62 的最佳未匹配项 → 复用；
  4. 否则新 id。
- 同一次写入内出现重复 `(file, normalize(problem))` → 报错。
- 跨轮不靠 id 自动匹配；`resolutions[].currentFindingId` 显式链接。

### 5.2 派生

- `verdictOf(findings)`：见 4.3。
- `coverageOf(record)`：`analyzed` = `analyses` 中 `status === 'done'` 的数量；`total` = 变更文件数；`unanalyzed` = 差集。
- `deltaOf(record)`：resolutions 取当前轮最新快照；上一轮 baseline 取开新轮时冻结的上一轮 findings。`baselineRound === 0`（没有上一轮）才返回 `null`；上一轮存在但 findings 为空时仍返回结构，`resolved / stillOpen / undetermined` 为空、`newFindings` 为本轮全部 findings。
  - `resolved` = 上一轮 baseline 中 `resolution.status === 'fixed'` 的 finding；
  - `stillOpen` = `still-open`，带 `currentFindingId` 链接；
  - `undetermined` = `undetermined` 或没有 resolution；
  - `new` = 当前 findings 中未被任何 `resolution.currentFindingId` 链接的条目。
  - 不做跨轮文本相似度匹配。
- `staleOf(record)`：最新快照存在，且 `max(findingsUpdatedAt, analysesUpdatedAt, reportUpdatedAt, conclusionUpdatedAt) > snapshot.createdAt`。
- `conclusionViewOf(record)`：解析 `entries`（默认或显式），应用 `text` 覆盖，保留 `hidden` 标记，按 severity 分组、组内按 entries 顺序。

### 5.3 不变量

1. `severity` 只存在于 finding 上，必填，只认 `block | suggest`；未知值报错，不写入。
2. `verdict` 只由 `verdictOf(findings)` 派生；除快照外不存储。
3. `entries[].findingId` 必须指向存在的 finding；`hidden` 不影响 verdict。
4. 发布、历史、反馈状态只从冻结快照渲染。
5. 客户端不做 severity 归一化、verdict 推导、delta 计算；服务端下发 resolved view。
6. 跨轮判定按 `findingId`，不按 index、不靠文本相似度。
7. `remove` 影响 verdict；`hidden` 不影响；`dismiss` 进 baseline 但不进 verdict、不进发布。

## 6. 写入契约

### 6.1 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `review_update_analysis` | `number?`, `path`, `revision`, `summary?`, `logic?`, `walkthrough?`, `findings?` | 单文件叙述 + 该文件 findings；`findings` 省略保留原值，`[]` 清空 |
| `review_update_report` | `number?`, `revision`, `summary?`, `order?`, `findings?` | 改动概述、阅读顺序、整体性 findings（`file` 强制 `''`） |
| `review_add_finding` | `number?`, `revision`, `file`, `line`, `severity`, `problem`, `fix?` | 新增一条 finding |
| `review_update_finding` | `number?`, `revision`, `id`, `severity?`, `problem?`, `fix?`, `line?` | 编辑一条 finding；`file` 不可改 |
| `review_remove_finding` | `number?`, `revision`, `id`, `dismiss?` | 删除；`dismiss: true` 写墓碑 |
| `review_update_conclusion` | `number?`, `revision`, `summary?`, `nextSteps?`, `entries?`, `resolutions?` | 结论与跨轮判定；成功即冻结快照 |
| `review_publish` | `number?`, `includeIds?`, `force?` | 从最新快照发布；`includeIds` 只能缩小非 hidden 条目 |

工具参数里的 `findings` 是写入范围，不是 `Report` 的存储字段；存储始终是 `ReviewRecord.findings` 的扁平列表。`review_add_finding` / `review_update_finding` / `review_remove_finding` 供聊天与审核人使用；Agent 的逐文件写入走 `review_update_analysis`。

删除：

- `review_update_overview`、`clearFindings`；
- `review_update_report.verdict / risks / focus`；
- `review_update_analysis.verdict / issues / changes`；
- `review_update_conclusion.previousVerdicts`。

读取工具增加 `review_get_findings`（带 id 的 finding 清单，可按 file/severity 过滤）；`review_get` 返回派生 verdict、coverage、stale；`review_get_round` 返回快照、resolutions、feedback；`review_get_comments` 返回作者回复原文。

### 6.2 校验

- `severity` 必填，枚举外报错。
- `file` 必须是变更文件或 `''`；不再生成“（未定位：xxx）”前缀。
- `line` 为 ≥ 0 的整数。
- `problem` 非空且 ≤ 500 字；`fix` ≤ 1000 字。
- `entries`：`findingId` 存在、不重复；`text` ≤ 500 字；`hidden` 为布尔。
- `resolutions`：`previousFindingId` 在上一轮 baseline 中；`status` 枚举内；`status === 'still-open'` 必须带 `currentFindingId`，`fixed` / `undetermined` 不得带；`currentFindingId` 必须存在；`evidence` 若给出必须是字符串且 ≤ 500 字。
- `includeIds` 只能引用非 hidden 条目；引用 hidden 条目报错。
- 同一次写入内 `(file, normalize(problem))` 不重复。

### 6.3 原子性与快照

- 每次写入先全量校验，再提交；任一字段失败则记录不变。
- `review_update_analysis` 的叙述与该文件 findings 同成败。
- `review_update_conclusion` 的 summary / nextSteps / entries / resolutions 同成败；成功后冻结快照：

```ts
{
  version, createdAt, source,
  findings: [...], report: {...}, conclusion: {...},
  verdict, coverage, resolutions: [...]
}
```

- 快照不可变；后续编辑产生新版本。
- 发布记录引用 `{ snapshotVersion, includeIds }`，可复现。

### 6.4 stale 与重新冻结

- 任一 findings / analyses / report / conclusion 的更新时间晚于最新快照 → `stale`。
- `stale` 时发布被挡。
- 提供“重新冻结”动作：用当前 live 数据生成 `source: 'human'` 的快照，清除 stale；不调用模型。
- 结论写入本身也会冻结快照并清除 stale。

## 7. 读取与产品形态

### 7.1 服务端派生

`serializeReview` 下发：

- `findings`（实时，带 id）；
- `verdict`、`fileVerdicts`；
- `coverage`；
- `delta`；
- `stale`；
- `conclusionView`（已排序、已应用 text 覆盖、保留 hidden）；
- `rounds`（快照、发布记录、反馈原文）；
- `feedback`（选中轮原文）。

客户端删除 `client.views.js:152` 的 severity 归一化、`client.core.js:635` 的 verdict 推导，只做 severity → 文案/颜色的展示映射。

### 7.2 总览

顺序：verdict + 覆盖率 → 改动概述 → 阻塞项 → 建议项 → 阅读顺序 → 轮次对比/作者反馈。

- findings 是实时的；点条目跳到文件行。
- 覆盖率不全时列出未分析文件并挡发布。
- 零 finding 且覆盖完整 → 显示“未发现问题”和 pass。

### 7.3 结论

- 派生 verdict + summary + 发布条目（可排序/改写/隐藏）+ nextSteps + 发布控件 + 已发布历史。
- 预览与发布用同一个快照渲染器，所见即所得。
- stale 时提示并挡发布，提供“重新冻结”。

### 7.4 文件详情

- 叙述（summary / logic / walkthrough）+ 该文件 findings + diff。
- 可编辑/删除 finding。
- 删除永远为空的 `changes` 段落。

### 7.5 发布评论

- 正文：verdict、summary、阻塞项、修改建议、nextSteps，每条带 `file:line`。
- 页脚：覆盖率说明（未分析文件）、生成标记。
- 不重复列 findings 附录，不放阅读顺序。

### 7.6 反馈与跨轮

- 插件只负责拉取/存储作者评论原文；状态由 Agent 写入、冻结在当前轮最新快照的 `resolutions` 给出。
- 删除 `index.js:2059` 的直连 LLM 反馈解析；`feedback.states` 改为 `resolutions + 发布快照` 的派生视图。
- 作者评论原文立即可见；逐项状态在 Agent 下一轮复审后出现。
- `dismissed` 墓碑跨轮保留，进入 baseline，但不进 verdict、不进发布。

## 8. Prompt 契约

- `review-task.md` 增加：PR title + body、上一轮 baseline（带 finding id）、`dismissed` 清单、作者回复读取要求。
- 复审任务要求逐项写 `resolutions`（fixed / still-open / undetermined + 证据），不再按 index。
- `review-framework.md`：`problem` 写触发条件 + 影响，`fix` 写修法；severity 两档定义不变；每条只写一个核心问题；定位到“造成问题的变更行”，调用方写进 `problem`。
- 聊天 contract 改为按 findingId 的 ops：`addFinding / updateFinding / removeFinding(dismiss?) / updateConclusion / updateEntries / updateReport`。
- 任务提示明确：只写核实过的 finding；不写未验证怀疑；不写本次改动之前的问题；linter/类型检查能直接抓到的不写。

## 9. 迁移

缓存版本升级，旧记录按以下映射转换：

| 旧字段 | 新字段 | 规则 |
|---|---|---|
| `explanations[].issues` | `findings` | `problem = point`，`fix = suggestion`，severity 保留；缺失/未知 → `suggest` 并标记 `migrated` |
| `report.risks` | `findings` | `file`/`point`/`severity` 直接映射 |
| `conclusion.blockers` | `entries` + `findings` | 匹配已有 finding → entry 引用，`text` 取旧 point；匹配不到 → 新 finding（severity `block`）再引用 |
| `conclusion.suggestions` | 同上 | severity `suggest` |
| `report.verdict` / `conclusion.verdict` / `explanations.verdict` | 丢弃 | 由 findings 派生 |
| `previousVerdicts`（index） | 丢弃 | 旧轮已折叠，`resolutions` 为空；`migration` 标记提示历史已折叠，下一轮由 Agent 重新判定 |
| `humanItemIds` | 丢弃 | 原本只写不读 |
| `focus` / `changes` | 丢弃 | 无读取方 |
| `publishedItems` | 发布快照推导 | 不再单独存储 |
| `feedback.states` | 丢弃旧 states，保留 comments 原文 | 新状态由下一次复审的 `resolutions` 派生 |

迁移成功的记录写 `migration = { from, at, defaultedSeverity }`；结构损坏、无法构造新记录的标记 `needs-re-review`，不静默当成已审查。多轮 `roundHistory` 折叠为最新一轮，旧轮次不合成快照。

## 10. 测试与验收

单元：

- `verdictOf`：block / suggest / pass 组合。
- finding id 匹配：显式 id、同文本、相似文本、新 id、重复报错。
- entries 校验：不存在 id、重复 id、hidden 不影响 verdict。
- resolutions 校验：上一轮 id、status 枚举、currentFindingId 链接。
- 快照不可变、delta、stale、dismissed baseline。

工具：

- 未知 severity → 报错且不写入。
- 单文件叙述 + findings 原子性。
- 结论 entries / resolutions 原子性。
- 发布从快照渲染，可复现。

客户端：

- 只渲染服务端下发的 verdict / groups；无 severity 归一化。
- hidden 与 remove 的区别。

Prompt：

- PR body 进入任务提示。
- baseline 带 finding id 与作者回复。
- severity 必填；复审必须写 resolutions。

迁移：

- 旧记录 → 新记录；未匹配的结论条目转 finding；verdict 丢弃。

验收用例：

1. Agent 写一条 block finding → 总览和结论同时显示阻塞，verdict = block。
2. 只有 suggest → verdict = suggest；零 finding 且覆盖完整 → pass。
3. 隐藏一条 block finding → 发布评论不出现，但 verdict 仍是 block。
4. 删除并 dismiss 一条误报 → 下一轮 baseline 带墓碑，Agent 不再报。
5. 作者回复后复审 → resolutions 逐项带证据，delta 正确显示 fixed / still-open / undetermined。
6. 结论后改 finding → stale，发布被挡；重新冻结后可发布。
7. 旧缓存迁移后总览/结论一致，不再出现“结论阻塞、总览全建议”。

## 11. 模块边界

- 新增 `review-model.js`：记录形状、finding id/匹配、`verdictOf`、coverage、delta、stale、快照、迁移。
- `index.js`：状态、工具、HTTP；只调用 model 函数。
- `client.*`：渲染服务端视图；删除推导逻辑。
- `prompts/`：任务、框架、聊天 contract 重写。
- `llm.js`：保留发布评论渲染，改为从快照渲染；删除 conclusion normalizer 与 `compareComments`。
- `review-runner.js`：任务提示增加 PR body、baseline id、作者回复、dismissed。

## 12. 风险与取舍

- **severity 严格校验会带来重试**：接受。静默降级是这次问题的根因，准确性优先。
- **快照体积**：每轮保存 findings 副本；对大 PR 需要限制每轮保留的快照数量（建议 20），并去重。
- **反馈状态延迟**：作者评论原文立即可见，逐项状态要等 Agent 复审；这是用准确性换即时性。
- **pass 语义变化**：一条 nit 也会让 verdict 变成 suggest；这是派生规则的直接结果，不引入 `optional` 标记。
- **迁移复杂度**：旧结论条目可能匹配不到 finding；匹配不到的转成新 finding，记录标记 `migrated`；结构损坏的标记 `needs-re-review`。
