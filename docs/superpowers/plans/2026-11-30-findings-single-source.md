# Finding 单一事实源 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把审查数据统一到一份 finding 清单：severity 只在 finding 上，verdict 全部派生，结论引用 finding 并支持改写/排序/隐藏，跨轮判定按 findingId，作者反馈与 `dismissed` 墓碑进入 Agent 复审，发布与历史只从冻结快照渲染。

**Architecture:** 新增纯函数模块 `review-model.js`（finding 身份、校验、派生、快照、delta、stale）与 `review-migrate.js`（旧缓存迁移）。`index.js` 只保留状态、工具、HTTP 与持久化，所有形状/派生规则调用 model。客户端删除 severity 归一化与 verdict 推导，只渲染服务端下发的 resolved view。Prompt 契约改为“叙述 + finding + 结论引用 + resolution”，不再有 blockers/suggestions/risks/verdict 多份副本。

**Tech Stack:** Node ESM、`node:test`、`node:assert/strict`、客户端 `h()` 渲染（无框架）、DSH Agent 工具。

**Spec:** `docs/superpowers/specs/2026-11-30-findings-single-source-design.md`

## 测试 harness 约定（先读）

`tests/index.test.js` 已经有一个可执行的 harness：`setup({ reviews, fetch, llm, ... })` 返回 `runTool`、`review`、`call`、`llmState`、`fetchState`、`agentState`。本计划里的 `makeHarnessWithRecord` / `callTool` / `record()` 是简写，按下表替换；**不要新造 harness**。

| 计划里的简写 | 实际写法 |
|---|---|
| `makeHarnessWithRecord(overrides)` | `await setup({ reviews: { 1: { ...newShapeRecord(), ...overrides } } })` |
| `harness.callTool(name, args)` | `await harness.runTool(name, { number: 1, ...args })` |
| `harness.record()` | `await harness.review(1)`（序列化视图；`analyses` 是数组，不是 Map） |
| `harness.revision()` | `(await harness.review(1)).revision` |
| `harness.stale()` | `(await harness.review(1)).stale` |
| `harness.post(path, body)` | `await harness.call(path, 'POST', body)` |
| `harness.fetchComments(comments)` | `setup({ fetch: fakeCommentsFetch(comments) })`，fake 返回 `listIssueComments` 的响应 |
| `harness.modelCalls()` | 在 `setup` 的 `llm` fake 里加计数器；反馈路由不应触发它 |
| `harness.applyChatOps(ops)` | `await harness.call('/pr-review-api/finding-ops', 'POST', { number: 1, ops })` |

断言优先针对 `harness.review(1)` 的序列化视图或 `runTool` 的文本输出；需要 `dismissed` 时读 `view.dismissed`（Task 2.2 已把它加入 payload）。`setup` 的 `reviews` 里放新形状记录（`findings` 数组、`analyses` 数组、`rounds` 数组）；旧形状交给 `migrateRecord` 的测试单独覆盖。

> 代码块里的 `harness.record()` 必须写成 `(await harness.review(1))`；同一测试里先取 `const view = await harness.review(1)`，后续断言都用 `view`，不要同步调用。

---

## 阶段 0：分支与基线

### Task 0.1：建分支并确认基线

**Files:**
- 无代码改动

- [ ] **Step 1: 从 main 建分支**

```bash
git checkout -b feat/findings-single-source main
```

- [ ] **Step 2: 跑全量测试确认基线**

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部通过；`chunk stamp matches`。若基线本身失败，先停下修基线，不要带病重构。

- [ ] **Step 3: 记录基线**

```bash
git status --short
```

Expected: 只有 `.playwright-mcp/`、`gwork-architecture-preview.png` 等未跟踪文件；没有已修改的跟踪文件。

---

## 阶段 1：纯模型层

### Task 1.1：finding 身份、校验、verdict、coverage

**Files:**
- Create: `review-model.js`
- Modify: `package.json`（`files` 加入 `review-model.js`）
- Test: `tests/review-model.test.js`

- [ ] **Step 1: 写失败测试**

`tests/review-model.test.js`：

```js
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SEVERITIES,
  findingId,
  normalizeProblem,
  validateFinding,
  matchFindings,
  verdictOf,
  fileVerdictsOf,
  coverageOf,
  ModelError,
} from '../review-model.js';

const changed = new Set(['src/a.js', 'src/b.js']);

test('normalizeProblem folds whitespace and case', () => {
  assert.equal(normalizeProblem('  Foo   Bar\nBAZ '), 'foo bar baz');
});

test('findingId is stable for the same file and problem', () => {
  assert.equal(findingId('src/a.js', '空指针'), findingId('src/a.js', ' 空指针 '));
  assert.notEqual(findingId('src/a.js', '空指针'), findingId('src/b.js', '空指针'));
  assert.match(findingId('src/a.js', '空指针'), /^f-[0-9a-f]{8}$/);
});

test('validateFinding rejects unknown severity, empty problem and unknown file', () => {
  assert.throws(() => validateFinding({ file: 'src/a.js', line: 3, severity: 'blocker', problem: 'x' }, changed), /severity/);
  assert.throws(() => validateFinding({ file: 'src/a.js', line: 3, severity: 'block', problem: '' }, changed), /problem/);
  assert.throws(() => validateFinding({ file: 'src/zz.js', line: 3, severity: 'block', problem: 'x' }, changed), /变更文件/);
  assert.deepEqual(
    validateFinding({ file: 'src/a.js', line: 3, severity: 'block', problem: ' 会崩 ', fix: ' 判空 ' }, changed),
    { id: null, file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
  );
  assert.deepEqual(
    validateFinding({ file: '', line: -1, severity: 'suggest', problem: '缺迁移' }, changed),
    { id: null, file: '', line: 0, severity: 'suggest', problem: '缺迁移', fix: '' },
  );
});

test('matchFindings reuses ids by explicit id, exact problem and similarity', () => {
  const existing = [
    { id: 'f-11111111', file: 'src/a.js', line: 1, severity: 'block', problem: '空指针会崩', fix: '判空' },
    { id: 'f-22222222', file: 'src/a.js', line: 2, severity: 'suggest', problem: '补测试', fix: '' },
    { id: 'f-33333333', file: 'src/a.js', line: 5, severity: 'suggest', problem: '补集成测试', fix: '' },
  ];
  const matched = matchFindings(existing, [
    { id: 'f-11111111', file: 'src/a.js', line: 1, severity: 'block', problem: '空指针会崩', fix: '判空' },
    { id: null, file: 'src/a.js', line: 2, severity: 'suggest', problem: '补测试', fix: '' },
    { id: null, file: 'src/a.js', line: 9, severity: 'block', problem: '空指针会崩溃', fix: '判空' },
    { id: null, file: 'src/a.js', line: 6, severity: 'suggest', problem: '补集成测试用例', fix: '' },
    { id: null, file: 'src/a.js', line: 4, severity: 'suggest', problem: '新问题', fix: '' },
  ], changed, 'src/a.js');
  assert.deepEqual(matched.map((item) => item.id), [
    'f-11111111',
    'f-22222222',
    findingId('src/a.js', '空指针会崩溃'),
    'f-33333333',
    findingId('src/a.js', '新问题'),
  ]);
});

test('validateFinding rejects a non-string file', () => {
  assert.throws(() => validateFinding({ file: 42, severity: 'block', problem: 'x' }, changed), /file/);
});

test('matchFindings never crosses file scopes; whole-PR only matches whole-PR', () => {
  const existingB = [{ id: 'f-bbbb', file: 'src/b.js', line: 1, severity: 'suggest', problem: '补测试', fix: '' }];
  const cross = matchFindings(existingB, [
    { id: 'f-bbbb', file: 'src/a.js', line: 1, severity: 'suggest', problem: '补测试', fix: '' },
  ], changed, 'src/a.js');
  assert.deepEqual(cross.map((item) => item.id), [findingId('src/a.js', '补测试')]);

  const whole = [{ id: 'f-whole', file: '', line: 0, severity: 'suggest', problem: '缺迁移', fix: '' }];
  const matchedWhole = matchFindings(whole, [
    { id: null, file: '', line: 0, severity: 'suggest', problem: '缺迁移', fix: '' },
  ], changed, '');
  assert.deepEqual(matchedWhole.map((item) => item.id), ['f-whole']);

  assert.throws(() => matchFindings([], [], changed, undefined), /作用域/);
});

test('matchFindings rejects duplicate normalized problem in one write', () => {
  assert.throws(
    () => matchFindings([], [
      { id: null, file: 'src/a.js', line: 1, severity: 'suggest', problem: '重复', fix: '' },
      { id: null, file: 'src/a.js', line: 2, severity: 'suggest', problem: ' 重复 ', fix: '' },
    ], changed, 'src/a.js'),
    /重复/,
  );
});

test('verdictOf is block > suggest > pass', () => {
  assert.equal(verdictOf([]), 'pass');
  assert.equal(verdictOf([{ severity: 'suggest' }]), 'suggest');
  assert.equal(verdictOf([{ severity: 'suggest' }, { severity: 'block' }]), 'block');
});

test('fileVerdictsOf ignores whole-PR findings and covers every changed file', () => {
  const files = [{ path: 'src/a.js' }, { path: 'src/b.js' }];
  const findings = [
    { file: 'src/a.js', severity: 'suggest' },
    { file: '', severity: 'block' },
  ];
  assert.deepEqual(fileVerdictsOf(findings, files), { 'src/a.js': 'suggest', 'src/b.js': 'pass' });
});

test('coverageOf counts done analyses and lists unanalyzed files', () => {
  const analyses = new Map([
    ['src/a.js', { status: 'done' }],
    ['src/b.js', { status: 'error' }],
  ]);
  const files = [{ path: 'src/a.js' }, { path: 'src/b.js' }, { path: 'src/c.js' }];
  assert.deepEqual(coverageOf(analyses, files), {
    analyzed: 1,
    total: 3,
    unanalyzed: ['src/b.js', 'src/c.js'],
  });
});

test('severity enum is exactly block and suggest', () => {
  assert.deepEqual([...SEVERITIES], ['block', 'suggest']);
  assert.ok(ModelError);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/review-model.test.js`
Expected: FAIL，报 `Cannot find module '../review-model.js'`。

- [ ] **Step 3: 实现 `review-model.js`**

```js
/**
 * Pure review data model: one finding list, derived verdict, conclusion entries,
 * round snapshots, delta and stale. No I/O, no host imports.
 */

export const SEVERITIES = Object.freeze(['block', 'suggest']);
export const RESOLUTION_STATUSES = Object.freeze(['fixed', 'still-open', 'undetermined']);
export const MAX_PROBLEM_CHARS = 500;
export const MAX_FIX_CHARS = 1000;
export const MAX_TEXT_CHARS = 500;
export const MAX_EVIDENCE_CHARS = 500;

export class ModelError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModelError';
  }
}

/** Lowercase, collapse whitespace, trim: the comparable form of a problem statement. */
export function normalizeProblem(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Stable content id: same file + same normalized problem -> same id. */
export function findingId(file, problem) {
  const seed = `${file ?? ''}\u0000${normalizeProblem(problem)}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `f-${hash.toString(16).padStart(8, '0').slice(0, 8)}`;
}

/**
 * Validate one incoming finding. `changedFiles` is a Set of changed paths.
 * `id` stays null until matchFindings assigns or reuses one.
 */
export function validateFinding(input, changedFiles) {
  if (input === null || typeof input !== 'object') throw new ModelError('finding 必须是对象');
  if (input.file !== undefined && input.file !== null && typeof input.file !== 'string') {
    throw new ModelError(`file 必须是字符串：${String(input.file)}`);
  }
  const file = typeof input.file === 'string' ? input.file.trim() : '';
  if (file !== '' && !changedFiles.has(file)) {
    throw new ModelError(`file 不在变更文件里：${file}`);
  }
  if (!SEVERITIES.includes(input.severity)) {
    throw new ModelError(`severity 必须是 block 或 suggest：${String(input.severity)}`);
  }
  const problem = typeof input.problem === 'string' ? input.problem.trim() : '';
  if (problem === '') throw new ModelError('problem 不能为空');
  if (problem.length > MAX_PROBLEM_CHARS) throw new ModelError(`problem 超过 ${MAX_PROBLEM_CHARS} 字`);
  const fix = typeof input.fix === 'string' ? input.fix.trim() : '';
  if (fix.length > MAX_FIX_CHARS) throw new ModelError(`fix 超过 ${MAX_FIX_CHARS} 字`);
  const line = Number.isInteger(input.line) && input.line >= 0 ? input.line : 0;
  return {
    id: typeof input.id === 'string' && input.id !== '' ? input.id : null,
    file,
    line,
    severity: input.severity,
    problem,
    fix,
  };
}

/** 0..1 similarity; identical normalized text scores 1. Kept local to avoid a dependency on llm.js. */
function similarity(left, right) {
  const a = normalizeProblem(left);
  const b = normalizeProblem(right);
  if (a === '' || b === '') return a === b ? 1 : 0;
  if (a === b) return 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  let previous = new Array(cols);
  let current = new Array(cols);
  for (let j = 0; j < cols; j += 1) previous[j] = j;
  for (let i = 1; i < rows; i += 1) {
    current[0] = i;
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return 1 - previous[cols - 1] / Math.max(a.length, b.length);
}

/**
 * Assign stable ids to one file's incoming findings.
 * Order: explicit id -> exact normalized problem -> best similarity >= 0.62 -> new id.
 */
export function matchFindings(existing, incoming, changedFiles, file) {
  if (typeof file !== 'string') throw new ModelError('matchFindings 需要文件作用域');
  const pool = (Array.isArray(existing) ? existing : [])
    .filter((item) => item.file === file);
  const used = new Set();
  const byId = new Map();
  const byProblem = new Map();
  for (const item of pool) {
    byId.set(item.id, item);
    const key = `${item.file}\u0000${normalizeProblem(item.problem)}`;
    if (!byProblem.has(key)) byProblem.set(key, []);
    byProblem.get(key).push(item);
  }
  const seenProblems = new Set();
  return (Array.isArray(incoming) ? incoming : []).map((raw) => {
    const candidate = validateFinding(raw, changedFiles);
    if (candidate.file !== file) throw new ModelError(`finding 的 file 与作用域不一致：${candidate.file}`);
    const key = `${candidate.file}\u0000${normalizeProblem(candidate.problem)}`;
    if (seenProblems.has(key)) throw new ModelError(`同一次写入内重复的 finding：${candidate.problem}`);
    seenProblems.add(key);
    let match = null;
    if (candidate.id !== null && byId.has(candidate.id) && !used.has(candidate.id)) {
      match = byId.get(candidate.id);
    }
    if (match === null) {
      const bucket = byProblem.get(key) ?? [];
      match = bucket.find((item) => !used.has(item.id)) ?? null;
    }
    if (match === null) {
      let best = null;
      let bestScore = 0;
      for (const item of pool) {
        if (used.has(item.id)) continue;
        const score = similarity(item.problem, candidate.problem);
        if (score >= 0.62 && score > bestScore) {
          best = item;
          bestScore = score;
        }
      }
      match = best;
    }
    if (match !== null) {
      used.add(match.id);
      return { ...candidate, id: match.id };
    }
    return { ...candidate, id: findingId(candidate.file, candidate.problem) };
  });
}

/** block > suggest > pass. */
export function verdictOf(findings) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.some((item) => item?.severity === 'block')) return 'block';
  if (list.some((item) => item?.severity === 'suggest')) return 'suggest';
  return 'pass';
}

/** One verdict per changed file; whole-PR findings (file '') never leak into a file. */
export function fileVerdictsOf(findings, files) {
  const result = {};
  for (const file of Array.isArray(files) ? files : []) {
    const path = typeof file === 'string' ? file : file?.path;
    if (typeof path !== 'string') continue;
    result[path] = verdictOf((Array.isArray(findings) ? findings : []).filter((item) => item.file === path));
  }
  return result;
}

