# 总览变更图（阶段 1：host 侧）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让审查 Agent 在同一轮里写回一张经过校验的变更图，并把门槛、图结构和派生的变更清单放进面板数据；本阶段不做面板渲染和手动入口。

**Architecture:** 新增纯函数模块 `diagram-model.js`（门槛、hunk 范围、`DiagramSpec` 校验、派生清单、恢复清洗），不依赖宿主。`review-runner.js` 把出图作为任务的第 7 步并纳入完成判定；`index.js` 在轮次开始时评估门槛、注册写工具 `review_update_diagram`、随轮次持久化并下发。证据核对用已有的 `record.diffFiles`，不依赖 archify、git 或任何外部进程。

**Tech Stack:** Node ESM、`node:test`、`node:assert/strict`、DSH Agent 工具（`HarnessError` 带错误码）。

**Spec:** `docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md`（§5–§8、§10、§12–§14，以及 §18 的 host 部分）

**范围说明：** 这份计划只覆盖 spec 的阶段 1。面板（阶段 2）和手动入口（阶段 3）的计划等实机探针通过后再写，因为探针结果可能调整图结构。计划末尾写了探针怎么做。

**运行测试：** 一律直接用 node。

```sh
node scripts/stamp.js --check && node --test tests/*.test.js
```

不要在这个 worktree 里运行 `pnpm install` 或 `pnpm test`：本机的 pnpm 11 会要求清空重装 `node_modules`，而这里的 `node_modules` 是指向主 checkout 的软链。

**提交：** 每个任务单独提交，提交信息按仓库惯例写 conventional commit，末尾带下面这行。

```
Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>
```

---

## 文件结构

| 文件 | 职责 |
|---|---|
| `diagram-model.js`（新） | 变更图模型，纯函数：`classifyPath`、`assessMateriality`、`validateDiagram`、`validateDiagramInput`、`diagramReasonOf`、`diagramChanges`、`diagramSatisfied`、`sanitizeDiagram` |
| `diff.js` | 新增 `diffHunkRanges`：unified diff 每个 hunk 在新侧和旧侧显示的行范围 |
| `tests/diagram-model.test.js`（新） | 上面每个函数的单元测试，外加出图规范示例的校验 |
| `prompts/fragments/diagram-rules.md`（新） | 给 Agent 的出图规范：规则加三个示例 |
| `prompts.js` | 把新片段登记进 `FRAGMENT_NAMES` |
| `prompts/review-task.md` | 任务消息加占位符 `{{diagramSection}}` |
| `review-runner.js` | 出图步骤、完成判定、缺口提示、只读提示词 |
| `index.js` | 门槛评估、`review_update_diagram` 工具、持久化清洗、序列化、`autoDiagram` 配置 |
| `tests/review-runner.test.js` | 任务消息与完成判定的测试 |
| `tests/index.test.js` | 门槛、工具、持久化与下发的集成测试 |
| `package.json` | `files` 清单加上 `diagram-model.js` |

---

### Task 0: 对齐 spec 的三处细节

写计划时定下来三个实现细节，和 spec 现在的写法有出入，先把 spec 改成一致的。

**Files:**
- Modify: `docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md`（§7.1、§7.2、§7.4）

- [ ] **Step 1: §7.1 改成单个占位符**

未启用变更图时，两个占位符会在任务消息里留下一个空的「7.」。把 §7.1 从 `### 7.1 任务消息` 到表格最后一行为止的内容，整体替换成：

````markdown
### 7.1 任务消息

`review-task.md` 新增一个占位符 `{{diagramSection}}`，位置在第 6 步（写结论）之后：

```
6. 调用 `review_update_conclusion`…
{{diagramSection}}

覆盖率要求：{{coverageRequirement}}
```

| 门槛 | `diagramSection` |
|---|---|
| `material` | 第 7 步「写完结论后产出变更图：按下面的出图规范选 1–3 张视图，基于已读代码（必要时补读调用方）用 `review_update_diagram` 提交。读完代码确实没有值得画的结构性变化，就提交 `applicable: false` 并写明理由。」，后接规范片段全文 |
| `immaterial` | 一句说明：本轮不产出变更图，改动不满足出图门槛（原因），不需要调用 `review_update_diagram` |
| 未启用（`diagram` 为 `null`） | 空 |
````

- [ ] **Step 2: §7.2 收紧判定字样**

「已验证」会误伤「已验证的输入」这类正常说明，英文改成按大写原样匹配。把 §7.2 第一条里的这句：

```
不是风险判定；`SAFE`、`LOW RISK`、`MERGEABLE`、`NO IMPACT`、`VERIFIED PR`、可合并、无风险、没有影响、已验证，这些字样会被拒绝。
```

改成：

```
不是风险判定；`SAFE`、`LOW RISK`、`MERGEABLE`、`NO IMPACT`、`VERIFIED PR`（英文按大写原样匹配）、可以合并、可合并、无风险、没有影响，这些字样会被拒绝。
```

- [ ] **Step 3: §7.4 第 1 步注明手动入口属于阶段 3**

把：

```
否则 `CONFLICT`；主对话 Agent 得到的指引是用 `review_generate_diagram`。
```

改成：

```
否则 `CONFLICT`；阶段 3 接入手动入口后，主对话 Agent 得到的指引是用 `review_generate_diagram`。
```

- [ ] **Step 4: Commit**

```sh
git add docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md
git commit -m "docs: align the change diagram spec with the phase 1 contract" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 1: 路径归类与门槛

> 评审后修订：Task 1 的最终代码以本文件「Task 1 修订」一节为准，那一节替换了本任务里的实现和 `classifyPath` 的用例表。

**Files:**
- Create: `diagram-model.js`
- Create: `tests/diagram-model.test.js`

- [ ] **Step 1: 写失败的测试**

创建 `tests/diagram-model.test.js`：

```js
/**
 * Change-diagram model: the materiality gate, hunk ranges, the DiagramSpec contract and the
 * derived change list. Pure functions, so everything is exercised directly.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { assessMateriality, classifyPath } from '../diagram-model.js';

test('the package ships the diagram model', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('diagram-model.js'));
});

test('classifyPath sorts a path into its gate category', () => {
  const cases = [
    ['pnpm-lock.yaml', 'lockfile'],
    ['go.sum', 'lockfile'],
    ['src/__tests__/checkout.test.ts', 'test'],
    ['src/api.spec.js', 'test'],
    ['migrations/20261205_add_ledger.sql', 'schema'],
    ['schemas/order.schema.json', 'schema'],
    ['api/order.proto', 'schema'],
    ['docs/design/review.md', 'docs'],
    ['README.md', 'docs'],
    ['LICENSE', 'docs'],
    ['.github/workflows/ci.yml', 'config'],
    ['tsconfig.json', 'config'],
    ['.gitignore', 'config'],
    ['Dockerfile', 'config'],
    ['src/checkout.ts', 'code'],
    ['src/latest.ts', 'code'],
  ];
  for (const [filePath, category] of cases) assert.equal(classifyPath(filePath), category, filePath);
});

test('a schema change is material even when everything else is small', () => {
  const schema = { path: 'migrations/1.sql', previousPath: '', status: 'added', additions: 5, deletions: 0 };
  const readme = { path: 'README.md', previousPath: '', status: 'modified', additions: 1, deletions: 0 };
  assert.deepEqual(assessMateriality([schema]), { decision: 'material', reasons: ['schema-change'] });
  assert.deepEqual(assessMateriality([readme, schema]), { decision: 'material', reasons: ['schema-change'] });
});

test('a renamed schema file is not a schema change', () => {
  const renamed = { path: 'migrations/2.sql', previousPath: 'migrations/1.sql', status: 'renamed', additions: 0, deletions: 0 };
  assert.deepEqual(assessMateriality([renamed]), { decision: 'immaterial', reasons: ['rename-only'] });
});

test('docs, tests, configuration, renames and tiny changes are immaterial', () => {
  const file = (path, additions = 1, deletions = 0, extra = {}) => (
    { path, previousPath: '', status: 'modified', additions, deletions, ...extra }
  );
  assert.deepEqual(assessMateriality([]), { decision: 'immaterial', reasons: ['no-changes'] });
  assert.deepEqual(
    assessMateriality([file('README.md'), file('pnpm-lock.yaml')]),
    { decision: 'immaterial', reasons: ['only-docs-and-lockfiles'] },
  );
  assert.deepEqual(
    assessMateriality([file('README.md'), file('src/a.test.ts')]),
    { decision: 'immaterial', reasons: ['only-tests-and-supporting-files'] },
  );
  assert.deepEqual(
    assessMateriality([file('README.md'), file('tsconfig.json')]),
    { decision: 'immaterial', reasons: ['only-configuration-and-supporting-files'] },
  );
  assert.deepEqual(
    assessMateriality([file('src/new.ts', 0, 0, { previousPath: 'src/old.ts', status: 'renamed' })]),
    { decision: 'immaterial', reasons: ['rename-only'] },
  );
  assert.deepEqual(
    assessMateriality([file('src/a.ts', 10, 5), file('src/b.ts', 12, 8)]),
    { decision: 'immaterial', reasons: ['small-change'] },
  );
});

test('code changes are material once they are not tiny', () => {
  const file = (path, additions, deletions) => ({ path, previousPath: '', status: 'modified', additions, deletions });
  assert.deepEqual(
    assessMateriality([file('src/a.ts', 10, 5), file('src/b.ts', 12, 8), file('src/c.ts', 1, 0)]),
    { decision: 'material', reasons: ['material-change'] },
  );
  // A file with no line counts may be binary: it must not make the change look small.
  assert.deepEqual(
    assessMateriality([file('src/a.ts', 10, 5), file('logo.png', 0, 0)]),
    { decision: 'material', reasons: ['material-change'] },
  );
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL，报 `Cannot find module '.../diagram-model.js''`。

- [ ] **Step 3: 实现**

创建 `diagram-model.js`：

```js
/**
 * Change-diagram model: the materiality gate, the DiagramSpec contract and its
 * validation, and the derived change list. Pure functions, no host imports.
 *
 * A diagram orients the reviewer — what changed and where it propagates — and is never a
 * verdict. Every changed element cites a line the PR diff actually shows.
 */

/**
 * One change category per path. Order matters: lockfiles come before the generic *.json
 * config rule, schema before config, so `package-lock.json` and `x.schema.json` sort right.
 */
export function classifyPath(filePath) {
  const target = String(filePath ?? '').toLowerCase();
  const name = target.slice(target.lastIndexOf('/') + 1);
  if (/^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|poetry\.lock|uv\.lock|pipfile\.lock|composer\.lock|gemfile\.lock|go\.sum)$/.test(name)) return 'lockfile';
  if (/(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)/.test(target) || /[._-](?:test|spec)\.[^/]+$/.test(target)) return 'test';
  if (/(?:^|\/)schemas?(?:\/|$)/.test(target) || /\.schema\.(?:json|sql)$/.test(target) || name === 'schema.sql' || (/(?:^|\/)migrations?(?:\/|$)/.test(target) && name.endsWith('.sql')) || /\.(?:proto|graphql|gql)$/.test(target)) return 'schema';
  if (/(?:^|\/)(?:docs?|documentation)(?:\/|$)/.test(target) || /\.(?:md|mdx|rst|txt|adoc)$/.test(target) || /^(?:license|notice|copying)(?:\.|$)/.test(name)) return 'docs';
  if (/(?:^|\/)(?:\.github|\.gitlab|config)(?:\/|$)/.test(target) || /\.(?:json|ya?ml|toml|ini|conf|config|properties)$/.test(target) || /^\.(?:gitignore|gitattributes|editorconfig|npmrc|nvmrc)$/.test(name) || /(?:^|\.)rc\.[^/]+$/.test(name) || /^(?:dockerfile|makefile)$/.test(name)) return 'config';
  return 'code';
}

/**
 * Whether a change is worth a diagram. The first matching row wins.
 * `files` are the review record's file entries ({ path, previousPath, status, additions, deletions }).
 */
export function assessMateriality(files) {
  const list = (Array.isArray(files) ? files : []).map((file) => {
    const additions = Number(file?.additions) || 0;
    const deletions = Number(file?.deletions) || 0;
    const renamed = file?.status === 'renamed'
      || (typeof file?.previousPath === 'string' && file.previousPath !== '' && file.previousPath !== file.path);
    return {
      category: classifyPath(file?.path),
      additions,
      deletions,
      pureRename: renamed && additions === 0 && deletions === 0,
      binary: additions === 0 && deletions === 0 && !renamed,
    };
  });
  const only = (categories) => list.every((file) => categories.includes(file.category));
  const immaterial = (reason) => ({ decision: 'immaterial', reasons: [reason] });
  if (list.some((file) => file.category === 'schema' && !file.pureRename)) {
    return { decision: 'material', reasons: ['schema-change'] };
  }
  if (list.length === 0) return immaterial('no-changes');
  if (only(['docs', 'lockfile'])) return immaterial('only-docs-and-lockfiles');
  if (only(['docs', 'lockfile', 'test'])) return immaterial('only-tests-and-supporting-files');
  if (only(['docs', 'lockfile', 'config'])) return immaterial('only-configuration-and-supporting-files');
  if (list.every((file) => file.pureRename)) return immaterial('rename-only');
  const changedLines = list.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  if (list.length <= 2 && changedLines < 40 && !list.some((file) => file.binary)) return immaterial('small-change');
  return { decision: 'material', reasons: ['material-change'] };
}
```

- [ ] **Step 4: 让「包里有这个文件」的测试通过**

`package.json` 的 `files` 数组里，`"review-model.js",` 后面加一行 `"diagram-model.js",`：

```json
    "review-model.js",
    "diagram-model.js",
```

- [ ] **Step 5: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，6 个测试。

- [ ] **Step 6: Commit**

```sh
git add diagram-model.js tests/diagram-model.test.js package.json
git commit -m "feat(diagram): add the materiality gate" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 1 修订：质量审查后的修正

Task 1 的质量审查发现一条真实的 bug 和两处规则缺口。`classifyPath` 与 `assessMateriality` 按下面修订，设计文档 §5 已同步。

**Files:**
- Modify: `diagram-model.js`
- Modify: `tests/diagram-model.test.js`

改了什么：

- rc 点文件规则写反了：原来匹配的是 `app.rc.ts`，匹配不到 `.eslintrc.js`。
- `docs/`、`documentation/`、`config/`、`.github/`、`.gitlab/` 的目录规则锚定到仓库根，`src/config/gen.ts` 这类源码不再被归为配置。
- 测试与配置同时出现的 PR 原来落不到任何一行：现在「全是 docs / lockfile / test / config」统一判为不出图，原因码按是否含 test、config 选。
- 归类补了长尾：任意 `*.lock`、`*_test.*` / `*_spec.*`、仓库根的 `test_*`、`schema.{sql,rb,prisma}`、`*.prisma`、`.env*`、`.dockerignore`、`Dockerfile*`、`Makefile*`、`LICENSE-MIT` 这类。
- `binary` 改名为 `noLineCounts`：它表示「没有行数」，不只是二进制。
- 长条件拆成每个候选一行。

- [ ] **Step 1: 改测试**

把 `tests/diagram-model.test.js` 里的 `classifyPath` 测试整个函数替换成：

```js
test('classifyPath sorts a path into its gate category', () => {
  const cases = [
    ['pnpm-lock.yaml', 'lockfile'],
    ['flake.lock', 'lockfile'],
    ['go.sum', 'lockfile'],
    ['src/__tests__/checkout.test.ts', 'test'],
    ['src/api.spec.js', 'test'],
    ['src/checkout_test.go', 'test'],
    ['test_checkout.py', 'test'],
    ['migrations/20261205_add_ledger.sql', 'schema'],
    ['schemas/order.schema.json', 'schema'],
    ['db/schema.rb', 'schema'],
    ['prisma/schema.prisma', 'schema'],
    ['api/order.proto', 'schema'],
    ['docs/design/review.md', 'docs'],
    ['README.md', 'docs'],
    ['LICENSE', 'docs'],
    ['LICENSE-MIT', 'docs'],
    ['.github/workflows/ci.yml', 'config'],
    ['config/app.yaml', 'config'],
    ['tsconfig.json', 'config'],
    ['.gitignore', 'config'],
    ['.eslintrc.js', 'config'],
    ['.prettierrc', 'config'],
    ['.env.example', 'config'],
    ['.dockerignore', 'config'],
    ['Dockerfile', 'config'],
    ['Dockerfile.prod', 'config'],
    ['Makefile.inc', 'config'],
    ['src/checkout.ts', 'code'],
    ['src/latest.ts', 'code'],
    ['app.rc.ts', 'code'],
    ['src/config/gen.ts', 'code'],
    ['internal/docs/gen.go', 'code'],
  ];
  for (const [filePath, category] of cases) assert.equal(classifyPath(filePath), category, filePath);
});
```

在文件末尾追加四个测试：

```js
test('tests and configuration together stay immaterial', () => {
  const file = (path, additions = 1, deletions = 0, extra = {}) => (
    { path, previousPath: '', status: 'modified', additions, deletions, ...extra }
  );
  assert.deepEqual(
    assessMateriality([file('src/a.test.ts', 30, 0), file('src/b.test.ts', 30, 0), file('.github/workflows/ci.yml', 10, 0)]),
    { decision: 'immaterial', reasons: ['only-tests-and-supporting-files'] },
  );
  assert.deepEqual(
    assessMateriality([file('tsconfig.json', 10, 0), file('.eslintrc.js', 5, 0), file('README.md')]),
    { decision: 'immaterial', reasons: ['only-configuration-and-supporting-files'] },
  );
});

test('the small-change thresholds are 40 lines and 2 files', () => {
  const file = (path, additions) => ({ path, previousPath: '', status: 'modified', additions, deletions: 0 });
  assert.deepEqual(assessMateriality([file('src/a.ts', 39)]), { decision: 'immaterial', reasons: ['small-change'] });
  assert.deepEqual(assessMateriality([file('src/a.ts', 40)]), { decision: 'material', reasons: ['material-change'] });
  assert.deepEqual(
    assessMateriality([file('src/a.ts', 5), file('src/b.ts', 5)]),
    { decision: 'immaterial', reasons: ['small-change'] },
  );
  assert.deepEqual(
    assessMateriality([file('src/a.ts', 5), file('src/b.ts', 5), file('src/c.ts', 5)]),
    { decision: 'material', reasons: ['material-change'] },
  );
});

test('malformed entries never crash and never make a change look small', () => {
  assert.deepEqual(assessMateriality(null), { decision: 'immaterial', reasons: ['no-changes'] });
  assert.deepEqual(
    assessMateriality([{ path: 'src/a.ts', previousPath: '', status: 'modified', additions: '12', deletions: '3' }, null]),
    { decision: 'material', reasons: ['material-change'] },
  );
  assert.deepEqual(
    assessMateriality([{ path: 'src/empty.ts', status: 'added', additions: 0, deletions: 0 }]),
    { decision: 'material', reasons: ['material-change'] },
  );
});

test('a file that only moved is a pure rename even when the platform says modified', () => {
  const moved = { path: 'src/new.ts', previousPath: 'src/old.ts', status: 'modified', additions: 0, deletions: 0 };
  assert.deepEqual(assessMateriality([moved]), { decision: 'immaterial', reasons: ['rename-only'] });
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL。rc 点文件、目录锚定和「测试加配置」这几处断言失败。

- [ ] **Step 3: 改实现**

把 `diagram-model.js` 整个文件替换成：

```js
/**
 * Change-diagram model: the materiality gate, the DiagramSpec contract and its
 * validation, and the derived change list. Pure functions, no host imports.
 *
 * A diagram orients the reviewer — what changed and where it propagates — and is never a
 * verdict. Every changed element cites a line the PR diff actually shows.
 */

/**
 * One change category per path. Order matters: lockfiles and tests come first (a fixture
 * under `tests/` is a test whatever its extension), then schema, docs and config. The
 * directory rules for docs and config are anchored at the repository root, so source code
 * under `src/config/` or `internal/docs/` stays code.
 */
export function classifyPath(filePath) {
  const target = String(filePath ?? '').toLowerCase();
  const name = target.slice(target.lastIndexOf('/') + 1);
  const lockfile = /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb?|go\.sum)$/.test(name)
    || /\.lock$/.test(name);
  if (lockfile) return 'lockfile';
  const test = /(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)/.test(target)
    || /[._-](?:test|spec)(?:\.[^/]+|_[^/]*)$/.test(target)
    || /(?:^|\/)test_[^/]*$/.test(target);
  if (test) return 'test';
  const schema = /(?:^|\/)schemas?(?:\/|$)/.test(target)
    || /(?:^|\/)schema\.(?:sql|rb|prisma)$/.test(target)
    || /\.schema\.(?:json|sql)$/.test(target)
    || (/(?:^|\/)migrations?(?:\/|$)/.test(target) && name.endsWith('.sql'))
    || /\.(?:proto|graphql|gql|prisma)$/.test(target);
  if (schema) return 'schema';
  const docs = /^(?:docs?|documentation)\//.test(target)
    || /\.(?:md|mdx|rst|txt|adoc)$/.test(target)
    || /^(?:license|notice|copying)(?:[.-]|$)/.test(name);
  if (docs) return 'docs';
  const config = /^(?:\.github|\.gitlab|config)\//.test(target)
    || /\.(?:json|ya?ml|toml|ini|conf|config|properties)$/.test(target)
    || /^\.(?:gitignore|gitattributes|editorconfig|npmrc|nvmrc|dockerignore)$/.test(name)
    || /^\.env(?:\..*)?$/.test(name)
    || /^\.[^/]*rc(?:\.[^/]+)?$/.test(name)
    || /^(?:dockerfile|makefile)(?:\.[^/]+)?$/.test(name);
  if (config) return 'config';
  return 'code';
}

/** Categories that never make a change material on their own. */
const SUPPORTING_CATEGORIES = ['docs', 'lockfile', 'test', 'config'];

/**
 * Whether a change is worth a diagram. The first matching row wins.
 * `files` are the review record's file entries ({ path, previousPath, status, additions, deletions }).
 */
