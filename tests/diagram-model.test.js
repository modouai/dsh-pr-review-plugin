/**
 * Change-diagram model: the materiality gate, hunk ranges, the DiagramSpec contract and the
 * derived change list. Pure functions, so everything is exercised directly.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CHANGE_STATUSES,
  DiagramError,
  assessMateriality,
  classifyPath,
  diagramChanges,
  diagramReasonOf,
  diagramSatisfied,
  sanitizeDiagram,
  validateDiagram,
  validateDiagramInput,
} from '../diagram-model.js';
import { diffHunkRanges, parseDiff } from '../diff.js';
import { unifiedDiffFromFiles } from '../provider-common.js';

test('the package ships the diagram model', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('diagram-model.js'));
});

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
    ['LICENSEfoo', 'docs'],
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
    ['Dockerfile-alpine', 'config'],
    ['Makefile-am', 'config'],
    ['src/checkout.ts', 'code'],
    ['src/latest.ts', 'code'],
    ['app.rc.ts', 'code'],
    ['src/config/gen.ts', 'code'],
    ['internal/docs/gen.go', 'code'],
    ['src/licenseService.ts', 'code'],
    ['src/noticeboard.ts', 'code'],
    ['src/copyingHelper.ts', 'code'],
    ['scripts/dockerfile-parser.ts', 'code'],
    ['src/makefile-generator.ts', 'code'],
    ['license', 'docs'],
    ['dockerfile', 'config'],
    ['scripts/run_test', 'test'],
    ['deploy_test', 'test'],
    ['a-test', 'test'],
    ['tests/fixtures/migration.sql', 'test'],
    ['tests/fixtures/api.proto', 'test'],
    ['src/config/settings.yaml', 'config'],
    ['docs/img.png', 'docs'],
    ['.github/scripts/release.sh', 'config'],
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
  assert.deepEqual(
    assessMateriality([{ path: 'src/empty.ts', status: 'added', additions: 0, deletions: 0 }]),
    { decision: 'material', reasons: ['material-change'] },
  );
});

test('a file that only moved is a pure rename even when the platform says modified', () => {
  const moved = { path: 'src/new.ts', previousPath: 'src/old.ts', status: 'modified', additions: 0, deletions: 0 };
  assert.deepEqual(assessMateriality([moved]), { decision: 'immaterial', reasons: ['rename-only'] });
});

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
      { id: 'ledger', label: 'Ledger service', note: '新增的账本服务。', change: 'added', evidence: { path: 'src/ledger.ts', line: 2 } },
      { id: 'audit', label: 'Audit service', change: 'removed', evidence: { path: 'src/audit.ts', baseLine: 1 } },
      { id: 'orders', label: 'Orders', sublabel: 'PostgreSQL', emphasis: true },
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
  assert.equal(spec.nodes[3].emphasis, true);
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

test('validateDiagram enforces the remaining shape limits', () => {
  const spec = architectureSpec();
  const node = spec.nodes[0];
  invalid({ ...spec, edges: Array.from({ length: 49 }, () => ({ from: 'checkout', to: 'orders' })) }, /边不能超过 48 条/);
  invalid({ ...spec, groups: Array.from({ length: 7 }, (_, index) => ({ id: `g${index}`, label: 'G' })) }, /groups 不能超过 6 个/);
  invalid({ ...spec, groups: [{ id: 'prod', label: 'P' }, { id: 'prod', label: 'Q' }] }, /group id 重复：prod/);
  invalid({ ...spec, nodes: [{ ...node, id: '1bad' }] }, /id 必须以字母开头/);
  invalid({ ...spec, nodes: [{ ...node, label: 'x'.repeat(61) }] }, /label 超过 60 字/);
  invalid({ ...spec, edges: [{ from: 'checkout', to: 'orders', label: 'x'.repeat(41) }] }, /label 超过 40 字/);
  invalid({ ...spec, nodes: [{ ...node, note: 'x'.repeat(301) }] }, /note 超过 300 字/);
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
    /src\/audit\.ts 的 diff 只有旧侧的行；请改用 baseLine/,
  );
  assert.throws(
    () => validate({ ...architectureSpec(), nodes: [{ id: 'ledger', label: 'Ledger service', change: 'added', evidence: { path: 'src/ledger.ts', baseLine: 1 } }] }),
    /src\/ledger\.ts 的 diff 只有新侧的行；请改用 line/,
  );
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
});

test('empty optional fields count as absent', () => {
  const nodes = architectureSpec().nodes;
  const spec = validate({
    type: 'sequence',
    title: '时序',
    caption: '   ',
    groups: [],
    nodes: [{ id: 'checkout', label: 'Checkout API', change: '', group: '   ' }],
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
  assert.throws(() => validateDiagramInput({ title: 't', views: [] }, CONTEXT), /须有 1–4 张视图/);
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
  // An element whose evidence has no usable line yields no row, not a row without a line.
  assert.deepEqual(diagramChanges({ nodes: [{ id: 'a', label: 'A', change: 'added', evidence: { path: 'src/ledger.ts' } }], edges: [] }), []);
  assert.deepEqual(diagramChanges({ nodes: [{ id: 'a', label: 'A', change: 'weird', evidence: { path: 'p', line: 1 } }], edges: [] }), []);
});

test('diagramChanges reads the side from the evidence field that holds the usable line', () => {
  const base = { id: 'a', label: 'A', change: 'added' };
  const expected = [{ subject: 'A', nodeId: 'a', change: 'added', path: 'src/a.ts', line: 3, side: 'base' }];
  assert.deepEqual(
    diagramChanges({ nodes: [{ ...base, evidence: { path: 'src/a.ts', line: null, baseLine: 3 } }], edges: [] }),
    expected,
  );
  assert.deepEqual(
    diagramChanges({ nodes: [{ ...base, evidence: { path: 'src/a.ts', line: 0, baseLine: 3 } }], edges: [] }),
    expected,
  );
});

test('diagramChanges skips an edge whose endpoints are gone', () => {
  assert.deepEqual(
    diagramChanges({ nodes: [], edges: [{ change: 'added', evidence: { path: 'p', line: 1 } }] }),
    [],
  );
  assert.deepEqual(
    diagramChanges({ nodes: [], edges: [{ from: 'a', to: 7, change: 'added', evidence: { path: 'p', line: 1 } }] }),
    [],
  );
});

test('diagramSatisfied stays unmet for a malformed planned diagram', () => {
  assert.equal(diagramSatisfied({}, 'abc'), false, 'a missing gate reads as material');
  assert.equal(diagramSatisfied({ gate: { decision: 'material' }, status: 'weird' }, 'abc'), false);
  assert.equal(diagramSatisfied({ gate: { decision: 'material' }, status: 'done' }, 'abc'), false);
});

test('sanitizeDiagram keeps a sound diagram and turns the rest into explicit states', () => {
  assert.equal(sanitizeDiagram(null), null);
  assert.equal(sanitizeDiagram([]), null, 'an array is not a diagram');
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
  assert.equal(sanitizeDiagram({ ...stored, status: 'error' }).error, '变更图生成失败，原因未记录');
  // A sound view with a lost gate still satisfies the requirement once it was written for this head.
  assert.equal(diagramSatisfied(sanitizeDiagram({ ...stored, gate: undefined }), 'abc'), true);
  // A broken view does not reserve its id: a sound view with the same id later is kept.
  const shadowed = sanitizeDiagram({ ...stored, views: [{ ...sound, spec: null }, sound] });
  assert.deepEqual(shadowed.views.map((view) => view.id), ['flow']);
});

test('the diagram rules fragment ships three examples in canonical form', () => {
  const rules = readFileSync(new URL('../prompts/fragments/diagram-rules.md', import.meta.url), 'utf8');
  const examples = [...rules.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => JSON.parse(match[1]));
  assert.deepEqual(examples.map((example) => example.type), ['architecture', 'sequence', 'erd']);
  // An example must survive validation untouched: a misspelled field would be dropped silently.
  for (const example of examples) assert.deepEqual(validateDiagram(example, CONTEXT, `views/${example.type}`), example);
});
