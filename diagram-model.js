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
