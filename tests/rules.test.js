/**
 * Rule-pack selection: path glob matching against the shipped rule packs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { RULE_PACK_NAMES, rulePack } from '../prompts.js';
import {
  DEFAULT_RULE_PACK,
  MAX_LISTED_RULE_FILES,
  RULE_PACKS,
  expandBraces,
  globMatches,
  globToRegExp,
  matchRulePacks,
  rulePacksPrompt,
} from '../rules.js';

test('expandBraces expands groups into plain globs', () => {
  assert.deepEqual(expandBraces('**/*.{ts,tsx}'), ['**/*.ts', '**/*.tsx']);
  assert.deepEqual(expandBraces('a.{b,c.{d,e}}.md'), ['a.b.md', 'a.c.d.md', 'a.c.e.md']);
  assert.deepEqual(expandBraces('plain/*.js'), ['plain/*.js']);
});

test('globMatches supports **, *, ? and {a,b} against repository paths', () => {
  assert.equal(globMatches('**/*.{ts,tsx,js,jsx}', 'src/a.ts'), true);
  assert.equal(globMatches('**/*.{ts,tsx,js,jsx}', 'main.jsx'), true);
  assert.equal(globMatches('**/*.{ts,tsx,js,jsx}', 'src/a.go'), false);
  assert.equal(globMatches('**/*.go', 'pkg/sub/x.go'), true);
  assert.equal(globMatches('.github/workflows/**/*.{yml,yaml}', '.github/workflows/ci.yml'), true);
  assert.equal(globMatches('.github/workflows/**/*.{yml,yaml}', '.github/workflows/a/b.yaml'), true);
  assert.equal(globMatches('.github/workflows/**/*.{yml,yaml}', 'docs/ci.yml'), false);
  assert.equal(globMatches('src/*.js', 'src/deep/a.js'), false);
  assert.equal(globMatches('src/?.js', 'src/a.js'), true);
  assert.equal(globMatches('src/?.js', 'src/ab.js'), false);
  assert.ok(globToRegExp('**/*.go') instanceof RegExp);
});

test('every specific pack maps to a shipped rule pack file', () => {
  const ids = [...RULE_PACKS.map((pack) => pack.id), DEFAULT_RULE_PACK.id].sort();
  assert.deepEqual(ids, [...RULE_PACK_NAMES].sort());
  for (const id of ids) assert.notEqual(rulePack(id).trim(), '', id);
});

test('matchRulePacks groups files by path and falls back to default for the rest', () => {
  const files = ['./src/a.ts', 'src/a.ts', 'pkg/b.go', '.github/workflows/ci.yml', 'package.json', 'README.md', 'docs/run.py'];
  const packs = matchRulePacks(files);
  assert.deepEqual(packs.map((pack) => pack.id), ['workflow', 'js-ts', 'go', 'json', 'default']);
  const byId = new Map(packs.map((pack) => [pack.id, pack]));
  assert.deepEqual(byId.get('workflow').matched, ['.github/workflows/ci.yml']);
  assert.deepEqual(byId.get('js-ts').matched, ['src/a.ts']);
  assert.deepEqual(byId.get('go').matched, ['pkg/b.go']);
  assert.deepEqual(byId.get('json').matched, ['package.json']);
  assert.deepEqual(byId.get('default').matched, ['README.md', 'docs/run.py']);
  assert.match(byId.get('js-ts').text, /innerHTML/);
  assert.match(byId.get('workflow').text, /pull_request_target/);
  assert.match(byId.get('go').text, /errors\.Is/);
});

test('matchRulePacks uses only specific packs when every file matches one', () => {
  const packs = matchRulePacks(['src/a.ts', 'src/b.tsx']);
  assert.deepEqual(packs.map((pack) => pack.id), ['js-ts']);
  assert.deepEqual(packs[0].matched, ['src/a.ts', 'src/b.tsx']);
});

test('matchRulePacks returns nothing for an empty file list', () => {
  assert.deepEqual(matchRulePacks([]), []);
  assert.deepEqual(matchRulePacks(undefined), []);
});

test('rulePacksPrompt lists matched files and rule text, and caps long file lists', () => {
  const prompt = rulePacksPrompt(['src/a.ts', 'README.md']);
  assert.match(prompt, /^## 路径专项规则/);
  assert.match(prompt, /### JS\/TS 与 React（1 个文件）/);
  assert.match(prompt, /命中文件：src\/a\.ts/);
  assert.match(prompt, /### 通用（1 个文件）/);
  assert.match(prompt, /命中文件：README\.md/);
  assert.ok(prompt.indexOf('JS/TS 与 React') < prompt.indexOf('通用'));

  const many = Array.from({ length: MAX_LISTED_RULE_FILES + 2 }, (_, index) => `src/f${index}.ts`);
  const capped = rulePacksPrompt(many);
  assert.match(capped, new RegExp(`（另有 2 个未展开`));
  assert.equal(capped.includes('src/f30.ts'), false);
});

test('rulePacksPrompt is empty when there are no changed files', () => {
  assert.equal(rulePacksPrompt([]), '');
});