/** analyzed = done analyses; unanalyzed = changed files without a done analysis. */
export function coverageOf(analyses, files) {
  const map = analyses instanceof Map ? analyses : new Map();
  const list = Array.isArray(files) ? files : [];
  let analyzed = 0;
  const unanalyzed = [];
  for (const file of list) {
    const path = typeof file === 'string' ? file : file?.path;
    if (typeof path !== 'string') continue;
    if (map.get(path)?.status === 'done') analyzed += 1;
    else unanalyzed.push(path);
  }
  return { analyzed, total: list.length, unanalyzed };
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/review-model.test.js`
Expected: PASS（9 个测试）。

- [ ] **Step 5: 打包清单与提交**

把 `"review-model.js"` 加入 `package.json` 的 `files`，然后：

Run: `npm pack --dry-run | grep review-model`
Expected: 输出包含 `review-model.js`。

```bash
git add review-model.js package.json tests/review-model.test.js
git commit -m "feat(model): add finding identity, validation and derived verdict"
```

---

### Task 1.2：结论条目解析、delta、stale、快照

**Files:**
- Modify: `review-model.js`
- Test: `tests/review-model.test.js`

- [ ] **Step 1: 写失败测试（追加到同一文件）**

```js
import {
  // ... keep the Task 1.1 imports
  allPublished,
  conclusionViewOf,
  currentFeedback,
  deltaOf,
  freezeSnapshot,
  latestSnapshotOf,
  resolveEntries,
  staleOf,
  validateEntries,
  validateResolutions,
} from '../review-model.js';

const findings = [
  { id: 'f-block', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
  { id: 'f-suggest', file: 'src/b.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
];

test('resolveEntries defaults to severity order and validates explicit entries', () => {
  const byDefault = resolveEntries({ summary: '', nextSteps: [], entries: null }, findings, [{ file: 'src/b.js' }, { file: 'src/a.js' }]);
  assert.deepEqual(byDefault.blockers.map((item) => item.finding.id), ['f-block']);
  assert.deepEqual(byDefault.suggestions.map((item) => item.finding.id), ['f-suggest']);

  const explicit = resolveEntries({
    summary: '',
    nextSteps: [],
    entries: [
      { findingId: 'f-suggest', text: '建议先补测试', hidden: true },
      { findingId: 'f-block' },
    ],
  }, findings, []);
  assert.equal(explicit.all[0].text, '建议先补测试');
  assert.equal(explicit.all[0].hidden, true);
  assert.equal(explicit.all[1].text, '会崩');

  assert.throws(() => validateEntries([{ findingId: 'f-missing' }], findings), /findingId/);
  assert.throws(() => validateEntries([{ findingId: 'f-block' }, { findingId: 'f-block' }], findings), /重复/);
});

test('conclusionViewOf groups blockers and suggestions and keeps verdict derived', () => {
  const view = conclusionViewOf({ summary: 's', nextSteps: ['n'], entries: null }, findings, []);
  assert.equal(view.verdict, 'block');
  assert.deepEqual(view.summary, 's');
  assert.deepEqual(view.blockers.map((item) => item.finding.id), ['f-block']);
  assert.deepEqual(view.suggestions.map((item) => item.finding.id), ['f-suggest']);
});

test('validateResolutions checks baseline ids, status and current links', () => {
  const baseline = [{ id: 'f-old', file: 'src/a.js', line: 1, severity: 'block', problem: '旧', fix: '' }];
  const current = [{ id: 'f-new', file: 'src/a.js', line: 1, severity: 'block', problem: '新', fix: '' }];
  assert.deepEqual(
    validateResolutions([{ previousFindingId: 'f-old', status: 'still-open', currentFindingId: 'f-new', evidence: 'src/a.js:1' }], baseline, current),
    [{ previousFindingId: 'f-old', status: 'still-open', currentFindingId: 'f-new', evidence: 'src/a.js:1' }],
  );
  assert.throws(() => validateResolutions([{ previousFindingId: 'f-nope', status: 'fixed' }], baseline, current), /previousFindingId/);
  assert.throws(() => validateResolutions([{ previousFindingId: 'f-old', status: 'maybe' }], baseline, current), /status/);
  assert.throws(() => validateResolutions([{ previousFindingId: 'f-old', status: 'still-open', currentFindingId: 'f-nope' }], baseline, current), /currentFindingId/);
});

test('deltaOf uses resolutions and lists unlinked current findings as new', () => {
  const baselineFindings = [
    { id: 'f-1', file: 'src/a.js', line: 1, severity: 'block', problem: '一', fix: '' },
    { id: 'f-2', file: 'src/a.js', line: 2, severity: 'suggest', problem: '二', fix: '' },
    { id: 'f-3', file: 'src/a.js', line: 3, severity: 'suggest', problem: '三', fix: '' },
  ];
  const currentFindings = [
    { id: 'f-4', file: 'src/a.js', line: 1, severity: 'block', problem: '一', fix: '' },
    { id: 'f-5', file: 'src/a.js', line: 9, severity: 'suggest', problem: '新', fix: '' },
  ];
  const resolutions = [
    { previousFindingId: 'f-1', status: 'still-open', currentFindingId: 'f-4', evidence: 'src/a.js:1' },
    { previousFindingId: 'f-2', status: 'fixed', evidence: 'src/a.js:2' },
  ];
  const delta = deltaOf({ baselineRound: 1, baselineFindings, resolutions, currentFindings });
  assert.deepEqual(delta.resolved.map((item) => item.id), ['f-2']);
  assert.deepEqual(delta.stillOpen.map((item) => item.id), ['f-1']);
  assert.deepEqual(delta.undetermined.map((item) => item.id), ['f-3']);
  assert.deepEqual(delta.newFindings.map((item) => item.id), ['f-5']);
});

test('staleOf compares the latest snapshot with every canonical timestamp', () => {
  const snapshot = { createdAt: 100, version: 1 };
  const base = {
    rounds: [{ snapshots: [snapshot] }],
    findingsUpdatedAt: 100,
    analysesUpdatedAt: 100,
    reportUpdatedAt: 100,
    conclusionUpdatedAt: 100,
  };
  assert.equal(staleOf(base), false);
  assert.equal(staleOf({ ...base, findingsUpdatedAt: 101 }), true);
  assert.equal(staleOf({ ...base, rounds: [{ snapshots: [] }] }), false);
});

test('freezeSnapshot copies canonical data and derives the verdict', () => {
  const snapshot = freezeSnapshot({
    findings,
    report: { summary: 'r', order: [] },
    conclusion: { summary: 'c', nextSteps: ['n'], entries: null },
    coverage: { analyzed: 2, total: 2, unanalyzed: [] },
    resolutions: [],
    source: 'model',
    previousVersion: null,
    now: 123,
  });
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.createdAt, 123);
  assert.equal(snapshot.verdict, 'block');
  assert.deepEqual(snapshot.findings, findings);
  assert.equal(snapshot.findings[0] === findings[0], false);

  const record = { rounds: [{ snapshots: [] }, { snapshots: [snapshot] }] };
  assert.equal(latestSnapshotOf(record), snapshot);
});

test('allPublished and currentFeedback read from rounds', () => {
  const record = {
    rounds: [
      { published: [{ id: 1 }], feedback: { comments: [] } },
      { published: [{ id: 2 }], feedback: null },
    ],
  };
  assert.deepEqual(allPublished(record).map((item) => item.id), [1, 2]);
  assert.equal(currentFeedback(record), null);
  assert.equal(currentFeedback({ rounds: [{ published: [], feedback: { comments: [{ id: 1 }] } }] }).comments[0].id, 1);
});
```

> Review 补充的断言（已落到 `tests/review-model.test.js`）：`baselineRound === 0` 返回 null；`baselineRound > 0` 且空 baseline 仍返回结构，并把当前 findings 全列为 `newFindings`；still-open 缺 `currentFindingId` 抛错；fixed/undetermined 带 `currentFindingId` 抛错；非字符串 `evidence` 抛错；默认排序的 file/line/id tiebreak；`entries: []` 返回空数组。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/review-model.test.js`
Expected: FAIL，报 `validateEntries` / `resolveEntries` 等未导出。

- [ ] **Step 3: 实现解析、delta、stale、快照（追加到 `review-model.js`）**

```js
/** Sort findings for the default entry list: severity, reading order, line, id. */
function defaultEntryOrder(findings, order) {
  const rank = new Map((Array.isArray(order) ? order : []).map((item, index) => [item.file, index]));
  const weight = (severity) => (severity === 'block' ? 0 : 1);
  return [...(Array.isArray(findings) ? findings : [])]
    .sort((a, b) => weight(a.severity) - weight(b.severity)
      || (rank.get(a.file) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.file) ?? Number.MAX_SAFE_INTEGER)
      || a.line - b.line
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Validate explicit entries: existing finding id, no duplicate id. */
export function validateEntries(entries, findings) {
  if (!Array.isArray(entries)) throw new ModelError('entries 必须是数组或 null');
  const ids = new Set((Array.isArray(findings) ? findings : []).map((item) => item.id));
  const seen = new Set();
  const output = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== 'object') throw new ModelError('entries 每条必须是对象');
    if (typeof entry.findingId !== 'string' || !ids.has(entry.findingId)) {
      throw new ModelError(`entries 引用了不存在的 findingId：${String(entry.findingId)}`);
    }
    if (seen.has(entry.findingId)) throw new ModelError(`entries 重复引用 findingId：${entry.findingId}`);
    seen.add(entry.findingId);
    if (entry.text !== undefined && (typeof entry.text !== 'string' || entry.text.length > MAX_TEXT_CHARS)) {
      throw new ModelError(`entries.text 必须是字符串且不超过 ${MAX_TEXT_CHARS} 字`);
    }
    if (entry.hidden !== undefined && typeof entry.hidden !== 'boolean') {
      throw new ModelError('entries.hidden 必须是布尔值');
    }
    output.push({
      findingId: entry.findingId,
      ...(typeof entry.text === 'string' ? { text: entry.text } : {}),
      ...(entry.hidden === true ? { hidden: true } : {}),
    });
  }
  return output;
}

/**
 * Resolve the conclusion's entry list against the current findings.
 * `entries === null` means the default full list; an array is explicit order/overrides.
 */
export function resolveEntries(conclusion, findings, order = []) {
  const list = Array.isArray(findings) ? findings : [];
  const byId = new Map(list.map((item) => [item.id, item]));
  let entries;
  if (conclusion?.entries === null || conclusion?.entries === undefined) {
    entries = defaultEntryOrder(list, order).map((item) => ({ findingId: item.id }));
  } else {
    entries = validateEntries(conclusion.entries, list);
  }
  const resolved = entries.map((entry) => {
    const finding = byId.get(entry.findingId);
    return {
      finding,
      findingId: entry.findingId,
      text: typeof entry.text === 'string' ? entry.text : finding.problem,
      hidden: entry.hidden === true,
    };
  });
  return {
    all: resolved,
    blockers: resolved.filter((item) => item.finding.severity === 'block'),
    suggestions: resolved.filter((item) => item.finding.severity === 'suggest'),
  };
}

/** The conclusion page and the published comment render from this resolved view. */
export function conclusionViewOf(conclusion, findings, order = []) {
  const resolved = resolveEntries(conclusion, findings, order);
  return {
    verdict: verdictOf(findings),
    summary: typeof conclusion?.summary === 'string' ? conclusion.summary : '',
    nextSteps: Array.isArray(conclusion?.nextSteps) ? [...conclusion.nextSteps] : [],
    all: resolved.all,
    blockers: resolved.blockers,
    suggestions: resolved.suggestions,
  };
}

/** Validate the current round's per-previous-finding judgements. */
export function validateResolutions(resolutions, baselineFindings, currentFindings) {
  const baseline = new Set((Array.isArray(baselineFindings) ? baselineFindings : []).map((item) => item.id));
  const current = new Set((Array.isArray(currentFindings) ? currentFindings : []).map((item) => item.id));
  const seen = new Set();
  const output = [];
  for (const item of Array.isArray(resolutions) ? resolutions : []) {
    if (item === null || typeof item !== 'object') throw new ModelError('resolutions 每条必须是对象');
    if (!baseline.has(item.previousFindingId)) {
      throw new ModelError(`previousFindingId 不在上一轮 baseline：${String(item.previousFindingId)}`);
    }
    if (seen.has(item.previousFindingId)) throw new ModelError(`resolutions 重复 previousFindingId：${item.previousFindingId}`);
    seen.add(item.previousFindingId);
    if (!RESOLUTION_STATUSES.includes(item.status)) {
      throw new ModelError(`resolution status 必须是 fixed / still-open / undetermined：${String(item.status)}`);
    }
    if (item.status === 'still-open') {
      if (typeof item.currentFindingId !== 'string' || !current.has(item.currentFindingId)) {
        throw new ModelError(`still-open 必须带存在的 currentFindingId：${String(item.currentFindingId)}`);
      }
    } else if (item.currentFindingId !== undefined) {
      throw new ModelError('只有 still-open 可以带 currentFindingId');
    }
    if (item.evidence !== undefined && typeof item.evidence !== 'string') {
      throw new ModelError('evidence 必须是字符串');
    }
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : '';
    if (evidence.length > MAX_EVIDENCE_CHARS) throw new ModelError(`evidence 超过 ${MAX_EVIDENCE_CHARS} 字`);
    output.push({
      previousFindingId: item.previousFindingId,
      status: item.status,
      ...(typeof item.currentFindingId === 'string' ? { currentFindingId: item.currentFindingId } : {}),
      ...(evidence === '' ? {} : { evidence }),
    });
  }
  return output;
}

/** Previous baseline + resolutions -> resolved / stillOpen / undetermined / new. */
export function deltaOf({ baselineRound, baselineFindings, resolutions, currentFindings }) {
  if (!Number.isInteger(baselineRound) || baselineRound <= 0) return null;
  const baseline = Array.isArray(baselineFindings) ? baselineFindings : [];
  const current = Array.isArray(currentFindings) ? currentFindings : [];
  const list = Array.isArray(resolutions) ? resolutions : [];
  const byPrevious = new Map(list.map((item) => [item.previousFindingId, item]));
  const resolved = [];
  const stillOpen = [];
  const undetermined = [];
  for (const finding of baseline) {
    const resolution = byPrevious.get(finding.id);
    if (resolution === undefined || resolution.status === 'undetermined') {
      undetermined.push(finding);
      continue;
    }
    if (resolution.status === 'fixed') {
      resolved.push(finding);
      continue;
    }
    stillOpen.push({ ...finding, currentFindingId: resolution.currentFindingId });
  }
  const linked = new Set(list.map((item) => item.currentFindingId).filter((id) => typeof id === 'string'));
  const newFindings = current.filter((item) => !linked.has(item.id));
  return { baselineRound, resolved, stillOpen, undetermined, newFindings };
}

/** The newest snapshot of the current round, or null. */
export function latestSnapshotOf(record) {
  const round = record?.rounds?.[record.rounds.length - 1];
  return round?.snapshots?.[round.snapshots.length - 1] ?? null;
}

/** True when any canonical object changed after the latest snapshot. */
export function staleOf(record) {
  const snapshot = latestSnapshotOf(record);
  if (snapshot === null) return false;
  const latest = Math.max(
    record.findingsUpdatedAt ?? 0,
    record.analysesUpdatedAt ?? 0,
    record.reportUpdatedAt ?? 0,
    record.conclusionUpdatedAt ?? 0,
  );
  return latest > snapshot.createdAt;
}

/** Freeze one immutable conclusion version. `now` is injectable for tests. */
export function freezeSnapshot({ findings, report, conclusion, coverage, resolutions, source, previousVersion, now = Date.now() }) {
  return {
    version: (previousVersion?.version ?? 0) + 1,
    createdAt: now,
    source: source === 'human' ? 'human' : 'model',
    findings: JSON.parse(JSON.stringify(Array.isArray(findings) ? findings : [])),
    report: JSON.parse(JSON.stringify(report ?? { summary: '', order: [] })),
    conclusion: JSON.parse(JSON.stringify(conclusion ?? { summary: '', nextSteps: [], entries: null })),
    verdict: verdictOf(findings),
    coverage: JSON.parse(JSON.stringify(coverage ?? { analyzed: 0, total: 0, unanalyzed: [] })),
    resolutions: JSON.parse(JSON.stringify(Array.isArray(resolutions) ? resolutions : [])),
  };
}

/** Every published comment across every round, in round order. */
export function allPublished(record) {
  return (Array.isArray(record?.rounds) ? record.rounds : [])
    .flatMap((round) => (Array.isArray(round?.published) ? round.published : []));
}

/** The current round's author feedback (raw comments), or null. */
export function currentFeedback(record) {
  const round = record?.rounds?.[record.rounds.length - 1];
  return round?.feedback ?? null;
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/review-model.test.js`
Expected: PASS（全部测试）。

- [ ] **Step 5: 提交**

```bash
git add review-model.js tests/review-model.test.js
git commit -m "feat(model): add conclusion entries, delta, stale and snapshots"
```

---

### Task 1.3：旧缓存迁移

**Files:**
- Create: `review-migrate.js`
- Test: `tests/review-migrate.test.js`

- [ ] **Step 1: 写失败测试**

`tests/review-migrate.test.js`：

```js
import test from 'node:test';
import assert from 'node:assert/strict';

import { migrateRecord } from '../review-migrate.js';
import { verdictOf } from '../review-model.js';

const legacy = {
  number: 7,
  status: 'done',
  headSha: 'abc',
  startedAt: 1,
  finishedAt: 2,
  pull: { number: 7, title: 't', body: 'b', headSha: 'abc' },
  files: [{ path: 'src/a.js' }],
  report: {
    summary: 'digest',
    order: [{ file: 'src/a.js', reason: 'entry' }],
    risks: [{ severity: 'block', file: '', point: '缺迁移' }],
  },
  explanations: [
    {
      file: 'src/a.js',
      status: 'done',
      error: null,
      explanation: {
        summary: 'file summary',
        logic: 'logic',
        walkthrough: [{ title: 't', detail: 'd', hunk: 1, context: null }],
        issues: [
          { severity: 'block', point: '空指针', suggestion: '判空', line: 3 },
          { severity: 'unknown', point: '命名', suggestion: '', line: 4 },
        ],
      },
      chat: [],
      updatedAt: 5,
    },
  ],
  conclusion: {
    verdict: 'block',
    summary: 'final',
    blockers: [{ id: 'b-old', file: 'src/a.js', point: '空指针', line: 3 }],
    suggestions: [{ id: 's-old', file: 'src/a.js', point: '补测试', line: 9 }],
    nextSteps: ['next'],
  },
  conclusionAt: 6,
  roundHistory: [],
  published: [{ id: 99, url: 'u', round: 1, version: 1, publishedAt: 7 }],
  publishedItems: [{ id: 'b-old', file: 'src/a.js', point: '空指针', line: 3 }],
  feedback: { fetchedAt: 8, lastCommentId: 5, comments: [{ id: 5, author: 'a', createdAt: 'c', body: 'x' }], states: {} },
  revision: 3,
  audit: [],
};

test('migrateRecord folds issues and risks into findings and drops verdict fields', () => {
  const record = migrateRecord(legacy, 7);
  assert.equal(record.findings.length, 4); // issue + unknown issue + risk + unmatched suggestion
  assert.equal(verdictOf(record.findings), 'block');
  assert.equal(record.report.summary, 'digest');
  assert.deepEqual(record.report.order, [{ file: 'src/a.js', reason: 'entry' }]);
  assert.equal(record.report.verdict, undefined);
  assert.equal(record.conclusion.verdict, undefined);
  assert.equal(record.analyses.get('src/a.js').summary, 'file summary');
  assert.equal(record.analyses.get('src/a.js').explanation, undefined);
  assert.equal(record.analyses.get('src/a.js').issues, undefined);
  assert.equal(record.rounds.length, 1);
  assert.equal(record.rounds[0].snapshots.length, 1);
  assert.equal(record.rounds[0].snapshots[0].verdict, 'block');
  assert.equal(record.rounds[0].published[0].id, 99);
  assert.equal(record.rounds[0].published[0].snapshotVersion, 1);
  assert.equal(record.rounds[0].feedback.comments[0].id, 5);
  assert.equal(record.migration.defaultedSeverity, 1);
  assert.equal(record.migration.from, 1);
});

test('migrateRecord maps conclusion items to entries and creates findings for unmatched items', () => {
  const record = migrateRecord(legacy, 7);
  const snapshot = record.rounds[0].snapshots[0];
  assert.equal(snapshot.conclusion.entries.length, 2);
  const ids = new Set(snapshot.findings.map((item) => item.id));
  for (const entry of snapshot.conclusion.entries) assert.ok(ids.has(entry.findingId));
  assert.equal(snapshot.conclusion.summary, 'final');
  assert.deepEqual(snapshot.conclusion.nextSteps, ['next']);
});

test('migrateRecord returns a needs-re-review marker for structurally broken records', () => {
  const broken = { number: 8, status: 'done', files: 'not-an-array' };
  assert.throws(() => migrateRecord(broken, 8), /needs-re-review|无法构造/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/review-migrate.test.js`
Expected: FAIL，报 `Cannot find module '../review-migrate.js'`。

- [ ] **Step 3: 实现 `review-migrate.js`**

```js
/**
 * One-time migration from the pre-single-source cache shape to the finding model.
 * Old conclusions, issues, risks and per-file explanations are folded into one finding
 * list; verdicts are dropped; the latest round gets a synthesized snapshot.
 */
import {
  ModelError,
  coverageOf,
  findingId,
  normalizeProblem,
  verdictOf,
} from './review-model.js';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function pushFinding(list, seen, candidate) {
  const key = `${candidate.file}\u0000${normalizeProblem(candidate.problem)}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ ...candidate, id: findingId(candidate.file, candidate.problem) });
}

function oldSeverity(value, counters) {
  if (value === 'block' || value === 'suggest') return value;
  counters.defaultedSeverity += 1;
  return 'suggest';
}

function analysisOf(entry) {
  const explanation = entry?.explanation ?? {};
  return {
    status: entry?.status ?? 'done',
    error: entry?.error ?? null,
    summary: typeof explanation.summary === 'string' ? explanation.summary : '',
    logic: typeof explanation.logic === 'string' ? explanation.logic : '',
    walkthrough: Array.isArray(explanation.walkthrough) ? explanation.walkthrough : [],
    chat: Array.isArray(entry?.chat) ? entry.chat : [],
    updatedAt: entry?.updatedAt ?? 0,
  };
}

function findingFromIssue(file, issue, counters) {
  const problem = typeof issue?.point === 'string' ? issue.point.trim() : '';
  if (problem === '') return null;
  return {
    file,
    line: Number.isInteger(issue?.line) && issue.line > 0 ? issue.line : 0,
    severity: oldSeverity(issue?.severity, counters),
    problem,
    fix: typeof issue?.suggestion === 'string' ? issue.suggestion.trim() : '',
  };
}

