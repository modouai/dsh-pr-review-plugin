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
  assert.throws(() => validateFinding({ file: 42, line: 3, severity: 'block', problem: 'x' }, changed), /file/);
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

test('matchFindings rejects duplicate normalized problem in one write', () => {
  assert.throws(
    () => matchFindings([], [
      { id: null, file: 'src/a.js', line: 1, severity: 'suggest', problem: '重复', fix: '' },
      { id: null, file: 'src/a.js', line: 2, severity: 'suggest', problem: ' 重复 ', fix: '' },
    ], changed, 'src/a.js'),
    /重复/,
  );
});

test('matchFindings enforces a single-file scope', () => {
  const crossFile = matchFindings(
    [{ id: 'f-bbbb', file: 'src/b.js', line: 1, severity: 'block', problem: '空指针会崩', fix: '' }],
    [{ id: 'f-bbbb', file: 'src/a.js', line: 1, severity: 'block', problem: '空指针会崩', fix: '' }],
    changed,
    'src/a.js',
  );
  assert.deepEqual(crossFile.map((item) => item.id), [findingId('src/a.js', '空指针会崩')]);

  const wholePr = matchFindings(
    [{ id: 'f-cccc', file: '', line: 0, severity: 'suggest', problem: '缺迁移', fix: '' }],
    [{ id: null, file: '', line: 0, severity: 'suggest', problem: '缺迁移', fix: '' }],
    changed,
    '',
  );
  assert.deepEqual(wholePr.map((item) => item.id), ['f-cccc']);

  assert.throws(() => matchFindings([], [], changed, undefined), ModelError);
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