export function assessMateriality(files) {
  const list = (Array.isArray(files) ? files : []).map((file) => {
    const additions = Number(file?.additions) || 0;
    const deletions = Number(file?.deletions) || 0;
    const renamed = file?.status === 'renamed'
      || (typeof file?.previousPath === 'string' && file.previousPath !== '' && file.previousPath !== file.path);
    return {
      category: classifyPath(file?.path),
      additions,
      deletions,
      pureRename: renamed && additions === 0 && deletions === 0,
      // No line counts at all: maybe binary, maybe empty or mode-only. Never let such a
      // file make the change look small.
      noLineCounts: additions === 0 && deletions === 0 && !renamed,
    };
  });
  const immaterial = (reason) => ({ decision: 'immaterial', reasons: [reason] });
  if (list.some((file) => file.category === 'schema' && !file.pureRename)) {
    return { decision: 'material', reasons: ['schema-change'] };
  }
  if (list.length === 0) return immaterial('no-changes');
  if (list.every((file) => SUPPORTING_CATEGORIES.includes(file.category))) {
    const categories = new Set(list.map((file) => file.category));
    if (categories.has('test')) return immaterial('only-tests-and-supporting-files');
    if (categories.has('config')) return immaterial('only-configuration-and-supporting-files');
    return immaterial('only-docs-and-lockfiles');
  }
  if (list.every((file) => file.pureRename)) return immaterial('rename-only');
  const changedLines = list.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  if (list.length <= 2 && changedLines < 40 && !list.some((file) => file.noLineCounts)) return immaterial('small-change');
  return { decision: 'material', reasons: ['material-change'] };
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，10 个测试。

再跑全量：`node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部通过，258 个。

- [ ] **Step 5: Commit**

```sh
git add diagram-model.js tests/diagram-model.test.js
git commit -m "fix(diagram): tighten the materiality gate categories" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 2: hunk 范围

证据核对要知道某个文件的 diff 在新侧和旧侧各显示了哪些行。

**Files:**
- Modify: `diff.js`
- Modify: `tests/diagram-model.test.js`

- [ ] **Step 1: 写失败的测试**

`tests/diagram-model.test.js` 的 import 改成：

```js
import { assessMateriality, classifyPath } from '../diagram-model.js';
import { diffHunkRanges, parseDiff } from '../diff.js';
```

在文件末尾追加。这段 `DIFF` 后面的任务还会用：

```js
/** One change set used across the diagram tests: checkout gains a ledger write, the ledger is new, the audit service is deleted. */
const DIFF = [
  'diff --git a/src/checkout.ts b/src/checkout.ts',
  '--- a/src/checkout.ts',
  '+++ b/src/checkout.ts',
  '@@ -10,4 +10,5 @@ export async function checkout(order) {',
  '   const total = sum(order);',
  '+  const entry = await ledger.append(order);',
  '+  order.ledgerRef = entry.id;',
  '   await orders.update(order);',
  '-  await audit.log(order);',
  '   return order;',
  'diff --git a/src/ledger.ts b/src/ledger.ts',
  '--- /dev/null',
  '+++ b/src/ledger.ts',
  '@@ -0,0 +1,5 @@',
  '+export const ledger = {',
  '+  async append(order) {',
  '+    return { id: 1 };',
  '+  },',
  '+};',
  'diff --git a/src/audit.ts b/src/audit.ts',
  '--- a/src/audit.ts',
  '+++ /dev/null',
  '@@ -1,3 +0,0 @@',
  '-export const audit = {',
  '-  log() {},',
  '-};',
].join('\n');

test('diffHunkRanges lists the lines each hunk shows on both sides', () => {
  const files = parseDiff(DIFF);
  assert.deepEqual(diffHunkRanges(files.get('src/checkout.ts').text), { head: [[10, 14]], base: [[10, 13]] });
  assert.deepEqual(diffHunkRanges(files.get('src/ledger.ts').text), { head: [[1, 5]], base: [] });
  assert.deepEqual(diffHunkRanges(files.get('src/audit.ts').text), { head: [], base: [[1, 3]] });
});

test('diffHunkRanges reads several hunks and a count of one', () => {
  const text = '@@ -1 +1 @@\n-a\n+b\n context\n@@ -40,6 +41,7 @@\n+x\n context\n';
  assert.deepEqual(diffHunkRanges(text), { head: [[1, 1], [41, 47]], base: [[1, 1], [40, 45]] });
  assert.deepEqual(diffHunkRanges(''), { head: [], base: [] });
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL，import 报 `does not provide an export named 'diffHunkRanges'`。

- [ ] **Step 3: 实现**

`diff.js` 末尾追加。它是通用的 hunk 头解析，和 `parseDiff` 放在一起：

```js
/**
 * New-side (`head`) and old-side (`base`) line ranges a unified diff shows, one range per
 * hunk. A side with zero lines in a hunk yields no range for it.
 */
export function diffHunkRanges(diffText) {
  const head = [];
  const base = [];
  const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of String(diffText ?? '').split('\n')) {
    if (!line.startsWith('@@')) continue;
    const match = header.exec(line);
    if (match === null) continue;
    const [, baseStart, baseCount, headStart, headCount] = match;
    if (Number(baseCount ?? 1) > 0) base.push([Number(baseStart), Number(baseStart) + Number(baseCount ?? 1) - 1]);
    if (Number(headCount ?? 1) > 0) head.push([Number(headStart), Number(headStart) + Number(headCount ?? 1) - 1]);
  }
  return { head, base };
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，12 个测试。

- [ ] **Step 5: Commit**

```sh
git add diff.js tests/diagram-model.test.js
git commit -m "feat(diagram): parse diff hunk ranges" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

### Task 2 补充：质量审查后的边界用例

质量审查实测了 hunk 头的各种变体，实现都正确；建议把其中几类钉成测试，并补全注释。后面的任务在这个测试文件里继续追加，先把输入形状钉住。

**Files:**
- Modify: `diff.js`（只改 `diffHunkRanges` 的注释）
- Modify: `tests/diagram-model.test.js`

- [ ] **Step 1: 补测试**

`tests/diagram-model.test.js` 的 import 再加一行：

```js
import { unifiedDiffFromFiles } from '../provider-common.js';
```

文件末尾追加：

```js
test('diffHunkRanges ignores body lines that only look like a hunk header', () => {
  const text = '@@ -1,3 +1,4 @@\n+@@ -9,9 +9,9 @@\n-@@ -8,8 +8,8 @@\n @@ -7,7 +7,7 @@\n';
  assert.deepEqual(diffHunkRanges(text), { head: [[1, 4]], base: [[1, 3]] });
});

test('diffHunkRanges yields nothing for combined diffs and malformed headers', () => {
  assert.deepEqual(diffHunkRanges('@@@ -1,2 -1,2 +1,3 @@@\n'), { head: [], base: [] });
  assert.deepEqual(diffHunkRanges('@@ -a,b +c,d @@\n@@ -1,2 +1,2 @@\n'), { head: [[1, 2]], base: [[1, 2]] });
  assert.deepEqual(diffHunkRanges(null), { head: [], base: [] });
  // An omitted count means 1, on either side; a CRLF header still parses.
  assert.deepEqual(diffHunkRanges('@@ -5 +5,2 @@\n'), { head: [[5, 6]], base: [[5, 5]] });
  assert.deepEqual(diffHunkRanges('@@ -10,4 +10,5 @@\r\n+a\r\n'), { head: [[10, 14]], base: [[10, 13]] });
});

test('diffHunkRanges reads a diff rebuilt from per-file patches', () => {
  // GitLab, Gitee and Codeup deliver per-file patches; the host rebuilds one unified diff.
  const files = parseDiff(unifiedDiffFromFiles([
    {
      path: 'src/checkout.ts',
      previousPath: '',
      status: 'modified',
      patch: '@@ -10,4 +10,5 @@ export async function checkout(order) {\n   const total = sum(order);\n+  const entry = await ledger.append(order);\n',
    },
  ]));
  assert.deepEqual(diffHunkRanges(files.get('src/checkout.ts').text), { head: [[10, 14]], base: [[10, 13]] });
});
```

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，15 个测试。新用例对现有实现应当已经成立，这一步是回归保护，不要求先看到失败。

- [ ] **Step 2: 补注释**

`diff.js` 里 `diffHunkRanges` 的注释换成：

```js
/**
 * New-side (`head`) and old-side (`base`) line ranges a unified diff shows, one range per
 * hunk. Ranges are inclusive `[first, last]`; an omitted count means 1. A side with zero
 * lines in a hunk yields no range for it, and lines that only start like a hunk header
 * (combined diffs, malformed counts) yield nothing rather than a wrong range.
 */
```

- [ ] **Step 3: Commit**

```sh
git add diff.js tests/diagram-model.test.js
git commit -m "test(diagram): pin the hunk header edge cases" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3: 校验一张图的结构与证据

**Files:**
- Modify: `diagram-model.js`
- Modify: `tests/diagram-model.test.js`

- [ ] **Step 1: 写失败的测试**

import 改成：

```js
import {
  DiagramError,
  assessMateriality,
  classifyPath,
  validateDiagram,
} from '../diagram-model.js';
```

文件末尾追加：

```js
const CONTEXT = {
  diffFiles: parseDiff(DIFF),
  changedFiles: new Set(['src/checkout.ts', 'src/ledger.ts', 'src/audit.ts']),
};

/** A valid architecture view: checkout writes the new ledger and stops calling the audit service. */
function architectureSpec() {
  return {
    type: 'architecture',
    title: '结算链路',
    caption: '结算从同步写审计改为追加账本',
    nodes: [
      { id: 'checkout', label: 'Checkout API', change: 'modified', evidence: { path: 'src/checkout.ts', line: 11 } },
      { id: 'ledger', label: 'Ledger service', note: '新增的账本服务。', change: 'added', emphasis: true, evidence: { path: 'src/ledger.ts', line: 2 } },
      { id: 'audit', label: 'Audit service', change: 'removed', evidence: { path: 'src/audit.ts', baseLine: 1 } },
      { id: 'orders', label: 'Orders', sublabel: 'PostgreSQL' },
    ],
    edges: [
      { from: 'checkout', to: 'orders', label: 'SQL tx' },
      { from: 'checkout', to: 'ledger', label: 'append entry', change: 'added', evidence: { path: 'src/checkout.ts', line: 11 } },
      { from: 'checkout', to: 'audit', label: 'log event', change: 'removed', evidence: { path: 'src/checkout.ts', baseLine: 12 } },
    ],
    groups: [{ id: 'prod', label: 'Production' }],
  };
}

const validate = (raw) => validateDiagram(raw, CONTEXT, 'views/flow');

/** Assert the spec is rejected with a message matching `pattern`, located inside `views/flow`. */
function invalid(raw, pattern) {
  assert.throws(
    () => validate(raw),
    (error) => error instanceof DiagramError && pattern.test(error.message) && error.where.startsWith('views/flow'),
  );
}

test('validateDiagram returns the normalized spec for a valid view', () => {
  const spec = validate(architectureSpec());
  assert.equal(spec.type, 'architecture');
  assert.deepEqual(spec.nodes.map((node) => node.id), ['checkout', 'ledger', 'audit', 'orders']);
  assert.deepEqual(spec.nodes[0], { id: 'checkout', label: 'Checkout API', change: 'modified', evidence: { path: 'src/checkout.ts', line: 11 } });
  assert.equal(spec.nodes[1].emphasis, true);
  assert.equal('change' in spec.nodes[3], false, 'an unchanged node carries no change field');
  assert.deepEqual(spec.nodes[3].evidence, undefined);
  assert.deepEqual(spec.edges[0], { from: 'checkout', to: 'orders', label: 'SQL tx' });
  assert.deepEqual(spec.groups, [{ id: 'prod', label: 'Production' }]);
  assert.equal(spec.caption, '结算从同步写审计改为追加账本');
});

test('validateDiagram rejects structural mistakes', () => {
  const nodes = architectureSpec().nodes;
  invalid({ ...architectureSpec(), title: '  ' }, /title 不能为空/);
  invalid({ ...architectureSpec(), type: 'class' }, /type 必须是/);
  invalid({ ...architectureSpec(), nodes: [nodes[0], nodes[0]] }, /节点 id 重复：checkout/);
  invalid({ ...architectureSpec(), edges: [{ from: 'checkout', to: 'nope' }] }, /to 引用了不存在的节点：nope/);
  invalid({ ...architectureSpec(), edges: [{ from: 'checkout', to: 'checkout' }] }, /只有 sequence 允许自调用/);
  invalid({ ...architectureSpec(), edges: [{ from: 'checkout', to: 'orders', kind: 'async' }] }, /只有 sequence 的边使用 kind/);
  invalid({ ...architectureSpec(), nodes: [nodes[0], { ...nodes[3], group: 'elsewhere' }] }, /group 引用了不存在的分组：elsewhere/);
  invalid(
    { ...architectureSpec(), nodes: Array.from({ length: 25 }, (_, index) => ({ ...nodes[0], id: `n${index}` })) },
    /节点数量须在 1–24 之间/,
  );
  invalid({ ...architectureSpec(), nodes: [nodes[3]], edges: [{ from: 'orders', to: 'orders' }] }, /只有 sequence 允许自调用/);
  invalid(
    { ...architectureSpec(), nodes: [nodes[3]], edges: [] },
    /至少一个节点或边要标 change/,
  );
});

test('sequence allows self calls and kinds; other types allow no groups', () => {
  const sequence = {
    type: 'sequence',
    title: '时序',
    nodes: [{ id: 'a', label: 'A', change: 'modified', evidence: { path: 'src/checkout.ts', line: 11 } }],
    edges: [{ from: 'a', to: 'a', label: 'loop', kind: 'return' }],
  };
  assert.equal(validate(sequence).edges[0].kind, 'return');
  invalid({ ...sequence, edges: [{ from: 'a', to: 'a', kind: 'wrong' }] }, /kind 必须是 sync \/ async \/ return/);
  invalid({ ...sequence, groups: [{ id: 'g', label: 'G' }] }, /只有 architecture 使用 groups/);
  const erd = {
    type: 'erd',
    title: 'ERD',
    nodes: [{ id: 'x', label: 'X', change: 'added', evidence: { path: 'src/ledger.ts', line: 1 }, group: 'g' }],
    edges: [],
  };
  invalid({ ...erd, groups: [{ id: 'g', label: 'G' }] }, /只有 architecture 使用 groups/);
  invalid(erd, /只有 architecture 的节点使用 group/);
});
```

继续追加证据与判定字样的测试：

```js
test('changed elements must cite a line the PR diff shows', () => {
  const nodes = architectureSpec().nodes;
  const edges = architectureSpec().edges;
  invalid({ ...architectureSpec(), nodes: [{ id: 'checkout', label: 'Checkout API', change: 'modified' }] }, /带 change 的节点必须给 evidence/);
  invalid({ ...architectureSpec(), nodes: [nodes[0], { ...nodes[3], evidence: { path: 'src/checkout.ts', line: 11 } }] }, /没有 change 的节点不写 evidence/);
  invalid({ ...architectureSpec(), edges: [{ from: 'checkout', to: 'orders', change: 'added' }] }, /带 change 的边必须给 evidence/);
  invalid({ ...architectureSpec(), edges: [{ from: 'checkout', to: 'orders', evidence: { path: 'src/checkout.ts', line: 11 } }] }, /没有 change 的边不写 evidence/);
});

test('evidence outside the diff hunks is rejected and names the element', () => {
  const nodes = architectureSpec().nodes;
  assert.throws(
    () => validate({ ...architectureSpec(), nodes: [{ ...nodes[0], evidence: { path: 'src/checkout.ts', line: 15 } }] }),
    (error) => error instanceof DiagramError
      && error.where === 'views/flow/nodes[0]（checkout）'
      && error.message === 'evidence.line 15 不在该文件 diff 的新侧 hunk 范围内（10–14）',
  );
  assert.throws(
    () => validate({ ...architectureSpec(), nodes: [nodes[0], nodes[1], { ...nodes[2], evidence: { path: 'src/audit.ts', baseLine: 9 } }] }),
    /evidence\.baseLine 9 不在该文件 diff 的旧侧 hunk 范围内（1–3）/,
  );
});

test('evidence takes exactly one of line and baseLine, on a changed file with a diff', () => {
  const nodes = architectureSpec().nodes;
  const withEvidence = (evidence) => validate({ ...architectureSpec(), nodes: [{ ...nodes[0], evidence }] });
  assert.throws(() => withEvidence({ path: 'src/checkout.ts' }), /必须给且只给一个/);
  assert.throws(() => withEvidence({ path: 'src/checkout.ts', line: 11, baseLine: 11 }), /必须给且只给一个/);
  assert.throws(() => withEvidence({ path: 'src/checkout.ts', line: 0 }), /必须是 ≥ 1 的整数/);
  assert.throws(() => withEvidence({ path: 'src/other.ts', line: 1 }), /不是本次变更的文件：src\/other\.ts/);
  const binary = { ...CONTEXT, changedFiles: new Set([...CONTEXT.changedFiles, 'logo.png']), diffFiles: new Map([['logo.png', { binary: true, text: '' }]]) };
  assert.throws(
    () => validateDiagram({ ...architectureSpec(), nodes: [{ ...nodes[0], evidence: { path: 'logo.png', line: 1 } }] }, binary, ''),
    /logo\.png 没有可核对的 diff/,
  );
});

test('verdict words are rejected in any text', () => {
  const nodes = architectureSpec().nodes;
  invalid({ ...architectureSpec(), nodes: [{ ...nodes[0], label: 'SAFE to merge' }] }, /label 含有判定字样/);
  invalid({ ...architectureSpec(), nodes: [{ ...nodes[1], note: '可以合并' }] }, /note 含有判定字样/);
  invalid({ ...architectureSpec(), title: 'NO IMPACT' }, /title 含有判定字样/);
  // A lowercase word inside an ordinary label is not a verdict.
  assert.equal(validate({ ...architectureSpec(), nodes: [{ ...nodes[0], sublabel: 'fail-safe mode' }, ...nodes.slice(1)] }).nodes[0].sublabel, 'fail-safe mode');
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL，import 报错 `'DiagramError'` / `'validateDiagram'` 没有导出。

- [ ] **Step 3: 实现**

`diagram-model.js` 的文件头注释之后先加一行 import，再加常量和错误类：

```js
import { diffHunkRanges } from './diff.js';

export const DIAGRAM_TYPES = Object.freeze(['architecture', 'sequence', 'erd']);
export const CHANGE_STATUSES = Object.freeze(['added', 'modified', 'removed']);
export const EDGE_KINDS = Object.freeze(['sync', 'async', 'return']);

/** Upper bounds of one diagram; they keep a submission small enough to read and render. */
export const DIAGRAM_LIMITS = Object.freeze({
  maxViews: 4,
  maxNodes: 24,
  maxEdges: 48,
  maxGroups: 6,
  maxInputChars: 40000,
  maxReasonChars: 600,
});

const NODE_ID = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
/** Verdict words, matched as written: English in capitals, Chinese as whole phrases. */
const VERDICT = /\b(?:SAFE|LOW RISK|MERGEABLE|NO IMPACT|VERIFIED PR)\b|可以合并|可合并|无风险|没有影响/;

/** A validation failure; `where` names the offending element, e.g. `views/flow/nodes[3]（ledger）`. */
export class DiagramError extends Error {
  constructor(message, where = '') {
    super(message);
    this.name = 'DiagramError';
    this.where = where;
  }
}

const fail = (message, where) => {
  throw new DiagramError(message, where);
};

/** One text field: trimmed, bounded and free of verdict words. Empty when optional and absent. */
function textField(value, field, max, where, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(`${field} 不能为空`, where);
    return '';
  }
  if (typeof value !== 'string') fail(`${field} 必须是字符串`, where);
  const trimmed = value.trim();
  if (required && trimmed === '') fail(`${field} 不能为空`, where);
  if (trimmed.length > max) fail(`${field} 超过 ${max} 字`, where);
  if (VERDICT.test(trimmed)) fail(`${field} 含有判定字样；变更图只做定向，不写可合并、无风险这类结论`, where);
  return trimmed;
}

function changeOf(value, where) {
  if (value === undefined || value === null || value === '') return undefined;
  if (!CHANGE_STATUSES.includes(value)) fail('change 必须是 added / modified / removed', where);
  return value;
}

function optionalFlag(value, field, where) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') fail(`${field} 必须是布尔值`, where);
  return value;
}

function idOf(value, where) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!NODE_ID.test(id) || id.length > 40) {
    fail('id 必须以字母开头，只含字母、数字、_、-，且不超过 40 字符', where);
  }
  return id;
}
```

文件末尾追加：

```js
/** The evidence line must fall inside a hunk the PR diff shows for that file. */
function evidenceOf(raw, where, context) {
  const filePath = typeof raw?.path === 'string' ? raw.path.trim() : '';
  if (filePath === '') fail('evidence.path 不能为空', where);
  if (!context.changedFiles.has(filePath)) fail(`evidence.path 不是本次变更的文件：${filePath}`, where);
  const diff = context.diffFiles.get(filePath);
  if (diff === undefined || diff.binary === true || typeof diff.text !== 'string' || diff.text === '') {
    fail(`${filePath} 没有可核对的 diff，换一个有 diff 的变更文件作证据`, where);
  }
  const hasLine = raw.line !== undefined && raw.line !== null;
  const hasBaseLine = raw.baseLine !== undefined && raw.baseLine !== null;
  if (hasLine === hasBaseLine) fail('evidence 的 line 与 baseLine 必须给且只给一个', where);
  const field = hasLine ? 'line' : 'baseLine';
  const side = hasLine ? 'head' : 'base';
  const value = raw[field];
  if (!Number.isInteger(value) || value < 1) fail(`evidence.${field} 必须是 ≥ 1 的整数`, where);
  const ranges = diffHunkRanges(diff.text)[side];
  if (!ranges.some(([start, end]) => value >= start && value <= end)) {
    const shown = ranges.map(([start, end]) => `${start}–${end}`).join('、');
    fail(`evidence.${field} ${value} 不在该文件 diff 的${hasLine ? '新侧' : '旧侧'} hunk 范围内（${shown || '无'}）`, where);
  }
  return hasLine ? { path: filePath, line: value } : { path: filePath, baseLine: value };
}

/**
 * Validate one view's diagram against the DiagramSpec contract and the PR diff.
 * `context` is { diffFiles, changedFiles }. Returns the normalized spec: trimmed text,
 * absent optional fields left out.
 */