/**
 * @returns {object} new-shape record
 * @throws {ModelError} when the record cannot be reconstructed
 */
export function migrateRecord(saved, key) {
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  const number = Number(saved.number ?? key);
  if (!Number.isInteger(number) || number <= 0) throw new ModelError('needs-re-review: 记录缺少 PR 编号');
  if (saved.files !== undefined && !Array.isArray(saved.files)) throw new ModelError('needs-re-review: files 必须是数组');
  if (saved.explanations !== undefined && !Array.isArray(saved.explanations)) throw new ModelError('needs-re-review: explanations 必须是数组');
  if (saved.report !== undefined && saved.report !== null && (typeof saved.report !== 'object' || Array.isArray(saved.report))) throw new ModelError('needs-re-review: report 必须是对象');
  if (saved.conclusion !== undefined && saved.conclusion !== null && (typeof saved.conclusion !== 'object' || Array.isArray(saved.conclusion))) throw new ModelError('needs-re-review: conclusion 必须是对象');
  if (saved.roundHistory !== undefined && !Array.isArray(saved.roundHistory)) throw new ModelError('needs-re-review: roundHistory 必须是数组');
  if (saved.published !== undefined && !Array.isArray(saved.published)) throw new ModelError('needs-re-review: published 必须是数组');
  if (saved.feedback !== undefined && saved.feedback !== null && (typeof saved.feedback !== 'object' || Array.isArray(saved.feedback))) throw new ModelError('needs-re-review: feedback 必须是对象');
  if (Array.isArray(saved.files) && saved.files.some((file) => file === null || typeof file !== 'object' || Array.isArray(file) || typeof file.path !== 'string')) {
    throw new ModelError('needs-re-review: files 每项需要 path');
  }
  if (Array.isArray(saved.published) && saved.published.some((entry) => entry === null || typeof entry !== 'object' || Array.isArray(entry) || !Number.isFinite(entry.id))) {
    throw new ModelError('needs-re-review: published 每项需要 id');
  }
  if (saved.report?.risks !== undefined && !Array.isArray(saved.report.risks)) throw new ModelError('needs-re-review: report.risks 必须是数组');
  if (saved.conclusion?.blockers !== undefined && !Array.isArray(saved.conclusion.blockers)) throw new ModelError('needs-re-review: conclusion.blockers 必须是数组');
  if (saved.conclusion?.suggestions !== undefined && !Array.isArray(saved.conclusion.suggestions)) throw new ModelError('needs-re-review: conclusion.suggestions 必须是数组');
  if (saved.feedback?.comments !== undefined && !Array.isArray(saved.feedback.comments)) throw new ModelError('needs-re-review: feedback.comments 必须是数组');
  const files = Array.isArray(saved.files) ? saved.files : [];
  const counters = { defaultedSeverity: 0 };
  const findings = [];
  const seen = new Set();
  const analyses = new Map();
  for (const entry of Array.isArray(saved.explanations) ? saved.explanations : []) {
    if (typeof entry?.file !== 'string') continue;
    analyses.set(entry.file, analysisOf(entry));
    for (const issue of Array.isArray(entry.explanation?.issues) ? entry.explanation.issues : []) {
      if (issue === null || typeof issue !== 'object') continue;
      const candidate = findingFromIssue(entry.file, issue, counters);
      if (candidate === null) continue;
      pushFinding(findings, seen, candidate);
    }
  }
  for (const risk of Array.isArray(saved.report?.risks) ? saved.report.risks : []) {
    if (risk === null || typeof risk !== 'object' || typeof risk.point !== 'string' || risk.point.trim() === '') continue;
    pushFinding(findings, seen, {
      file: typeof risk.file === 'string' ? risk.file : '',
      line: 0,
      severity: oldSeverity(risk.severity, counters),
      problem: risk.point.trim(),
      fix: '',
    });
  }
  const report = {
    summary: typeof saved.report?.summary === 'string' ? saved.report.summary : '',
    order: Array.isArray(saved.report?.order) ? saved.report.order : [],
  };

  const oldConclusion = saved.conclusion ?? null;
  const entries = [];
  const byProblem = new Map();
  for (const finding of findings) {
    const key2 = `${finding.file}\u0000${normalizeProblem(finding.problem)}`;
    if (!byProblem.has(key2)) byProblem.set(key2, []);
    byProblem.get(key2).push(finding);
  }
  const seenEntryIds = new Set();
  const addEntry = (kind, item) => {
    if (item === null || typeof item !== 'object' || typeof item.point !== 'string' || item.point.trim() === '') return;
    const file = typeof item.file === 'string' ? item.file : '';
    const bucket = byProblem.get(`${file}\u0000${normalizeProblem(item.point)}`) ?? [];
    let finding = bucket[0];
    if (finding === undefined) {
      finding = {
        id: findingId(file, item.point),
        file,
        line: Number.isInteger(item.line) && item.line > 0 ? item.line : 0,
        severity: kind === 'blocker' ? 'block' : 'suggest',
        problem: item.point.trim(),
        fix: '',
      };
      findings.push(finding);
      const createdKey = `${finding.file}\u0000${normalizeProblem(finding.problem)}`;
      if (!byProblem.has(createdKey)) byProblem.set(createdKey, []);
      byProblem.get(createdKey).push(finding);
      seen.add(createdKey);
    }
    if (seenEntryIds.has(finding.id)) return;
    seenEntryIds.add(finding.id);
    const entry = { findingId: finding.id };
    if (item.point.trim() !== finding.problem) entry.text = item.point.trim();
    entries.push(entry);
  };
  for (const item of Array.isArray(oldConclusion?.blockers) ? oldConclusion.blockers : []) addEntry('blocker', item);
  for (const item of Array.isArray(oldConclusion?.suggestions) ? oldConclusion.suggestions : []) addEntry('suggestion', item);

  const conclusion = {
    summary: typeof oldConclusion?.summary === 'string' ? oldConclusion.summary : '',
    nextSteps: Array.isArray(oldConclusion?.nextSteps) ? oldConclusion.nextSteps : [],
    entries: entries.length === 0 ? null : entries,
  };
  const coverage = coverageOf(analyses, files);
  const snapshot = {
    version: 1,
    createdAt: saved.conclusionAt || saved.finishedAt || saved.startedAt || Date.now(),
    source: 'model',
    findings: clone(findings),
    report: clone(report),
    conclusion: clone(conclusion),
    verdict: verdictOf(findings),
    coverage,
    resolutions: [],
  };
  const round = {
    round: Number.isFinite(saved.round) && saved.round > 0 ? saved.round : 1,
    headSha: saved.headSha ?? '',
    startedAt: saved.startedAt ?? 0,
    finishedAt: saved.finishedAt ?? 0,
    baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots: [snapshot],
    published: (Array.isArray(saved.published) ? saved.published : []).map((entry) => ({
      id: entry.id,
      url: typeof entry.url === 'string' ? entry.url : '',
      round: entry.round ?? 1,
      snapshotVersion: Number.isFinite(entry.version) ? entry.version : 1,
      includeIds: null,
      publishedAt: entry.publishedAt ?? 0,
      itemCount: Array.isArray(saved.publishedItems) ? saved.publishedItems.length : 0,
    })),
    feedback: saved.feedback
      ? {
          fetchedAt: saved.feedback.fetchedAt ?? 0,
          lastCommentId: saved.feedback.lastCommentId ?? 0,
          comments: Array.isArray(saved.feedback.comments) ? saved.feedback.comments : [],
        }
      : null,
  };
  return {
    number,
    round: round.round,
    status: saved.status === 'reviewing' ? 'error' : (saved.status ?? 'done'),
    startedAt: saved.startedAt ?? 0,
    finishedAt: saved.finishedAt ?? 0,
    headSha: saved.headSha ?? '',
    error: saved.status === 'reviewing' ? '应用重启，上一轮审查中断。' : (saved.error ?? null),
    pull: saved.pull ?? null,
    files,
    filesTruncated: saved.filesTruncated === true,
    analyses,
    findings,
    report,
    conclusion,
    dismissed: [],
    rounds: [round],
    revision: Number.isInteger(saved.revision) && saved.revision >= 0 ? saved.revision : 0,
    findingsUpdatedAt: saved.conclusionAt ?? 0,
    analysesUpdatedAt: saved.conclusionAt ?? 0,
    reportUpdatedAt: saved.reportUpdatedAt ?? 0,
    conclusionUpdatedAt: saved.conclusionAt ?? 0,
    migration: { from: 1, at: Date.now(), defaultedSeverity: counters.defaultedSeverity },
    audit: Array.isArray(saved.audit) ? saved.audit : [],
    run: saved.run ?? null,
  };
}
```

> 旧 `roundHistory` 的多轮历史折叠为最新一轮：旧轮没有 finding 快照，强行还原会伪造历史。`migration` 标记让面板提示“历史已迁移，发布以最新快照为准”。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/review-migrate.test.js`
Expected: PASS（3 个测试）。

- [ ] **Step 5: 提交**

```bash
git add review-migrate.js tests/review-migrate.test.js
git commit -m "feat(model): migrate legacy cache into the finding model"
```

---

## 阶段 2：记录形状与轮次生命周期

### Task 2.1：新记录形状

**Files:**
- Modify: `index.js:1211-1280`（`newReviewRecord`、`rollNewRound`）
- Modify: `index.js:471-600`（`makeRoundEntry`、`currentRoundEntry`、`latestConclusionVersionOf`、`syncTopLevelFromHistory`）
- Test: `tests/index.test.js`（新增形状测试）

- [ ] **Step 1: 写失败测试**

在 `tests/index.test.js` 末尾追加一个新形状 fixture 和轮次形状测试：

```js
function newShapeRecord() {
  return {
    number: 1,
    round: 1,
    status: 'done',
    headSha: 'abc',
    startedAt: 1,
    finishedAt: 2,
    error: null,
    pull: { number: 1, title: 't', body: 'b', headSha: 'abc' },
    files: [{ path: 'src/a.js' }],
    filesTruncated: false,
    analyses: [{ file: 'src/a.js', status: 'done', error: null, summary: 's', logic: 'l', walkthrough: [], chat: [], updatedAt: 1 }],
    findings: [],
    report: { summary: '', order: [] },
    conclusion: { summary: '', nextSteps: [], entries: null },
    dismissed: [],
    rounds: [{
      round: 1,
      headSha: 'abc',
      startedAt: 1,
      finishedAt: 2,
      baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
      snapshots: [],
      published: [],
      feedback: null,
    }],
    revision: 1,
    findingsUpdatedAt: 0,
    analysesUpdatedAt: 0,
    reportUpdatedAt: 0,
    conclusionUpdatedAt: 0,
    migration: null,
    pullChat: [],
    audit: [],
  };
}

test('round entry carries baseline, snapshots, published and feedback', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord() } });
  const view = await harness.review(1);
  assert.equal(view.rounds.length, 1);
  assert.deepEqual(view.rounds[0].baseline, { round: 0, headSha: '', findings: [], dismissed: [] });
  assert.deepEqual(view.rounds[0].snapshots, []);
  assert.deepEqual(view.rounds[0].published, []);
  assert.equal(view.rounds[0].feedback, null);
  assert.deepEqual(view.analyses.map((entry) => entry.file), ['src/a.js']);
  assert.deepEqual(view.findings, []);
});
```

> 这一步的完整 API 断言在 Task 2.2/2.3 的序列化与读工具测试里；这里先让 `index.js` 的形状改动有测试落点。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/index.test.js --test-name-pattern="round entry carries"`
Expected: FAIL（`serializeReview` 还没有下发 `rounds` / `analyses`）。

- [ ] **Step 3: 改 `makeRoundEntry` 与轮次辅助函数**

把 `index.js` 中 `makeRoundEntry` 改为：

```js
/** Build one round entry: baseline, snapshots, published comments and author feedback. */
function makeRoundEntry(round, headSha, startedAt) {
  return {
    round,
    headSha: typeof headSha === 'string' ? headSha : '',
    startedAt: startedAt ?? Date.now(),
    finishedAt: 0,
    baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots: [],
    published: [],
    feedback: null,
  };
}
```

把 `currentRoundEntry`、`latestConclusionVersionOf`、`syncTopLevelFromHistory` 替换为：

```js
/** The current round is always the last entry (ascending history). */
function currentRoundEntry(record) {
  if (!Array.isArray(record.rounds) || record.rounds.length === 0) {
    record.rounds = [makeRoundEntry(Number(record.round) || 1, record.headSha ?? '', record.startedAt ?? 0)];
  }
  return record.rounds[record.rounds.length - 1];
}

