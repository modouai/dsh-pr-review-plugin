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