export function validateDiagram(raw, context, where = '') {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('图结构必须是对象', where);
  if (!DIAGRAM_TYPES.includes(raw.type)) fail(`type 必须是 ${DIAGRAM_TYPES.join(' / ')}`, where);
  const type = raw.type;
  const title = textField(raw.title, 'title', 80, where, { required: true });
  const caption = textField(raw.caption, 'caption', 300, where);
  if (!Array.isArray(raw.nodes)) fail('nodes 必须是数组', where);
  if (raw.nodes.length < 1 || raw.nodes.length > DIAGRAM_LIMITS.maxNodes) {
    fail(`节点数量须在 1–${DIAGRAM_LIMITS.maxNodes} 之间`, where);
  }
  if (!Array.isArray(raw.edges)) fail('edges 必须是数组', where);
  if (raw.edges.length > DIAGRAM_LIMITS.maxEdges) fail(`边不能超过 ${DIAGRAM_LIMITS.maxEdges} 条`, where);

  const groups = [];
  if (raw.groups !== undefined && raw.groups !== null) {
    if (!Array.isArray(raw.groups)) fail('groups 必须是数组', where);
    if (type !== 'architecture') fail('只有 architecture 使用 groups', where);
    if (raw.groups.length > DIAGRAM_LIMITS.maxGroups) fail(`groups 不能超过 ${DIAGRAM_LIMITS.maxGroups} 个`, where);
    const seen = new Set();
    raw.groups.forEach((group, index) => {
      const at = `${where}/groups[${index}]`;
      const id = idOf(group?.id, at);
      if (seen.has(id)) fail(`group id 重复：${id}`, at);
      seen.add(id);
      groups.push({ id, label: textField(group.label, 'label', 40, at, { required: true }) });
    });
  }
  const groupIds = new Set(groups.map((group) => group.id));

  const nodeIds = new Set();
  const nodes = raw.nodes.map((node, index) => {
    const id = idOf(node?.id, `${where}/nodes[${index}]`);
    const at = `${where}/nodes[${index}]（${id}）`;
    if (nodeIds.has(id)) fail(`节点 id 重复：${id}`, at);
    nodeIds.add(id);
    const next = { id, label: textField(node.label, 'label', 60, at, { required: true }) };
    const sublabel = textField(node.sublabel, 'sublabel', 80, at);
    if (sublabel !== '') next.sublabel = sublabel;
    const note = textField(node.note, 'note', 300, at);
    if (note !== '') next.note = note;
    const change = changeOf(node.change, at);
    if (change !== undefined) {
      next.change = change;
      if (node.evidence === undefined || node.evidence === null) fail('带 change 的节点必须给 evidence，指向 PR diff 里可见的一行', at);
      next.evidence = evidenceOf(node.evidence, at, context);
    } else if (node.evidence !== undefined && node.evidence !== null) {
      fail('没有 change 的节点不写 evidence', at);
    }
    if (optionalFlag(node.emphasis, 'emphasis', at)) next.emphasis = true;
    if (node.group !== undefined && node.group !== null && node.group !== '') {
      if (type !== 'architecture') fail('只有 architecture 的节点使用 group', at);
      const group = typeof node.group === 'string' ? node.group.trim() : '';
      if (!groupIds.has(group)) fail(`group 引用了不存在的分组：${String(node.group)}`, at);
      next.group = group;
    }
    return next;
  });

  const edges = raw.edges.map((edge, index) => {
    for (const end of ['from', 'to']) {
      if (typeof edge?.[end] !== 'string' || !nodeIds.has(edge[end].trim())) {
        fail(`${end} 引用了不存在的节点：${String(edge?.[end])}`, `${where}/edges[${index}]`);
      }
    }
    const from = edge.from.trim();
    const to = edge.to.trim();
    const at = `${where}/edges[${index}]（${from}→${to}）`;
    if (from === to && type !== 'sequence') fail('只有 sequence 允许自调用（from 与 to 相同）', at);
    const next = { from, to };
    const label = textField(edge.label, 'label', 40, at);
    if (label !== '') next.label = label;
    if (edge.kind !== undefined && edge.kind !== null) {
      if (type !== 'sequence') fail('只有 sequence 的边使用 kind', at);
      if (!EDGE_KINDS.includes(edge.kind)) fail('kind 必须是 sync / async / return', at);
      next.kind = edge.kind;
    }
    const change = changeOf(edge.change, at);
    if (change !== undefined) {
      next.change = change;
      if (edge.evidence === undefined || edge.evidence === null) fail('带 change 的边必须给 evidence，指向 PR diff 里可见的一行', at);
      next.evidence = evidenceOf(edge.evidence, at, context);
    } else if (edge.evidence !== undefined && edge.evidence !== null) {
      fail('没有 change 的边不写 evidence', at);
    }
    return next;
  });

  if (!nodes.some((node) => node.change !== undefined) && !edges.some((edge) => edge.change !== undefined)) {
    fail('至少一个节点或边要标 change；只有上下文的图没有意义', where);
  }

  return {
    type,
    title,
    ...(caption !== '' ? { caption } : {}),
    nodes,
    edges,
    ...(groups.length > 0 ? { groups } : {}),
  };
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，22 个测试。

- [ ] **Step 5: Commit**

```sh
git add diagram-model.js tests/diagram-model.test.js
git commit -m "feat(diagram): validate the diagram structure and its evidence" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3 修订：质量审查后的修正

质量审查用约 90 个探针实测：模型可控的畸形输入全部落在 `DiagramError`，规则与设计一致。要修的是两条报错文案，它们是模型最常撞上的拒绝，直接决定修复循环的次数；顺带采纳几条小的。

**Files:**
- Modify: `diagram-model.js`
- Modify: `tests/diagram-model.test.js`

改了什么：

- 判定字样的报错带上命中的词：「对调用方没有影响」被拒时，模型要知道是哪个词触发的。
- hunk 范围为空时分两种情况说：文件只有另一侧的行（删除的文件误用 `line`、新增的文件误用 `baseLine`），还是文件根本没有可引用的行。
- `evidence` 不是对象、`group` 不是字符串时给出直接的提示；`groups: []`、`kind: ''` 这类空默认值当作没写。
- 节点和边的 change / evidence 绑定提取成 `changeAndEvidenceOf`。
- 长度报错带上当前长度；`line` / `baseLine` 都没给时提示各自该用在哪种元素上。
- 测试夹具里的 `emphasis` 挪到未改动的节点上，和规范「不叠在带 change 的元素上」一致。

- [ ] **Step 1: 改测试**

`tests/diagram-model.test.js` 里 `architectureSpec()` 的 `ledger` 节点去掉 `emphasis: true,`，`orders` 节点加上：

```js
      { id: 'ledger', label: 'Ledger service', note: '新增的账本服务。', change: 'added', evidence: { path: 'src/ledger.ts', line: 2 } },
      { id: 'audit', label: 'Audit service', change: 'removed', evidence: { path: 'src/audit.ts', baseLine: 1 } },
      { id: 'orders', label: 'Orders', sublabel: 'PostgreSQL', emphasis: true },
```

「validateDiagram returns the normalized spec for a valid view」里的 `assert.equal(spec.nodes[1].emphasis, true);` 改成 `assert.equal(spec.nodes[3].emphasis, true);`。

文件末尾追加四个测试：

```js
test('malformed shapes are reported as DiagramError, never as crashes', () => {
  const malformed = [
    [],
    null,
    { ...architectureSpec(), nodes: [null] },
    { ...architectureSpec(), edges: [{}] },
    { ...architectureSpec(), groups: {} },
    { ...architectureSpec(), nodes: [{ id: 'checkout', label: 'Checkout API', change: 'modified', evidence: 'src/checkout.ts:11' }] },
  ];
  for (const raw of malformed) {
    assert.throws(() => validate(raw), DiagramError, JSON.stringify(raw));
  }
});

test('the verdict message names the word that tripped', () => {
  const nodes = architectureSpec().nodes;
  assert.throws(
    () => validate({ ...architectureSpec(), nodes: [{ ...nodes[0], note: '对调用方没有影响' }] }),
    /note 含有判定字样「没有影响」/,
  );
  assert.throws(() => validate({ ...architectureSpec(), title: 'SAFE MODE' }), /title 含有判定字样「SAFE」/);
});

test('evidence on the wrong side of a new or deleted file says which side to use', () => {
  assert.throws(
    () => validate({ ...architectureSpec(), nodes: [{ id: 'audit', label: 'Audit service', change: 'removed', evidence: { path: 'src/audit.ts', line: 2 } }] }),
    /src\/audit\.ts 的 diff 只有旧侧的行；被删除的元素请改用 baseLine/,
  );
  assert.throws(
    () => validate({ ...architectureSpec(), nodes: [{ id: 'ledger', label: 'Ledger service', change: 'added', evidence: { path: 'src/ledger.ts', baseLine: 1 } }] }),
    /src\/ledger\.ts 的 diff 只有新侧的行；新增或修改的元素请改用 line/,
  );
});

test('empty optional fields count as absent', () => {
  const nodes = architectureSpec().nodes;
  const spec = validate({
    type: 'sequence',
    title: '时序',
    caption: '   ',
    groups: [],
    nodes: [{ id: 'checkout', label: 'Checkout API', change: '', group: '' }],
    edges: [{ from: 'checkout', to: 'checkout', kind: '', change: 'modified', evidence: { path: 'src/checkout.ts', line: 11 } }],
  });
  assert.equal('caption' in spec, false);
  assert.equal('groups' in spec, false);
  assert.equal('change' in spec.nodes[0], false);
  assert.equal('group' in spec.nodes[0], false);
  assert.equal('kind' in spec.edges[0], false);
  // An id is trimmed before it is compared with the others.
  assert.throws(() => validate({ ...architectureSpec(), nodes: [nodes[0], { ...nodes[3], id: ' checkout ' }] }), /节点 id 重复：checkout/);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL。「names the word that tripped」「says which side to use」「empty optional fields」三个新测试失败；「malformed shapes」在旧实现下也会通过（字符串 `evidence` 原本就抛 `DiagramError`），它是回归保护。其余原有测试不应受夹具改动影响。

- [ ] **Step 3: 改实现**

`diagram-model.js` 里把 `textField` 整个函数换成：

```js
/** One text field: trimmed, bounded and free of verdict words. Empty when optional and absent. */
function textField(value, field, max, where, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(`${field} 不能为空`, where);
    return '';
  }
  if (typeof value !== 'string') fail(`${field} 必须是字符串`, where);
  const trimmed = value.trim();
  if (required && trimmed === '') fail(`${field} 不能为空`, where);
  if (trimmed.length > max) fail(`${field} 超过 ${max} 字（现在 ${trimmed.length} 字）`, where);
  const hit = VERDICT.exec(trimmed);
  if (hit !== null) fail(`${field} 含有判定字样「${hit[0]}」；变更图只做定向，不写可合并、无风险这类结论`, where);
  return trimmed;
}
```

把文件末尾的 `evidenceOf` 和 `validateDiagram` 两个函数整体换成下面的三个函数（`changeAndEvidenceOf` 是新提取的）：

```js
/** The evidence line must fall inside a hunk the PR diff shows for that file. */
function evidenceOf(raw, where, context) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('evidence 必须是对象 { path, line } 或 { path, baseLine }', where);
  }
  const filePath = typeof raw.path === 'string' ? raw.path.trim() : '';
  if (filePath === '') fail('evidence.path 不能为空', where);
  if (!context.changedFiles.has(filePath)) fail(`evidence.path 不是本次变更的文件：${filePath}`, where);
  const diff = context.diffFiles.get(filePath);
  if (diff === undefined || diff.binary === true || typeof diff.text !== 'string' || diff.text === '') {
    fail(`${filePath} 没有可核对的 diff，换一个有 diff 的变更文件作证据`, where);
  }
  const hasLine = raw.line !== undefined && raw.line !== null;
  const hasBaseLine = raw.baseLine !== undefined && raw.baseLine !== null;
  if (hasLine === hasBaseLine) fail('evidence 的 line 与 baseLine 必须给且只给一个（新增或修改用 line，删除用 baseLine）', where);
  const field = hasLine ? 'line' : 'baseLine';
  const side = hasLine ? 'head' : 'base';
  const value = raw[field];
  if (!Number.isInteger(value) || value < 1) fail(`evidence.${field} 必须是 ≥ 1 的整数`, where);
  const ranges = diffHunkRanges(diff.text);
  const shown = ranges[side];
  if (!shown.some(([start, end]) => value >= start && value <= end)) {
    if (shown.length === 0 && ranges[hasLine ? 'base' : 'head'].length > 0) {
      fail(`${filePath} 的 diff 只有${hasLine ? '旧' : '新'}侧的行；${hasLine ? '被删除的元素请改用 baseLine' : '新增或修改的元素请改用 line'}`, where);
    }
    const listed = shown.map(([start, end]) => `${start}–${end}`).join('、');
    fail(listed === ''
      ? `${filePath} 没有可核对的 diff，换一个有 diff 的变更文件作证据`
      : `evidence.${field} ${value} 不在该文件 diff 的${hasLine ? '新侧' : '旧侧'} hunk 范围内（${listed}）`, where);
  }
  return hasLine ? { path: filePath, line: value } : { path: filePath, baseLine: value };
}

/** The change mark and its evidence come together or not at all. `kind` names the element in errors. */
function changeAndEvidenceOf(element, at, context, kind) {
  const change = changeOf(element.change, at);
  const hasEvidence = element.evidence !== undefined && element.evidence !== null;
  if (change === undefined) {
    if (hasEvidence) fail(`没有 change 的${kind}不写 evidence`, at);
    return {};
  }
  if (!hasEvidence) fail(`带 change 的${kind}必须给 evidence，指向 PR diff 里可见的一行`, at);
  return { change, evidence: evidenceOf(element.evidence, at, context) };
}

/**
 * Validate one view's diagram against the DiagramSpec contract and the PR diff.
 * `context` is { diffFiles, changedFiles }. Returns the normalized spec: trimmed text,
 * absent optional fields left out.
 */
export function validateDiagram(raw, context, where = '') {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('图结构必须是对象', where);
  if (!DIAGRAM_TYPES.includes(raw.type)) fail(`type 必须是 ${DIAGRAM_TYPES.join(' / ')}`, where);
  const type = raw.type;
  const title = textField(raw.title, 'title', 80, where, { required: true });
  const caption = textField(raw.caption, 'caption', 300, where);
  if (!Array.isArray(raw.nodes)) fail('nodes 必须是数组', where);
  if (raw.nodes.length < 1 || raw.nodes.length > DIAGRAM_LIMITS.maxNodes) {
    fail(`节点数量须在 1–${DIAGRAM_LIMITS.maxNodes} 之间`, where);
  }
  if (!Array.isArray(raw.edges)) fail('edges 必须是数组', where);
  if (raw.edges.length > DIAGRAM_LIMITS.maxEdges) fail(`边不能超过 ${DIAGRAM_LIMITS.maxEdges} 条`, where);

  const groups = [];
  // An empty list is what a model emits for "no groups"; it counts as absent.
  if (raw.groups !== undefined && raw.groups !== null && raw.groups !== '') {
    if (!Array.isArray(raw.groups)) fail('groups 必须是数组', where);
    if (raw.groups.length > 0 && type !== 'architecture') fail('只有 architecture 使用 groups', where);
    if (raw.groups.length > DIAGRAM_LIMITS.maxGroups) fail(`groups 不能超过 ${DIAGRAM_LIMITS.maxGroups} 个`, where);
    const seen = new Set();
    raw.groups.forEach((group, index) => {
      const at = `${where}/groups[${index}]`;
      const id = idOf(group?.id, at);
      if (seen.has(id)) fail(`group id 重复：${id}`, at);
      seen.add(id);
      groups.push({ id, label: textField(group.label, 'label', 40, at, { required: true }) });
    });
  }
  const groupIds = new Set(groups.map((group) => group.id));

  const nodeIds = new Set();
  const nodes = raw.nodes.map((node, index) => {
    const id = idOf(node?.id, `${where}/nodes[${index}]`);
    const at = `${where}/nodes[${index}]（${id}）`;
    if (nodeIds.has(id)) fail(`节点 id 重复：${id}`, at);
    nodeIds.add(id);
    const next = { id, label: textField(node.label, 'label', 60, at, { required: true }) };
    const sublabel = textField(node.sublabel, 'sublabel', 80, at);
    if (sublabel !== '') next.sublabel = sublabel;
    const note = textField(node.note, 'note', 300, at);
    if (note !== '') next.note = note;
    Object.assign(next, changeAndEvidenceOf(node, at, context, '节点'));
    if (optionalFlag(node.emphasis, 'emphasis', at)) next.emphasis = true;
    if (node.group !== undefined && node.group !== null && typeof node.group !== 'string') fail('group 必须是字符串', at);
    const group = typeof node.group === 'string' ? node.group.trim() : '';
    if (group !== '') {
      if (type !== 'architecture') fail('只有 architecture 的节点使用 group', at);
      if (!groupIds.has(group)) fail(`group 引用了不存在的分组：${group}`, at);
      next.group = group;
    }
    return next;
  });

  const edges = raw.edges.map((edge, index) => {
    for (const end of ['from', 'to']) {
      if (typeof edge?.[end] !== 'string' || !nodeIds.has(edge[end].trim())) {
        fail(`${end} 引用了不存在的节点：${String(edge?.[end])}`, `${where}/edges[${index}]`);
      }
    }
    const from = edge.from.trim();
    const to = edge.to.trim();
    const at = `${where}/edges[${index}]（${from}→${to}）`;
    if (from === to && type !== 'sequence') fail('只有 sequence 允许自调用（from 与 to 相同）', at);
    const next = { from, to };
    const label = textField(edge.label, 'label', 40, at);
    if (label !== '') next.label = label;
    if (edge.kind !== undefined && edge.kind !== null && edge.kind !== '') {
      if (type !== 'sequence') fail('只有 sequence 的边使用 kind', at);
      if (!EDGE_KINDS.includes(edge.kind)) fail('kind 必须是 sync / async / return', at);
      next.kind = edge.kind;
    }
    Object.assign(next, changeAndEvidenceOf(edge, at, context, '边'));
    return next;
  });

  if (!nodes.some((node) => node.change !== undefined) && !edges.some((edge) => edge.change !== undefined)) {
    fail('至少一个节点或边要标 change；只有上下文的图没有意义', where);
  }

  return {
    type,
    title,
    ...(caption !== '' ? { caption } : {}),
    nodes,
    edges,
    ...(groups.length > 0 ? { groups } : {}),
  };
}
```

文件其余部分（import、常量、`DiagramError`、`fail`、`changeOf`、`optionalFlag`、`idOf`、门槛的两个函数）不动。

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，26 个测试。

再跑全量：`node scripts/stamp.js --check && node --test tests/*.test.js`，Expected: 全部通过，274 个。

- [ ] **Step 5: Commit**

```sh
git add diagram-model.js tests/diagram-model.test.js
git commit -m "fix(diagram): make diagram validation errors name their cause" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4: 提交级校验与派生

**Files:**
- Modify: `diagram-model.js`
- Modify: `tests/diagram-model.test.js`

- [ ] **Step 1: 写失败的测试**

import 里加上 `diagramChanges`、`diagramReasonOf`、`diagramSatisfied`、`validateDiagramInput`：

```js
import {
  CHANGE_STATUSES,
  DiagramError,
  assessMateriality,
  classifyPath,
  diagramChanges,
  diagramReasonOf,
  diagramSatisfied,
  validateDiagram,
  validateDiagramInput,
} from '../diagram-model.js';
```

文件末尾追加：

```js
test('validateDiagramInput checks the submission around the views', () => {
  const view = (overrides = {}) => (
    { id: 'flow', type: 'architecture', title: '结算链路', diagram: architectureSpec(), ...overrides }
  );
  const input = validateDiagramInput({ title: '账本接入', summary: ' 看这里 ', views: [view()] }, CONTEXT);
  assert.deepEqual(input, {
    title: '账本接入',
    summary: '看这里',
    views: [{ id: 'flow', type: 'architecture', title: '结算链路', caption: '', spec: validate(architectureSpec()) }],
  });
  assert.throws(() => validateDiagramInput({ title: 't', views: [] }, CONTEXT), /views 须有 1–4 张/);
  assert.throws(() => validateDiagramInput({ title: 't', views: [view(), view()] }, CONTEXT), /视图 id 重复：flow/);
  assert.throws(() => validateDiagramInput({ title: 't', views: [view({ type: 'sequence' })] }, CONTEXT), /不一致/);
  assert.throws(
    () => validateDiagramInput({ views: [view()] }, CONTEXT),
    (error) => error instanceof DiagramError && error.where === 'title',
  );
  assert.deepEqual(CHANGE_STATUSES, ['added', 'modified', 'removed']);
});

test('validateDiagramInput reports every broken view in one message', () => {
  const broken = (id, line) => ({
    id,
    type: 'architecture',
    title: '结算链路',
    diagram: {
      ...architectureSpec(),
      nodes: [{ id: 'checkout', label: 'Checkout API', change: 'modified', evidence: { path: 'src/checkout.ts', line } }],
    },
  });
  assert.throws(
    () => validateDiagramInput({ title: 't', views: [broken('a', 99), broken('b', 98)] }, CONTEXT),
    (error) => error instanceof DiagramError
      && error.where === ''
      && error.message === [
        'views/a/nodes[0]（checkout）：evidence.line 99 不在该文件 diff 的新侧 hunk 范围内（10–14）',
        'views/b/nodes[0]（checkout）：evidence.line 98 不在该文件 diff 的新侧 hunk 范围内（10–14）',
      ].join('\n'),
  );
});

test('diagramReasonOf requires a real reason', () => {
  assert.equal(diagramReasonOf(' 没有结构性变化 '), '没有结构性变化');
  assert.throws(() => diagramReasonOf(''), /reason 不能为空/);
  assert.throws(() => diagramReasonOf('可以合并'), /判定字样/);
});

test('diagramChanges lists nodes before edges, each with the line to open', () => {
  assert.deepEqual(diagramChanges(validate(architectureSpec())), [
    { subject: 'Checkout API', nodeId: 'checkout', change: 'modified', path: 'src/checkout.ts', line: 11, side: 'head' },
    { subject: 'Ledger service', nodeId: 'ledger', change: 'added', path: 'src/ledger.ts', line: 2, side: 'head' },
    { subject: 'Audit service', nodeId: 'audit', change: 'removed', path: 'src/audit.ts', line: 1, side: 'base' },
    { subject: 'Checkout API → Ledger service', nodeId: null, change: 'added', path: 'src/checkout.ts', line: 11, side: 'head' },
    { subject: 'Checkout API → Audit service', nodeId: null, change: 'removed', path: 'src/checkout.ts', line: 12, side: 'base' },
  ]);
  assert.deepEqual(diagramChanges(null), []);
});

test('diagramSatisfied follows the gate decision, the status and the head', () => {
  const diagram = (overrides = {}) => (
    { gate: { decision: 'material', reasons: ['material-change'], forced: false }, status: 'pending', headSha: 'abc', ...overrides }
  );
  assert.equal(diagramSatisfied(null, 'abc'), true, 'nothing planned');
  assert.equal(diagramSatisfied(diagram({ gate: { decision: 'immaterial', reasons: [], forced: false } }), 'abc'), true);
  assert.equal(diagramSatisfied(diagram(), 'abc'), false);
  assert.equal(diagramSatisfied(diagram({ status: 'done' }), 'abc'), true);
  assert.equal(diagramSatisfied(diagram({ status: 'not-applicable' }), 'abc'), true);
  assert.equal(diagramSatisfied(diagram({ status: 'done', headSha: 'old' }), 'abc'), false);
  assert.equal(diagramSatisfied(diagram({ status: 'error' }), 'abc'), false);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL，import 报缺少 `CHANGE_STATUSES`、`diagramChanges` 等导出。

- [ ] **Step 3: 实现**

`diagram-model.js` 末尾追加：

```js
/**
 * Validate one review_update_diagram submission into what the round stores. Every view is
 * checked, so one round of repair can fix several broken views at once.
 */
export function validateDiagramInput(input, context) {
  const title = textField(input?.title, 'title', 160, 'title', { required: true });
  const summary = textField(input?.summary, 'summary', 1200, 'summary');
  const views = input?.views;
  if (!Array.isArray(views) || views.length < 1 || views.length > DIAGRAM_LIMITS.maxViews) {
    fail(`views 须有 1–${DIAGRAM_LIMITS.maxViews} 张`, 'views');
  }
  const seen = new Set();
  const problems = [];
  const validated = views.flatMap((view, index) => {
    try {
      const id = idOf(view?.id, `views[${index}]/id`);
      if (seen.has(id)) fail(`视图 id 重复：${id}`, `views[${index}]/id`);
      seen.add(id);
      if (!DIAGRAM_TYPES.includes(view.type)) fail(`type 必须是 ${DIAGRAM_TYPES.join(' / ')}`, `views[${index}]/type`);
      const at = `views/${id}`;
      const viewTitle = textField(view.title, 'title', 80, `${at}/title`, { required: true });
      const caption = textField(view.caption, 'caption', 300, `${at}/caption`);
      const spec = validateDiagram(view.diagram, context, at);
      if (spec.type !== view.type) fail(`diagram.type（${spec.type}）与视图 type（${view.type}）不一致`, `${at}/diagram`);
      return [{ id, type: view.type, title: viewTitle, caption, spec }];
    } catch (error) {
      if (!(error instanceof DiagramError)) throw error;
      problems.push(error.where === '' ? error.message : `${error.where}：${error.message}`);
      return [];
    }
  });
  if (problems.length > 0) fail(problems.join('\n'), '');
  return { title, summary, views: validated };
}

/** The not-applicable reason: required, bounded and free of verdict words. */
export function diagramReasonOf(value) {
  return textField(value, 'reason', DIAGRAM_LIMITS.maxReasonChars, 'reason', { required: true });
}

/**
 * Flat list of the changed elements for the panel: nodes first, then edges, each in array
 * order, each with the diff line to open.
 */
export function diagramChanges(spec) {
  const labelOf = new Map((spec?.nodes ?? []).map((node) => [node.id, node.label]));
  const row = (subject, nodeId, element) => ({
    subject,
    nodeId,
    change: element.change,
    path: element.evidence.path,
    line: element.evidence.line ?? element.evidence.baseLine,
    side: element.evidence.line === undefined ? 'base' : 'head',
  });
  const rows = [];
  for (const node of spec?.nodes ?? []) {
    if (node.change === undefined || node.evidence === undefined) continue;
    rows.push(row(node.label, node.id, node));
  }
  for (const edge of spec?.edges ?? []) {
    if (edge.change === undefined || edge.evidence === undefined) continue;
    rows.push(row(`${labelOf.get(edge.from) ?? edge.from} → ${labelOf.get(edge.to) ?? edge.to}`, null, edge));
  }
  return rows;
}

/**
 * Whether the round's diagram requirement is met. Nothing planned counts as met; a planned
 * diagram is met once it was written, or judged not applicable, for this head.
 */
export function diagramSatisfied(diagram, headSha) {
  if (diagram === null || diagram === undefined) return true;
  if (diagram.gate?.decision !== 'material') return true;
  if (diagram.status !== 'done' && diagram.status !== 'not-applicable') return false;
  return diagram.headSha === headSha;
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，31 个测试。

- [ ] **Step 5: Commit**

```sh
git add diagram-model.js tests/diagram-model.test.js
git commit -m "feat(diagram): validate submissions and derive the change list" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4 补充：质量审查后的加固

质量审查确认聚合、畸形输入和完成判定都正确。要加固的是「恢复出来的缓存数据」这条路：`diagramChanges` 会在序列化时对每张恢复出来的视图调用，而 Task 5 的清洗只保证 `nodes` / `edges` 是数组，不保证元素是对象——一个损坏的元素会让整份面板负载失败。顺带修两处文案和一处死代码。

**Files:**
- Modify: `diagram-model.js`
- Modify: `tests/diagram-model.test.js`

改了什么：

- `diagramChanges` 做成全函数：`nodes` / `edges` 不是数组就当空；元素不是对象、没有 `change`、或 `evidence` 不是带 `path` 的对象，就不出行。
- 视图的 `diagram.type` 缺失时，在进 `validateDiagram` 之前先点名 `diagram.type`，不让模型误以为是视图的 `type` 写错。
- 逐视图错误里的 `error.where === '' ? … : …` 是死代码（那里的 `where` 一定非空），去掉。
- 「views 须有 1–4 张」在工具层会读成「views：views 须有 1–4 张」，改成「须有 1–4 张视图」。
- 模块头注释补上提交级校验和完成判定两项职责。

- [ ] **Step 1: 改测试**

「validateDiagramInput checks the submission around the views」里的 `assert.throws(() => validateDiagramInput({ title: 't', views: [] }, CONTEXT), /views 须有 1–4 张/);` 改成：

```js
  assert.throws(() => validateDiagramInput({ title: 't', views: [] }, CONTEXT), /须有 1–4 张视图/);
```

文件末尾追加四个测试：

```js
test('validateDiagramInput names the inner diagram.type when it is missing', () => {
  const view = (overrides = {}) => (
    { id: 'flow', type: 'architecture', title: '结算链路', diagram: architectureSpec(), ...overrides }
  );
  assert.throws(
    () => validateDiagramInput({ title: 't', views: [view({ diagram: { ...architectureSpec(), type: undefined } })] }, CONTEXT),
    /views\/flow\/diagram：diagram\.type 必须是/,
  );
  assert.throws(
    () => validateDiagramInput({ title: 't', views: [view({ diagram: null })] }, CONTEXT),
    /views\/flow\/diagram：diagram\.type 必须是/,
  );
});

test('validateDiagramInput reports only DiagramError for malformed submissions', () => {
  for (const input of [null, [], 'x', { title: 't', views: [null] }, { title: 't', views: [5] }]) {
    assert.throws(() => validateDiagramInput(input, CONTEXT), DiagramError, JSON.stringify(input));
  }
});

test('diagramChanges skips malformed elements instead of throwing', () => {
  assert.deepEqual(diagramChanges({ nodes: {}, edges: [] }), []);
  assert.deepEqual(diagramChanges({ nodes: [null, { id: 'a', label: 'A', change: 'added', evidence: null }], edges: [null] }), []);
  assert.deepEqual(diagramChanges({ nodes: [], edges: [{ from: 'a', to: 'b', change: 'added' }] }), []);
});

test('diagramSatisfied stays unmet for a malformed planned diagram', () => {
  assert.equal(diagramSatisfied({}, 'abc'), true, 'no gate means nothing was planned');
  assert.equal(diagramSatisfied({ gate: { decision: 'material' }, status: 'weird' }, 'abc'), false);
  assert.equal(diagramSatisfied({ gate: { decision: 'material' }, status: 'done' }, 'abc'), false);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL。「names the inner diagram.type」两条（现在报的是 `type 必须是`，不是 `diagram.type 必须是`）；「skips malformed elements」（现在抛 `TypeError`）；「checks the submission around the views」里改过的那条正则。其余新测试对现有实现应当已经成立。

- [ ] **Step 3: 改实现**

`diagram-model.js` 的文件头注释换成：

```js
/**
 * Change-diagram model: the materiality gate, the DiagramSpec contract and its validation,
 * the submission-level validation around the views, the derived change list and the
 * round-completion check. Pure functions, no host imports.
 *
 * A diagram orients the reviewer — what changed and where it propagates — and is never a
 * verdict. Every changed element cites a line the PR diff actually shows.
 */
```

把 `validateDiagramInput` 和 `diagramChanges` 两个函数整体换成（`diagramReasonOf` 在两者之间，不动）：

```js
/**
 * Validate one review_update_diagram submission into what the round stores. Every view is
 * checked, so one round of repair can fix several broken views at once.
 */
export function validateDiagramInput(input, context) {
  const title = textField(input?.title, 'title', 160, 'title', { required: true });
  const summary = textField(input?.summary, 'summary', 1200, 'summary');
  const views = input?.views;
  if (!Array.isArray(views) || views.length < 1 || views.length > DIAGRAM_LIMITS.maxViews) {
    fail('须有 1–4 张视图', 'views');
  }
  const seen = new Set();
  const problems = [];
  const validated = views.flatMap((view, index) => {
    try {
      const id = idOf(view?.id, `views[${index}]/id`);
      if (seen.has(id)) fail(`视图 id 重复：${id}`, `views[${index}]/id`);
      seen.add(id);
      if (!DIAGRAM_TYPES.includes(view.type)) fail(`type 必须是 ${DIAGRAM_TYPES.join(' / ')}`, `views[${index}]/type`);
      const at = `views/${id}`;
      const viewTitle = textField(view.title, 'title', 80, `${at}/title`, { required: true });
      const caption = textField(view.caption, 'caption', 300, `${at}/caption`);
      // Name the inner field first: a missing diagram.type would otherwise read as a wrong view.type.
      if (!DIAGRAM_TYPES.includes(view.diagram?.type)) {
        fail(`diagram.type 必须是 ${DIAGRAM_TYPES.join(' / ')}，与视图的 type 一致`, `${at}/diagram`);
      }
      const spec = validateDiagram(view.diagram, context, at);
      if (spec.type !== view.type) fail(`diagram.type（${spec.type}）与视图 type（${view.type}）不一致`, `${at}/diagram`);
      return [{ id, type: view.type, title: viewTitle, caption, spec }];
    } catch (error) {
      if (!(error instanceof DiagramError)) throw error;
      problems.push(`${error.where}：${error.message}`);
      return [];
    }
  });
  if (problems.length > 0) fail(problems.join('\n'), '');
  return { title, summary, views: validated };
}
```

```js
/**
 * Flat list of the changed elements for the panel: nodes first, then edges, each in array
 * order, each with the diff line to open. Tolerates restored specs with malformed elements:
 * an element that is not an object, or whose change or evidence is incomplete, yields no row.
 */
export function diagramChanges(spec) {
  const nodes = Array.isArray(spec?.nodes) ? spec.nodes : [];
  const edges = Array.isArray(spec?.edges) ? spec.edges : [];
  const labelOf = new Map(nodes.filter((node) => typeof node?.id === 'string').map((node) => [node.id, node.label]));
  const changed = (element) => element !== null && typeof element === 'object'
    && typeof element.change === 'string' && element.change !== ''
    && element.evidence !== null && typeof element.evidence === 'object'
    && typeof element.evidence.path === 'string' && element.evidence.path !== '';
  const row = (subject, nodeId, element) => ({
    subject,
    nodeId,
    change: element.change,
    path: element.evidence.path,
    line: element.evidence.line ?? element.evidence.baseLine,
    side: element.evidence.line === undefined ? 'base' : 'head',
  });
  const rows = [];
  for (const node of nodes) {
    if (!changed(node)) continue;
    rows.push(row(node.label, node.id, node));
  }
  for (const edge of edges) {
    if (!changed(edge)) continue;
    rows.push(row(`${labelOf.get(edge.from) ?? edge.from} → ${labelOf.get(edge.to) ?? edge.to}`, null, edge));
  }
  return rows;
}
```

文件其余部分不动。

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，35 个测试。

再跑全量：`node scripts/stamp.js --check && node --test tests/*.test.js`，Expected: 全部通过，283 个。

- [ ] **Step 5: Commit**

```sh
git add diagram-model.js tests/diagram-model.test.js
git commit -m "fix(diagram): make the change list tolerate restored specs" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 5: 恢复时的清洗

**Files:**
- Modify: `diagram-model.js`
- Modify: `tests/diagram-model.test.js`

- [ ] **Step 1: 写失败的测试**

import 里加上 `sanitizeDiagram`。文件末尾追加：

```js
test('sanitizeDiagram keeps a sound diagram and turns the rest into explicit states', () => {
  assert.equal(sanitizeDiagram(null), null);
  const sound = { id: 'flow', type: 'architecture', title: 'Flow', caption: 'c', spec: { type: 'architecture', title: 'Flow', nodes: [], edges: [] } };
  const stored = {
    gate: { decision: 'material', reasons: ['material-change'], forced: false },
    status: 'done',
    error: null,
    headSha: 'abc',
    title: 'T',
    summary: 'S',
    reason: '',
    views: [
      sound,
      { id: 'wrongtype', type: 'architecture', title: 'Wrong', spec: { type: 'erd', title: 'X', nodes: [], edges: [] } },
      { id: 'noshape', type: 'erd', title: 'No shape' },
      { id: 'badelement', type: 'erd', title: 'Bad element', spec: { type: 'erd', title: 'X', nodes: [null], edges: [] } },
    ],
    updatedAt: 5,
    source: 'model',
  };
  const restored = sanitizeDiagram(stored);
  assert.deepEqual(restored, { ...stored, views: [sound] });
  const noViews = sanitizeDiagram({ ...stored, views: stored.views.slice(1) });
  assert.equal(noViews.status, 'error');
  assert.match(noViews.error, /没有可显示的视图/);
  const interrupted = sanitizeDiagram({ ...stored, status: 'running' });
  assert.equal(interrupted.status, 'error');
  assert.match(interrupted.error, /应用重启/);
  assert.equal(sanitizeDiagram({ ...stored, status: 'weird' }).status, 'error');
  assert.deepEqual(sanitizeDiagram({ status: 'pending' }).gate, { decision: 'immaterial', reasons: [], forced: false });
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL，报 `'sanitizeDiagram' is not a function` 或缺少导出。

- [ ] **Step 3: 实现**

`diagram-model.js` 的 `DIAGRAM_LIMITS` 之后加一个常量：

```js
export const DIAGRAM_STATUSES = Object.freeze(['pending', 'running', 'done', 'not-applicable', 'error']);
```

文件末尾追加：

```js
/**
 * One persisted diagram, tolerating missing or malformed fields. Views whose spec lost its
 * shape are dropped. A status that no longer holds becomes an explicit error, never a silent pass.
 * Evidence is not re-checked here: the diff is not available on restore, and a later tightening
 * of the rules must not invalidate diagrams that were accepted when they were written.
 */
export function sanitizeDiagram(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const gate = {
    decision: raw.gate?.decision === 'material' ? 'material' : 'immaterial',
    reasons: Array.isArray(raw.gate?.reasons) ? raw.gate.reasons.filter((reason) => typeof reason === 'string') : [],
    forced: raw.gate?.forced === true,
  };
  const views = (Array.isArray(raw.views) ? raw.views : [])
    .filter((view) => view !== null && typeof view === 'object'
      && DIAGRAM_TYPES.includes(view.type)
      && typeof view.id === 'string' && view.id !== ''
      && typeof view.title === 'string'
      && view.spec !== null && typeof view.spec === 'object'
      && view.spec.type === view.type
      && Array.isArray(view.spec.nodes) && Array.isArray(view.spec.edges)
      && [...view.spec.nodes, ...view.spec.edges].every((element) => element !== null && typeof element === 'object'))
    .map((view) => ({
      id: view.id,
      type: view.type,
      title: view.title,
      caption: typeof view.caption === 'string' ? view.caption : '',
      spec: view.spec,
    }));
  let status = DIAGRAM_STATUSES.includes(raw.status) ? raw.status : 'error';
  let error = typeof raw.error === 'string' ? raw.error : null;
  if (status === 'running') {
    status = 'error';
    error = '应用重启，变更图生成中断';
  } else if (status === 'done' && views.length === 0) {
    status = 'error';
    error = '变更图数据损坏，没有可显示的视图';
  }
  return {
    gate,
    status,
    error,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    views,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    source: 'model',
  };
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，36 个测试。

- [ ] **Step 5: Commit**

```sh
git add diagram-model.js tests/diagram-model.test.js
git commit -m "feat(diagram): sanitize a persisted diagram" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 5 修订：质量审查后的修正

质量审查用 12 万个模糊输入实测：零抛错、输出形状可靠。要修的是一个没写明的设计角落和几处小的。

**Files:**
- Modify: `diagram-model.js`
- Modify: `tests/diagram-model.test.js`

改了什么：

- 缺 `gate` 时按 `material` 读。未启用变更图的数据是 `null`，一个对象缺 `gate` 只能是门槛结果丢了；按「不出图」读会让同轮重试时出图要求悄悄消失。设计文档 §10 已同步。
- 视图 id 重复的只保留第一张（阶段 2 的面板会拿 `views[].id` 当页签和 React key）。
- 状态不在枚举内时给一句文案「变更图状态未知」，不再是一个没有说明的错误状态；`raw` 是数组时返回 `null`。
- 过滤条件提取成 `isSoundView`；注释写明「元素内容不检查，消费方兜底」这个契约；「应用重启，变更图生成中断。」补上句号，和宿主现有文案一致。

- [ ] **Step 1: 改测试**

`tests/diagram-model.test.js` 的「sanitizeDiagram keeps a sound diagram and turns the rest into explicit states」里，把：

```js
  assert.equal(sanitizeDiagram(null), null);
```

改成：

```js
  assert.equal(sanitizeDiagram(null), null);
  assert.equal(sanitizeDiagram([]), null, 'an array is not a diagram');
```

把：

```js
  assert.equal(sanitizeDiagram({ ...stored, status: 'weird' }).status, 'error');
  assert.deepEqual(sanitizeDiagram({ status: 'pending' }).gate, { decision: 'immaterial', reasons: [], forced: false });
});
```

改成：

```js
  assert.equal(sanitizeDiagram({ ...stored, status: 'weird' }).status, 'error');
  assert.match(sanitizeDiagram({ ...stored, status: 'weird' }).error, /状态未知/);
  // A diagram that exists but lost its gate keeps the diagram requirement: "not enabled" is null.
  assert.deepEqual(sanitizeDiagram({ status: 'pending' }).gate, { decision: 'material', reasons: [], forced: false });
  assert.deepEqual(
    sanitizeDiagram({ ...stored, gate: { decision: 'immaterial', reasons: ['a', 5, null], forced: 'yes' } }).gate,
    { decision: 'immaterial', reasons: ['a'], forced: false },
  );
  // A repeated view id keeps its first view only.
  const twice = sanitizeDiagram({ ...stored, views: [sound, { ...sound }] });
  assert.deepEqual(twice.views.map((view) => view.id), ['flow']);
  const notApplicable = sanitizeDiagram({ ...stored, status: 'not-applicable', reason: '没有结构性变化', views: [] });
  assert.equal(notApplicable.status, 'not-applicable');
  assert.equal(notApplicable.reason, '没有结构性变化');
  const sloppy = sanitizeDiagram({ ...stored, title: 5, summary: null, reason: 7, updatedAt: '5', error: 42 });
  assert.deepEqual([sloppy.title, sloppy.summary, sloppy.reason, sloppy.updatedAt, sloppy.error], ['', '', '', 0, null]);
  assert.deepEqual(sanitizeDiagram({ ...stored, views: 'nope' }).views, []);
  assert.equal(sanitizeDiagram({ ...stored, views: 'nope' }).status, 'error');
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL。缺 `gate` 的那条（现在归 `immaterial`）、`sanitizeDiagram([])`（现在返回对象）、「状态未知」文案、视图 id 去重这几处断言失败；其余新断言对现有实现应当已经成立。

- [ ] **Step 3: 改实现**

`diagram-model.js` 的模块头注释换成：

```js
/**
 * Change-diagram model: the materiality gate, the DiagramSpec contract and its validation,
 * the submission-level validation around the views, the derived change list, the
 * round-completion check and the restore-time sanitizing. Pure functions, no host imports.
 *
 * A diagram orients the reviewer — what changed and where it propagates — and is never a
 * verdict. Every changed element cites a line the PR diff actually shows.
 */
```

把文件末尾的 `sanitizeDiagram`（连同它上面那段注释）整体换成下面两个函数：

```js
/** One view that kept its shape. Element contents are not checked; see `sanitizeDiagram`. */
function isSoundView(view) {
  return view !== null && typeof view === 'object'
    && DIAGRAM_TYPES.includes(view.type)
    && typeof view.id === 'string' && view.id !== ''
    && typeof view.title === 'string'
    && view.spec !== null && typeof view.spec === 'object'
    && view.spec.type === view.type
    && Array.isArray(view.spec.nodes) && Array.isArray(view.spec.edges)
    && [...view.spec.nodes, ...view.spec.edges].every((element) => element !== null && typeof element === 'object');
}

/**
 * One persisted diagram, tolerating missing or malformed fields. Views that lost their shape,
 * or repeat an id, are dropped. A status that no longer holds becomes an explicit error, never
 * a silent pass; a missing gate is read as material, because "not enabled" is null and a
 * diagram object without a gate only means the decision was lost. Evidence is not re-checked
 * here: the diff is not available on restore, and a later tightening of the rules must not
 * invalidate diagrams that were accepted when they were written. Element contents are not
 * checked either: consumers fall back to the id when a label is missing and skip evidence
 * that is not an object.
 */
export function sanitizeDiagram(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const knownDecision = raw.gate?.decision === 'material' || raw.gate?.decision === 'immaterial';
  const gate = {
    decision: knownDecision ? raw.gate.decision : 'material',
    reasons: Array.isArray(raw.gate?.reasons) ? raw.gate.reasons.filter((reason) => typeof reason === 'string') : [],
    forced: raw.gate?.forced === true,
  };
  const seen = new Set();
  const views = [];
  for (const view of Array.isArray(raw.views) ? raw.views : []) {
    if (!isSoundView(view) || seen.has(view.id)) continue;
    seen.add(view.id);
    views.push({
      id: view.id,
      type: view.type,
      title: view.title,
      caption: typeof view.caption === 'string' ? view.caption : '',
      spec: view.spec,
    });
  }
  const knownStatus = DIAGRAM_STATUSES.includes(raw.status);
  let status = knownStatus ? raw.status : 'error';
  let error = typeof raw.error === 'string' ? raw.error : (knownStatus ? null : '变更图状态未知');
  if (status === 'running') {
    status = 'error';
    error = '应用重启，变更图生成中断。';
  } else if (status === 'done' && views.length === 0) {
    status = 'error';
    error = '变更图数据损坏，没有可显示的视图';
  }
  return {
    gate,
    status,
    error,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    views,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    source: 'model',
  };
}
```

文件其余部分不动。

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，仍是 36 个测试（断言加在已有测试里）。

再跑全量：`node scripts/stamp.js --check && node --test tests/*.test.js`，Expected: 全部通过，284 个。

- [ ] **Step 5: Commit**

```sh
git add diagram-model.js tests/diagram-model.test.js
git commit -m "fix(diagram): keep the diagram requirement when the gate is lost" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 6: 出图规范

> 评审后修订：片段的最终版本以本文件「Task 6 修订」一节为准。

**Files:**
- Create: `prompts/fragments/diagram-rules.md`
- Modify: `prompts.js`（`FRAGMENT_NAMES`）
- Modify: `tests/diagram-model.test.js`

- [ ] **Step 1: 写失败的测试**

`tests/diagram-model.test.js` 末尾追加：

```js
test('the diagram rules fragment ships three examples that pass validation', () => {
  const rules = readFileSync(new URL('../prompts/fragments/diagram-rules.md', import.meta.url), 'utf8');
  const examples = [...rules.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => JSON.parse(match[1]));
  assert.deepEqual(examples.map((example) => example.type), ['architecture', 'sequence', 'erd']);
  for (const example of examples) validateDiagram(example, CONTEXT, `views/${example.type}`);
});
```

Run: `node --test tests/diagram-model.test.js`
Expected: FAIL，报找不到 `prompts/fragments/diagram-rules.md`。

- [ ] **Step 2: 写规范片段**

创建 `prompts/fragments/diagram-rules.md`。文件里只能有下面这三个 ` ```json ` 代码块，测试靠它们取示例。示例对应同一份改动：结算从同步写审计改为追加账本。

````markdown
## 出图规范

变更图给看审查结果的人定向：改了什么、影响传到哪、邻居是谁。它不是判定。`SAFE`、`LOW RISK`、`MERGEABLE`、`NO IMPACT`、`VERIFIED PR`、可以合并、可合并、无风险、没有影响，这些字样会被拒绝。

### 选图

按依赖切片，一般 1–3 张：

- 迁移、表、列、索引 → `erd`
- 服务、模块、队列的增减与关系 → `architecture`
- 调用顺序或多了一跳 → `sequence`

### 画法

- 一张图同时画改动前后。每个改动的元素标一次 `change`（`added` / `modified` / `removed`）；`removed` 留在原位。
- 未改动的元素只画让改动可读的一跳邻居：直接调用方、它写的存储、它离开的状态。至少一个元素带 `change`。
- `emphasis` 标在最先要看的 1–2 个元素上，不叠在带 `change` 的元素上。
- `label` 写代码里的名字；`sublabel` 写它的技术或角色；`note` 写这个元素改了什么、影响谁。
- 语言跟随审查语言。

### 证据

带 `change` 的节点和边都必须给 `evidence`：`path` 是本次变更的文件，`line` 是 PR diff 新侧可见的行号；元素被整个删除时用 `baseLine`（旧侧行号）。`line` 与 `baseLine` 只给一个。

### 三种图的语义

| 图种 | 节点 | 边 | 分组 |
|---|---|---|---|
| `architecture` | 服务、模块、存储、外部系统 | 调用或依赖，`from` 调用 `to` | 边界：区域、信任边界 |
| `sequence` | 参与者，按数组顺序从左到右 | 消息，按数组顺序自上而下；`from` 与 `to` 相同是自调用；`kind` 可写 `sync` / `async` / `return` | 不用 |
| `erd` | 实体：表、模型；列的变化写进 `note` | 关系，`label` 写基数 | 不用 |

### 限制

节点 1–24 个，边最多 48 条，分组最多 6 个。`id` 以字母开头，只含字母、数字、`_`、`-`，一张图内唯一。`label` 不超过 60 字，`title` 不超过 80 字，`note` 不超过 300 字。

### 示例

`architecture`：

```json
{
  "type": "architecture",
  "title": "结算链路",
  "caption": "结算从同步写审计改为追加账本",
  "nodes": [
    { "id": "checkout", "label": "Checkout API", "sublabel": "src/checkout.ts", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 11 } },
    { "id": "ledger", "label": "Ledger service", "note": "新增的账本服务，结算成功后追加一条记录。", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 2 } },
    { "id": "audit", "label": "Audit service", "change": "removed", "evidence": { "path": "src/audit.ts", "baseLine": 1 } },
    { "id": "orders", "label": "Orders", "sublabel": "PostgreSQL", "emphasis": true }
  ],
  "edges": [
    { "from": "checkout", "to": "orders", "label": "SQL tx" },
    { "from": "checkout", "to": "ledger", "label": "append entry", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 11 } },
    { "from": "checkout", "to": "audit", "label": "log event", "change": "removed", "evidence": { "path": "src/checkout.ts", "baseLine": 12 } }
  ],
  "groups": [{ "id": "prod", "label": "Production" }]
}
```

`sequence`：

```json
{
  "type": "sequence",
  "title": "结算请求时序",
  "caption": "结算多了一步账本写入，审计调用消失",
  "nodes": [
    { "id": "client", "label": "Client" },
    { "id": "checkout", "label": "Checkout API", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 13 } },
    { "id": "ledger", "label": "Ledger", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 2 } }
  ],
  "edges": [
    { "from": "client", "to": "checkout", "label": "POST /checkout" },
    { "from": "checkout", "to": "ledger", "label": "append(entry)", "kind": "async", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 11 } },
    { "from": "checkout", "to": "checkout", "label": "set ledgerRef", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 12 } },
    { "from": "checkout", "to": "client", "label": "201 Created", "kind": "return" }
  ]
}
```

`erd`：

```json
{
  "type": "erd",
  "title": "订单与账本",
  "nodes": [
    { "id": "orders", "label": "orders", "sublabel": "PostgreSQL", "note": "新增可空列 ledger_ref，回填后加外键。", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 12 } },
    { "id": "ledger_entries", "label": "ledger_entries", "note": "新表：每笔成功结算一行。", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 1 } },
    { "id": "audit_log", "label": "audit_log", "change": "removed", "evidence": { "path": "src/audit.ts", "baseLine": 2 } }
  ],
  "edges": [
    { "from": "orders", "to": "ledger_entries", "label": "1:N", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 4 } }
  ]
}
```

### 提交

用 `review_update_diagram` 一次整体替换：`{ number, revision, applicable: true, title, summary, views: [{ id, type, title, caption?, diagram }] }`，`diagram` 就是上面示例那样的结构。校验失败会以工具错误返回出错的位置和原因，改完整份重交。
````

- [ ] **Step 3: 登记片段**

`prompts.js` 的 `FRAGMENT_NAMES` 里 `'review-framework',` 后面加 `'diagram-rules'`：

```js
export const FRAGMENT_NAMES = [
  'review-framework',
  'diagram-rules',
  'language-zh', 'language-en', 'language-compact-zh', 'language-compact-en',
  'chat-file-contract', 'chat-overview-contract',
];
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js tests/prompts.test.js`
Expected: 两个文件都 PASS。

- [ ] **Step 5: Commit**

```sh
git add prompts/fragments/diagram-rules.md prompts.js tests/diagram-model.test.js
git commit -m "feat(prompts): add the change diagram rules" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 6 修订：质量审查后的补充

质量审查把校验器会拒绝的每一条规则列出来逐条对照片段。两条会直接吃掉修复循环：没有说「没有 `change` 的元素不写 `evidence`」；没有讲行号要从 `review_get_diff` 返回的 hunk 头怎么数（返回的是不带行号标注的原始 unified diff）。另外补上几条次要的：判定字样的匹配方式、几个长度上限、节点的 `group` 字段（原来完全没讲，示例还定义了一个没人用的分组）、sequence 示例与自己的 caption 不符。片段的最终版本以本节为准。

**Files:**
- Modify: `prompts/fragments/diagram-rules.md`
- Modify: `tests/diagram-model.test.js`

- [ ] **Step 1: 收紧测试**

`tests/diagram-model.test.js` 末尾那个「the diagram rules fragment ships three examples that pass validation」测试整个换成：

```js
test('the diagram rules fragment ships three examples in canonical form', () => {
  const rules = readFileSync(new URL('../prompts/fragments/diagram-rules.md', import.meta.url), 'utf8');
  const examples = [...rules.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => JSON.parse(match[1]));
  assert.deepEqual(examples.map((example) => example.type), ['architecture', 'sequence', 'erd']);
  // An example must survive validation untouched: a misspelled field would be dropped silently.
  for (const example of examples) assert.deepEqual(validateDiagram(example, CONTEXT, `views/${example.type}`), example);
});
```

Run: `node --test tests/diagram-model.test.js`
Expected: PASS（三个示例在原片段下已经是规范形）。这一步是回归保护，不要求先看到失败。

- [ ] **Step 2: 换片段**

`prompts/fragments/diagram-rules.md` 整个文件换成下面的内容（逐字；从 `## 出图规范` 开始，到「改完整份重交。」结束，文件以一个换行结尾；只有三个 ```json 代码块）：

````markdown
## 出图规范

变更图给看审查结果的人定向：改了什么、影响传到哪、邻居是谁。它不是判定。`SAFE`、`LOW RISK`、`MERGEABLE`、`NO IMPACT`、`VERIFIED PR`、可以合并、可合并、无风险、没有影响，这些字样会被拒绝（英文按大写原样匹配，中文按子串匹配：「对下游没有影响」也算，改写成影响到了谁）。

### 选图

按依赖切片，一般 1–3 张：

- 迁移、表、列、索引 → `erd`
- 服务、模块、队列的增减与关系 → `architecture`
- 调用顺序或多了一跳 → `sequence`

### 画法

- 一张图同时画改动前后。每个改动的元素标一次 `change`（`added` / `modified` / `removed`）；`removed` 留在原位。
- 未改动的元素只画让改动可读的一跳邻居：直接调用方、它写的存储、它离开的状态。至少一个元素带 `change`。
- `emphasis` 标在最先要看的 1–2 个元素上，不叠在带 `change` 的元素上。
- `label` 写代码里的名字，不翻译；`sublabel` 写它的技术或角色；`note` 写这个元素改了什么、影响谁。示例里的中文只是示意。
- 语言跟随审查语言。

### 证据

带 `change` 的节点和边都必须给 `evidence`；没有 `change` 的元素不写 `evidence`。`path` 是本次变更的文件，`line` 是 PR diff 新侧可见的行号；元素被整个删除时用 `baseLine`（旧侧行号）。`line` 与 `baseLine` 只给一个：新增或修改的元素用 `line`，删除的元素优先用 `baseLine`。

行号从 `review_get_diff` 返回的 hunk 头数起。例如 `@@ -40,6 +41,7 @@`：新侧从第 41 行开始，空格行和 `+` 行各占一行，`-` 行不计；旧侧从第 40 行开始，空格行和 `-` 行各占一行，`+` 行不计。只能引用某个 hunk 里显示的行；没有 diff 的文件（二进制、纯重命名、空文件）不能作证据。

### 三种图的语义

| 图种 | 节点 | 边 | 分组 |
|---|---|---|---|
| `architecture` | 服务、模块、存储、外部系统；节点的 `group` 填 `groups[].id` | 调用或依赖，`from` 调用 `to` | 边界：区域、信任边界；`groups: [{ id, label }]` |
| `sequence` | 参与者，按数组顺序从左到右 | 消息，按数组顺序自上而下；`from` 与 `to` 相同是自调用；`kind` 可写 `sync` / `async` / `return` | 不写 |
| `erd` | 实体：表、模型；列的变化写进 `note` | 关系，`label` 写基数 | 不写 |

`from` 和 `to` 都填节点的 `id`。表里写「不写」的图种不要带 `groups` 或节点的 `group`，带了会被拒绝。

### 限制

节点 1–24 个，边最多 48 条，分组最多 6 个。`id` 以字母开头，只含字母、数字、`_`、`-`，一张图内唯一。`label` 不超过 60 字，`sublabel` 80 字，边的 `label` 40 字，`title` 80 字，`note` 与 `caption` 300 字，分组的 `label` 40 字。

### 示例

`architecture`：

```json
{
  "type": "architecture",
  "title": "结算链路",
  "caption": "结算从同步写审计改为追加账本",
  "nodes": [
    { "id": "checkout", "label": "Checkout API", "sublabel": "src/checkout.ts", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 11 }, "group": "prod" },
    { "id": "ledger", "label": "Ledger service", "note": "新增的账本服务，结算成功后追加一条记录。", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 2 }, "group": "prod" },
    { "id": "audit", "label": "Audit service", "change": "removed", "evidence": { "path": "src/audit.ts", "baseLine": 1 } },
    { "id": "orders", "label": "Orders", "sublabel": "PostgreSQL", "emphasis": true, "group": "prod" }
  ],
  "edges": [
    { "from": "checkout", "to": "orders", "label": "SQL tx" },
    { "from": "checkout", "to": "ledger", "label": "append entry", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 11 } },
    { "from": "checkout", "to": "audit", "label": "log event", "change": "removed", "evidence": { "path": "src/checkout.ts", "baseLine": 12 } }
  ],
  "groups": [{ "id": "prod", "label": "Production" }]
}
```

`sequence`：

```json
{
  "type": "sequence",
  "title": "结算请求时序",
  "caption": "结算多了一步账本写入，审计调用消失",
  "nodes": [
    { "id": "client", "label": "Client" },
    { "id": "checkout", "label": "Checkout API", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 13 } },
    { "id": "ledger", "label": "Ledger", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 2 } },
    { "id": "audit", "label": "Audit", "change": "removed", "evidence": { "path": "src/audit.ts", "baseLine": 1 } }
  ],
  "edges": [
    { "from": "client", "to": "checkout", "label": "POST /checkout" },
    { "from": "checkout", "to": "ledger", "label": "append(entry)", "kind": "async", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 11 } },
    { "from": "checkout", "to": "checkout", "label": "set ledgerRef", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 12 } },
    { "from": "checkout", "to": "audit", "label": "log event", "kind": "sync", "change": "removed", "evidence": { "path": "src/checkout.ts", "baseLine": 12 } },
    { "from": "checkout", "to": "client", "label": "201 Created", "kind": "return" }
  ]
}
```

`erd`：

```json
{
  "type": "erd",
  "title": "订单与账本",
  "nodes": [
    { "id": "orders", "label": "orders", "sublabel": "PostgreSQL", "note": "新增可空列 ledger_ref，回填后加外键。", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 12 } },
    { "id": "ledger_entries", "label": "ledger_entries", "note": "新表：每笔成功结算一行。", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 1 } },
    { "id": "audit_log", "label": "audit_log", "change": "removed", "evidence": { "path": "src/audit.ts", "baseLine": 2 } }
  ],
  "edges": [
    { "from": "orders", "to": "ledger_entries", "label": "1:N", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 4 } }
  ]
}
```

### 提交

用 `review_update_diagram` 一次整体替换：`{ number, revision, applicable: true, title, summary, views: [{ id, type, title, caption?, diagram }] }`，`diagram` 就是上面示例那样的结构，其中的 `type` 必须与视图的 `type` 相同。校验失败会以工具错误返回出错的位置和原因（几张视图都有问题时一次报全），改完整份重交。
````

- [ ] **Step 3: 跑测试，确认通过**

Run: `node --test tests/diagram-model.test.js tests/prompts.test.js`
Expected: 两个文件都 PASS（`diagram-model` 37 个）。收紧后的断言要求三个示例过校验后的规范化结果与原文完全相同，所以示例里不能有多余字段、待 trim 的文字或拼错的字段名。

再跑全量：`node scripts/stamp.js --check && node --test tests/*.test.js`，Expected: 全部通过，285 个。

- [ ] **Step 4: Commit**

```sh
git add prompts/fragments/diagram-rules.md tests/diagram-model.test.js
git commit -m "fix(prompts): teach the diagram rules the validator enforces" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 7: 配置项与门槛接入

**Files:**
- Modify: `index.js`（import、`DEFAULTS`、`Config`、`evaluateDiagramGate`、`runAgentReview`、`/prs`）
- Modify: `tests/index.test.js`（`setup()` 的配置、`diagramFetch` 等夹具、三个测试）

- [ ] **Step 1: 写失败的测试**

`tests/index.test.js` 的 `setup()` 里，这一行：

```js
    ...(options.reviewCoverageRetries === undefined ? {} : { reviewCoverageRetries: options.reviewCoverageRetries }),
```

后面加一行：

```js
    ...(options.autoDiagram === undefined ? {} : { autoDiagram: options.autoDiagram }),
```

`revisionOf` 函数之后追加夹具和两个辅助函数：

```js
const DIAGRAM_DIFF = [
  'diff --git a/src/checkout.ts b/src/checkout.ts',
  '--- a/src/checkout.ts',
  '+++ b/src/checkout.ts',
  '@@ -10,4 +10,5 @@ export async function checkout(order) {',
  '   const total = sum(order);',
  '+  const entry = await ledger.append(order);',
  '+  order.ledgerRef = entry.id;',
  '   await orders.update(order);',
  '-  await audit.log(order);',
  '   return order;',
  'diff --git a/src/ledger.ts b/src/ledger.ts',
  '--- /dev/null',
  '+++ b/src/ledger.ts',
  '@@ -0,0 +1,5 @@',
  '+export const ledger = {',
  '+  async append(order) {',
  '+    return { id: 1 };',
  '+  },',
  '+};',
  'diff --git a/src/audit.ts b/src/audit.ts',
  '--- a/src/audit.ts',
  '+++ /dev/null',
  '@@ -1,3 +0,0 @@',
  '-export const audit = {',
  '-  log() {},',
  '-};',
].join('\n');

/** Fetch fake for a material PR: three code files with 17 changed lines between them. */
function diagramFetch(headSha) {
  return async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
    if (target.endsWith('/pulls/1.diff')) return textResponse(200, DIAGRAM_DIFF);
    if (target.includes('/pulls/1/files')) {
      return jsonResponse(200, [
        { filename: 'src/checkout.ts', status: 'modified', additions: 2, deletions: 1, changes: 3 },
        { filename: 'src/ledger.ts', status: 'added', additions: 5, deletions: 0, changes: 5 },
        { filename: 'src/audit.ts', status: 'removed', additions: 0, deletions: 3, changes: 3 },
      ]);
    }
    if (/\/pulls\/1(?:\?.*)?$/.test(target)) {
      return jsonResponse(200, {
        number: 1,
        title: 'PR 标题',
        body: '',
        user: { login: 'dev' },
        state: 'open',
        merged: false,
        additions: 7,
        deletions: 4,
        changed_files: 3,
        head: { ref: 'feature', sha: headSha },
        base: { ref: 'main', sha: 'def456' },
        html_url: 'https://git.example/acme/demo/pulls/1',
      });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
}

/** Write the report and conclusion a round needs when autoAnalyze is off. */
async function writeReportAndConclusion(executeTool, agent) {
  await executeTool('review_update_report', {
    revision: revisionOf(await executeTool('review_get', {}, agent)),
    summary: 'Agent 报告',
    order: [],
    findings: [],
  }, agent);
  await executeTool('review_update_conclusion', {
    revision: revisionOf(await executeTool('review_get', {}, agent)),
    summary: 'Agent 结论',
    entries: [],
    nextSteps: [],
    resolutions: [],
  }, agent);
}
```

文件末尾追加三个测试：

```js
// ---------- change diagram (plugin level) ----------

test('a material round plans a change diagram before the agent starts', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.diagram.gate.decision, 'material');
    assert.deepEqual(done.diagram.gate.reasons, ['material-change']);
    assert.equal(done.diagram.status, 'pending');
    assert.equal(done.diagram.headSha, workspace.headSha);
    const list = await plugin.call('/pr-review-api/prs');
    assert.equal(list.json.autoDiagram, true);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a small change is not planned', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.diagram.gate.decision, 'immaterial');
    assert.deepEqual(done.diagram.gate.reasons, ['small-change']);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('autoDiagram off leaves the round without a diagram', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    autoDiagram: false,
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.diagram, null);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/index.test.js`
Expected: FAIL。前两个测试报 `Cannot read properties of undefined (reading 'gate')`（还没有 `diagram` 字段）；第三个测试在 `assert.equal(done.diagram, null)` 处失败，拿到的是 `undefined`。

- [ ] **Step 3: 加配置项**

`index.js` 的 `DEFAULTS`，`reviewAgentMaxTokens: 8000,` 后面加：

```js
  autoDiagram: true,
```

`Config` 里 `reviewAgentMaxTokens` 那一行后面加：

```js
  autoDiagram: Schema.boolean().default(DEFAULTS.autoDiagram),
```

`/prs` 路由的响应里，`autoAnalyze: settings.autoAnalyze === true,` 后面加：

```js
        autoDiagram: settings.autoDiagram !== false,
```

- [ ] **Step 4: 加 import 和门槛评估**

`index.js` 顶部 `} from './review-model.js';` 之后加：

```js
import {
  DIAGRAM_LIMITS,
  DiagramError,
  assessMateriality,
  diagramChanges,
  diagramReasonOf,
  sanitizeDiagram,
  validateDiagramInput,
} from './diagram-model.js';
```

这一步先只用到 `assessMateriality`，其余几个在后面的任务里用到；现在一起 import，后面不用再改。`DiagramError`、`DIAGRAM_LIMITS` 等在用到之前是未使用的绑定，不影响运行。

在 `startReview` 之前的注释 `/** Create the record shell and kick off the report; safe to call repeatedly. */` 前面加入：

```js
  /**
   * Decide whether this round gets a change diagram and record it on the round entry. It only
   * reads the changed-file list, so it runs before any agent starts. A retry of the same head
   * keeps the earlier decision and whatever the diagram already holds.
   */
  function evaluateDiagramGate(record) {
    const round = currentRoundEntry(record);
    const headSha = record.headSha ?? record.pull?.headSha ?? '';
    if (round.diagram !== null && round.diagram !== undefined && round.diagram.headSha === headSha) return round.diagram;
    if (settings.autoDiagram === false) return null;
    round.diagram = {
      gate: assessMateriality(record.files),
      status: 'pending',
      error: null,
      headSha,
      title: '',
      summary: '',
      reason: '',
      views: [],
      updatedAt: Date.now(),
      source: 'model',
    };
    return round.diagram;
  }

```

`runAgentReview` 里，把它：

```js
    if (record.reviewGeneration !== generation) return;
    const selection = resolveSelection(ctx, settings);
```

改成：

```js
    if (record.reviewGeneration !== generation) return;
    evaluateDiagramGate(record);
    const selection = resolveSelection(ctx, settings);
```

`serializeReview` 里 `feedback: currentFeedback(record),` 后面加一行，让门槛结果随面板数据下发：

```js
    diagram: round?.diagram ?? null,
```

视图上派生的变更清单和旧缓存恢复时的清洗在 Task 10 补。

- [ ] **Step 5: 跑测试，确认通过**

Run: `node --test tests/index.test.js`
Expected: PASS，原有测试和新增的三个都过。

- [ ] **Step 6: Commit**

```sh
git add index.js tests/index.test.js
git commit -m "feat(review): plan the change diagram from the materiality gate" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 8: runner 的出图步骤与完成判定

**Files:**
- Modify: `review-runner.js`
- Modify: `prompts/review-task.md`
- Modify: `tests/review-runner.test.js`
- Modify: `tests/index.test.js`（一个断言）

- [ ] **Step 1: 写失败的测试**

`tests/review-runner.test.js` 的 `runnerFor` 函数之后加一个辅助函数，再在文件末尾追加九个测试。

注意：`runnerFor` 默认 `analyze: true`，所以断言轮次 `done` 的测试，假 Agent 回调里必须同时写回 `src/a.js` 的逐文件分析（`record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() })`），否则轮次会因为文件覆盖缺失而是 `incomplete`。下面四个断言 `done` 的测试都带了这一行。

```js
/** A round entry whose gate planned a change diagram for the current head. */
function planDiagram(record, overrides = {}) {
  record.rounds[record.rounds.length - 1].diagram = {
    gate: { decision: 'material', reasons: ['material-change'], forced: false },
    status: 'pending',
    error: null,
    headSha: record.headSha,
    title: '',
    summary: '',
    reason: '',
    views: [],
    updatedAt: 0,
    source: 'model',
    ...overrides,
  };
}
```

```js
test('a planned diagram is step 7 of the task prompt, followed by the rules', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
    record.rounds[0].diagram.status = 'done';
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.ok(prompts[0].indexOf('7. 写完结论后产出变更图') > prompts[0].indexOf('6. 调用 `review_update_conclusion`'));
  assert.match(prompts[0], /## 出图规范/);
  assert.match(prompts[0], /"type": "architecture"/);
  assert.match(prompts[0], /本轮还要求 `review_update_diagram` 写回变更图。/);
  assert.equal(record.run.status, 'done');
  assert.deepEqual(record.run.missingSections, []);
});

test('a planned diagram that is never written leaves the round incomplete', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  const prompts = [];
  const ctx = fakeCtx((message) => { prompts.push(message.content[0].text); completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }).start();
  assert.equal(prompts.length, 2, 'task + one gap follow-up for the diagram');
  assert.match(prompts[1], /变更图/);
  assert.match(prompts[1], /review_update_diagram/);
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingSections, ['变更图（review_update_diagram）']);
  assert.match(record.run.error, /审查未完成/);
});

test('a not-applicable diagram satisfies the planned step', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  const ctx = fakeCtx(() => {
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
    record.rounds[0].diagram.status = 'not-applicable';
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.equal(record.run.status, 'done');
});

test('a diagram written for another head does not satisfy the step', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record, { status: 'done', headSha: 'old' });
  const ctx = fakeCtx(() => { completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.deepEqual(record.run.missingSections, ['变更图（review_update_diagram）']);
});

test('an immaterial gate tells the agent not to draw', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record, { gate: { decision: 'immaterial', reasons: ['only-tests-and-supporting-files'], forced: false } });
  let prompt = '';
  const ctx = fakeCtx((message) => {
    prompt = message.content[0].text;
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.match(prompt, /不满足出图门槛（only-tests-and-supporting-files）/);
  assert.doesNotMatch(prompt, /出图规范/);
  assert.equal(record.run.status, 'done');
});

test('a round without a diagram plan says nothing about diagrams', async () => {
  const record = fakeRecord(['src/a.js']);
  let prompt = '';
  const ctx = fakeCtx((message) => {
    prompt = message.content[0].text;
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.doesNotMatch(prompt, /review_update_diagram/);
  assert.equal(record.run.status, 'done');
});

test('a same-round retry keeps an existing diagram and says so', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record, { status: 'done' });
  record.run = { round: 1, headSha: 'abc', status: 'error' };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  let prompt = '';
  const ctx = fakeCtx((message) => { prompt = message.content[0].text; completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.match(prompt, /变更图已存在，不要重写/);
  assert.equal(record.run.status, 'done');
});

test('the read-only prompt lists the diagram write tool', async () => {
  const record = fakeRecord(['src/a.js']);
  const ctx = fakeCtx(() => { completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.match(ctx.promptSections[0].text, /review_update_diagram/);
});
```

`tests/index.test.js` 的 `a small change is not planned` 测试里，`assert.deepEqual(done.diagram.gate.reasons, ['small-change']);` 后面加两行，确认任务消息把原因告诉了 Agent：

```js
    const task = plugin.agentState.followups[0].content[0].text;
    assert.match(task, /不满足出图门槛（small-change）/);
    assert.doesNotMatch(task, /出图规范/);
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/review-runner.test.js tests/index.test.js`
Expected: FAIL。runner 的新测试里，「step 7」「incomplete」「retry keeps」等几个失败；`index` 的 `small change` 测试在 `assert.match(task, …)` 处失败。

- [ ] **Step 3: 任务消息加占位符**

`prompts/review-task.md` 里把：

```
6. 调用 `review_update_conclusion`（`number: {{pullNumber}}`）写最终判断（summary / nextSteps / 可选 entries / resolutions）。首次写结论必须带 summary。

覆盖率要求：{{coverageRequirement}}
```

改成：

```
6. 调用 `review_update_conclusion`（`number: {{pullNumber}}`）写最终判断（summary / nextSteps / 可选 entries / resolutions）。首次写结论必须带 summary。

{{diagramSection}}

覆盖率要求：{{coverageRequirement}}
```

- [ ] **Step 4: 改 runner**

`review-runner.js` 顶部的两个 import 改成：

```js
import { fragment, renderPrompt } from './prompts.js';
import { diagramSatisfied } from './diagram-model.js';
import { latestSnapshotOf } from './review-model.js';
```

`baselinePrompt` 函数之后、`taskPrompt` 之前加入：

```js
function currentDiagram(record) {
  const diagram = record.rounds?.[record.rounds.length - 1]?.diagram;
  return diagram === null || diagram === undefined ? null : diagram;
}

/** The diagram part of the task message: step 7 plus the rules, or why there is no diagram. */
function diagramSectionOf(record) {
  const diagram = currentDiagram(record);
  if (diagram === null) return '';
  if (diagram.gate?.decision !== 'material') {
    const reasons = (diagram.gate?.reasons ?? []).join('、');
    return `本轮不产出变更图：改动不满足出图门槛（${reasons}），不需要调用 \`review_update_diagram\`。`;
  }
  return [
    '7. 写完结论后产出变更图：按下面的出图规范选 1–3 张视图，基于已读代码（必要时补读调用方）用 `review_update_diagram` 提交。读完代码确实没有值得画的结构性变化，就提交 `applicable: false` 并写明理由。',
    '',
    fragment('diagram-rules'),
  ].join('\n');
}
```

`taskPrompt` 里把：

```js
    baselineSection: baselinePrompt(record),
```

改成：

```js
    baselineSection: baselinePrompt(record),
    diagramSection: diagramSectionOf(record),
```

再把 `coverageRequirement` 那一项：

```js
    coverageRequirement: analyzeFiles
      ? '上面范围内的每个文件都必须有 `review_update_analysis`。无法读取的文件写进 summary；不要猜测。'
      : '本轮只要求 `review_update_report` 与 `review_update_conclusion` 写回；逐文件分析由用户后续触发。',
```

改成：

```js
    coverageRequirement: [
      analyzeFiles
        ? '上面范围内的每个文件都必须有 `review_update_analysis`。无法读取的文件写进 summary；不要猜测。'
        : '本轮只要求 `review_update_report` 与 `review_update_conclusion` 写回；逐文件分析由用户后续触发。',
      currentDiagram(record)?.gate?.decision === 'material' ? '本轮还要求 `review_update_diagram` 写回变更图。' : '',
    ].filter((line) => line !== '').join(' '),
```

把整个 `missingSectionsOf` 函数（连同它上面那行注释）换成：

```js
/** The terminal writes a round needs besides per-file analyses; the diagram only when planned. */
function missingSectionsOf(record, beforeReportAt, beforeConclusionAt, headSha) {
  const missing = [];
  if (record.report === null || record.report === undefined || (record.reportUpdatedAt ?? 0) <= beforeReportAt) {
    missing.push('总体报告（review_update_report）');
  }
  const snapshot = latestSnapshotOf(record);
  const summary = typeof snapshot?.conclusion?.summary === 'string' ? snapshot.conclusion.summary.trim() : '';
  if (snapshot === null || summary === '' || (record.conclusionUpdatedAt ?? 0) <= beforeConclusionAt) {
    missing.push('最终结论（review_update_conclusion）');
  }
  if (!diagramSatisfied(currentDiagram(record), headSha)) {
    missing.push('变更图（review_update_diagram）');
  }
  return missing;
}
```

`gapPrompt` 里把：

```js
  if (sections.length > 0) {
    lines.push('本轮终稿还缺少：');
    for (const item of sections) lines.push(`- ${item}`);
```

改成：

```js
  if (sections.length > 0) {
    lines.push('本轮终稿还缺少：');
    for (const item of sections) lines.push(`- ${item}`);
    if (sections.some((item) => item.startsWith('变更图'))) {
      lines.push('变更图：按任务消息里的出图规范，用 `review_update_diagram` 提交；确实没有结构性变化就提交 `applicable: false` 并写理由。');
    }
```

`READONLY_AGENT_PROMPT` 的第二行，在 `review_remove_finding` 之后加上新工具：

```js
  '可用的写回工具只有 review_update_analysis、review_update_report、review_add_finding、review_update_finding、review_remove_finding、review_update_conclusion、review_update_diagram。',
```

`start()` 里，`if (sameRoundRetry) { … }` 这一段的结尾：

```js
        ].join('\n');
      }
      agent.followup(userMessage(taskPrompt(record, cwd, analyze, cwdNote, retryNote)));
```

改成：

```js
        ].join('\n');
        const planned = currentDiagram(record);
        if (planned !== null && planned.gate?.decision === 'material' && diagramSatisfied(planned, headSha)) {
          retryNote += '\n变更图已存在，不要重写。';
        }
      }
      agent.followup(userMessage(taskPrompt(record, cwd, analyze, cwdNote, retryNote)));