/** Copy the newest snapshot's live conclusion back onto the record's working fields. */
function syncTopLevelFromSnapshot(record) {
  const snapshot = latestSnapshotOf(record);
  record.conclusion = snapshot === null ? { summary: '', nextSteps: [], entries: null } : cloneJson(snapshot.conclusion);
  record.conclusionUpdatedAt = snapshot === null ? 0 : snapshot.createdAt;
  record.round = currentRoundEntry(record).round;
  return currentRoundEntry(record);
}
```

删除 `sanitizeRoundEntry` 的旧实现，替换为：

```js
/** One persisted round entry, tolerating missing or older fields. */
function sanitizeRoundEntry(entry, index) {
  const round = Number.isFinite(entry?.round) && entry.round > 0 ? entry.round : index + 1;
  const snapshots = (Array.isArray(entry?.snapshots) ? entry.snapshots : [])
    .filter((item) => item !== null && typeof item === 'object' && Array.isArray(item.findings))
    .map((item, itemIndex) => ({
      version: Number.isFinite(item.version) && item.version > 0 ? item.version : itemIndex + 1,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
      source: item.source === 'human' ? 'human' : 'model',
      findings: item.findings,
      report: item.report ?? { summary: '', order: [] },
      conclusion: item.conclusion ?? { summary: '', nextSteps: [], entries: null },
      verdict: ['block', 'suggest', 'pass'].includes(item.verdict) ? item.verdict : 'pass',
      coverage: item.coverage ?? { analyzed: 0, total: 0, unanalyzed: [] },
      resolutions: Array.isArray(item.resolutions) ? item.resolutions : [],
    }));
  const published = (Array.isArray(entry?.published) ? entry.published : [])
    .filter((item) => item !== null && typeof item === 'object' && Number.isFinite(item.id))
    .map((item) => ({
      id: item.id,
      url: typeof item.url === 'string' ? item.url : '',
      round: item.round ?? round,
      snapshotVersion: Number.isFinite(item.snapshotVersion) ? item.snapshotVersion : 1,
      includeIds: Array.isArray(item.includeIds) ? item.includeIds : null,
      publishedAt: item.publishedAt ?? 0,
      itemCount: item.itemCount ?? 0,
    }));
  return {
    round,
    headSha: typeof entry?.headSha === 'string' ? entry.headSha : '',
    startedAt: Number.isFinite(entry?.startedAt) ? entry.startedAt : 0,
    finishedAt: Number.isFinite(entry?.finishedAt) ? entry.finishedAt : 0,
    baseline: entry?.baseline ?? { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots,
    published,
    feedback: entry?.feedback ?? null,
  };
}
```

- [ ] **Step 4: 改 `newReviewRecord` 与 `rollNewRound`**

```js
/** A brand-new record shell for round 1; the agent run fills it in. */
function newReviewRecord(number, now) {
  const record = {
    number,
    round: 1,
    status: 'reviewing',
    startedAt: now,
    finishedAt: 0,
    headSha: '',
    error: null,
    pull: null,
    files: [],
    filesTruncated: false,
    analyses: new Map(),
    findings: [],
    report: { summary: '', order: [] },
    conclusion: { summary: '', nextSteps: [], entries: null },
    dismissed: [],
    rounds: [],
    findingsUpdatedAt: 0,
    analysesUpdatedAt: 0,
    reportUpdatedAt: 0,
    conclusionUpdatedAt: 0,
    migration: null,
    pullChat: [],
    comment: null,
    publishing: false,
    diffFiles: undefined,
    fileContents: undefined,
    run: null,
    audit: [],
    revision: 0,
  };
  record.rounds = [makeRoundEntry(1, '', now)];
  return record;
}

/** Start a new round: freeze the previous live findings as the baseline, clear the working fields. */
function rollNewRound(record, now) {
  const previous = currentRoundEntry(record);
  const baseline = {
    round: previous.round,
    headSha: previous.headSha || record.headSha || '',
    findings: cloneJson(record.findings),
    dismissed: cloneJson(record.dismissed),
  };
  record.rounds.push(makeRoundEntry(previous.round + 1, '', now));
  const next = currentRoundEntry(record);
  next.baseline = baseline;
  record.round = next.round;
  record.analyses = new Map();
  record.findings = [];
  record.report = { summary: '', order: [] };
  record.conclusion = { summary: '', nextSteps: [], entries: null };
  record.findingsUpdatedAt = 0;
  record.analysesUpdatedAt = 0;
  record.reportUpdatedAt = 0;
  record.conclusionUpdatedAt = 0;
  record.filesTruncated = false;
  record.pullChat = [];
  record.comment = null;
  record.run = null;
  // `dismissed` is PR-level memory and survives the round.
}
```

- [ ] **Step 5: 全局替换旧字段引用**

把 `index.js` 中所有 `record.roundHistory` 替换为 `record.rounds`；`latestConclusionVersionOf(record)` 替换为 `latestSnapshotOf(record)`；`record.previousRound` 替换为 `currentRoundEntry(record).baseline`；`record.conclusionAt` 替换为 `record.conclusionUpdatedAt`；`record.reportUpdatedAt` 保留；`record.explanations` 替换为 `record.analyses`；`record.published` 替换为 `allPublished(record)`；`record.publishedItems` 删除；`record.humanItemIds` 删除；`record.coverage` 删除（改为派生）。

把 `isStale(record)` 的实现改为 `staleOf(record)`；所有调用点改用 `staleOf`，旧 `isStale` 删除。

全局替换清单（逐项做，不要漏）：

- `record.explanations` → `record.analyses`（value 形状也变了：`summary/logic/walkthrough`，不再有 `explanation.issues/verdict`）；
- `entry.explanation` → `entry`（analysis 本身）；
- `record.roundHistory` → `record.rounds`；
- `record.previousRound` → `currentRoundEntry(record).baseline`；
- `record.publishedItems` / `record.humanItemIds` / `record.coverage` → 删除；
- `record.conclusionAt` → `record.conclusionUpdatedAt`；
- `record.conclusion === null` → `latestSnapshotOf(record) === null`（新形状的 `conclusion` 始终是对象）；
- `record.conclusion?.verdict` / `record.report?.verdict` → `latestSnapshotOf(record)?.verdict ?? verdictOf(record.findings)`；
- `review-runner.js` 的 `entry.explanation !== null` → `entry.status === 'done'`；
- `missingSectionsOf` 的结论缺失判断 → `latestSnapshotOf(record) === null`。

逐个编译错误修到没有引用为止。**不要**在本任务里改工具实现；本任务只保证记录形状和轮次辅助函数自洽。

- [ ] **Step 6: 改 `restoreReviewRecord` 与 `saveNow` 的持久化形状**

```js
/** Persist the Map-shaped analysis table as an array; everything else is JSON-ready. */
function persistedRecord(record) {
  return {
    ...record,
    analyses: [...record.analyses.entries()].map(([file, entry]) => ({ file, ...entry })),
  };
}

/** Rebuild one persisted record; legacy caches go through the one-time migration. */
function restoreReviewRecord(saved, key) {
  if (saved === null || typeof saved !== 'object') return null;
  if (!Array.isArray(saved.findings)) return migrateRecord(saved, key);
  const number = Number(saved.number ?? key);
  if (!Number.isFinite(number)) return null;
  const analyses = new Map();
  for (const entry of Array.isArray(saved.analyses) ? saved.analyses : []) {
    if (typeof entry?.file !== 'string') continue;
    const { file, ...rest } = entry;
    analyses.set(file, rest);
  }
  return {
    number,
    round: saved.round ?? 1,
    status: saved.status === 'reviewing' ? 'error' : (saved.status ?? 'done'),
    startedAt: saved.startedAt ?? 0,
    finishedAt: saved.finishedAt ?? 0,
    headSha: saved.status === 'error' ? '' : (saved.headSha ?? ''),
    error: saved.status === 'reviewing' ? '应用重启，上一轮审查中断。' : (saved.error ?? null),
    pull: saved.pull ?? null,
    files: Array.isArray(saved.files) ? saved.files : [],
    filesTruncated: saved.filesTruncated === true,
    analyses,
    findings: Array.isArray(saved.findings) ? saved.findings : [],
    report: saved.report ?? { summary: '', order: [] },
    conclusion: saved.conclusion ?? { summary: '', nextSteps: [], entries: null },
    dismissed: Array.isArray(saved.dismissed) ? saved.dismissed : [],
    rounds: Array.isArray(saved.rounds) && saved.rounds.length > 0
      ? saved.rounds.map((entry, index) => sanitizeRoundEntry(entry, index))
      : [makeRoundEntry(Number(saved.round) || 1, saved.headSha ?? '', saved.startedAt ?? 0)],
    revision: Number.isInteger(saved.revision) && saved.revision >= 0 ? saved.revision : 0,
    findingsUpdatedAt: saved.findingsUpdatedAt ?? 0,
    analysesUpdatedAt: saved.analysesUpdatedAt ?? 0,
    reportUpdatedAt: saved.reportUpdatedAt ?? 0,
    conclusionUpdatedAt: saved.conclusionUpdatedAt ?? 0,
    migration: saved.migration ?? null,
    pullChat: Array.isArray(saved.pullChat) ? saved.pullChat : [],
    comment: saved.comment ?? null,
    publishing: false,
    diffFiles: undefined,
    fileContents: undefined,
    run: restoreRun(saved.run),
    audit: Array.isArray(saved.audit) ? saved.audit.filter((item) => item !== null && typeof item === 'object') : [],
  };
}
```

把 `saveNow` 里写入缓存的记录改为 `persistedRecord(record)`；缓存 payload 增加 `version: 2`。`loadCache` 读到 `version !== 2` 时仍逐条走 `restoreReviewRecord`（它会自动迁移旧记录）。

- [ ] **Step 7: 运行测试**

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 旧测试会大量失败（它们还在断言旧形状）。记录失败清单，Task 2.2–2.4 逐项替换；本任务提交前至少保证 `node --check index.js` 通过。

Run: `node --check index.js`
Expected: 无输出（语法通过）。

- [ ] **Step 8: 提交**

```bash
git add index.js tests/index.test.js
git commit -m "refactor(record): move to analyses, findings and round snapshots"
```

---

### Task 2.2：序列化 resolved view

**Files:**
- Modify: `index.js:210-251`（`serializeReview`）
- Modify: `index.js:259-304`（删除 `conclusionDeltaOf`，改用 model）
- Test: `tests/index.test.js`（缓存往返）

- [ ] **Step 1: 写失败测试**

在 `tests/index.test.js` 中找到现有的缓存往返测试（搜索 `restoreReviewRecord` 或 `saveNow`），替换为：

```js
test('serializeReview sends derived verdict, fileVerdicts, coverage and conclusionView', async () => {
  const record = {
    number: 1,
    status: 'done',
    headSha: 'abc',
    startedAt: 1,
    finishedAt: 2,
    error: null,
    pull: { number: 1, title: 't', body: 'b', headSha: 'abc' },
    files: [{ path: 'src/a.js' }, { path: 'src/b.js' }],
    filesTruncated: false,
    analyses: [
      { file: 'src/a.js', status: 'done', error: null, summary: 's', logic: 'l', walkthrough: [], chat: [], updatedAt: 1 },
    ],
    findings: [
      { id: 'f-1', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
      { id: 'f-2', file: 'src/b.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
    ],
    report: { summary: 'digest', order: [{ file: 'src/a.js', reason: 'entry' }, { file: 'src/b.js', reason: '' }] },
    conclusion: { summary: 'final', nextSteps: ['next'], entries: null },
    dismissed: [],
    rounds: [{
      round: 1, headSha: 'abc', startedAt: 1, finishedAt: 2,
      baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
      snapshots: [],
      published: [],
      feedback: null,
    }],
    findingsUpdatedAt: 2,
    analysesUpdatedAt: 1,
    reportUpdatedAt: 1,
    conclusionUpdatedAt: 2,
    revision: 4,
    audit: [],
    pullChat: [],
    publishing: false,
    migration: null,
  };
  const harness = await setup({ reviews: { 1: record } });
  const view = await harness.review(1);
  assert.equal(view.verdict, 'block');
  assert.deepEqual(view.fileVerdicts, { 'src/a.js': 'block', 'src/b.js': 'suggest' });
  assert.deepEqual(view.coverage, { analyzed: 1, total: 2, unanalyzed: ['src/b.js'] });
  assert.equal(view.conclusionView.verdict, 'block');
  assert.deepEqual(view.conclusionView.blockers.map((item) => item.finding.id), ['f-1']);
  assert.deepEqual(view.conclusionView.suggestions.map((item) => item.finding.id), ['f-2']);
  assert.equal(view.stale, false);
});
```

> `setup()` 的 `review()` 从 `/pr-review-api/review` 路由读取序列化结果；不要为了测试把 `serializeReview` 导出到生产 `exports`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/index.test.js --test-name-pattern="serializeReview sends"`
Expected: FAIL（`verdict`/`fileVerdicts` 未下发）。

- [ ] **Step 3: 替换 `serializeReview`**

```js
import {
  allPublished,
  conclusionViewOf,
  coverageOf,
  currentFeedback,
  deltaOf,
  fileVerdictsOf,
  latestSnapshotOf,
  staleOf,
  verdictOf,
} from './review-model.js';

/** Serialize one review record for the browser half: canonical data plus derived views. */
function serializeReview(record) {
  if (record === undefined) return null;
  const round = record.rounds?.[record.rounds.length - 1] ?? null;
  const snapshot = latestSnapshotOf(record);
  return {
    number: record.number,
    status: record.status,
    headSha: record.headSha,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    error: record.error,
    run: sanitizeRun(record.run),
    pull: record.pull,
    files: record.files,
    filesTruncated: record.filesTruncated === true,
    analyses: [...record.analyses.entries()].map(([file, entry]) => ({ file, ...entry })),
    findings: record.findings,
    dismissed: record.dismissed ?? [],
    report: record.report,
    conclusion: record.conclusion,
    verdict: verdictOf(record.findings),
    fileVerdicts: fileVerdictsOf(record.findings, record.files),
    coverage: coverageOf(record.analyses, record.files),
    conclusionView: conclusionViewOf(record.conclusion, record.findings, record.report?.order ?? []),
    delta: deltaOf({
      baselineRound: round?.baseline?.round ?? 0,
      baselineFindings: round?.baseline?.findings ?? [],
      resolutions: snapshot?.resolutions ?? [],
      currentFindings: record.findings,
    }),
    stale: staleOf(record),
    rounds: record.rounds,
    published: allPublished(record),
    feedback: currentFeedback(record),
    migration: record.migration ?? null,
    pullChat: record.pullChat ?? [],
    publishing: record.publishing === true,
    revision: record.revision ?? 0,
    audit: Array.isArray(record.audit) ? record.audit : [],
  };
}
```

删除旧的 `conclusionDeltaOf` 函数（`deltaOf` 已在 model 中实现）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/index.test.js --test-name-pattern="serializeReview sends"`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add index.js tests/index.test.js
git commit -m "feat(api): serialize derived verdict, coverage and conclusion view"
```

---

### Task 2.3：读取工具

**Files:**
- Modify: `index.js:2497-2710`（`review_get`、`review_list_files`、`review_get_analysis`、`review_get_round`、`review_get_comments`）
- Add: `review_get_findings`
- Test: `tests/index.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('review_get reports derived verdict, coverage and stale', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }, { path: 'src/b.js' }] });
  await harness.callTool('review_update_analysis', {
    number: 1,
    path: 'src/a.js',
    revision: harness.revision(),
    findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
  });
  const text = await harness.callTool('review_get', { number: 1 });
  assert.match(text, /block/);
  assert.match(text, /1\/2/);
  assert.match(text, /src\/b\.js/);
});

test('review_get_findings returns stable ids and filters by severity', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  await harness.callTool('review_update_analysis', {
    number: 1,
    path: 'src/a.js',
    revision: harness.revision(),
    findings: [
      { file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
      { file: 'src/a.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
    ],
  });
  const text = await harness.callTool('review_get_findings', { number: 1, severity: 'block' });
  assert.match(text, /f-[0-9a-f]{8}/);
  assert.match(text, /会崩/);
  assert.doesNotMatch(text, /补测试/);
});

test('review_get_analysis returns narrative and file findings', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  await harness.callTool('review_update_analysis', {
    number: 1,
    path: 'src/a.js',
    revision: harness.revision(),
    summary: 'file summary',
    logic: 'logic',
    findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
  });
  const text = await harness.callTool('review_get_analysis', { number: 1, path: 'src/a.js' });
  assert.match(text, /file summary/);
  assert.match(text, /logic/);
  assert.match(text, /会崩/);
  assert.match(text, /f-[0-9a-f]{8}/);
});

test('review_get_round returns snapshot, resolutions and feedback', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  await harness.callTool('review_update_analysis', {
    number: 1,
    path: 'src/a.js',
    revision: harness.revision(),
    findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
  });
  await harness.callTool('review_update_conclusion', { number: 1, revision: harness.revision(), summary: 's' });
  const text = await harness.callTool('review_get_round', { number: 1, round: 1 });
  assert.match(text, /第 1 轮/);
  assert.match(text, /v1/);
  assert.match(text, /resolutions/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/index.test.js --test-name-pattern="review_get reports|review_get_findings|review_get_analysis|review_get_round"`
Expected: FAIL。

- [ ] **Step 3: 实现 `review_get_findings` 与各读工具**

在 `readOnlyToolDefinitions` 的数组里追加：

```js
{
  name: 'review_get_findings',
  description: '读取当前轮的 finding 清单（带稳定 id），可按 file / severity 过滤；结论 entries 与 resolutions 都引用这里的 id。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      file: { type: 'string', description: '只看这个变更文件；整体性问题用空串。' },
      severity: { type: 'string', enum: ['block', 'suggest'] },
      number: numberProperty,
    },
  },
  output: textOutput,
  async execute(args, exec) {
    const record = requireToolReview(exec.agent, args.number);
    const list = record.findings.filter((item) => (
      (args.file === undefined || item.file === args.file)
      && (args.severity === undefined || item.severity === args.severity)
    ));
    return toolText([
      `findings ${list.length} 条（revision ${record.revision}）：`,
      ...list.map((item) => `- ${item.id} [${item.severity}] ${item.file === '' ? '' : `${item.file}${item.line > 0 ? `:${item.line}` : ''} — `}${item.problem}`),
    ]);
  },
},
```

把 `review_get` 的输出改为：

```js
const snapshot = latestSnapshotOf(record);
const coverage = coverageOf(record.analyses, record.files);
return toolText([
  `PR #${record.number} · ${record.pull?.title ?? ''}`,
  `状态：${record.status === 'incomplete' ? '审查未完成' : (record.status ?? '?')}${record.error ? `（${record.error}）` : ''} · 第 ${record.round ?? 1} 轮 · head ${String(record.headSha ?? record.pull?.headSha ?? '').slice(0, 8)}`,
  `结论：${snapshot === null ? '尚未生成' : `${snapshot.verdict}（v${snapshot.version}，${snapshot.source}）`}`,
  `当前 verdict：${verdictOf(record.findings)}（由 findings 派生）`,
  `覆盖率：已分析 ${coverage.analyzed}/${coverage.total} 个文件${coverage.unanalyzed.length > 0 ? `（未分析：${coverage.unanalyzed.join('、')}）` : ''}`,
  `过期：${staleOf(record) ? '结论之后有新的改动，发布前需要重新冻结' : '无'}`,
  `findings：${record.findings.length} 条（review_get_findings 可按 file/severity 过滤）`,
  `revision：${record.revision ?? 0}（写入工具必须带回这个值）`,
]);
```

把 `review_list_files` 的每行改为带派生 verdict 与 finding 数：

```js
const verdicts = fileVerdictsOf(record.findings, files);
for (const file of sorted) {
  const entry = record.analyses.get(file.path);
  const count = record.findings.filter((item) => item.file === file.path).length;
  const progress = entry === undefined
    ? '未分析'
    : entry.status === 'done'
      ? `已分析（${count} 条 finding）`
      : entry.status === 'error'
        ? '分析失败'
        : '分析中';
  lines.push(`- ${file.path}（${verdicts[file.path] ?? ''} · ${file.status ?? ''} +${file.additions ?? 0}/-${file.deletions ?? 0}；${progress}）`);
}
```

把 `review_get_analysis` 改为：

```js
async execute(args, exec) {
  const record = requireToolReview(exec.agent, args.number);
  if (typeof args.path !== 'string' || args.path === '') throw toolError(TOOL_ERROR.invalidArgs, 'path 不能为空');
  const analysis = record.analyses.get(args.path);
  const findings = record.findings.filter((item) => item.file === args.path);
  return toolText([
    `${args.path}：${analysis?.status ?? '未分析'}`,
    `摘要：${analysis?.summary ?? ''}`,
    `逻辑：${analysis?.logic ?? ''}`,
    `walkthrough：${analysis?.walkthrough?.length ?? 0} 段`,
    `findings：${findings.length} 条`,
    ...findings.map((item) => `- ${item.id} [${item.severity}] ${item.line > 0 ? `行 ${item.line}：` : ''}${item.problem}${item.fix === '' ? '' : ` —— 修法：${item.fix}`}`),
  ]);
}
```

把 `reportText` 改为接收 record，输出 summary、order 和整体性 findings（不再输出 verdict / risks / focus）：

```js
function reportText(record) {
  const report = record.report ?? {};
  const whole = record.findings.filter((item) => item.file === '');
  return [
    `改动概述：${report.summary ?? ''}`,
    '阅读顺序：',
    ...(report.order ?? []).map((item) => `- ${item.file}${item.reason ? ` — ${item.reason}` : ''}`),
    `整体性 findings：${whole.length} 条`,
    ...whole.map((item) => `- ${item.id} [${item.severity}] ${item.problem}`),
  ].join('\n');
}
```

`review_get_report` 的调用改为 `reportText(requireToolReview(exec.agent, args.number))`。

把 `review_get_round` 改为：

```js
async execute(args, exec) {
  const record = requireToolReview(exec.agent, args.number);
  const round = record.rounds.find((entry) => entry.round === (args.round ?? record.round)) ?? currentRoundEntry(record);
  const snapshot = round.snapshots[round.snapshots.length - 1] ?? null;
  return toolText([
    `第 ${round.round} 轮 · head ${round.headSha}`,
    `baseline：第 ${round.baseline?.round ?? 0} 轮，${round.baseline?.findings?.length ?? 0} 条 finding`,
    `结论：${snapshot === null ? '无' : `${snapshot.verdict}（v${snapshot.version}，${snapshot.source}）`}`,
    `resolutions：${snapshot?.resolutions?.length ?? 0} 条`,
    ...(snapshot?.resolutions ?? []).map((item) => `- ${item.previousFindingId} ${item.status}${item.currentFindingId ? ` -> ${item.currentFindingId}` : ''}${item.evidence ? `（${item.evidence}）` : ''}`),
    `反馈：${round.feedback?.comments?.length ?? 0} 条`,
    ...(round.feedback?.comments ?? []).slice(-5).map((item) => `- ${item.author}：${item.body.slice(0, 300)}`),
  ]);
}
```

把 `review_get_comments` 改为：优先返回 `currentRoundEntry(record).feedback.comments`；没有缓存时调用 `ensureClient()` 的 `listIssueComments(record.number)` 拉取最近 20 条非本插件评论，写入 `currentRoundEntry(record).feedback` 后返回；仍没有时返回“暂无作者回复”。`review_list_prs` / `reviewSummary` 的 verdict 改为 `latestSnapshotOf(record)?.verdict ?? verdictOf(record.findings)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/index.test.js --test-name-pattern="review_get reports|review_get_findings|review_get_analysis|review_get_round"`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add index.js tests/index.test.js
git commit -m "feat(tools): expose finding ids and derived verdicts to the reviewer"
```

---

## 阶段 3：写入工具

### Task 3.1：analysis / report / finding CRUD

**Files:**
- Modify: `index.js:2761-2931`（`review_update_analysis`、`review_update_report`）
- Add: `review_add_finding`、`review_update_finding`、`review_remove_finding`
- Test: `tests/index.test.js`（工具测试）

- [ ] **Step 1: 写失败测试**

在 `tests/index.test.js` 中追加（按开头“测试 harness 约定”用 `setup()` 与 `runTool`）：

```js
test('review_update_analysis writes narrative and findings atomically', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  const result = await harness.callTool('review_update_analysis', {
    number: 1,
    path: 'src/a.js',
    revision: harness.revision(),
    summary: 'file summary',
    logic: 'logic',
    findings: [
      { file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
      { file: 'src/a.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
    ],
  });
  assert.match(result, /已更新分析：src\/a\.js/);
  const view = await harness.review(1);
  const analysis = view.analyses.find((entry) => entry.file === 'src/a.js');
  assert.equal(analysis.summary, 'file summary');
  assert.equal(analysis.explanation, undefined);
  assert.equal(view.findings.length, 2);
  assert.equal(view.findings[0].severity, 'block');
  assert.match(record.findings[0].id, /^f-[0-9a-f]{8}$/);
});

test('review_update_analysis rejects unknown severity and leaves the record unchanged', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  const before = JSON.stringify(harness.record().findings);
  await assert.rejects(
    () => harness.callTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: harness.revision(),
      findings: [{ file: 'src/a.js', line: 3, severity: 'blocker', problem: 'x', fix: '' }],
    }),
    /severity/,
  );
  assert.equal(JSON.stringify(harness.record().findings), before);
});

test('review_update_report writes summary, order and whole-PR findings', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  await harness.callTool('review_update_report', {
    number: 1,
    revision: harness.revision(),
    summary: 'digest',
    order: [{ file: 'src/a.js', reason: 'entry' }],
    findings: [{ file: '', line: 0, severity: 'block', problem: '缺迁移', fix: '加迁移' }],
  });
  const record = harness.record();
  assert.equal(record.report.summary, 'digest');
  assert.equal(record.findings.length, 1);
  assert.equal(record.findings[0].file, '');
});

test('review_add_finding, review_update_finding and review_remove_finding(dismiss) work by id', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  const added = await harness.callTool('review_add_finding', {
    number: 1,
    revision: harness.revision(),
    file: 'src/a.js',
    line: 3,
    severity: 'suggest',
    problem: '补测试',
    fix: '',
  });
  assert.match(added, /f-[0-9a-f]{8}/);
  const id = harness.record().findings[0].id;
  await harness.callTool('review_update_finding', {
    number: 1,
    revision: harness.revision(),
    id,
    severity: 'block',
    problem: '会崩',
    fix: '判空',
  });
  assert.equal(harness.record().findings[0].severity, 'block');
  await harness.callTool('review_remove_finding', {
    number: 1,
    revision: harness.revision(),
    id,
    dismiss: true,
  });
  assert.equal(harness.record().findings.length, 0);
  assert.equal(harness.record().dismissed[0].id, id);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/index.test.js --test-name-pattern="review_update_analysis|review_update_report|review_add_finding"`
Expected: FAIL（新工具不存在或行为未变）。

- [ ] **Step 3: 实现 `review_update_analysis`**

先在 `index.js` 顶部补 import，并加 `normalizeWalkthrough`：

```js
import {
  allPublished,
  conclusionViewOf,
  coverageOf,
  currentFeedback,
  deltaOf,
  fileVerdictsOf,
  findingId,
  freezeSnapshot,
  latestSnapshotOf,
  matchFindings,
  normalizeProblem,
  resolveEntries,
  staleOf,
  validateEntries,
  validateFinding,
  validateResolutions,
  verdictOf,
} from './review-model.js';
import { migrateRecord } from './review-migrate.js';

/** Keep one walkthrough step inside the shape the panel expects. */
function normalizeWalkthrough(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((step) => step !== null && typeof step === 'object')
    .map((step) => ({
      title: typeof step.title === 'string' ? step.title : '',
      detail: typeof step.detail === 'string' ? step.detail : '',
      hunk: Number.isInteger(step.hunk) && step.hunk > 0 ? step.hunk : 0,
      context: (() => {
        const context = step.context;
        const startLine = typeof context?.startLine === 'number' ? Math.floor(context.startLine) : 0;
        const endLine = typeof context?.endLine === 'number' ? Math.floor(context.endLine) : 0;
        const label = typeof context?.label === 'string' ? context.label.trim() : '';
        return startLine >= 1 && endLine >= startLine && endLine - startLine <= 400 && label !== ''
          ? { label, startLine, endLine }
          : null;
      })(),
    }));
}
```

把 `review_update_analysis` 的 schema 改为（删除 `verdict` 与 `issues`，新增 `findings`）：

```js
parameters: {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: '变更文件路径（相对仓库根）。' },
    revision: { type: 'integer', description: 'review_get 返回的 revision。' },
    summary: { type: 'string', description: '该文件的一句话结论。' },
    logic: { type: 'string', description: '代码逻辑说明（整体，不复述 diff）。' },
    walkthrough: {
      type: 'array',
      description: '逐段分析（传入即整体替换，不传保留原值）：每个 diff hunk 一条，按 @@ 出现顺序。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          detail: { type: 'string' },
          hunk: { type: 'integer' },
          context: {
            type: ['object', 'null'],
            additionalProperties: false,
            properties: { label: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } },
            required: ['label', 'startLine', 'endLine'],
          },
        },
        required: ['title', 'detail'],
      },
    },
    findings: {
      type: 'array',
      description: '该文件的 finding（传入即整体替换）；每条 { file, line, severity, problem, fix }。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string', description: '变更文件路径。' },
          line: { type: 'integer', description: 'PR head 行号；不定位到行写 0。' },
          severity: { type: 'string', enum: ['block', 'suggest'] },
          problem: { type: 'string', description: '什么输入/状态下会坏、影响是什么；≤500 字。' },
          fix: { type: 'string', description: '怎么改；≤1000 字。' },
        },
        required: ['file', 'severity', 'problem'],
      },
    },
    number: numberProperty,
  },
  required: ['path', 'revision'],
},
```

把 `review_update_report` 的 schema 改为（删除 `verdict` / `risks` / `focus`，新增 `findings`）：

```js
parameters: {
  type: 'object',
  additionalProperties: false,
  properties: {
    revision: { type: 'integer', description: 'review_get 返回的 revision。' },
    summary: { type: 'string', description: '改动概述。' },
    order: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: '阅读顺序（传入即整体替换）；每条 { file, reason? }。',
    },
    findings: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: '整体性 finding（传入即整体替换，file 强制空串）；每条 { severity, problem, fix }。',
    },
    number: numberProperty,
  },
  required: ['revision'],
},
```

把 `index.js` 中 `review_update_analysis` 的 `execute` 替换为：

```js
async execute(args, exec) {
  const record = requireToolReview(exec.agent, args.number);
  assertActiveRunnerWrite(record, exec.agent);
  if (typeof args.path !== 'string' || args.path === '') throw toolError(TOOL_ERROR.invalidArgs, 'path 不能为空');
  const file = (record.files ?? []).find((item) => item.path === args.path);
  if (file === undefined) throw toolError(TOOL_ERROR.notFound, `path 不在变更文件里：${args.path}`);
  assertToolRevision(record, args.revision);
  const changedFiles = new Set((record.files ?? []).map((item) => item.path));
  const before = record.analyses.get(args.path) ?? {
    status: 'done',
    error: null,
    summary: '',
    logic: '',
    walkthrough: [],
    chat: [],
    updatedAt: 0,
  };
  let nextFindings;
  try {
    nextFindings = args.findings === undefined
      ? record.findings.filter((item) => item.file === args.path)
      : matchFindings(
          record.findings.filter((item) => item.file === args.path),
          args.findings.map((raw) => ({ ...raw, file: args.path })),
          changedFiles,
          args.path,
        );
  } catch (error) {
    throw toolError(TOOL_ERROR.invalidArgs, error.message);
  }
  if (JSON.stringify(nextFindings).length > 12_000) {
    throw toolError(TOOL_ERROR.limitExceeded, '该文件 findings 超过 12000 字符，请精简后重试。');
  }
  const next = {
    status: 'done',
    error: null,
    summary: args.summary ?? before.summary,
    logic: args.logic ?? before.logic,
    walkthrough: normalizeWalkthrough(args.walkthrough === undefined ? before.walkthrough : args.walkthrough),
    chat: before.chat,
    updatedAt: Date.now(),
  };
  record.analyses.set(args.path, next);
  record.findings = [...record.findings.filter((item) => item.file !== args.path), ...nextFindings];
  record.analysesUpdatedAt = Date.now();
  record.findingsUpdatedAt = Date.now();
  recordToolAudit(record, exec, 'review_update_analysis', `${args.path}: ${writeSummary(before, next)}`);
  scheduleSave();
  return toolText([
    `已更新分析：${args.path}（revision ${record.revision}）`,
    `摘要：${next.summary}`,
    `findings ${nextFindings.length} 条`,
    ...nextFindings.map((item) => `- ${item.id} [${item.severity}] ${item.problem}`),
    '需要继续修改请重新 review_get 取 revision。',
  ]);
}
```

> 注意：`review_update_analysis` 的 schema 里 `findings` 的 `items` 需要 `severity`、`problem`、`fix`、`file`、`line` 字段，删除旧的 `issues` 参数与 `verdict` 参数。

- [ ] **Step 4: 实现 `review_update_report`**

```js
async execute(args, exec) {
  const record = requireToolReview(exec.agent, args.number);
  assertActiveRunnerWrite(record, exec.agent);
  assertToolRevision(record, args.revision);
  const changedFiles = new Set((record.files ?? []).map((item) => item.path));
  const before = record.report;
  const next = { ...before };
  if (args.summary !== undefined) next.summary = String(args.summary);
  if (args.order !== undefined) {
    next.order = args.order.map((item) => {
      if (item === null || typeof item !== 'object') throw toolError(TOOL_ERROR.invalidArgs, 'order 的每一行必须是对象');
      const file = typeof item.file === 'string' ? item.file : '';
      if (file === '') throw toolError(TOOL_ERROR.invalidArgs, 'order 每行需要 file');
      return { file, reason: typeof item.reason === 'string' ? item.reason : '' };
    });
  }
  let nextFindings;
  if (args.findings === undefined) {
    nextFindings = record.findings.filter((item) => item.file === '');
  } else {
    try {
      nextFindings = matchFindings(
        record.findings.filter((item) => item.file === ''),
        args.findings.map((raw) => ({ ...raw, file: '' })),
        changedFiles,
        '',
      );
    } catch (error) {
      throw toolError(TOOL_ERROR.invalidArgs, error.message);
    }
  }
  if (JSON.stringify(next).length > 12_000) {
    throw toolError(TOOL_ERROR.limitExceeded, '报告超过 12000 字符，请精简后重试。');
  }
  record.report = next;
  record.findings = [...record.findings.filter((item) => item.file !== ''), ...nextFindings];
  record.reportUpdatedAt = Date.now();
  record.findingsUpdatedAt = Date.now();
  recordToolAudit(record, exec, 'review_update_report', `报告: ${writeSummary(before, next)}`);
  scheduleSave();
  return toolText([
    '已更新总体报告',
    `摘要：${String(next.summary ?? '').slice(0, 160)}`,
    `阅读顺序 ${next.order.length} 个文件 · 整体性 findings ${nextFindings.length} 条`,
    ...nextFindings.map((item) => `- ${item.id} [${item.severity}] ${item.problem}`),
  ]);
}
```

- [ ] **Step 5: 实现 finding CRUD 工具**

在 `writeToolDefinitions` 的数组里追加：

```js
{
  name: 'review_add_finding',
  description: '新增一条审查发现（finding）。severity 只有 block / suggest；problem 写触发条件与影响，fix 写修法。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      revision: { type: 'integer', description: 'review_get 返回的 revision。' },
      file: { type: 'string', description: '变更文件路径；整体性问题写空串。' },
      line: { type: 'integer', description: 'PR head 行号；不定位到行写 0。' },
      severity: { type: 'string', enum: ['block', 'suggest'], description: 'block=必须修复才能合并；suggest=可以不修。' },
      problem: { type: 'string', description: '什么输入/状态下会坏、影响是什么；≤500 字。' },
      fix: { type: 'string', description: '怎么改；≤1000 字。' },
      number: numberProperty,
    },
    required: ['revision', 'severity', 'problem'],
  },
  output: textOutput,
  async execute(args, exec) {
    const record = requireToolReview(exec.agent, args.number);
    assertActiveRunnerWrite(record, exec.agent);
    assertToolRevision(record, args.revision);
    const changedFiles = new Set((record.files ?? []).map((item) => item.path));
    let finding;
    try {
      finding = validateFinding(
        { file: args.file ?? '', line: args.line ?? 0, severity: args.severity, problem: args.problem, fix: args.fix ?? '' },
        changedFiles,
      );
    } catch (error) {
      throw toolError(TOOL_ERROR.invalidArgs, error.message);
    }
    finding = { ...finding, id: findingId(finding.file, finding.problem) };
    if (record.findings.some((item) => item.file === finding.file && normalizeProblem(item.problem) === normalizeProblem(finding.problem))) {
      throw toolError(TOOL_ERROR.invalidArgs, '同一条 finding 已存在');
    }
    record.findings = [...record.findings, finding];
    record.findingsUpdatedAt = Date.now();
    recordToolAudit(record, exec, 'review_add_finding', `${finding.id}: ${finding.problem}`);
    scheduleSave();
    return toolText([`已新增 finding：${finding.id} [${finding.severity}] ${finding.problem}`]);
  },
},
{
  name: 'review_update_finding',
  description: '编辑一条 finding（severity / problem / fix / line）。file 不可改；要移动请删除后新增。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      revision: { type: 'integer', description: 'review_get 返回的 revision。' },
      id: { type: 'string', description: 'finding id（review_get_findings 返回）。' },
      severity: { type: 'string', enum: ['block', 'suggest'] },
      problem: { type: 'string' },
      fix: { type: 'string' },
      line: { type: 'integer' },
      number: numberProperty,
    },
    required: ['revision', 'id'],
  },
  output: textOutput,
  async execute(args, exec) {
    const record = requireToolReview(exec.agent, args.number);
    assertActiveRunnerWrite(record, exec.agent);
    assertToolRevision(record, args.revision);
    const index = record.findings.findIndex((item) => item.id === args.id);
    if (index === -1) throw toolError(TOOL_ERROR.notFound, `finding 不存在：${args.id}`);
    const changedFiles = new Set((record.files ?? []).map((item) => item.path));
    const current = record.findings[index];
    let next;
    try {
      next = validateFinding({
        file: current.file,
        line: args.line ?? current.line,
        severity: args.severity ?? current.severity,
        problem: args.problem ?? current.problem,
        fix: args.fix ?? current.fix,
      }, changedFiles);
    } catch (error) {
      throw toolError(TOOL_ERROR.invalidArgs, error.message);
    }
    next = { ...next, id: current.id };
    record.findings = record.findings.map((item, i) => (i === index ? next : item));
    record.findingsUpdatedAt = Date.now();
    recordToolAudit(record, exec, 'review_update_finding', `${current.id}: ${next.problem}`);
    scheduleSave();
    return toolText([`已更新 finding：${next.id} [${next.severity}] ${next.problem}`]);
  },
},
{
  name: 'review_remove_finding',
  description: '删除一条 finding。dismiss=true 表示“这条不成立”，写墓碑并让下一轮不再重报；否则只是删除（例如重复条目）。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      revision: { type: 'integer', description: 'review_get 返回的 revision。' },
      id: { type: 'string', description: 'finding id。' },
      dismiss: { type: 'boolean', description: 'true=写墓碑；false/省略=直接删除。' },
      number: numberProperty,
    },
    required: ['revision', 'id'],
  },
  output: textOutput,
  async execute(args, exec) {
    const record = requireToolReview(exec.agent, args.number);
    assertActiveRunnerWrite(record, exec.agent);
    assertToolRevision(record, args.revision);
    const index = record.findings.findIndex((item) => item.id === args.id);
    if (index === -1) throw toolError(TOOL_ERROR.notFound, `finding 不存在：${args.id}`);
    const [removed] = record.findings.splice(index, 1);
    if (args.dismiss === true) {
      record.dismissed = [...(record.dismissed ?? []), {
        id: removed.id,
        file: removed.file,
        line: removed.line,
        severity: removed.severity,
        problem: removed.problem,
        dismissedAt: Date.now(),
        reason: '',
      }];
    }
    record.findingsUpdatedAt = Date.now();
    recordToolAudit(record, exec, 'review_remove_finding', `${removed.id}: ${args.dismiss === true ? 'dismiss' : 'remove'}`);
    scheduleSave();
    return toolText([`已删除 finding：${removed.id}${args.dismiss === true ? '（已写墓碑）' : ''}`]);
  },
},
```

在 `index.js` 顶部 import 里补 `findingId`、`matchFindings`、`normalizeProblem`、`validateFinding`。

- [ ] **Step 6: 运行测试确认通过**

Run: `node --test tests/index.test.js --test-name-pattern="review_update_analysis|review_update_report|review_add_finding"`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add index.js tests/index.test.js
git commit -m "feat(tools): write findings through analysis, report and finding CRUD"
```

---

### Task 3.2：conclusion、快照与重新冻结

**Files:**
- Modify: `index.js:2934-3014`（`review_update_conclusion`）
- Add: `/pr-review-api/refreeze` 路由
- Test: `tests/index.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('review_update_conclusion freezes a snapshot and blocks invalid entries', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  await harness.callTool('review_update_analysis', {
    number: 1,
    path: 'src/a.js',
    revision: harness.revision(),
    findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
  });
  const findingIdValue = harness.record().findings[0].id;
  await harness.callTool('review_update_conclusion', {
    number: 1,
    revision: harness.revision(),
    summary: 'final',
    nextSteps: ['next'],
    entries: [{ findingId: findingIdValue }],
  });
  const snapshot = harness.record().rounds[0].snapshots[0];
  assert.equal(snapshot.verdict, 'block');
  assert.equal(snapshot.conclusion.summary, 'final');
  assert.equal(snapshot.findings[0].id, findingIdValue);

  await assert.rejects(
    () => harness.callTool('review_update_conclusion', {
      number: 1,
      revision: harness.revision(),
      entries: [{ findingId: 'f-missing' }],
    }),
    /findingId/,
  );
});

