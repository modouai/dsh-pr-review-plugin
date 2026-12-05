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