```

最后，`start()` 里 `missingSectionsOf` 一共有四处调用，把每一处的：

```js
missingSectionsOf(record, beforeReportAt, beforeConclusionAt)
```

改成：

```js
missingSectionsOf(record, beforeReportAt, beforeConclusionAt, headSha)
```

- [ ] **Step 5: 跑测试，确认通过**

Run: `node --test tests/review-runner.test.js tests/index.test.js`
Expected: 两个文件都 PASS。

- [ ] **Step 6: Commit**

```sh
git add review-runner.js prompts/review-task.md tests/review-runner.test.js tests/index.test.js
git commit -m "feat(runner): make the planned diagram part of round completion" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 8 修订：质量审查后的修正

质量审查确认完成判定没有静默放行的路径、取消和同轮重试的语义都对。要修的是变更图缺口 follow-up 的健壮性，以及同轮重试消息里的一处自相矛盾。

**Files:**
- Modify: `review-runner.js`
- Modify: `tests/review-runner.test.js`

改了什么：

- 缺口 follow-up 在缺变更图时重贴出图规范。原来只给了一个指针，而规范在首条任务消息里，是整个上下文里最可能被压缩的部分；follow-up 是最近的内容，重贴一次最稳。`!analyze` 分支的 follow-up 同样处理。
- 同轮重试且图已完成时，第 7 步改成「变更图已写回或已判定不适用，本轮不需要再调用 `review_update_diagram`。」，覆盖率要求也不再加出图那句；原来那条「变更图已存在，不要重写。」的重试说明去掉——两句话相隔五千字符并存，模型最后读到的是「要求写回」。
- 第 7 步主体措辞收紧：门槛已判定实质改动，默认应当出图；`applicable: false` 只留给读码后确认没有结构性变化的情况，并要求理由里写明核对过哪些文件。
- 重试说明的「上次未完成」补上上次缺的收口项（原来只列文件，上次缺的是变更图时会显示「无」）。
- `diagramPending(record)` 提取成小函数，任务消息、覆盖率要求和缺口提示共用。

