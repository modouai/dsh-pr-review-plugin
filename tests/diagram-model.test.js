/**
 * Change-diagram model: the materiality gate, hunk ranges, the DiagramSpec contract and the
 * derived change list. Pure functions, so everything is exercised directly.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { assessMateriality, classifyPath } from '../diagram-model.js';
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
