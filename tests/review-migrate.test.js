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
  const blocker = snapshot.findings.find((item) => item.file === 'src/a.js' && item.problem === '空指针');
  assert.equal(snapshot.conclusion.entries[0].findingId, blocker.id);
  assert.deepEqual(snapshot.coverage, { analyzed: 1, total: 1, unanalyzed: [] });
  assert.deepEqual(snapshot.resolutions, []);
});

test('migrateRecord reuses one finding for duplicate unmatched conclusion items', () => {
  const duplicate = {
    number: 9,
    status: 'done',
    files: [{ path: 'src/b.js' }],
    report: {},
    explanations: [],
    conclusion: {
      summary: '',
      blockers: [
        { file: 'src/b.js', point: '重复问题', line: 2 },
        { file: 'src/b.js', point: '重复问题', line: 2 },
      ],
      suggestions: [],
      nextSteps: [],
    },
    roundHistory: [],
  };
  const record = migrateRecord(duplicate, 9);
  const matches = record.findings.filter((item) => item.file === 'src/b.js' && item.problem === '重复问题');
  assert.equal(matches.length, 1);
  assert.equal(record.conclusion.entries.length, 1);
  for (const entry of record.conclusion.entries) assert.equal(entry.findingId, matches[0].id);
});

test('migrateRecord marks an interrupted reviewing record as error', () => {
  const record = migrateRecord({ ...legacy, status: 'reviewing' }, 7);
  assert.equal(record.status, 'error');
  assert.equal(record.error, '应用重启，上一轮审查中断。');
});

test('migrateRecord rejects non-positive or non-integer numbers', () => {
  for (const number of [0, -1, 1.5, '']) {
    assert.throws(() => migrateRecord({ ...legacy, number }, number), /needs-re-review/);
  }
});

test('migrateRecord dedupes duplicate issue and risk content into one finding', () => {
  const duplicate = {
    number: 10,
    status: 'done',
    files: [{ path: 'src/a.js' }],
    report: { risks: [{ severity: 'block', file: 'src/a.js', point: '同问题' }] },
    explanations: [
      {
        file: 'src/a.js',
        explanation: {
          issues: [
            { severity: 'suggest', point: '同问题', suggestion: '', line: 1 },
            { severity: 'block', point: '同问题', suggestion: '', line: 2 },
          ],
        },
      },
    ],
    conclusion: null,
    roundHistory: [],
  };
  const record = migrateRecord(duplicate, 10);
  assert.equal(record.findings.filter((item) => item.problem === '同问题').length, 1);
});

test('migrateRecord does not count severity defaults for skipped empty issues', () => {
  const record = migrateRecord({
    number: 11,
    status: 'done',
    files: [],
    report: {},
    explanations: [
      { file: 'src/a.js', explanation: { issues: [{ severity: 'unknown', point: '   ', suggestion: '' }] } },
    ],
    conclusion: null,
    roundHistory: [],
  }, 11);
  assert.equal(record.findings.length, 0);
  assert.equal(record.migration.defaultedSeverity, 0);
});

test('migrateRecord marks error analyses as unanalyzed in snapshot coverage', () => {
  const record = migrateRecord({
    number: 12,
    status: 'done',
    files: [{ path: 'src/c.js' }],
    report: {},
    explanations: [{ file: 'src/c.js', status: 'error', error: 'boom', explanation: null }],
    conclusion: null,
    roundHistory: [],
  }, 12);
  assert.deepEqual(record.rounds[0].snapshots[0].coverage, { analyzed: 0, total: 1, unanalyzed: ['src/c.js'] });
});

test('migrateRecord does not let analyses outside files inflate coverage', () => {
  const record = migrateRecord({
    number: 13,
    status: 'done',
    files: [{ path: 'src/d.js' }],
    report: {},
    explanations: [
      { file: 'src/d.js', status: 'done', explanation: { summary: 'd' } },
      { file: 'src/other.js', status: 'done', explanation: { summary: 'o' } },
    ],
    conclusion: null,
    roundHistory: [],
  }, 13);
  assert.deepEqual(record.rounds[0].snapshots[0].coverage, { analyzed: 1, total: 1, unanalyzed: [] });
});

test('migrateRecord rejects wrong-typed legacy sections and entries', () => {
  assert.throws(() => migrateRecord({ ...legacy, explanations: 'x' }, 7), /needs-re-review/);
  assert.throws(() => migrateRecord({ ...legacy, report: [] }, 7), /needs-re-review/);
  assert.throws(() => migrateRecord({ ...legacy, conclusion: 'x' }, 7), /needs-re-review/);
  assert.throws(() => migrateRecord({ ...legacy, report: { risks: 'x' } }, 7), /needs-re-review/);
  assert.throws(() => migrateRecord({ ...legacy, conclusion: { blockers: 'x' } }, 7), /needs-re-review/);
  assert.throws(() => migrateRecord({ ...legacy, feedback: { comments: 'x' } }, 7), /needs-re-review/);
  assert.throws(() => migrateRecord({ ...legacy, files: [null] }, 7), /needs-re-review/);
  assert.throws(() => migrateRecord({ ...legacy, published: [null] }, 7), /needs-re-review/);
});

test('migrateRecord returns a needs-re-review marker for structurally broken records', () => {
  const broken = { number: 8, status: 'done', files: 'not-an-array' };
  assert.throws(() => migrateRecord(broken, 8), /needs-re-review|无法构造/);
});