- [ ] **Step 1: 改测试**

(a)「a planned diagram that is never written leaves the round incomplete」里，`assert.match(prompts[1], /review_update_diagram/);` 后面加一行：

```js
  assert.match(prompts[1], /## 出图规范/);
```

(b)「a same-round retry keeps an existing diagram and says so」的两条断言换成：

```js
  assert.match(prompt, /变更图已写回或已判定不适用/);
  assert.doesNotMatch(prompt, /## 出图规范/);
```

(c) 文件末尾追加两个测试：

```js
test('a diagram-only gap gets follow-ups in the sections-only branch too', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  const prompts = [];
  const ctx = fakeCtx((message) => { prompts.push(message.content[0].text); completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }, { analyze: false }).start();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /## 出图规范/);
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingSections, ['变更图（review_update_diagram）']);
  assert.match(record.run.error, /变更图（review_update_diagram）未写回/);
});

test('a diagram written during a gap follow-up completes the round', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  let calls = 0;
  const ctx = fakeCtx(() => {
    calls += 1;
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    if (calls > 1) record.rounds[0].diagram.status = 'done';
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }).start();
  assert.equal(record.run.status, 'done');
  assert.deepEqual(record.run.missingSections, []);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/review-runner.test.js`
Expected: FAIL。(a) 的规范断言与 (c) 的两个测试失败；同轮重试那条现在的消息里还没有「变更图已写回或已判定不适用」。