test('refreeze creates a human snapshot from live data and clears stale', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  await harness.callTool('review_update_analysis', {
    number: 1,
    path: 'src/a.js',
    revision: harness.revision(),
    findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
  });
  await harness.callTool('review_update_conclusion', { number: 1, revision: harness.revision(), summary: 's' });
  await harness.callTool('review_update_finding', {
    number: 1,
    revision: harness.revision(),
    id: harness.record().findings[0].id,
    severity: 'suggest',
  });
  assert.equal(harness.stale(), true);
  await harness.post('/pr-review-api/refreeze', { number: 1 });
  assert.equal(harness.stale(), false);
  assert.equal(harness.record().rounds[0].snapshots.at(-1).source, 'human');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/index.test.js --test-name-pattern="review_update_conclusion freezes|refreeze creates"`
Expected: FAIL。

- [ ] **Step 3: 实现 `review_update_conclusion`**

把 schema 改为（删除 `blockers` / `suggestions` / `previousVerdicts`，新增 `entries` / `resolutions`）：

```js
parameters: {
  type: 'object',
  additionalProperties: false,
  properties: {
    revision: { type: 'integer', description: 'review_get 返回的 revision。' },
    summary: { type: 'string', description: '最终判断（能不能合并、为什么）；不复述 findings。' },
    nextSteps: { type: 'array', items: { type: 'string' }, description: '下一步清单（传入即整体替换）。' },
    entries: {
      type: ['array', 'null'],
      items: { type: 'object', additionalProperties: true },
      description: '发布条目（传入即整体替换）：每条 { findingId, text?, hidden? }；省略保留原值，null 表示默认全量，[] 表示没有条目。',
    },
    resolutions: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: '上一轮 finding 的逐项判定（传入即整体替换）：[{ previousFindingId, status, currentFindingId?, evidence }]。',
    },
    number: numberProperty,
  },
  required: ['revision'],
},
```

`execute` 改为：
  const record = requireToolReview(exec.agent, args.number);
  assertActiveRunnerWrite(record, exec.agent);
  assertToolRevision(record, args.revision);
  const before = record.conclusion ?? { summary: '', nextSteps: [], entries: null };
  const next = {
    summary: args.summary ?? before.summary,
    nextSteps: args.nextSteps === undefined
      ? before.nextSteps
      : args.nextSteps.map((item) => {
          if (typeof item !== 'string' || item.trim() === '') throw toolError(TOOL_ERROR.invalidArgs, 'nextSteps 每条必须是非空字符串');
          return item.trim();
        }),
    entries: args.entries === undefined ? before.entries : args.entries,
  };
  let entries;
  let resolutions;
  try {
    entries = next.entries === null ? null : validateEntries(next.entries, record.findings);
    const baseline = currentRoundEntry(record).baseline?.findings ?? [];
    resolutions = args.resolutions === undefined
      ? (latestSnapshotOf(record)?.resolutions ?? [])
      : validateResolutions(args.resolutions, baseline, record.findings);
  } catch (error) {
    throw toolError(TOOL_ERROR.invalidArgs, error.message);
  }
  const conclusion = { ...next, entries };
  const round = currentRoundEntry(record);
  const now = Date.now();
  const snapshot = freezeSnapshot({
    findings: record.findings,
    report: record.report,
    conclusion,
    coverage: coverageOf(record.analyses, record.files),
    resolutions,
    source: isReviewRunnerAgent(record, exec.agent) ? 'model' : 'human',
    previousVersion: round.snapshots[round.snapshots.length - 1] ?? null,
    now,
  });
  round.snapshots.push(snapshot);
  record.conclusion = conclusion;
  record.conclusionUpdatedAt = now;
  recordToolAudit(record, exec, 'review_update_conclusion', `结论: ${snapshot.verdict} · ${conclusion.summary.slice(0, 160)}`);
  scheduleSave();
  return toolText([
    `已写入结论（revision ${record.revision}）：${snapshot.verdict} · ${conclusion.summary.slice(0, 160)}`,
    `阻塞项 ${conclusionViewOf(conclusion, record.findings, record.report?.order ?? []).blockers.length} 条 · 修改建议 ${conclusionViewOf(conclusion, record.findings, record.report?.order ?? []).suggestions.length} 条`,
    '这就是下一份发布评论的正文；在审查面板点「发布」并按需勾选后即可发出。',
  ]);
}
```

