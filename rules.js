/**
 * Built-in review rule packs selected by changed-file path globs.
 *
 * The packs in `prompts/rules/*.md` are review checklists, not static analyzers: path
 * matching is deterministic, but judgement stays with the review agent and goes through
 * the normal evidence gate. Each matched pack is injected once per review together with
 * the files it applies to; files that match no specific pack get the generic pack.
 */

import { rulePack } from './prompts.js';

/** Path-glob matched packs, in injection order. */
export const RULE_PACKS = [
  { id: 'workflow', title: 'GitHub Actions 工作流', pattern: '.github/workflows/**/*.{yml,yaml}' },
  { id: 'js-ts', title: 'JS/TS 与 React', pattern: '**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}' },
  { id: 'go', title: 'Go', pattern: '**/*.go' },
  { id: 'json', title: 'JSON', pattern: '**/*.{json,json5,jsonc}' },
];

/** Fallback pack for files that matched no specific pack. */
export const DEFAULT_RULE_PACK = { id: 'default', title: '通用' };

/** How many matched files are listed inline before the list is summarized. */
export const MAX_LISTED_RULE_FILES = 30;

/** Normalize a repository-relative path for glob matching. */
function normalizePath(filePath) {
  return String(filePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function splitTopLevelCommas(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') depth -= 1;
    else if (text[index] === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Expand `{a,b}` groups into plain globs; nested groups are handled recursively. */
export function expandBraces(pattern) {
  const text = String(pattern ?? '');
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '{') continue;
    let depth = 0;
    let close = -1;
    for (let cursor = index; cursor < text.length; cursor += 1) {
      if (text[cursor] === '{') depth += 1;
      else if (text[cursor] === '}') {
        depth -= 1;
        if (depth === 0) {
          close = cursor;
          break;
        }
      }
    }
    if (close === -1) break;
    const prefix = text.slice(0, index);
    const suffix = text.slice(close + 1);
    const parts = splitTopLevelCommas(text.slice(index + 1, close));
    return parts.flatMap((part) => expandBraces(`${prefix}${part}${suffix}`));
  }
  return [text];
}

function globBodyToRegex(pattern) {
  let out = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index];
    if (ch === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          // `**/` matches zero or more leading directories.
          out += '(?:.*/)?';
          index += 2;
        } else {
          out += '.*';
          index += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  return out;
}

/** Compile a glob (`**`, `*`, `?`, `{a,b}`) into an anchored regular expression. */
export function globToRegExp(pattern) {
  const body = expandBraces(pattern).map((item) => globBodyToRegex(item)).join('|');
  return new RegExp(`^(?:${body})$`);
}

export function globMatches(pattern, filePath) {
  return globToRegExp(pattern).test(normalizePath(filePath));
}

/**
 * Match changed files against the built-in rule packs.
 * Returns `[{ id, title, matched, text }]`; `matched` lists every matching path.
 */
export function matchRulePacks(files) {
  const paths = [];
  const seen = new Set();
  for (const raw of Array.isArray(files) ? files : []) {
    const filePath = normalizePath(raw);
    if (filePath === '' || seen.has(filePath)) continue;
    seen.add(filePath);
    paths.push(filePath);
  }
  if (paths.length === 0) return [];
  const matchedSpecific = new Set();
  const packs = [];
  for (const pack of RULE_PACKS) {
    const matched = paths.filter((filePath) => globMatches(pack.pattern, filePath));
    if (matched.length === 0) continue;
    for (const filePath of matched) matchedSpecific.add(filePath);
    packs.push({ id: pack.id, title: pack.title, matched, text: rulePack(pack.id) });
  }
  const fallback = paths.filter((filePath) => !matchedSpecific.has(filePath));
  if (fallback.length > 0) {
    packs.push({
      id: DEFAULT_RULE_PACK.id,
      title: DEFAULT_RULE_PACK.title,
      matched: fallback,
      text: rulePack(DEFAULT_RULE_PACK.id),
    });
  }
  return packs;
}

/** Task-prompt section for the rule packs matched by the changed files; empty when no files. */
export function rulePacksPrompt(files) {
  const packs = matchRulePacks(files);
  if (packs.length === 0) return '';
  const lines = [
    '## 路径专项规则',
    '',
    '以下规则包按本轮变更文件的路径自动匹配，只适用于列出的文件。把规则正文当作对应文件的专项检查清单：不适用的条目直接跳过，不要为了规则包凑 finding；每条仍要经正常核实与写回流程，block 仍必须满足证据与复现要求。',
  ];
  for (const pack of packs) {
    lines.push('', `### ${pack.title}（${pack.matched.length} 个文件）`);
    const listed = pack.matched.slice(0, MAX_LISTED_RULE_FILES).join('、');
    const rest = pack.matched.length - MAX_LISTED_RULE_FILES;
    lines.push(`命中文件：${listed}${rest > 0 ? `（另有 ${rest} 个未展开，可用 review_list_files 查看）` : ''}`);
    lines.push('', pack.text);
  }
  return lines.join('\n');
}