- [ ] **Step 3: 改 runner**

把 `currentDiagram`、`diagramSectionOf` 这一块整体换成：

```js
function currentDiagram(record) {
  const diagram = record.rounds?.[record.rounds.length - 1]?.diagram;
  return diagram === null || diagram === undefined ? null : diagram;
}

/** Whether this round still owes a diagram: planned, material, and not written for this head. */
function diagramPending(record) {
  const diagram = currentDiagram(record);
  if (diagram === null || diagram.gate?.decision !== 'material') return false;
  return !diagramSatisfied(diagram, record.headSha ?? record.pull?.headSha ?? '');
}

/** The diagram part of the task message: step 7 plus the rules, or why there is no diagram. */
function diagramSectionOf(record) {
  const diagram = currentDiagram(record);
  if (diagram === null) return '';
  if (diagram.gate?.decision !== 'material') {
    const reasons = (diagram.gate?.reasons ?? []).join('、');
    return `本轮不产出变更图：改动不满足出图门槛（${reasons}），不需要调用 \`review_update_diagram\`。`;
  }
  if (!diagramPending(record)) {
    return '7. 变更图已写回或已判定不适用，本轮不需要再调用 `review_update_diagram`。';
  }
  return [
    '7. 写完结论后产出变更图：门槛已判定本轮为实质改动，默认应当出图。按下面的出图规范选 1–3 张视图，基于已读代码（必要时补读调用方）用 `review_update_diagram` 提交。只有读完相关代码后确认调用关系、数据结构和流程顺序都没有结构性变化，才提交 `applicable: false`，并在理由里写明核对过哪些文件。',
    '',
    fragment('diagram-rules'),
  ].join('\n');
}
```

把 `taskPrompt` 里 `coverageRequirement` 数组的第二项：

```js
      currentDiagram(record)?.gate?.decision === 'material' ? '本轮还要求 `review_update_diagram` 写回变更图。' : '',
```

改成：

```js
      diagramPending(record) ? '本轮还要求 `review_update_diagram` 写回变更图。' : '',