- [ ] **Step 4: 实现 `refreeze` 路由**

在 `index.js` 的 HTTP 路由区（`route(`${PREFIX}/comment/preview`, ...)` 附近）追加：

```js
route(`${PREFIX}/refreeze`, {
  POST: async (req, res) => {
    await ensureRepoFor(req);
    const text = await readBoundedBody(req);
    const body = text === null ? null : parseBody(text);
    const number = Number(body?.number);
    if (!Number.isInteger(number) || number <= 0) {
      sendError(res, 400, 'bad-request', 'number must be a positive integer');
      return;
    }
    const record = state.reviews.get(number);
    if (record === undefined) {
      sendError(res, 404, 'not-found', 'review not found');
      return;
    }
    const round = currentRoundEntry(record);
    const previous = round.snapshots[round.snapshots.length - 1] ?? null;
    const now = Date.now();
    const snapshot = freezeSnapshot({
      findings: record.findings,
      report: record.report,
      conclusion: record.conclusion,
      coverage: coverageOf(record.analyses, record.files),
      resolutions: previous?.resolutions ?? [],
      source: 'human',
      previousVersion: previous,
      now,
    });
    round.snapshots.push(snapshot);
    record.conclusionUpdatedAt = now;
    scheduleSave();
    sendJson(res, 200, { ok: true, review: serializeReview(record) });
  },
});
```

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/index.test.js --test-name-pattern="review_update_conclusion freezes|refreeze creates"`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add index.js tests/index.test.js
git commit -m "feat(conclusion): freeze snapshots from finding references"
```

---

### Task 3.3：发布、评论渲染与 stale 阻断

**Files:**
- Modify: `index.js:1863-1980`（`commentMarkdown`、`review_publish`）
- Modify: `llm.js:800-1003`（`buildCommentAppendix`、`buildCommentMarkdown`）
- Test: `tests/llm.test.js`、`tests/index.test.js`

- [ ] **Step 1: 写失败测试**

`tests/llm.test.js` 追加：

```js
test('buildCommentMarkdown renders a snapshot without a duplicate findings appendix', () => {
  const markdown = buildCommentMarkdown({
    verdict: 'block',
    summary: 'final',
    nextSteps: ['next'],
    blockers: [
      { finding: { id: 'f-1', file: 'src/a.js', line: 3, problem: '会崩' }, text: '会崩', hidden: false },
    ],
    suggestions: [
      { finding: { id: 'f-2', file: 'src/b.js', line: 9, problem: '补测试' }, text: '补测试', hidden: true },
    ],
    coverage: { analyzed: 2, total: 2, unanalyzed: [] },
  }, { number: 1, title: 't' }, 1);
  assert.match(markdown, /阻塞/);
  assert.match(markdown, /会崩/);
  assert.doesNotMatch(markdown, /补测试/);
  assert.doesNotMatch(markdown, /审查附录/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/llm.test.js --test-name-pattern="duplicate findings appendix"`
Expected: FAIL。

- [ ] **Step 3: 改评论渲染**

把 `buildCommentMarkdown` 的签名改为接收一个已解析的 `view`（`{verdict, summary, nextSteps, blockers, suggestions, coverage}`），删除附录拼装：