```

`gapPrompt` 的签名和变更图那一段换成：

```js
function gapPrompt(files, sections, failed = [], diagramRules = '') {
```

```js
  if (sections.length > 0) {
    lines.push('本轮终稿还缺少：');
    for (const item of sections) lines.push(`- ${item}`);
    if (sections.some((item) => item.startsWith('变更图'))) {
      lines.push('变更图：按下面的出图规范，用 `review_update_diagram` 提交；确实没有结构性变化就提交 `applicable: false` 并写理由。');
      if (diagramRules !== '') lines.push('', diagramRules);
    }
```

两处 `gapPrompt` 调用改成：

```js
          agent.followup(userMessage(gapPrompt([], sections, [], diagramPending(record) ? fragment('diagram-rules') : '')));
```

```js
        agent.followup(userMessage(gapPrompt(files, sections, failedFilesOf(record), diagramPending(record) ? fragment('diagram-rules') : '')));
```

`start()` 里同轮重试说明那一段换成：

```js
        const previousMissing = Array.isArray(previousRun.missingFiles) ? previousRun.missingFiles : [];
        const previousSections = Array.isArray(previousRun.missingSections) ? previousRun.missingSections : [];
        retryNote = [
          `本轮是同一轮重试：以下 ${reusedFiles.length} 个文件的分析会沿用，不要重复分析：${reusedFiles.length > 0 ? reusedFiles.join('、') : '无'}。`,
          `上次未完成：${[...previousMissing, ...previousSections].join('、') || '无'}。只补缺口，并重新写 report/conclusion（本轮必须重新写，不能沿用上次时间戳）。`,
        ].join('\n');
```

（原来紧跟的 `const planned = currentDiagram(record); if (…) retryNote += '\n变更图已存在，不要重写。';` 两行连同 `planned` 变量一起删掉。）

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/review-runner.test.js`
Expected: PASS，33 个测试。

再跑全量：`node scripts/stamp.js --check && node --test tests/*.test.js`，Expected: 全部通过，298 个。

- [ ] **Step 5: Commit**

```sh
git add review-runner.js tests/review-runner.test.js
git commit -m "fix(runner): keep the diagram rules in reach when a round retries" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 9: 工具 `review_update_diagram`

**Files:**
- Modify: `index.js`（`assertDiagramRunner`、新工具）
- Modify: `tests/index.test.js`

- [ ] **Step 1: 写失败的测试**

`tests/index.test.js` 的 `writeReportAndConclusion` 之后加两个夹具：

```js
/** A valid submission for the material PR above: one architecture view with three changed nodes. */
const DIAGRAM_VIEWS = [{
  id: 'flow',
  type: 'architecture',
  title: '结算链路',
  diagram: {
    type: 'architecture',
    title: '结算链路',
    nodes: [
      { id: 'checkout', label: 'Checkout API', change: 'modified', evidence: { path: 'src/checkout.ts', line: 11 } },
      { id: 'ledger', label: 'Ledger service', change: 'added', evidence: { path: 'src/ledger.ts', line: 2 } },
      { id: 'audit', label: 'Audit service', change: 'removed', evidence: { path: 'src/audit.ts', baseLine: 1 } },
    ],
    edges: [
      { from: 'checkout', to: 'ledger', label: 'append entry', change: 'added', evidence: { path: 'src/checkout.ts', line: 11 } },
      { from: 'checkout', to: 'audit', label: 'log event', change: 'removed', evidence: { path: 'src/checkout.ts', baseLine: 12 } },
    ],
    groups: [{ id: 'prod', label: 'Production' }],
  },
}];

/** The panel-side list derived from DIAGRAM_VIEWS. */
const DIAGRAM_CHANGES = [
  { subject: 'Checkout API', nodeId: 'checkout', change: 'modified', path: 'src/checkout.ts', line: 11, side: 'head' },
  { subject: 'Ledger service', nodeId: 'ledger', change: 'added', path: 'src/ledger.ts', line: 2, side: 'head' },
  { subject: 'Audit service', nodeId: 'audit', change: 'removed', path: 'src/audit.ts', line: 1, side: 'base' },
  { subject: 'Checkout API → Ledger service', nodeId: null, change: 'added', path: 'src/checkout.ts', line: 11, side: 'head' },
  { subject: 'Checkout API → Audit service', nodeId: null, change: 'removed', path: 'src/checkout.ts', line: 12, side: 'base' },
];
```

文件末尾追加五个测试：

```js
/** Start one review round on a git workspace and wait until it stops reviewing. */
async function runRound(plugin, workspace, number = 1) {
  await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
  await plugin.call('/pr-review-api/review', 'POST', { number, force: true });
  return plugin.waitFor(number, (review) => review.status !== 'reviewing', 8000);
}

test('the review agent writes the diagram and the payload carries derived changes', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const got = await executeTool('review_get', {}, agent);
      await executeTool('review_update_diagram', {
        revision: revisionOf(got),
        applicable: true,
        title: '账本接入',
        summary: '结算改走账本',
        views: DIAGRAM_VIEWS,
      }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
    assert.equal(done.diagram.status, 'done');
    assert.equal(done.diagram.title, '账本接入');
    assert.equal(done.diagram.summary, '结算改走账本');
    assert.equal(done.diagram.views[0].spec.nodes.length, 3);
    assert.equal(done.diagram.views[0].id, 'flow');
    // The panel-side change list is derived at serialization; Task 10 wires it and asserts DIAGRAM_CHANGES.
    assert.ok(done.audit.some((entry) => entry.tool === 'review_update_diagram'));
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a planned diagram that is never written leaves the round incomplete', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'incomplete');
    assert.deepEqual(done.run.missingSections, ['变更图（review_update_diagram）']);
    assert.equal(done.diagram.status, 'pending');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('the agent can close the diagram step as not applicable', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const got = await executeTool('review_get', {}, agent);
      await executeTool('review_update_diagram', {
        revision: revisionOf(got),
        applicable: false,
        reason: '只是把一处常量换了名字，没有结构性变化',
      }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
    assert.equal(done.diagram.status, 'not-applicable');
    assert.equal(done.diagram.reason, '只是把一处常量换了名字，没有结构性变化');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a stale revision and evidence outside the PR diff are both refused, then the retry lands', async () => {
  const workspace = await makeGitWorkspace();
  const stale = {};
  const outside = {};
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      const badView = JSON.parse(JSON.stringify(DIAGRAM_VIEWS));
      badView[0].diagram.nodes[1].evidence.line = 99;
      try {
        await executeTool('review_update_diagram', { revision: revision - 1, applicable: true, title: 't', views: DIAGRAM_VIEWS }, agent);
      } catch (error) {
        stale.message = error.message;
      }
      try {
        await executeTool('review_update_diagram', { revision, applicable: true, title: 't', views: badView }, agent);
      } catch (error) {
        outside.message = error.message;
      }
      await executeTool('review_update_diagram', { revision, applicable: true, title: '账本接入', views: DIAGRAM_VIEWS }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.match(String(stale.message), /审查数据已被更新/);
    assert.equal(
      outside.message,
      'views/flow/nodes[1]（ledger）：evidence.line 99 不在该文件 diff 的新侧 hunk 范围内（1–5）',
    );
    assert.equal(done.diagram.status, 'done');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('only the running review agent may write the diagram, and only when planned', async () => {
  const workspace = await makeGitWorkspace();
  const unplanned = {};
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      try {
        await executeTool('review_update_diagram', { revision, applicable: true, title: 't', views: DIAGRAM_VIEWS }, agent);
      } catch (error) {
        unplanned.message = error.message;
      }
    },
  });
  try {
    await runRound(plugin, workspace);
    assert.match(String(unplanned.message), /本轮未计划变更图/);
    await assert.rejects(
      () => plugin.runTool('review_update_diagram', { revision: 1, applicable: false, reason: '没有结构性变化' }, { session: { id: 'session-main' } }),
      /只能由审查 Agent 写入/,
    );
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/index.test.js`
Expected: FAIL。新测试里 `review_update_diagram` 报 `tool review_update_diagram is not registered`。

- [ ] **Step 3: 加权限检查**

`index.js` 里，这一行注释：

```js
  /** Reject a write whose revision is stale: the model re-reads and retries. */
```

前面加入：

```js
  /** Only the session running this record's review owns the diagram plan and may write it. */
  function assertDiagramRunner(record, agent) {
    const sessionId = agentSessionId(agent);
    if (sessionId !== '' && record.run?.status === 'running' && record.run.agentSessionId === sessionId) return;
    if (sessionId !== '' && agentReviewBinding.has(sessionId)) {
      throw toolError(TOOL_ERROR.conflict, '该审查会话已被新一轮替换或已结束，不能再写入；请使用当前审查会话。');
    }
    throw toolError(TOOL_ERROR.conflict, '变更图只能由审查 Agent 写入，且须在本轮审查轮次内。');
  }

```

- [ ] **Step 4: 注册工具**

`index.js` 里 `writeToolDefinitions` 的结尾是：

```js
    ];
  }

  /** Action review tools: they drive conclude, publish and platform links. */
```

把它改成下面这样，也就是在数组的最后一个工具后面追加新工具：

```js
      {
        name: 'review_update_diagram',
        description: '写回本轮的变更图（1–4 张带变更标记的视图，一次整体替换），显示在审查面板总览的「变更图」一节。只在任务消息要求出图时调用；必须带 review_get 返回的 revision 做乐观锁。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            revision: { type: 'integer', description: 'review_get 返回的 revision。' },
            applicable: { type: 'boolean', description: 'false：读完代码后确认没有值得画的结构性变化，此时 reason 必填。' },
            reason: { type: 'string', description: 'applicable 为 false 时的理由；不超过 600 字。' },
            title: { type: 'string', description: '这组变更图的标题；1–160 字。' },
            summary: { type: 'string', description: '一两句话说明这组图看什么；不超过 1200 字。' },
            views: {
              type: 'array',
              description: '1–4 张视图；每张 { id, type, title, caption?, diagram }。diagram 是出图规范里的图结构 { type, title, caption?, nodes, edges, groups? }。',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', description: '视图 id：字母开头，只含字母、数字、_、-。' },
                  type: { type: 'string', enum: ['architecture', 'sequence', 'erd'], description: '图种。' },
                  title: { type: 'string', description: '视图标题；1–80 字。' },
                  caption: { type: 'string', description: '这张图看什么；不超过 300 字。' },
                  diagram: { type: 'object', additionalProperties: true, description: '图结构，字段见出图规范。' },
                },
                required: ['id', 'type', 'title', 'diagram'],
              },
            },
            number: numberProperty,
          },
          required: ['revision', 'applicable'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertDiagramRunner(record, exec.agent);
          const round = currentRoundEntry(record);
          const diagram = round.diagram;
          if (diagram === null || diagram === undefined || diagram.gate?.decision !== 'material') {
            throw toolError(TOOL_ERROR.conflict, '本轮未计划变更图（改动不满足出图门槛，或未启用变更图），不需要写入。');
          }
          assertToolRevision(record, args.revision);
          if (JSON.stringify(args).length > DIAGRAM_LIMITS.maxInputChars) {
            throw toolError(TOOL_ERROR.limitExceeded, `变更图超过 ${DIAGRAM_LIMITS.maxInputChars} 字符，请精简后重试。`);
          }
          const now = Date.now();
          if (args.applicable === false) {
            let reason;
            try {
              reason = diagramReasonOf(args.reason);
            } catch (error) {
              if (!(error instanceof DiagramError)) throw error;
              throw toolError(TOOL_ERROR.invalidArgs, error.message);
            }
            round.diagram = { ...diagram, status: 'not-applicable', error: null, reason, title: '', summary: '', views: [], updatedAt: now, source: 'model' };
            recordToolAudit(record, exec, 'review_update_diagram', `不适用：${reason.slice(0, 80)}`);
            scheduleSave();
            return toolText(['已记录：本轮没有需要画的变更图。', `理由：${reason}`]);
          }
          let input;
          try {
            input = validateDiagramInput(args, {
              diffFiles: await ensureDiffFiles(record),
              changedFiles: new Set((record.files ?? []).map((item) => item.path)),
            });
          } catch (error) {
            if (!(error instanceof DiagramError)) throw error;
            throw toolError(TOOL_ERROR.invalidArgs, error.where === '' ? error.message : `${error.where}：${error.message}`);
          }
          round.diagram = { ...diagram, ...input, status: 'done', error: null, reason: '', updatedAt: now, source: 'model' };
          recordToolAudit(record, exec, 'review_update_diagram', `${input.views.length} 个视图`);
          scheduleSave();
          return toolText([
            `已写入变更图：${input.views.length} 个视图`,
            ...input.views.map((view) => `- ${view.id}（${view.type}）：${view.title}，${view.spec.nodes.length} 个节点、${view.spec.edges.length} 条边`),
            '需要修改请重新 review_get 取 revision 后整体重写。',
          ]);
        },
      },
    ];
  }

  /** Action review tools: they drive conclude, publish and platform links. */
```

`writeToolDefinitions` 的最后一个工具是 `review_update_conclusion`，它以 `      },` 结尾；新工具接在它后面，逗号如上。

- [ ] **Step 5: 跑测试，确认通过**

Run: `node --test tests/index.test.js`
Expected: PASS。

- [ ] **Step 6: Commit**

```sh
git add index.js tests/index.test.js
git commit -m "feat(tools): write the change diagram through review_update_diagram" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 10: 持久化与下发

顶层 `diagram` 在 Task 7 已经下发，但还缺三样：视图上派生的 `changes`、轮次条目的 `diagram` 初值、旧缓存恢复时的清洗。这个任务补齐。

**Files:**
- Modify: `index.js`（`makeRoundEntry`、`sanitizeRoundEntry`、`serializeReview`、`diagramViewOf`）
- Modify: `tests/index.test.js`

- [ ] **Step 1: 写失败的测试**

`tests/index.test.js` 末尾追加：

```js
/** One round entry carrying a diagram, for restore tests. */
function diagramRound(diagram) {
  return {
    round: 1,
    headSha: 'abc',
    startedAt: 1,
    finishedAt: 2,
    baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots: [],
    published: [],
    feedback: null,
    diagram,
  };
}

/** A planned diagram, as the tool leaves it on the round entry. */
function plannedDiagram(overrides = {}) {
  return {
    gate: { decision: 'material', reasons: ['material-change'], forced: false },
    status: 'pending',
    error: null,
    headSha: 'abc',
    title: '',
    summary: '',
    reason: '',
    views: [],
    updatedAt: 1,
    source: 'model',
    ...overrides,
  };
}

test('a persisted diagram is served with its derived change list', async () => {
  const diagram = plannedDiagram({
    status: 'done',
    title: '账本接入',
    views: [{
      id: 'flow',
      type: 'architecture',
      title: '结算链路',
      caption: '',
      spec: {
        type: 'architecture',
        title: '结算链路',
        nodes: [{ id: 'orders', label: 'orders', change: 'modified', evidence: { path: 'src/a.js', line: 1 } }],
        edges: [],
      },
    }],
  });
  const plugin = await setup({ reviews: { 1: newShapeRecord({ rounds: [diagramRound(diagram)] }) } });
  try {
    const review = await plugin.review(1);
    assert.equal(review.diagram.status, 'done');
    assert.equal(review.diagram.title, '账本接入');
    assert.deepEqual(review.diagram.views[0].changes, [
      { subject: 'orders', nodeId: 'orders', change: 'modified', path: 'src/a.js', line: 1, side: 'head' },
    ]);
    // The historical round entry carries the stored data; the derived list lives on the top level.
    assert.deepEqual(review.rounds[0].diagram.views[0].changes, undefined);
  } finally {
    await plugin.dispose();
  }
});

test('a persisted diagram with no displayable view is an explicit error', async () => {
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ rounds: [diagramRound(plannedDiagram({ status: 'done', views: [{ id: 'x', type: 'erd', title: 'x' }] }))], status: 'done' }) },
  });
  try {
    const review = await plugin.review(1);
    assert.equal(review.diagram.status, 'error');
    assert.match(review.diagram.error, /没有可显示的视图/);
  } finally {
    await plugin.dispose();
  }
});

test('a written diagram reaches the cache with its round', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const got = await executeTool('review_get', {}, agent);
      await executeTool('review_update_diagram', { revision: revisionOf(got), applicable: true, title: '账本接入', views: DIAGRAM_VIEWS }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.deepEqual(done.diagram.views[0].changes, DIAGRAM_CHANGES);
    const cachePath = path.join(plugin.home, '.dsh', 'pr-review', CACHE_SLUG);
    let persisted = null;
    for (let attempt = 0; attempt < 60 && persisted === null; attempt += 1) {
      try {
        const entry = JSON.parse(await readFile(cachePath, 'utf8')).reviews?.['1'];
        const round = entry?.rounds?.[entry.rounds.length - 1];
        if (round?.diagram?.status === 'done') persisted = round.diagram;
      } catch {
        // The cache file still holds the previous state; save is debounced.
      }
      if (persisted === null) await delay(50);
    }
    assert.ok(persisted !== null, 'the diagram is written to the cache');
    assert.equal(persisted.views[0].spec.nodes.length, 3);
    assert.equal('changes' in persisted.views[0], false, 'the derived list is not persisted');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node --test tests/index.test.js`
Expected: FAIL。前两个测试在 `review.diagram.status` 处因为 `review.diagram` 是 `null` 抛 `TypeError`（恢复缓存时还没有 `diagram` 字段）；第三个测试在 `done.diagram.views[0].changes` 处拿到 `undefined`。这里预测的失败形态以前两个的 TypeError 为准。

- [ ] **Step 3: 实现**

`index.js` 里 `makeRoundEntry` 的结尾：

```js
    published: [],
    feedback: null,
  };
}
```

改成：

```js
    published: [],
    feedback: null,
    diagram: null,
  };
}
```

`sanitizeRoundEntry` 的结尾：

```js
    feedback: entry?.feedback ?? null,
  };
}
```

改成：

```js
    feedback: entry?.feedback ?? null,
    diagram: sanitizeDiagram(entry?.diagram),
  };
}
```

`serializeReview` 里 Task 7 加的那一行：

```js
    diagram: round?.diagram ?? null,
```

改成：

```js
    diagram: diagramViewOf(round?.diagram),
```

`serializeReview` 函数之后、`/** A quick status row for the pull list; …` 这行注释之前加入：

```js
/** Client view of the current round's diagram: stored data plus each view's derived change list. */
function diagramViewOf(diagram) {
  if (diagram === null || diagram === undefined) return null;
  return {
    ...diagram,
    views: (Array.isArray(diagram.views) ? diagram.views : []).map((view) => ({ ...view, changes: diagramChanges(view.spec) })),
  };
}

```

- [ ] **Step 4: 跑测试，确认通过**

Run: `node --test tests/index.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```sh
git add index.js tests/index.test.js
git commit -m "feat(review): persist and serve the round's change diagram" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 11: 阶段 1 收尾

**Files:**
- Modify: `README.md`、`README.zh-CN.md`（工具清单、配置表）
- Modify: `cordis.patch.yml`、`package.json`（默认配置、版本号）
- Modify: `docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md`（措辞、已知局限、状态行）
- Modify: `diagram-model.js`、`tests/diagram-model.test.js`（报错文案与用例）
- Modify: `prompts/fragments/diagram-rules.md`（三处措辞）
- Modify: `index.js`、`tests/index.test.js`（`gate.forced`、import 注释、两个测试）
- Modify: `review-runner.js`（`gapPrompt` 的排序与一处注释）

- [ ] **Step 1: 全量测试**

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部 PASS，`fail 0`，当前 306 个；本任务补充完之后是 310 个。

- [ ] **Step 2: README、默认配置与版本号**

`README.zh-CN.md` 第 27 行里把：

```
`review_update_conclusion`（乐观锁保护），以及面板动作
```

改成：

```
`review_update_conclusion`、`review_update_diagram`（乐观锁保护），以及面板动作
```

并在这一段末尾（`…verdict 都由 finding 派生。` 之后）另起一段加上：

```
变更图（`review_update_diagram`）只在审查 Agent 的任务要求出图时写入：改动是实质性的才出图，带变更的元素都要指向 PR diff 里真实存在的一行。面板里的「变更图」一节属于阶段 2，本阶段只在数据里下发。
```

`README.md` 第 27 行里把：

```
`review_update_conclusion` (optimistic-lock guarded), plus the panel action
```

改成：

```
`review_update_conclusion`, `review_update_diagram` (optimistic-lock guarded), plus the panel action
```

并在这一段末尾（`…is derived from the findings.` 之后）另起一段加上：

```
The change diagram (`review_update_diagram`) is written only when the review agent's task asks for one: only material changes get a diagram, and every changed element must point at a line the PR diff actually shows. The overview's diagram section arrives in phase 2; this phase only serves the data.
```

两份 README 的「审查行为」配置表各加一行（放在 `autoAnalyze` 行之后）：

中文：

```
| `autoDiagram` | 布尔 | `true` | 审查轮次是否自动出变更图。关闭后本轮不会要求审查 Agent 出图，也不显示变更图数据。 |
```

英文：

```
| `autoDiagram` | boolean | `true` | Whether a review round asks the agent for a change diagram. When off, the round neither asks for one nor serves diagram data. |
```

`cordis.patch.yml` 里 `autoAnalyze: true` 之后加一行（带注释）：

```yaml
        # 每轮审查是否在结论之后出变更图；门槛判定为非实质改动时不出图。
        autoDiagram: true
```

`package.json` 的版本从 `0.5.0` 改成 `0.6.0`。

- [ ] **Step 3: 收尾的小尾巴**

Task 1 复核留下的几条小的，顺手收掉。

`tests/diagram-model.test.js` 的 `classifyPath` 用例表末尾补五行：

```js
    ['tests/fixtures/migration.sql', 'test'],
    ['tests/fixtures/api.proto', 'test'],
    ['src/config/settings.yaml', 'config'],
    ['docs/img.png', 'docs'],
    ['.github/scripts/release.sh', 'config'],
```

「malformed entries never crash and never make a change look small」这个测试里，数字字符串那条断言被同组的 `null` 条目掩盖了，拦不住 `Number()` 强转被去掉的回归。把：

```js
  assert.deepEqual(
    assessMateriality([{ path: 'src/a.ts', previousPath: '', status: 'modified', additions: '12', deletions: '3' }, null]),
    { decision: 'material', reasons: ['material-change'] },
  );
```

改成：

```js
  // Line counts may arrive as numeric strings (Gitee does): they must still count.
  assert.deepEqual(
    assessMateriality([
      { path: 'src/a.ts', previousPath: '', status: 'modified', additions: '10', deletions: '5' },
      { path: 'src/b.ts', previousPath: '', status: 'modified', additions: '12', deletions: '8' },
    ]),
    { decision: 'immaterial', reasons: ['small-change'] },
  );
  assert.deepEqual(
    assessMateriality([{ path: 'src/a.ts', previousPath: '', status: 'modified', additions: '12', deletions: '3' }, null]),
    { decision: 'material', reasons: ['material-change'] },
  );
```

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，仍是 37 个测试（用例加在已有测试里）。

设计文档 §5 的类别表，「仓库根的 `test_*`」改成「任意目录下的 `test_*`」；`*_test.*` / `*_spec.*` 改成 `*_test.*` / `*_spec.*` / `*_test_*` / `*_spec_*`，与实现一致。

设计文档「探针」一节末尾加上已知局限：

```
门槛的已知局限，探针时留意误判率：

- 仓库根 `config/` 目录下的源码（例如 `config/default.ts`）仍归为配置，只改它的 PR 不出图。
- 非根目录的 `docs/`、`config/` 下扩展名不在清单里的文件归为 code，方向是多出图。
- 图片等二进制资产没有行数，一律按实质改动处理。
- Alembic、Rails 迁移这类用代码写的迁移不会被识别为 schema 改动。
- GitHub 把复制文件报成 `copied`，没有行数时按纯重命名处理。
```

Task 3 复核留下的三条，也顺手收掉。

`diagram-model.js` 的 `evidenceOf` 里，文件只有一侧的行时的提示去掉限定语（元素标的是 `modified` 时，「被删除的元素」会对不上）。把：

```js
      fail(`${filePath} 的 diff 只有${hasLine ? '旧' : '新'}侧的行；${hasLine ? '被删除的元素请改用 baseLine' : '新增或修改的元素请改用 line'}`, where);
```

改成：

```js
      fail(`${filePath} 的 diff 只有${hasLine ? '旧' : '新'}侧的行；请改用 ${hasLine ? 'baseLine（旧侧行号）' : 'line（新侧行号）'}`, where);
```

`tests/diagram-model.test.js` 里对应的两条断言改成 `/src\/audit\.ts 的 diff 只有旧侧的行；请改用 baseLine/` 和 `/src\/ledger\.ts 的 diff 只有新侧的行；请改用 line/`。

「evidence on the wrong side of a new or deleted file says which side to use」这个测试末尾补一条：文件在变更清单和 diff 里，但没有任何 hunk（纯重命名）：

```js
  // A file with no hunk at all (a pure rename) has nothing to cite on either side.
  const renameOnly = {
    ...CONTEXT,
    changedFiles: new Set([...CONTEXT.changedFiles, 'src/renamed.ts']),
    diffFiles: new Map([...CONTEXT.diffFiles, ['src/renamed.ts', {
      binary: false,
      text: 'diff --git a/src/old.ts b/src/renamed.ts\nsimilarity index 100%\nrename from src/old.ts\nrename to src/renamed.ts\n',
    }]]),
  };
  assert.throws(
    () => validateDiagram({ ...architectureSpec(), nodes: [{ id: 'old', label: 'Old name', change: 'removed', evidence: { path: 'src/renamed.ts', baseLine: 1 } }] }, renameOnly, ''),
    /src\/renamed\.ts 没有可核对的 diff/,
  );
```

「empty optional fields count as absent」里的节点把 `group: ''` 改成 `group: '   '`（全空白同样当没写）。

`diagram-model.js` 的 `validateDiagramInput` 里，视图数量的报错在 Task 4 补充里被写成了硬编码，改回引用常量。把：

```js
    fail('须有 1–4 张视图', 'views');
```

改成：

```js
    fail(`须有 1–${DIAGRAM_LIMITS.maxViews} 张视图`, 'views');
```

`diagram-model.js` 的 `diagramChanges` 再收紧一处：残缺的元素不出不完整的行（质量审查实测，缓存元素级损坏时约一成的行缺 `line` 或 `subject`）。把：

```js
  const changed = (element) => element !== null && typeof element === 'object'
    && typeof element.change === 'string' && element.change !== ''
    && element.evidence !== null && typeof element.evidence === 'object'
    && typeof element.evidence.path === 'string' && element.evidence.path !== '';
```

改成：

```js
  const changed = (element) => element !== null && typeof element === 'object'
    && typeof element.change === 'string' && element.change !== ''
    && element.evidence !== null && typeof element.evidence === 'object'
    && typeof element.evidence.path === 'string' && element.evidence.path !== ''
    && Number.isInteger(element.evidence.line ?? element.evidence.baseLine)
    && (element.evidence.line ?? element.evidence.baseLine) >= 1;
```

把节点那段循环：

```js
  for (const node of nodes) {
    if (!changed(node)) continue;
    rows.push(row(node.label, node.id, node));
  }
```

改成（节点没有可读的 label 时 `subject` 回退到 id；没有字符串 id 的节点不出行）：

```js
  for (const node of nodes) {
    if (!changed(node) || typeof node.id !== 'string') continue;
    rows.push(row(typeof node.label === 'string' && node.label !== '' ? node.label : node.id, node.id, node));
  }
```

`tests/diagram-model.test.js` 的「diagramChanges skips malformed elements instead of throwing」里补一条：

```js
  // An element whose evidence has no usable line yields no row, not a row without a line.
  assert.deepEqual(diagramChanges({ nodes: [{ id: 'a', label: 'A', change: 'added', evidence: { path: 'src/ledger.ts' } }], edges: [] }), []);
```

`diagram-model.js` 的 `sanitizeDiagram` 里，状态是 `error` 却没有字符串 `error` 时给一句兜底文案（面板显示的是 `error` 的摘要）。把：

```js
  const knownStatus = DIAGRAM_STATUSES.includes(raw.status);
  let status = knownStatus ? raw.status : 'error';
  let error = typeof raw.error === 'string' ? raw.error : (knownStatus ? null : '变更图状态未知');
```

改成：

```js
  const knownStatus = DIAGRAM_STATUSES.includes(raw.status);
  let status = knownStatus ? raw.status : 'error';
  // An error state always carries something to show: the stored text, or a fallback line.
  let error = typeof raw.error === 'string' ? raw.error : (knownStatus ? null : '变更图状态未知');
  if (status === 'error' && error === null) error = '变更图生成失败，原因未记录';
```

`tests/diagram-model.test.js` 的「sanitizeDiagram keeps a sound diagram…」末尾（最后的 `});` 之前）补三条：

```js
  assert.equal(sanitizeDiagram({ ...stored, status: 'error' }).error, '变更图生成失败，原因未记录');
  // A sound view with a lost gate still satisfies the requirement once it was written for this head.
  assert.equal(diagramSatisfied(sanitizeDiagram({ ...stored, gate: undefined }), 'abc'), true);
  // A broken view does not reserve its id: a sound view with the same id later is kept.
  const shadowed = sanitizeDiagram({ ...stored, views: [{ ...sound, spec: null }, sound] });
  assert.deepEqual(shadowed.views.map((view) => view.id), ['flow']);
```

Task 7 复核留下的，也顺手收掉。

`index.js` 的 `evaluateDiagramGate` 里，线上写入的 `gate` 补上 `forced`，和 `sanitizeDiagram` 恢复出来的形状一致。把：

```js
      gate: assessMateriality(record.files),
```

改成：

```js
      gate: { ...assessMateriality(record.files), forced: false },
```

同一个文件顶部那段 `diagram-model.js` 的 import，在它上面加一行注释：

```js
// The gate needs only assessMateriality; the diagram write tool and the restore path use the rest.
```

`tests/index.test.js` 末尾补一个测试，钉住「同 head 重试沿用已有的 `diagram`」：

```js
test('a same-head retry keeps the diagram the earlier attempt planned', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const first = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: false });
    const second = await plugin.waitFor(1, (review) => review.status !== 'reviewing' && review.startedAt !== first.startedAt, 8000);
    assert.equal(second.diagram.updatedAt, first.diagram.updatedAt, 'the planned diagram is reused, not re-evaluated');
    assert.equal(second.diagram.gate.forced, false);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});
```

Run: `node --test tests/index.test.js`
Expected: PASS，多一个测试。

Task 10 复核留下的两处，也顺手收掉。

`index.js` 的 `serializeReview` 里，`rounds` 的映射剥掉 `diagram`（v1 不展示历史轮的图，顶层那份才是面板的数据；不剥的话每次 `/review` 都多带上每轮的原始图）。把：

```js
    rounds: (Array.isArray(record.rounds) ? record.rounds : []).map((entry) => ({
      ...entry,
```

改成：

```js
    // The round list carries no diagram: v1 shows only the current round, served at the top level.
    rounds: (Array.isArray(record.rounds) ? record.rounds : []).map(({ diagram, ...entry }) => ({
      ...entry,
```

`tests/index.test.js` 的「a persisted diagram is served with its derived change list」里，把：

```js
    assert.deepEqual(review.rounds[0].diagram.views[0].changes, undefined);
```

改成：

```js
    assert.equal(review.rounds[0].diagram, undefined, 'the round list carries no diagram; the top level does');
```

同一个测试文件末尾补两个测试：

```js
test('a record restored from an older cache has no diagram', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord() } });
  try {
    const review = await plugin.review(1);
    assert.equal(review.diagram, null);
  } finally {
    await plugin.dispose();
  }
});

test('a restored diagram with a malformed element still serves a change list', async () => {
  const diagram = plannedDiagram({
    status: 'done',
    views: [{
      id: 'flow',
      type: 'architecture',
      title: 'T',
      caption: '',
      spec: {
        type: 'architecture',
        title: 'T',
        nodes: [{ id: 'a', change: 'added', evidence: { path: 'src/a.js', line: 1 } }],
        edges: [],
      },
    }],
  });
  const plugin = await setup({ reviews: { 1: newShapeRecord({ rounds: [diagramRound(diagram)] }) } });
  try {
    const review = await plugin.review(1);
    assert.equal(review.diagram.status, 'done');
    assert.deepEqual(review.diagram.views[0].changes, [
      { subject: 'a', nodeId: 'a', change: 'added', path: 'src/a.js', line: 1, side: 'head' },
    ]);
  } finally {
    await plugin.dispose();
  }
});
```

Run: `node --test tests/index.test.js`
Expected: PASS，85 个测试。

`prompts/fragments/diagram-rules.md` 里三处措辞收紧（Task 6 复核留下的）：

把：

```
`from` 和 `to` 都填节点的 `id`。表里写「不写」的图种不要带 `groups` 或节点的 `group`，带了会被拒绝。
```

改成：

```
`from` 和 `to` 都填节点的 `id`。表里写「不写」的图种不要带 `groups` 或节点的 `group`，带了非空的值会被拒绝。
```

把：

```
节点 1–24 个，边最多 48 条，分组最多 6 个。`id` 以字母开头，只含字母、数字、`_`、`-`，一张图内唯一。
```

改成：

```
节点 1–24 个，边最多 48 条，分组最多 6 个。`id` 以字母开头，只含字母、数字、`_`、`-`，不超过 40 字符，一张图内唯一。
```

把：

```
用 `review_update_diagram` 一次整体替换：`{ number, revision, applicable: true, title, summary, views: [{ id, type, title, caption?, diagram }] }`，`diagram` 就是上面示例那样的结构
```

改成：

```
用 `review_update_diagram` 一次整体替换：`{ number, revision, applicable: true, title, summary, views: [{ id, type, title, caption?, diagram }] }`，`title` 必填，视图的 `id` 在一次提交内唯一；`diagram` 就是上面示例那样的结构
```

`tests/index.test.js` 末尾补一个测试，钉住工具的三条拒绝路径（Task 9 复核留下的）：

```js
test('diagram writes reject a verdict-worded reason, too many views, and a stale follow-up write', async () => {
  const workspace = await makeGitWorkspace();
  const verdict = {};
  const many = {};
  const stale = {};
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      try {
        await executeTool('review_update_diagram', { revision, applicable: false, reason: '可以合并' }, agent);
      } catch (error) {
        verdict.message = error.message;
      }
      try {
        await executeTool('review_update_diagram', { revision, applicable: true, title: 't', views: [DIAGRAM_VIEWS[0], DIAGRAM_VIEWS[0], DIAGRAM_VIEWS[0], DIAGRAM_VIEWS[0], DIAGRAM_VIEWS[0]] }, agent);
      } catch (error) {
        many.message = error.message;
      }
      await executeTool('review_update_diagram', { revision, applicable: true, title: '账本接入', views: DIAGRAM_VIEWS }, agent);
      try {
        await executeTool('review_update_conclusion', { revision, summary: '太旧了', entries: [], nextSteps: [], resolutions: [] }, agent);
      } catch (error) {
        stale.message = error.message;
      }
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.match(String(verdict.message), /含有判定字样/);
    assert.match(String(many.message), /须有 1–4 张视图/);
    assert.match(String(stale.message), /审查数据已被更新/);
    assert.equal(done.diagram.status, 'done');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});
```

Run: `node --test tests/index.test.js`
Expected: PASS，86 个测试。

`review-runner.js` 的 `gapPrompt` 里，把 revision 提醒挪到规范块之前，让规范块收尾（模型对结尾的指令最敏感）。把：

```js
    if (sections.some((item) => item.startsWith('变更图'))) {
      lines.push('变更图：按下面的出图规范，用 `review_update_diagram` 提交；确实没有结构性变化就提交 `applicable: false` 并写理由。');
      if (diagramRules !== '') lines.push('', diagramRules);
    }
    lines.push('请先重新调用 `review_get` 取最新 revision，再写回终稿；首次写结论必须带 summary。');
```

改成：

```js
    if (sections.some((item) => item.startsWith('变更图'))) {
      lines.push('变更图：按下面的出图规范，用 `review_update_diagram` 提交；确实没有结构性变化就提交 `applicable: false` 并写理由。');
    }
    lines.push('请先重新调用 `review_get` 取最新 revision，再写回终稿；首次写结论必须带 summary。');
    if (diagramRules !== '') lines.push('', diagramRules);
```

`diagramSectionOf` 的注释补上半句，把「已满足」这一种也写进去：

```js
/** The diagram part of the task message: step 7 plus the rules, why there is no diagram, or that it is done. */
```

Run: `node --test tests/review-runner.test.js`
Expected: PASS，33 个测试。

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部通过，310 个。

Run: `node --test tests/diagram-model.test.js`
Expected: PASS，仍是 37 个测试（用例加在已有测试里）。

- [ ] **Step 4: spec 的几处措辞**

Task 0 的质量审查指出的几处，顺手改掉。都在 `docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md`。

§7.1 的代码示意里，`6. 调用 \`review_update_conclusion\`…` 和 `{{diagramSection}}` 之间加一个空行（和 Task 8 实际写进模板的一致）。

§7.1 表格的 `immaterial` 行，把转述改成原样引用：

```
| `immaterial` | 一句说明：本轮不产出变更图，改动不满足出图门槛（原因），不需要调用 `review_update_diagram` |
```

改成：

```
| `immaterial` | 「本轮不产出变更图：改动不满足出图门槛（原因），不需要调用 `review_update_diagram`。」 |
```

§7.2 第一条，把「（英文按大写原样匹配）」从提示词内容的列表里拿掉，因为那句是规则而不是要写进提示词的文字：

```
不是风险判定；`SAFE`、`LOW RISK`、`MERGEABLE`、`NO IMPACT`、`VERIFIED PR`（英文按大写原样匹配）、可以合并、可合并、无风险、没有影响，这些字样会被拒绝。
```

改成：

```
不是风险判定；`SAFE`、`LOW RISK`、`MERGEABLE`、`NO IMPACT`、`VERIFIED PR`、可以合并、可合并、无风险、没有影响，这些字样会被拒绝。
```

匹配规则挪到 §7.4 的校验内容里，把：

```
- 判定字样：任何文本字段命中即拒绝。
```

改成：

```
- 判定字样：任何文本字段命中即拒绝。英文按大写原样匹配，中文按子串匹配。
```

§14 的测试策略，把：

```
- `tests/review-runner.test.js`：两种门槛下的任务消息；
```

改成：

```
- `tests/review-runner.test.js`：material / immaterial / 未启用三种情况下的任务消息；
```

§16「轮次变长」那一条里的「阶段 0 记录耗时增量」改成「探针记录耗时增量」。

- [ ] **Step 5: spec 的状态行**

把 `状态：设计草案，待评审` 改成 `状态：阶段 1 已实现，待实机探针`。

- [ ] **Step 6: Commit**

```sh
git add README.md README.zh-CN.md docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md diagram-model.js tests/diagram-model.test.js prompts/fragments/diagram-rules.md index.js tests/index.test.js review-runner.js tests/review-runner.test.js cordis.patch.yml package.json
git commit -m "chore: close out phase 1 of the change diagram" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 11 补充：质量审查后的措辞与容错

Task 11 复核留下的五处，最后一个小提交。

**Files:**
- Modify: `tests/index.test.js`、`index.js`、`README.md`、`README.zh-CN.md`、`docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md`

1. `tests/index.test.js` 第 3408 行的旧注释「The historical round entry carries the stored data; the derived list lives on the top level.」与下一行断言矛盾，换成：`// The round list carries no diagram in v1; the current one is served at the top level with its changes.`
2. 设计文档 §7.1 表格下的一段话（Task 8 修订时漏改）：「`coverageRequirement` 在 `material` 时追加「本轮还要求 `review_update_diagram` 写回变更图」。同轮重试且图已存在时，重试说明追加「变更图已存在，不要重写」。」改成：「`coverageRequirement` 在 `material` 且图仍未写回时追加「本轮还要求 `review_update_diagram` 写回变更图」。同轮重试且图已完成时，`diagramSection` 换成一句「变更图已写回或已判定不适用，本轮不需要再调用 `review_update_diagram`」，覆盖率要求不再追加。」
3. 设计文档 §15 的阶段 2 清单里只处理版本项（`cordis.patch.yml`、README（中英）保留在清单里，阶段 2 仍要写图的说明），整句改为：「`client.diagram.js`（布局、渲染、交互）、总览接入、i18n、README（中英）；`cordis.patch.yml` 的配置在阶段 1 已加，版本在阶段 1 已升到 0.6.0，阶段 2 都不重复改。」
4. README 双语的关闭行为措辞与实现对齐（只影响关闭之后开始的轮次）：中文「关闭后本轮不会要求审查 Agent 出图，也不显示变更图数据」改成「关闭之后开始的轮次既不要求审查 Agent 出图，也不下发变更图数据」；英文「When off, the round neither asks for one nor serves diagram data.」改成「When off, rounds that start afterwards neither ask for one nor serve diagram data.」
5. `index.js` 的 `serializeReview` 里 `rounds` 的映射恢复对 `null` 条目的容错（解构 `null` 会抛）。把：

```js
    // The round list carries no diagram: v1 shows only the current round, served at the top level.
    rounds: (Array.isArray(record.rounds) ? record.rounds : []).map(({ diagram, ...entry }) => ({
      ...entry,
      snapshots: (Array.isArray(entry?.snapshots) ? entry.snapshots : []).map((snapshot) => ({
        ...snapshot,
        view: conclusionViewOf(snapshot.conclusion, snapshot.findings, snapshot.report?.order ?? []),
      })),
    })),
```

改成：

```js
    // The round list carries no diagram: v1 shows only the current round, served at the top level.
    rounds: (Array.isArray(record.rounds) ? record.rounds : []).map((entry) => {
      const { diagram, ...rest } = entry ?? {};
      return {
        ...rest,
        snapshots: (Array.isArray(rest.snapshots) ? rest.snapshots : []).map((snapshot) => ({
          ...snapshot,
          view: conclusionViewOf(snapshot.conclusion, snapshot.findings, snapshot.report?.order ?? []),
        })),
      };
    }),
```

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部通过，310 个。

提交：

```sh
git add tests/index.test.js index.js README.md README.zh-CN.md docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md
git commit -m "docs: align the wrap-up wording with the shipped behaviour" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## 最终审查收尾

整分支审查（`main..HEAD`）结论「可以合并」，无 Critical/Important。以下 Minor 修掉，另有一条转入探针清单。

**Files:**
- Modify: `diagram-model.js`、`review-runner.js`、`README.md`、`README.zh-CN.md`、`tests/diagram-model.test.js`、`tests/index.test.js`

1. `diagram-model.js` 的 `diagramChanges`：证据侧别与 `changed` 用同一判定——`line` 是 ≥1 的整数算新侧，否则有效的 `baseLine` 算旧侧；`from`/`to` 不是非空字符串的边跳过，不再拼出 `undefined → undefined`。测试补 `line: null` / `line: 0` 加 `baseLine`，以及缺端点的边。
2. `diagram-model.js` 的 `diagramSatisfied`：缺 `gate` 按 `material` 读（与 `sanitizeDiagram` 一致），只有 `gate.decision === 'immaterial'` 直接算满足。同步改 `tests/diagram-model.test.js` 里把「缺 gate 算满足」钉住的那条断言；`review-runner.js` 的 `diagramPending`、`diagramSectionOf` 与 `index.js` 写工具的门槛判断也统一成「只有 immaterial 才不要求」，避免缺 gate 时一边要求出图、一边拒绝写入。
3. `diagram-model.js`：一次 `validateDiagramInput` 内按路径缓存 `diffHunkRanges`，避免同一文件的 diff 被每个证据元素重复解析。
4. `review-runner.js` 的 analyze 路径 incomplete 文案点名缺的收口项：只拼非空部分，例如「审查未完成：2 个文件未写分析，报告、变更图（review_update_diagram）未写回」。
5. 两份 README 的完整配置块（各 5 处）在 `autoAnalyze: true` 后补 `    autoDiagram: true`。
6. 测试补齐：`validateDiagram` 的 `maxEdges`、`maxGroups`、group id 重复、id 格式、label / note 长度；`review_update_diagram` 的 40000 字符 `LIMIT_EXCEEDED`；`rounds` 含 `null` 条目的下发（测试名写清是「缓存条目在恢复时被清洗」，不声称覆盖 `serializeReview` 的解构）。把 `tests/index.test.js:3229` 的注释与测试名改成它实际断言的内容；analyze 路径的 incomplete 文案补断言 `/变更图（review_update_diagram）未写回/`。
7. 探针项（不改代码）：确认工具执行上下文里的 `exec.agent` 能取到 session id；`review_update_diagram` 取不到时 fail closed 会拒绝真正的 runner。写进设计文档 §15 的探针清单。

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`

提交：

```sh
git add diagram-model.js review-runner.js README.md README.zh-CN.md tests/diagram-model.test.js tests/index.test.js docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md docs/superpowers/plans/2026-12-05-change-diagram-host-side.md
git commit -m "fix(diagram): tighten the final review's loose ends" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## 整体复核收尾

独立整分支复核结论「可以合并」，以下 Minor 全修。

**Files:**
- Modify: `diagram-model.js`、`index.js`、`prompts/fragments/diagram-rules.md`、`tests/diagram-model.test.js`、`tests/index.test.js`（设计文档已由协调方同步）

1. `classifyPath` 与 spec §5 对齐：`Dockerfile*` / `Makefile*`、`LICENSE*` / `NOTICE*` / `COPYING*` 改成前缀匹配；spec 表已补齐实现已有的 `doc/`、`migration/`、`-test`/`-spec`、`bun.lock` 形态。`classifyPath` 测试补 `Dockerfile-alpine`、`Makefile-am`、`LICENSEfoo`。
2. 写工具在 `ensureDiffFiles` 之后、写回之前复查 `assertDiagramRunner` 与 `assertToolRevision`，关掉 await 窗口。
3. 工具 schema 里 `views[].id` 的描述补「不超过 40 字符」（spec §7.3 已同步）。
4. `diagram-rules.md` 补一句「`kind` 只用于 `sequence` 的边；其他图种带非空 `kind` 也会被拒绝」。
5. 测试：`autoDiagram` 关闭的用例断言 `status === 'done'`，并加一条关闭时写图被拒（`本轮未计划变更图`）的插件级用例。
6. 复核后追加：`LICENSE*` / `Dockerfile*` / `Makefile*` 改用原始大小写匹配并只接受整名小写形式，避免 `licenseService.ts`、`dockerfile-parser.ts` 被误分类；测试名正则补行尾（`run_test`、`deploy_test` 算 test）；`diagram-rules.md` 的「原样匹配」改「整词匹配」。spec §5 措辞同步。

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`

提交：

```sh
git add diagram-model.js index.js prompts/fragments/diagram-rules.md tests/diagram-model.test.js tests/index.test.js
git commit -m "fix(diagram): close the whole-branch review's loose ends" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## 结论行内开关的挤压修复

本地实机测试时发现「修改建议」条目的正文被挤成一列。原因不在数据：`.prr-linklike` 是给整行链接用的 `display:block;width:100%`，被复用到与正文同处一个 flex 行的「隐藏 / 显示」按钮上；按钮吃掉整行宽度，正文缩到 min-content（约一个汉字宽）。

- `client.core.js` 新增 `.prr-linklike-inline{display:inline-block;width:auto;flex:0 0 auto;white-space:nowrap;word-break:normal}`，放在 `.prr-linklike` 之后。
- `client.conclusion.js` 的隐藏 / 显示按钮改用 `prr-linklike prr-linklike-inline`。
- `tests/client.test.js` 增加回归测试：按钮带行内修饰类，CSS 规则含 `width:auto` 与 `flex:0 0 auto`。
- `client.js` 的 chunk 戳随 `node scripts/stamp.js` 更新。

---

## 审查提示：先复现再下结论

实机测试发现评审会凭代码形态给出与源码/测试不符的阻塞主张。提示侧加一条约束：

- `prompts/fragments/review-framework.md` 新增「先复现再下结论」：报 block 前先读相关测试确认是否已覆盖；没有覆盖就沿真实调用链把触发条件走通，并把路径写进 `problem`；走不通的怀疑不写 block，最多写 suggest；没读测试前不断言「测试覆盖不到」。
- `review-runner.js` 的逐文件分析规则同步这条（Agent 任务提示实际生效的位置）。
- 测试：`tests/prompts.test.js` 断言片段含该节；`tests/review-runner.test.js` 断言任务提示含该规则。

---

## 实机探针（人工，需要 DSH）

这一步决定要不要进阶段 2，由人在 DSH 实机上做。

1. 把这个分支装进一个 DSH profile：在 worktree 里执行 `dsh plugin --profile <name> add <worktree 路径>`，重启 Harness，确认日志里有 `[pr-review] ready`。
2. 打开一个有实质改动的 PR，点「立即审查」。等这一轮结束。
3. 在主对话里让 Agent 调 `review_get`，或直接请求 `/pr-review-api/review?number=<N>`，看 `diagram`：
   - `gate.decision` 是不是 `material`，原因对不对；
   - `status` 是 `done`、`not-applicable`，还是轮次停在了 `incomplete`。
4. 记录三件事：Agent 修复了几次才通过校验、这一轮比不出图时多了多少时间、`views[].spec` 画出来的东西人能不能看懂（对照 diff 读节点和边）。
5. 把结论写进 spec 的「探针」一节。修复循环经常打满，或者图不可读，就先改规范或图结构，再写阶段 2 的计划。