```js
export function buildCommentMarkdown(view, pull, round, options = {}) {
  const language = normalizeLanguage(options.language);
  const zh = language === 'zh';
  const labels = COMMENT_VERDICT_LABELS[language];
  const verdict = labels[view.verdict] ?? labels.suggest;
  const title = typeof pull?.title === 'string' ? pull.title.trim() : '';
  const number = typeof pull?.number === 'number' ? pull.number : 0;
  const roundNumber = typeof round === 'number' && round > 0 ? round : 1;
  const roundLabel = roundNumber > 1
    ? (zh ? `（第 ${roundNumber} 轮复审）` : ` (round ${roundNumber} re-review)`)
    : '';
  const lines = [];
  lines.push(zh
    ? `## PR 审查结论${roundLabel}：${verdict}`
    : `## PR review conclusion${roundLabel}: ${verdict}`);
  lines.push('');
  if (number > 0) {
    lines.push(`> #${number}${title === '' ? '' : ` ${title}`}`);
    lines.push('');
  }
  const headSha = typeof options.headSha === 'string' ? options.headSha.trim() : '';
  const version = Number.isFinite(options.version) ? Number(options.version) : 0;
  if (headSha !== '' || version > 0) {
    const metaParts = [];
    if (headSha !== '') metaParts.push(`\`commit ${headSha.slice(0, 8)}\``);
    metaParts.push(zh ? `第 ${roundNumber} 轮` : `round ${roundNumber}`);
    if (version > 0) metaParts.push(zh ? `结论 v${version}` : `conclusion v${version}`);
    lines.push(metaParts.join(' · '));
    lines.push('');
  }
  if (view.summary !== '') {
    lines.push(view.summary);
    lines.push('');
  }
  const coverage = view.coverage ?? null;
  if (coverage !== null && typeof coverage === 'object') {
    const analyzed = Number.isFinite(coverage.analyzed) ? coverage.analyzed : 0;
    const total = Number.isFinite(coverage.total) ? coverage.total : 0;
    const unanalyzed = Array.isArray(coverage.unanalyzed) ? coverage.unanalyzed : [];
    const suffix = unanalyzed.length === 0
      ? ''
      : (zh
          ? `（${unanalyzed.length} 个未分析：${unanalyzed.join('、')}）`
          : ` (${unanalyzed.length} unanalyzed: ${unanalyzed.join(', ')})`);
    lines.push(zh
      ? `覆盖：已分析 ${analyzed}/${total} 个变更文件${suffix}。`
      : `Coverage: analyzed ${analyzed}/${total} changed files${suffix}.`);
    lines.push('');
  }
  const selection = options.selection ?? null;
  if (selection !== null && selection.total > selection.included) {
    lines.push(zh
      ? `本次评论仅纳入 ${selection.included}/${selection.total} 条审查意见；未纳入的条目保留在审查面板，可在下一轮复审前处理。`
      : `This comment includes ${selection.included}/${selection.total} review items; the rest stay in the review panel until the next round.`);
    lines.push('');
  }
  const section = (heading, empty, items) => {
    lines.push(`### ${heading}`);
    if (items.length === 0) {
      lines.push(empty);
    } else {
      items.forEach((entry, index) => {
        const file = entry.finding.file;
        const line = entry.finding.line > 0 ? `:${entry.finding.line}` : '';
        lines.push(`${index + 1}. ${file === '' ? '' : `\`${file}${line}\` — `}${entry.text}`);
      });
    }
    lines.push('');
  };
  section(zh ? '阻塞项' : 'Blockers', zh ? '无阻塞项。' : 'No blockers.', view.blockers);
  section(zh ? '修改建议' : 'Suggestions', zh ? '暂无。' : 'None.', view.suggestions);
  if (view.nextSteps.length > 0) {
    lines.push(`### ${zh ? '下一步' : 'Next steps'}`);
    for (const step of view.nextSteps) lines.push(`- ${step}`);
    lines.push('');
  }
  lines.push(`> ${COMMENT_FOOTER[zh ? 'zh' : 'en']}`);
  return lines.join('\n').trim();
}
```

> 保留现有 `COMMENT_VERDICT_LABELS` / `COMMENT_FOOTER` 的文案；删除 `buildCommentAppendix`、`appendixBullet` 与附录相关的常量。

- [ ] **Step 4: 改 `commentMarkdown` 与 `/comment/preview` 从快照渲染**

```js
function commentMarkdown(record, snapshot = latestSnapshotOf(record), options = {}) {
  if (snapshot === null) return '';
  const view = conclusionViewOf(snapshot.conclusion, snapshot.findings, snapshot.report.order);
  const selected = options.includeIds === undefined
    ? view.all.filter((entry) => entry.hidden !== true)
    : view.all.filter((entry) => entry.hidden !== true && options.includeIds.includes(entry.findingId));
  const nonHidden = view.all.filter((entry) => entry.hidden !== true);
  return buildCommentMarkdown({
    verdict: snapshot.verdict,
    summary: snapshot.conclusion.summary,
    nextSteps: snapshot.conclusion.nextSteps,
    blockers: selected.filter((entry) => entry.finding.severity === 'block'),
    suggestions: selected.filter((entry) => entry.finding.severity === 'suggest'),
    coverage: snapshot.coverage,
  }, record.pull, record.round, {
    language: commentLanguage(),
    headSha: record.headSha,
    version: snapshot.version,
    selection: { total: nonHidden.length, included: selected.length },
  });
}
```

`/comment/preview` 路由改为读最新快照、用 `includeIds` 过滤，并返回 `view.all` 的条目（含 hidden 标记）供面板勾选；stale 时返回 400 并提示重新冻结。

- [ ] **Step 5: 改 `review_publish` 从快照渲染并阻断 stale**

```js
async execute(args, exec) {
  const record = requireToolReview(exec.agent, args.number);
  const snapshot = latestSnapshotOf(record);
  if (snapshot === null) throw new HarnessError('请先生成最终结论，再发布审查评论', 'no-conclusion');
  if (staleOf(record)) throw new HarnessError('结论已过期：请重新冻结后再发布', 'stale-conclusion');
  const coverage = coverageOf(record.analyses, record.files);
  if (coverage.unanalyzed.length > 0) throw new HarnessError('审查未完成：仍有未分析文件', 'incomplete-review');
  const view = conclusionViewOf(snapshot.conclusion, snapshot.findings, snapshot.report.order);
  const selected = args.includeIds === undefined
    ? view.all.filter((entry) => entry.hidden !== true)
    : view.all.filter((entry) => entry.hidden !== true && args.includeIds.includes(entry.findingId));
  if (selected.length === 0) throw new HarnessError('请至少选择一条审查意见再发布。', 'empty-selection');
  const hiddenIds = new Set(view.all.filter((entry) => entry.hidden === true).map((entry) => entry.findingId));
  if ((args.includeIds ?? []).some((id) => hiddenIds.has(id))) {
    throw new HarnessError('includeIds 不能包含已隐藏的条目', 'hidden-selection');
  }
  const nonHidden = view.all.filter((entry) => entry.hidden !== true);
  const markdown = buildCommentMarkdown({
    verdict: snapshot.verdict,
    summary: snapshot.conclusion.summary,
    nextSteps: snapshot.conclusion.nextSteps,
    blockers: selected.filter((entry) => entry.finding.severity === 'block'),
    suggestions: selected.filter((entry) => entry.finding.severity === 'suggest'),
    coverage: snapshot.coverage,
  }, record.pull, record.round, {
    language: commentLanguage(),
    headSha: record.headSha,
    version: snapshot.version,
    selection: { total: nonHidden.length, included: selected.length },
  });
  const client = await ensureClient();
  const result = await client.createComment(record.number, markdown);
  const entry = {
    id: result.id,
    url: typeof result.url === 'string' ? result.url : '',
    round: record.round,
    snapshotVersion: snapshot.version,
    includeIds: args.includeIds === undefined ? null : [...args.includeIds],
    publishedAt: Date.now(),
    itemCount: selected.length,
  };
  record.comment = { id: result.id, url: entry.url, publishedAt: entry.publishedAt };
  currentRoundEntry(record).published.push(entry);
  scheduleSave();
  return toolText([`已发布审查评论：${entry.url || entry.id}（${selected.length} 条）`]);
}
```

保留现有 `force` 语义：同一 `snapshotVersion` 已发布过且 `args.force !== true` → 报 `HarnessError('同一轮同一结论版本已发布过；追加评论需要 force', 'already-published')`，`force: true` 才追加。

- [ ] **Step 6: 运行测试确认通过**

Run: `node --test tests/llm.test.js --test-name-pattern="duplicate findings appendix"`
Expected: PASS。

Run: `node --test tests/index.test.js --test-name-pattern="publish"`
Expected: 现有发布测试需要按新形状更新；更新后 PASS。

- [ ] **Step 7: 提交**

```bash
git add index.js llm.js tests/llm.test.js tests/index.test.js
git commit -m "feat(publish): render the comment from a frozen snapshot"
```

---

### Task 3.4：反馈、resolution 与 dismissed baseline

**Files:**
- Modify: `index.js:2030-2080`（反馈路由）
- Modify: `review-runner.js:23-45`（`baselinePrompt`）
- Test: `tests/index.test.js`、`tests/review-runner.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('feedback fetch stores raw comments without calling the model', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  harness.fetchComments([
    { id: 10, author: 'dev', createdAt: 'now', body: '已修' },
  ]);
  await harness.post('/pr-review-api/feedback', { number: 1 });
  assert.equal(harness.modelCalls(), 0);
  assert.equal(harness.record().rounds[0].feedback.comments[0].body, '已修');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/index.test.js --test-name-pattern="feedback fetch stores"`
Expected: FAIL（旧实现会调用 `callModel`）。

- [ ] **Step 3: 改反馈路由**

删除 `buildFeedbackPrompt`、`parseFeedbackReply`、`callModel` 的使用，改为：

```js
const round = currentRoundEntry(record);
const knownCommentId = round.feedback?.lastCommentId ?? 0;
const feedback = {
  fetchedAt: Date.now(),
  lastCommentId: fresh.reduce((max, comment) => Math.max(max, comment.id), knownCommentId),
  comments: fresh.slice(-20).map((comment) => ({
    id: comment.id,
    author: comment.author,
    createdAt: comment.createdAt,
    body: comment.body.slice(0, 6000),
  })),
};
round.feedback = feedback;
scheduleSave();
sendJson(res, 200, { ok: true, feedback, parsed: false });
```

- [ ] **Step 4: 改 `baselinePrompt` 带 finding id 和 dismissed**

```js
function currentBaseline(record) {
  const round = record.rounds?.[record.rounds.length - 1];
  return round?.baseline ?? { round: 0, headSha: '', findings: [], dismissed: [] };
}

function baselinePrompt(record) {
  const baseline = currentBaseline(record);
  if (baseline === null || baseline === undefined || baseline.findings.length === 0) return '';
  const lines = [
    `上一轮（第 ${baseline.round} 轮）的 finding：`,
    ...baseline.findings.map((item) => {
      const line = Number.isInteger(item.line) && item.line > 0 ? `:${item.line}` : '';
      return `- ${item.id} [${item.severity}] ${item.file ?? ''}${line} ${item.problem}`;
    }),
    '逐项写 resolutions：[{ previousFindingId, status, currentFindingId?, evidence }]。status 只能是 fixed / still-open / undetermined；只有读过当前 head 的代码或测试、确认修复才写 fixed；确认仍存在写 still-open 并用 currentFindingId 链接本轮 finding；无法确认写 undetermined。',
  ];
  if (baseline.dismissed.length > 0) {
    lines.push('以下 finding 已被审核人否决，不要重报；除非代码变化让它重新成立，并在 problem 里说明原因：');
    for (const item of baseline.dismissed) {
      lines.push(`- ${item.id} [${item.severity}] ${item.file ?? ''}${item.line > 0 ? `:${item.line}` : ''} ${item.problem}`);
    }
  }
  const round = record.rounds?.[record.rounds.length - 1];
  const feedback = round?.feedback;
  if (feedback !== null && feedback !== undefined && feedback.comments.length > 0) {
    lines.push('作者对上一份发布评论的回复（复审时逐项核对）：');
    for (const comment of feedback.comments.slice(-5)) {
      lines.push(`- ${comment.author}：${comment.body.slice(0, 300)}`);
    }
  }
  return lines.join('\n');
}
```

> `baseline.dismissed` 的条目需要带 `severity`；`rollNewRound` 里把 `record.dismissed` 原样克隆即可（dismiss 时已写入 severity）。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/index.test.js --test-name-pattern="feedback fetch stores"`
Expected: PASS。

Run: `node --test tests/review-runner.test.js`
Expected: 现有 runner 测试需要按新 prompt 文本更新；更新后 PASS。

- [ ] **Step 6: 提交**

```bash
git add index.js review-runner.js tests/index.test.js tests/review-runner.test.js
git commit -m "feat(feedback): author replies enter the agent baseline without a model call"
```

---

## 阶段 4：Prompt 与 Agent

### Task 4.1：任务提示与审查框架

**Files:**
- Modify: `prompts/review-task.md`
- Modify: `prompts/fragments/review-framework.md`
- Modify: `prompts/review-data.md`
- Modify: `review-runner.js:47-82`（`taskPrompt`）
- Test: `tests/prompts.test.js`、`tests/review-runner.test.js`

- [ ] **Step 1: 写失败测试**

`tests/review-runner.test.js` 追加：

```js
test('task prompt includes PR body, finding ids and dismissed findings', async () => {
  const record = fakeRecord(['src/a.js']);
  record.pull = { number: 1, repo: 'acme/demo', platform: 'github', title: '标题', body: '描述正文' };
  record.rounds = [{
    round: 2,
    headSha: 'abc',
    startedAt: 1,
    finishedAt: 0,
    baseline: {
      round: 1,
      headSha: 'def',
      findings: [{ id: 'f-old', file: 'src/a.js', line: 3, severity: 'block', problem: '旧问题', fix: '' }],
      dismissed: [{ id: 'f-gone', file: 'src/a.js', line: 9, severity: 'suggest', problem: '误报', line: 9, dismissedAt: 1 }],
    },
    snapshots: [],
    published: [],
    feedback: null,
  }];
  const prompt = taskPromptForTest(record);
  assert.match(prompt, /标题/);
  assert.match(prompt, /描述正文/);
  assert.match(prompt, /f-old/);
  assert.match(prompt, /f-gone/);
  assert.match(prompt, /resolutions/);
});
```

> `taskPromptForTest` 是 `review-runner.js` 为测试导出的 `taskPrompt`（`export function taskPrompt`），或通过现有 `createReviewRunner` 捕获 `followup` 的消息文本。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/review-runner.test.js --test-name-pattern="PR body"`
Expected: FAIL。

- [ ] **Step 3: 改 `review-task.md`**

```markdown
你在审查 PR #{{pullNumber}}（{{repo}}），本轮 head {{headSha}}。工作目录：{{cwd}}

PR 标题：{{pullTitle}}
PR 描述：
{{pullBody}}

本地工作区：{{cwdNote}}

你是审查者，不是实现者。只读相关代码，不修改文件，不发布评论，不询问用户。

本轮范围：{{scope}}

{{previousSection}}

{{baselineSection}}

{{retrySection}}

本审查会话只绑定这一个 PR：所有 `review_*` 工具调用都必须显式带 `number: {{pullNumber}}`，不要依赖“当前 PR”的隐式推断。

流程：

1. 调用 `review_get`（`number: {{pullNumber}}`）读取本轮审查数据与 revision。
2. 调用 `review_list_files`（`number: {{pullNumber}}`）获取全部变更文件。
3. {{fileAnalysisStep}}
{{fileAnalysisRules}}
   - 每次写回前如果 revision 可能已变，先重新调用 `review_get` 取最新值；不要复用旧 revision。
4. 复审时先调用 `review_get_incremental_diff` 看上一轮 head 到本轮 head 的增量，再调用 `review_get_comments` 读作者对上一份发布评论的回复。
5. 调用 `review_update_report`（`number: {{pullNumber}}`）写改动概述、阅读顺序与整体性 findings（`file: ''`）。
6. 调用 `review_update_conclusion`（`number: {{pullNumber}}`）写最终判断（summary / nextSteps / 可选 entries / resolutions）。首次写结论必须带 summary。

覆盖率要求：{{coverageRequirement}}

只通过上述工具写回结果；最终自然语言回复不会进入审查数据，必须通过工具写回。不要调用 `review_run_agent`（审查 Agent 不能嵌套）。
```

- [ ] **Step 4: 改 `review-framework.md`**

把“严重度”一节改为：

```markdown
## 严重度

severity 只有两档，写在每条 finding 上：

- block（阻塞）：必须修复才能合并，例如安全漏洞、数据丢失、功能损坏、明确的逻辑错误。
- suggest（建议）：可以不修，例如缺失测试、抽象不当、错误处理薄弱、命名或风格问题。

## Finding 的写法

- `file` / `line`：问题位置。整体性问题 `file: ''`、`line: 0`。
- `problem`：什么输入/状态下会坏、影响是什么。一条只写一个核心问题。
- `fix`：怎么改；可以为空。

定位到“造成问题的变更行”；调用方、基类或 wrapper 的证据写进 `problem`，不要把 finding 挂到未变更的文件上。
```

把“证据要求”里的 `issues/risks` 改为 `finding`：

```markdown
报 block 前先自问是否已有证据（调用方、基类或 wrapper、常量、schema 与数据库约束、测试）；只依据 diff 与工具读到的代码判断，不臆测未提供的文件。无法验证的怀疑不要写成 finding；继续读调用方、定义或测试，确实无法确认就不报。
```

- [ ] **Step 5: 改 `review-data.md`**

```markdown
PR 审查插件：审查数据（finding 清单、逐文件叙述、总体报告、当前轮结论）保存在本地，代码平台上的审查评论只是这份数据的渲染结果。

- 要调整审查意见，用 `review_update_finding` / `review_remove_finding` / `review_add_finding` 按 finding id 操作；id 见 `review_get_findings`。
- 要调整最终判断，用 `review_update_conclusion`（summary / nextSteps / entries / resolutions）；entries 只能引用 finding id，hidden 只影响发布，不影响 verdict。
- 要调整改动概述与阅读顺序，用 `review_update_report`。
- 不要直接编辑平台上已发布的评论。
- 用户要求「重新生成结论 / 发布 / 查看评论 / 在代码平台打开」时，分别用 `review_run_agent`（开新一轮）/ `review_publish` / `review_get_links` 触发；发布是真实写操作，只在用户明确要求时调用。
- 对话里出现 `<review-context>` 时，用户说「这个文件/这条/这里」默认指快照的「当前查看」范围：直接按它操作（例如把该文件的某条 finding 改成建议），不要反问是哪个文件；只有没有快照时才问。
- 需要确认时主动用 `ask_user_question` 问、不要猜：发布范围不唯一（哪些条目）、同一轮同一版本已发布过是否追加、要改哪一轮/哪个文件但快照缺失、或用户一句话里出现多个候选对象。
```

- [ ] **Step 6: 改 `taskPrompt` 传参**

```js
function taskPrompt(record, cwd, analyzeFiles, cwdNote, retryNote = '') {
  const files = allFiles(record);
  const scope = `全部变更文件（${files.length} 个）`;
  return renderPrompt('review-task', {
    pullNumber: record.pull?.number ?? record.number,
    repo: record.pull?.repo ?? '',
    headSha: record.headSha ?? record.pull?.headSha ?? '',
    pullTitle: record.pull?.title ?? '',
    pullBody: record.pull?.body ?? '',
    previousSection: currentBaseline(record).findings.length > 0
      ? `上一轮：第 ${currentBaseline(record).round} 轮，head ${currentBaseline(record).headSha || '（未知）'}。`
      : '这是首轮审查，没有上一轮 finding。',
    cwd,
    cwdNote: typeof cwdNote === 'string' && cwdNote !== '' ? cwdNote : '本轮工作区已检出 PR head。',
    scope,
    baselineSection: analyzeFiles ? baselinePrompt(record) : '',
    retrySection: typeof retryNote === 'string' ? retryNote : '',
    fileAnalysisStep: analyzeFiles
      ? '对每个文件：`review_get_file` / `review_get_diff` 获取 PR head 内容；按需读取调用方、定义、测试；分析后调用 `review_update_analysis` 写回叙述与 findings。'
      : '本轮只写总体报告与结论，不逐文件分析；用户点开文件时再分析。',
    fileAnalysisRules: analyzeFiles
      ? [
          '   - 每分析完一个文件立即调用 `review_update_analysis` 写回，不要攒到最后；上下文压缩可能丢失未写回的内容。',
          '   - path 必须是变更文件清单中的路径，revision 用最近一次 `review_get` 返回的值。',
          '   - 每个 hunk 写一条 walkthrough 段落：`walkthrough: [{ title, detail, hunk, context }]`；hunk 是该文件 diff 中 `@@` 的序号（从 1 开始，按出现顺序）。',
          '   - title 写「段落/函数名 + 一句话作用」，不要写 hunk 编号；detail 2-5 句，讲清这段做了什么、为什么需要、影响谁、有什么风险，面向第一次读这段代码的人；context 写该段所属完整函数/类的 { label, startLine, endLine }（行号基于 PR head 文件），不在任何函数/类内或不确定写 null。',
          '   - `logic` 写给读代码的人看，不是压缩版调用图：先用 1-2 句说这个文件/函数原本做什么、这次整体变成怎样，再按执行顺序分行讲关键步骤与分支，每行只讲一件事。',
          '   - `logic` 里每个标识符第一次出现时说清它是什么（例如「Xxx：读取配置并合并默认值」），不要把多个函数名塞进一句、用分号串成一段；「短路 / 透传 / 兜底 / 三支」这类代码腔换成直白说法。',
          '   - logic 只写整体链路，walkthrough 只写局部改动，两者不要互相复述；审查意见只写进 findings。',
          '   - findings 每条只写一个核心问题：severity 必填（block / suggest），problem 写触发条件与影响，fix 写修法。',
          '   - 没有发现问题时 findings 写空数组，并在 summary 里说明依据。',
        ].join('\n')
      : '   - 本轮跳过逐文件分析，不需要调用 `review_update_analysis`。',
    coverageRequirement: analyzeFiles
      ? '上面范围内的每个文件都必须有 `review_update_analysis`。无法读取的文件写进 summary；不要猜测。'
      : '本轮只要求 `review_update_report` 与 `review_update_conclusion` 写回；逐文件分析由用户后续触发。',
  });
}
```

- [ ] **Step 7: 运行测试确认通过**

Run: `node --test tests/prompts.test.js tests/review-runner.test.js`
Expected: PASS（更新后的 prompt 测试）。

- [ ] **Step 8: 提交**

```bash
git add prompts/review-task.md prompts/fragments/review-framework.md prompts/review-data.md review-runner.js tests/prompts.test.js tests/review-runner.test.js
git commit -m "feat(prompts): review findings with PR intent and id-based resolutions"
```

---

### Task 4.2：聊天 contract 与 ops

**Files:**
- Modify: `prompts/fragments/chat-overview-contract.md`
- Modify: `prompts/fragments/chat-file-contract.md`
- Modify: `index.js:1560-1620`（chat 路由的 ops 应用）
- Test: `tests/index.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('chat finding ops map to finding ids and dismiss/remove semantics', async () => {
  const harness = await makeHarnessWithRecord({ files: [{ path: 'src/a.js' }] });
  await harness.callTool('review_update_analysis', {
    number: 1,
    path: 'src/a.js',
    revision: harness.revision(),
    findings: [{ file: 'src/a.js', line: 3, severity: 'suggest', problem: '补测试', fix: '' }],
  });
  const id = harness.record().findings[0].id;
  const applied = harness.applyChatOps([
    { op: 'updateFinding', id, severity: 'block' },
    { op: 'removeFinding', id, dismiss: true },
  ]);
  assert.equal(applied, 2);
  assert.equal(harness.record().findings.length, 0);
  assert.equal(harness.record().dismissed[0].id, id);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/index.test.js --test-name-pattern="chat finding ops"`
Expected: FAIL。

- [ ] **Step 3: 改聊天 contract**

`chat-overview-contract.md`：

```markdown
你可以输出以下 JSON 操作来修改审查数据；没有要改的就输出空数组。

findingOps 直接修改 finding（必须带 id，id 见 review_get_findings）：

```json
{
  "findingOps": [
    { "op": "updateFinding", "id": "f-xxxx", "severity": "suggest", "problem": "改写后的问题", "fix": "修法" },
    { "op": "removeFinding", "id": "f-yyyy", "dismiss": true },
    { "op": "addFinding", "file": "src/a.js", "line": 3, "severity": "block", "problem": "问题", "fix": "修法" }
  ],
  "conclusionOps": [
    { "op": "updateSummary", "summary": "改写后的最终判断" },
    { "op": "updateNextSteps", "nextSteps": ["第一步"] },
    { "op": "updateEntries", "entries": [{ "findingId": "f-xxxx", "text": "发布措辞", "hidden": false }] }
  ]
}
```

用户说“这条不成立”用 `removeFinding` + `dismiss: true`；说“这条重复了”用 `removeFinding`（不 dismiss）；说“不发布这条”用 `updateEntries` 的 `hidden: true`；说“改成建议/阻塞”用 `updateFinding` 的 `severity`。不要通过 answer 代替操作。
```

`chat-file-contract.md` 只保留文件范围内的 `updateFinding` / `removeFinding` / `addFinding`，并要求 `file` 等于当前文件。

- [ ] **Step 4: 改 chat 路由的 ops 应用**

把 `applyOverviewOps` / `applyFindingOps` 的调用替换为按 op 分发：

```js
function defaultEntriesFor(record) {
  return resolveEntries(
    { summary: '', nextSteps: [], entries: null },
    record.findings,
    record.report?.order ?? [],
  ).all.map((entry) => ({ findingId: entry.findingId }));
}

function applyChatOps(record, ops) {
  const changedFiles = new Set((record.files ?? []).map((item) => item.path));
  let applied = 0;
  let findingsChanged = false;
  let conclusionChanged = false;
  for (const op of Array.isArray(ops) ? ops : []) {
    if (op.op === 'updateFinding') {
      const index = record.findings.findIndex((item) => item.id === op.id);
      if (index === -1) continue;
      const current = record.findings[index];
      const next = { ...current, ...validateFinding({
        file: current.file,
        line: op.line ?? current.line,
        severity: op.severity ?? current.severity,
        problem: op.problem ?? current.problem,
        fix: op.fix ?? current.fix,
      }, changedFiles), id: current.id };
      record.findings = record.findings.map((item, i) => (i === index ? next : item));
      findingsChanged = true;
      applied += 1;
    } else if (op.op === 'removeFinding') {
      const index = record.findings.findIndex((item) => item.id === op.id);
      if (index === -1) continue;
      const [removed] = record.findings.splice(index, 1);
      if (op.dismiss === true) {
        record.dismissed = [...(record.dismissed ?? []), {
          id: removed.id, file: removed.file, line: removed.line, severity: removed.severity,
          problem: removed.problem, dismissedAt: Date.now(), reason: '',
        }];
      }
      findingsChanged = true;
      applied += 1;
    } else if (op.op === 'addFinding') {
      const finding = { ...validateFinding(op, changedFiles), id: findingId(op.file ?? '', op.problem) };
      record.findings = [...record.findings, finding];
      findingsChanged = true;
      applied += 1;
    } else if (op.op === 'updateSummary') {
      record.conclusion = { ...record.conclusion, summary: String(op.summary) };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'updateNextSteps') {
      record.conclusion = { ...record.conclusion, nextSteps: Array.isArray(op.nextSteps) ? op.nextSteps : [] };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'updateEntries') {
      record.conclusion = { ...record.conclusion, entries: validateEntries(op.entries, record.findings) };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'setEntryHidden') {
      const entries = record.conclusion.entries ?? defaultEntriesFor(record);
      record.conclusion = {
        ...record.conclusion,
        entries: validateEntries(entries.map((entry) => (
          entry.findingId === op.findingId ? { ...entry, hidden: op.hidden === true } : entry
        )), record.findings),
      };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'rewriteEntry') {
      const entries = record.conclusion.entries ?? defaultEntriesFor(record);
      record.conclusion = {
        ...record.conclusion,
        entries: validateEntries(entries.map((entry) => (
          entry.findingId === op.findingId ? { ...entry, text: String(op.text ?? '') } : entry
        )), record.findings),
      };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'reorderEntries') {
      record.conclusion = { ...record.conclusion, entries: validateEntries(op.entries, record.findings) };
      conclusionChanged = true;
      applied += 1;
    }
  }
  if (findingsChanged) record.findingsUpdatedAt = Date.now();
  if (conclusionChanged) record.conclusionUpdatedAt = Date.now();
  return applied;
}
```

> `validateFinding` / `validateEntries` 抛出的 `ModelError` 在路由层转成 400；不要吞掉。把 `llm.js` 的 `parseChatReply` 更新为接受 `{ findingOps, conclusionOps }` 两个数组；未知 op 抛错而不是静默丢弃。

面板的按钮与聊天共用同一套 ops，新增一条路由：

```js
route(`${PREFIX}/finding-ops`, {
  POST: async (req, res) => {
    await ensureRepoFor(req);
    const text = await readBoundedBody(req);
    const body = text === null ? null : parseBody(text);
    const number = Number(body?.number);
    if (!Number.isInteger(number) || number <= 0) {
      sendError(res, 400, 'bad-request', 'number must be a positive integer');
      return;
    }
    const record = state.reviews.get(number);
    if (record === undefined) {
      sendError(res, 404, 'not-found', 'review not found');
      return;
    }
    try {
      const applied = applyChatOps(record, body.ops ?? []);
      if (applied > 0) scheduleSave();
      sendJson(res, 200, { ok: true, applied, review: serializeReview(record) });
    } catch (error) {
      sendError(res, 400, 'bad-request', error.message);
    }
  },
});
```

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/index.test.js --test-name-pattern="chat finding ops"`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add index.js prompts/fragments/chat-overview-contract.md prompts/fragments/chat-file-contract.md tests/index.test.js
git commit -m "feat(chat): edit findings by id with dismiss and hide semantics"
```

---

## 阶段 5：客户端

> 客户端测试沿用 `tests/client.test.js` 的 `loadClient()` 与 `renderOverview(client, review)`；计划里的 `renderOverview(review)` / `renderConclusion(review)` 是简写，实际传 `client`。`makeReview` fixture 也要改成新形状（`findings` / `analyses` / `rounds`），旧的 `roundHistory` / `conclusion.blockers` / `explanations` fixture 删除。

### Task 5.1：客户端 core 与 hooks

**Files:**
- Modify: `client.core.js:615-643`（`verdictTone`、`severityLabel`、`fileSeverityOf`）
- Modify: `client.hooks.js:651-731`（`useWorkspaceDerived`）
- Test: `tests/client.test.js`

- [ ] **Step 1: 写失败测试**

在 `tests/client.test.js` 中把断言旧 `fileSeverityOf` 的测试替换为：

```js
test('useWorkspaceDerived reads file verdicts from the server payload', () => {
  const review = {
    files: [{ path: 'src/a.js' }, { path: 'src/b.js' }],
    findings: [
      { id: 'f-1', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
    ],
    fileVerdicts: { 'src/a.js': 'block', 'src/b.js': 'pass' },
    report: { summary: 'digest', order: [{ file: 'src/a.js', reason: '' }] },
  };
  const derived = useWorkspaceDerivedForTest(review, 'src/a.js');
  assert.equal(derived.orderedFiles.find((item) => item.path === 'src/a.js').severity, 'block');
  assert.equal(derived.orderedFiles.find((item) => item.path === 'src/b.js').severity, 'pass');
  assert.equal(derived.fileFindings[0].findings[0].severity, 'block');
  assert.equal(derived.fileFindings[0].findings[0].id, 'f-1');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/client.test.js --test-name-pattern="server payload"`
Expected: FAIL。

- [ ] **Step 3: 删除客户端推导**

`client.core.js`：删除 `fileSeverityOf`，保留 `verdictTone` / `severityLabel` 仅用于展示映射。

`client.hooks.js` 的 `useWorkspaceDerived`：

```js
function useWorkspaceDerived(review, filePath) {
  const analysisFor = React.useMemo(() => (target) => {
    if (review === null || target === '') return null;
    return (review.analyses ?? []).find((entry) => entry.file === target) ?? null;
  }, [review]);

  const orderedFiles = React.useMemo(() => {
    if (review === null) return [];
    const byPath = new Map((review.files ?? []).map((file) => [file.path, file]));
    const orderList = review.report?.order ?? [];
    const orderIndex = new Map(orderList.map((item, index) => [item.file, index]));
    const reasonMap = new Map(orderList.map((item) => [item.file, item.reason]));
    const verdicts = review.fileVerdicts ?? {};
    const paths = [];
    const seen = new Set();
    for (const item of orderList) {
      if (!seen.has(item.file)) { paths.push(item.file); seen.add(item.file); }
    }
    for (const file of review.files ?? []) {
      if (!seen.has(file.path)) { paths.push(file.path); seen.add(file.path); }
    }
    return paths.map((path) => {
      const file = byPath.get(path) ?? { path, status: 'changed', additions: 0, deletions: 0 };
      return {
        path,
        status: file.status ?? 'changed',
        additions: file.additions ?? 0,
        deletions: file.deletions ?? 0,
        order: (orderIndex.get(path) ?? orderIndex.size) + 1,
        reason: reasonMap.get(path) ?? '',
        severity: verdicts[path] ?? '',
      };
    });
  }, [review]);

  const fileFindings = React.useMemo(() => {
    const groups = [];
    const orderIndex = new Map((review?.report?.order ?? []).map((item, index) => [item.file, index]));
    const byFile = new Map();
    for (const finding of review?.findings ?? []) {
      if (!byFile.has(finding.file)) byFile.set(finding.file, []);
      byFile.get(finding.file).push(finding);
    }
    for (const [file, findings] of byFile) {
      if (findings.length === 0) continue;
      groups.push({ file, findings });
    }
    groups.sort((a, b) => (orderIndex.get(a.file) ?? Number.MAX_SAFE_INTEGER) - (orderIndex.get(b.file) ?? Number.MAX_SAFE_INTEGER));
    return groups;
  }, [review]);

  const currentAnalysis = analysisFor(filePath);
  const currentLogic = currentAnalysis?.logic ?? '';
  const currentWalkthrough = currentAnalysis?.walkthrough ?? [];
  return { orderedFiles, explainedCount: (review?.analyses ?? []).filter((entry) => entry.status === 'done').length, fileFindings, currentAnalysis, currentLogic, currentWalkthrough };
}
```

把 `client.core.js` 的轮次辅助函数改为读新形状：

```js
function roundsOf(review) {
  return Array.isArray(review?.rounds) ? review.rounds : [];
}

function publishedOfRound(review, round) {
  const entry = roundsOf(review).find((item) => item.round === round);
  return Array.isArray(entry?.published) ? entry.published : [];
}

function versionsOf(review) {
  const entry = roundsOf(review).find((item) => item.round === (review?.round ?? 1));
  return Array.isArray(entry?.snapshots) ? entry.snapshots : [];
}
```

> 同时把 `client.hooks.js` / `client.workspace.js` / `client.views.js` 里的 `currentExplanation` 全部改为 `currentAnalysis`，`explanation` 参数/字段改为 `analysis`；`client.core.js` 的 `cleanCountOf` 删除，改用 `review.coverage`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/client.test.js --test-name-pattern="server payload"`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client.core.js client.hooks.js tests/client.test.js
git commit -m "refactor(client): render server-provided verdicts instead of deriving them"
```

---

### Task 5.2：总览与文件详情

**Files:**
- Modify: `client.views.js:152-174`（`findingsOf` 删除/替换）
- Modify: `client.views.js:193-243`（`FindingList`）
- Modify: `client.views.js:597-703`（`OverviewPage`）
- Modify: `client.views.js:430-500`（`FileDetailPanel`）
- Test: `tests/client.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('OverviewPage renders server verdict, coverage and findings without coercion', () => {
  const review = {
    status: 'done',
    report: { summary: 'digest', order: [] },
    verdict: 'block',
    coverage: { analyzed: 1, total: 2, unanalyzed: ['src/b.js'] },
    findings: [
      { id: 'f-1', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
    ],
    delta: null,
    feedback: null,
  };
  const view = renderOverview(review);
  assert.match(view.text, /阻塞/);
  assert.match(view.text, /会崩/);
  assert.match(view.text, /1\/2/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/client.test.js --test-name-pattern="OverviewPage renders server"`
Expected: FAIL。

- [ ] **Step 3: 改 `FindingList` 与 `OverviewPage`**

`FindingList` 直接使用 `findings`（数组），删除 `findingsOf` 的 severity 归一化：

```js
function FindingList({ findings, t, onOpenFile }) {
  const rows = Array.isArray(findings) ? findings : [];
  const [openKey, setOpenKey] = React.useState(null);
  if (rows.length === 0) return h('div', { className: 'prr-subtle' }, t('findingListEmpty'));
  return h('div', { className: 'prr-card' }, rows.map((row, index) => {
    const key = `${row.file}-${row.line}-${row.id ?? index}`;
    const open = openKey === key;
    const label = row.file === '' ? row.problem : `${fileLineLabel(row.file, row.line)} — ${row.problem}`;
    return h('div', { className: 'prr-finding', key },
      h('button', {
        type: 'button',
        className: 'prr-finding-head',
        'data-open': open ? 'true' : 'false',
        title: row.problem,
        onClick: () => setOpenKey(open ? null : key),
      },
        h(VerdictPill, { verdict: row.severity, t }),
        h('span', { className: 'prr-finding-point' }, label),
        h('span', { className: 'prr-finding-caret', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
      ),
      open ? h('div', { className: 'prr-finding-detail' },
        h('div', { className: 'prr-text' }, row.problem),
        row.fix === '' ? null : h('div', { className: 'prr-text' }, h('span', { className: 'prr-tag' }, t('fixTag')), ` ${row.fix}`),
        row.file === '' ? null : h('button', {
          type: 'button',
          className: 'prr-linklike',
          onClick: () => onOpenFile(row.file, row.line),
        }, t('findingOpenContext')),
      ) : null,
    );
  }));
}
```

`OverviewPage` 改为：

```js
function OverviewPage(props) {
  const { review, t, phase } = props;
  const rounds = React.useMemo(() => roundsOf(review), [review]);
  const latestRound = rounds.length === 0 ? null : rounds[rounds.length - 1];
  const requestedRound = typeof props.selectedRoundNumber === 'number' ? props.selectedRoundNumber : null;
  const selectedRound = requestedRound === null ? latestRound : (rounds.find((entry) => entry.round === requestedRound) ?? latestRound);
  const roundNumber = selectedRound === null ? 1 : selectedRound.round;
  const isCurrent = latestRound === null || selectedRound === null || selectedRound.round === latestRound.round;
  const feedback = isCurrent ? (review.feedback ?? null) : (selectedRound?.feedback ?? null);
  const delta = isCurrent ? (review.delta ?? null) : null;
  const anyPublished = Array.isArray(review.published) && review.published.length > 0;
  const footer = overviewFooterVisible(phase)
    ? overviewFooter(props, { report: review.report ?? null, pull: review.pull ?? {}, selectedVersion: null, staleInfo: review.stale ? { files: [] } : null, isCurrent, hasVersion: false, selectedPublished: false, page: 'overview' })
    : { actions: null, notice: null };
  React.useEffect(() => { actionsBridge.set(footer.actions); actionsBridge.setNotice(footer.notice); return undefined; }, [footer.actions, footer.notice]);
  React.useEffect(() => () => { actionsBridge.set(null); actionsBridge.setNotice(null); }, []);
  if (isCurrent && (review.report === null || review.report === undefined
    || (review.report.summary === '' && (review.report.order ?? []).length === 0))) {
    return h('div', { className: 'prr-zero' }, review.status === 'reviewing' ? t('reportPending') : t('noReport'));
  }
  const roundTop = roundNumber >= 2
    ? h(React.Fragment, null,
        h(FeedbackBlock, { feedback, t, canCheck: isCurrent === true && anyPublished === true, hasBaseline: anyPublished === true, feedbackBusy: props.feedbackBusy, onCheckFeedback: props.onCheckFeedback }),
        h(DeltaBlock, { delta, t }),
      )
    : null;
  if (!isCurrent) return h('div', null, roundTop, h('div', { className: 'prr-zero' }, t('historyNoReport')));
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const coverage = review.coverage ?? { analyzed: 0, total: 0, unanalyzed: [] };
  return h('div', null,
    roundTop,
    h('div', { className: 'prr-verdict-row' },
      h(VerdictPill, { verdict: review.verdict ?? 'pass', t }),
      fill(t('completenessCoverage'), { analyzed: coverage.analyzed, total: coverage.total }),
    ),
    h('div', { className: 'prr-h2' }, t('digestTitle')),
    h('div', { className: 'prr-card' }, h('div', { className: 'prr-text' }, review.report?.summary ?? '')),
    h('div', { className: 'prr-h2' }, `${t('findingList')} · ${findings.length}`),
    h(FindingList, { findings, t, onOpenFile: props.onOpenFile }),
    h('div', { className: 'prr-h2' }, t('completenessTitle')),
    h('div', { className: 'prr-completeness' },
      coverage.unanalyzed.length === 0 ? t('coverageComplete') : `${t('coverageIncomplete')}：${coverage.unanalyzed.join('、')}`,
    ),
  );
}
```

- [ ] **Step 4: 改 `FileDetailPanel`**

把 `explanation` 参数改为 `analysis` + `findings`；渲染 `analysis.summary / logic / walkthrough` 与该文件的 findings；删除 `changes` 段落和 `suggestionBlock` 的旧 suggestion 字段，改用 `fix`。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/client.test.js --test-name-pattern="OverviewPage renders server"`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add client.views.js tests/client.test.js
git commit -m "feat(client): overview renders the finding list and derived verdict"
```

---

### Task 5.3：结论页、发布预览与交互

**Files:**
- Modify: `client.conclusion.js:155-286`（`ConclusionBlock`）
- Modify: `client.views.js:820-1000`（`ConclusionPage`、`PublishPreviewSection`）
- Modify: `client.views.js:733-813`（删除 `ConclusionAppendix`）
- Modify: `client.workspace.js:832-917`（props 与动作）
- Modify: `client.i18n.js`（新文案）
- Test: `tests/client.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('ConclusionPage renders resolved blockers, hidden entries and stale notice', () => {
  const review = {
    status: 'done',
    verdict: 'block',
    stale: true,
    conclusionView: {
      verdict: 'block',
      summary: 'final',
      nextSteps: ['next'],
      blockers: [{ finding: { id: 'f-1', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }, text: '会崩', hidden: false }],
      suggestions: [{ finding: { id: 'f-2', file: 'src/b.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' }, text: '补测试', hidden: true }],
      all: [],
    },
    rounds: [],
    published: [],
  };
  const view = renderConclusion(review);
  assert.match(view.text, /会崩/);
  assert.match(view.text, /补测试/);
  assert.match(view.text, /已隐藏/);
  assert.match(view.text, /结论已过期/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/client.test.js --test-name-pattern="ConclusionPage renders"`
Expected: FAIL。

- [ ] **Step 3: 改 `ConclusionBlock`**

把 `ConclusionBlock` 改为接收 `view`：

```js
function ConclusionBlock({ view, t, onOpenFile, includeControl, feedbackStates, metaLine, stale, onRefreeze, onToggleHidden, onRewriteEntry }) {
  if (view === null || view === undefined) return null;
  const section = (title, items, emptyLabel, numberFrom) => {
    const list = items ?? [];
    return h('div', null,
      h('div', { className: 'prr-h2' }, title),
      list.length === 0
        ? h('div', { className: 'prr-card' }, h('div', { className: 'prr-subtle' }, emptyLabel))
        : h('div', { className: 'prr-card' }, list.map((entry, index) => h('div', { className: 'prr-rowitem', key: entry.findingId },
            includeControl !== null && includeControl !== undefined
              ? h('label', { className: 'prr-include', title: t('publishInclude') },
                  h('input', { type: 'checkbox', checked: includeControl.isSelected(entry.findingId), onChange: () => includeControl.onToggle(entry.findingId) }))
              : null,
            h('span', { className: 'prr-rownum' }, `${(numberFrom ?? 1) + index}.`),
            h('div', { className: 'prr-rowmain' },
              entry.finding.file === '' ? null : h('button', {
                type: 'button',
                className: 'prr-linklike prr-filetag',
                onClick: () => onOpenFile(entry.finding.file, entry.finding.line),
                title: fileLineLabel(entry.finding.file, entry.finding.line),
              }, fileLineLabel(entry.finding.file, entry.finding.line)),
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
                h('div', { className: 'prr-text', style: { flex: 1 } }, entry.text),
                entry.hidden ? h('span', { className: 'prr-tag' }, t('entryHidden')) : null,
                onToggleHidden ? h('button', { type: 'button', className: 'prr-linklike', onClick: () => onToggleHidden(entry.findingId) }, entry.hidden ? t('entryUnhide') : t('entryHide')) : null,
              ),
            ),
          ))),
    );
  };
  return h('div', null,
    h('div', { className: 'prr-conclusion-head' },
      h('div', { className: 'prr-conclusion-title' }, fill(t('conclusionTitle'), { verdict: t(VERDICT_FULL_KEYS[view.verdict] ?? 'verdictFullSuggest') })),
    ),
    stale ? h('div', { className: 'prr-notice' }, t('conclusionStale'), onRefreeze ? h('button', { type: 'button', className: 'prr-linklike', onClick: onRefreeze }, t('refreeze')) : null) : null,
    h('div', { className: 'prr-card' }, metaLine === undefined || metaLine === null ? null : h('div', { className: 'prr-conclusion-meta' }, metaLine), h('div', { className: 'prr-text' }, view.summary)),
    section(t('blockers'), view.blockers, t('noBlockers'), 1),
    section(t('suggestions'), view.suggestions, t('noneYet'), view.blockers.length + 1),
    h('div', null,
      h('div', { className: 'prr-h2' }, t('nextSteps')),
      view.nextSteps.length === 0
        ? h('div', { className: 'prr-card' }, h('div', { className: 'prr-subtle' }, t('noneYet')))
        : h('div', { className: 'prr-card' }, view.nextSteps.map((step, index) => h('div', { className: 'prr-rowitem', key: index }, h('span', { className: 'prr-nextbox', 'aria-hidden': 'true' }), h('div', { className: 'prr-rowmain prr-text' }, step)))),
    ),
  );
}
```

- [ ] **Step 4: 改 `ConclusionPage` 与 `PublishPreviewSection`**

`ConclusionPage` 用 `review.conclusionView`、`review.stale`、`review.published`；删除 `ConclusionAppendix`；预览直接渲染 `conclusionView` 的非 hidden 条目。把 `conclusionMetaLine` 改为读 snapshot 的 `createdAt / version / source`；`PublishedBlock` 读 `entry.snapshotVersion`；`staleDetailOf` 简化为只显示“结论之后有新的改动”，不再列 report/explanation 文件。

- [ ] **Step 5: 加交互与文案**

`client.i18n.js` 新增：

```js
entryHidden: '已隐藏',
entryHide: '不发布',
entryUnhide: '恢复发布',
conclusionStale: '结论之后有新的改动，发布前请重新冻结。',
refreeze: '重新冻结',
fixTag: '修法',
coverageComplete: '全部变更文件已分析',
```

英文对应补齐。

`client.workspace.js` 的 `WorkspaceConclusionPane` 增加 `onRefreeze`、`onToggleHidden`、`onRewriteEntry`、`onReorderEntries`；`WorkspaceOverviewPane` / `FileDetailPanel` 增加 `onUpdateFinding`、`onRemoveFinding`、`onAddFinding`。所有动作走同一个 hook：

```js
/** One hook for every panel edit: finding CRUD, entry order/wording/hidden, refreeze. */
function useReviewEditActions(number, reload) {
  const [busy, setBusy] = React.useState(false);
  const run = async (ops) => {
    setBusy(true);
    try {
      await api.post('/pr-review-api/finding-ops', { number, ops });
      await reload();
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    updateFinding: (id, patch) => run([{ op: 'updateFinding', id, ...patch }]),
    removeFinding: (id, dismiss = false) => run([{ op: 'removeFinding', id, dismiss }]),
    addFinding: (finding) => run([{ op: 'addFinding', ...finding }]),
    toggleHidden: (findingId, hidden) => run([{ op: 'setEntryHidden', findingId, hidden }]),
    rewriteEntry: (findingId, text) => run([{ op: 'rewriteEntry', findingId, text }]),
    reorderEntries: (entries) => run([{ op: 'reorderEntries', entries }]),
    refreeze: async () => {
      setBusy(true);
      try {
        await api.post('/pr-review-api/refreeze', { number });
        await reload();
      } finally {
        setBusy(false);
      }
    },
  };
}
```

- [ ] **Step 6: 运行测试确认通过**

Run: `node --test tests/client.test.js --test-name-pattern="ConclusionPage renders"`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add client.conclusion.js client.views.js client.workspace.js client.i18n.js tests/client.test.js
git commit -m "feat(client): conclusion renders resolved finding references"
```

---

## 阶段 6：清理与验收

### Task 6.1：删除旧写入路径与死代码

**Files:**
- Modify: `index.js`（删除 `review_update_overview`、`clearOverviewFindings`、`applyOverviewOps`、`applyFindingOps`、`sanitizeToolItem` 的旧 issue 分支、`normalizeExplanation` 调用）
- Modify: `llm.js`（删除 `normalizeConclusion`、`commentItems`、`compareComments`、`ensureConclusionIds`、`itemId`、`findingsOf`、`normalizeExplanation`、`normalizePreviousVerdicts`、`textSimilarity`；保留评论渲染）
- Modify: `client.views.js`（删除 `ConclusionAppendix`、`findingsOf`、`suggestionBlock` 的旧字段）
- Test: `tests/index.test.js`、`tests/llm.test.js`、`tests/client.test.js`

- [ ] **Step 1: 删除旧工具与死代码**

按以下清单删除/替换：

- `index.js`：`review_update_overview` 整个工具定义；`clearOverviewFindings`；`applyOverviewOps`；`applyFindingOps`；`filterConclusionItems`；`resolveSelection`（若不再使用）；`sanitizeToolItem`（新工具不再使用）；`normalizeExplanation` import 与 `explanation` 相关字段；`record.publishedItems` / `record.humanItemIds` / `record.coverage` 的所有读写。
- `llm.js`：`normalizeConclusion`、`commentItems`、`compareComments`、`ensureConclusionIds`、`itemId`、`findingsOf`、`normalizeExplanation`、`normalizePreviousVerdicts`、`buildCommentAppendix`、`appendixBullet`、`COMMENT_APPENDIX`、`COMMENT_SEVERITY_LABELS`。
- `client.views.js`：`ConclusionAppendix`、`findingsOf`、`suggestionBlock`、`severityPrefix`。
- `client.core.js`：`fileSeverityOf`、`cleanCountOf` 的旧实现（改用 `review.coverage`）。

- [ ] **Step 2: 删除/替换旧测试**

删除 `tests/index.test.js` 中断言旧形状的测试（搜索 `explanations`、`blockers`、`suggestions`、`risks`、`humanItemIds`、`publishedItems`、`conclusion.blockers`），替换为 Task 2–5 的新测试。删除 `tests/llm.test.js` 中 `normalizeConclusion` / `compareComments` / `findingsOf` / `normalizeExplanation` 的测试。删除 `tests/client.test.js` 中 `fileSeverityOf` / `findingsOf` 的旧断言。

- [ ] **Step 3: 全量测试**

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部通过。若 `chunk stamp is stale`，运行 `node scripts/stamp.js` 后再跑。

- [ ] **Step 4: 提交**

```bash
git add -A
git commit -m "refactor: remove the duplicated conclusion and finding write paths"
```

---

### Task 6.2：端到端验收与文档

**Files:**
- Modify: `README.zh-CN.md`、`README.md`（工具列表与数据说明）
- Modify: `docs/superpowers/specs/2026-11-30-findings-single-source-design.md`（状态改为“已实施”）
- Test: `tests/*.test.js`

- [ ] **Step 1: 跑验收用例**

逐条手工/自动验证 spec 第 10 节的 7 条验收用例。每条都要有对应的 `node --test` 断言；缺的补测试。

- [ ] **Step 2: 更新 README 工具表**

把 `review_update_overview` / `clearFindings` / `previousVerdicts` 的描述替换为新工具（`review_add_finding`、`review_update_finding`、`review_remove_finding`、`review_get_findings`），并说明 severity 只在 finding 上、verdict 派生。

- [ ] **Step 3: 全量测试与 stamp**

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部通过，`chunk stamp matches`。

- [ ] **Step 4: 提交并开 PR**

```bash
git add -A
git commit -m "docs: describe the finding single-source review model"
git push -u origin feat/findings-single-source
```

PR 描述按仓库惯例写：背景（总览/结论对不上）、方案（finding 单一事实源 + 派生 verdict + 引用结论）、迁移说明、验收清单。

---

## 附：执行注意事项

1. **每个任务先写失败测试再实现**；不要跳过“运行确认失败”这一步。
2. **旧测试不是回归保护**：它们断言的是被删除的重复结构。删除旧测试时，确保新测试覆盖同一用户可见行为（总览/结论/发布）。
3. **不要恢复 `severity` 的静默降级**：任何非 `block`/`suggest` 的值都必须报错。
4. **不要在客户端重新推导 verdict**：所有 verdict/fileVerdicts/coverage/delta/conclusionView 必须来自服务端。
5. **迁移失败要显式**：`needs-re-review` 不能被当成 `done`。
6. **快照不可变**：发布、历史、反馈状态只读快照；live 编辑后必须重新冻结才能发布。
