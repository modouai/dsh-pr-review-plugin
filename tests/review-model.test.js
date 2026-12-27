import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SEVERITIES,
  citationCovers,
  findingId,
  normalizeProblem,
  validateFinding,
  matchFindings,
  verdictOf,
  fileVerdictsOf,
  coverageOf,
  ModelError,
  allPublished,
  blockEvidenceProblem,
  conclusionViewOf,
  currentFeedback,
  deltaOf,
  dismissedCollision,
  evidencePartsOf,
  freezeSnapshot,
  latestSnapshotOf,
  locateSnippetLines,
  reanchorFinding,
  resolveEntries,
  samePath,
  snippetInContent,
  snippetInLines,
  staleOf,
  validateEntries,
  validateResolutions,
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

const findings = [
  { id: 'f-block', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
  { id: 'f-suggest', file: 'src/b.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
];

test('resolveEntries defaults to severity order and validates explicit entries', () => {
  const byDefault = resolveEntries({ summary: '', nextSteps: [], entries: null }, findings, [{ file: 'src/b.js' }, { file: 'src/a.js' }]);
  assert.deepEqual(byDefault.blockers.map((item) => item.finding.id), ['f-block']);
  assert.deepEqual(byDefault.suggestions.map((item) => item.finding.id), ['f-suggest']);

  const explicit = resolveEntries({
    summary: '',
    nextSteps: [],
    entries: [
      { findingId: 'f-suggest', text: '建议先补测试', hidden: true },
      { findingId: 'f-block' },
    ],
  }, findings, []);
  assert.equal(explicit.all[0].text, '建议先补测试');
  assert.equal(explicit.all[0].hidden, true);
  assert.equal(explicit.all[1].text, '会崩');

  assert.throws(() => validateEntries([{ findingId: 'f-missing' }], findings), /findingId/);
  assert.throws(() => validateEntries([{ findingId: 'f-block' }, { findingId: 'f-block' }], findings), /重复/);
  assert.throws(() => validateEntries('not-an-array', findings), /entries/);
  assert.deepEqual(validateEntries(null, findings), []);
  assert.throws(() => validateEntries([{ findingId: 'f-block', text: 42 }], findings), /text/);
  assert.throws(() => validateEntries([{ findingId: 'f-block', text: 'x'.repeat(501) }], findings), /text/);
  assert.throws(() => validateEntries([{ findingId: 'f-block', hidden: 'yes' }], findings), /hidden/);
});

test('conclusionViewOf groups blockers and suggestions and keeps verdict derived', () => {
  const view = conclusionViewOf({ summary: 's', nextSteps: ['n'], entries: null }, findings, []);
  assert.equal(view.verdict, 'block');
  assert.deepEqual(view.summary, 's');
  assert.deepEqual(view.nextSteps, ['n']);
  assert.deepEqual(view.all.map((item) => item.finding.id), ['f-block', 'f-suggest']);
  assert.deepEqual(view.blockers.map((item) => item.finding.id), ['f-block']);
  assert.deepEqual(view.suggestions.map((item) => item.finding.id), ['f-suggest']);

  const explicit = conclusionViewOf({
    summary: 's',
    nextSteps: ['a', 'b'],
    entries: [
      { findingId: 'f-suggest', text: '建议先补测试', hidden: true },
      { findingId: 'f-block' },
    ],
  }, findings, []);
  assert.deepEqual(explicit.all.map((item) => item.findingId), ['f-suggest', 'f-block']);
  assert.deepEqual(explicit.all.map((item) => item.hidden), [true, false]);
  assert.deepEqual(explicit.blockers.map((item) => item.findingId), ['f-block']);
  assert.deepEqual(explicit.suggestions.map((item) => item.findingId), ['f-suggest']);
});

test('validateResolutions checks baseline ids, status and current links', () => {
  const baseline = [{ id: 'f-old', file: 'src/a.js', line: 1, severity: 'block', problem: '旧', fix: '' }];
  const current = [{ id: 'f-new', file: 'src/a.js', line: 1, severity: 'block', problem: '新', fix: '' }];
  assert.deepEqual(
    validateResolutions([{ previousFindingId: 'f-old', status: 'still-open', currentFindingId: 'f-new', evidence: 'src/a.js:1' }], baseline, current),
    [{ previousFindingId: 'f-old', status: 'still-open', currentFindingId: 'f-new', evidence: 'src/a.js:1' }],
  );
  assert.throws(() => validateResolutions([{ previousFindingId: 'f-nope', status: 'fixed', evidence: 'src/a.js:1 `x`' }], baseline, current), /previousFindingId/);
  assert.throws(() => validateResolutions([{ previousFindingId: 'f-old', status: 'maybe' }], baseline, current), /status/);
  assert.throws(() => validateResolutions([{ previousFindingId: 'f-old', status: 'still-open', currentFindingId: 'f-nope' }], baseline, current), /currentFindingId/);
  assert.throws(() => validateResolutions([
    { previousFindingId: 'f-old', status: 'fixed', evidence: 'src/a.js:1 `x`' },
    { previousFindingId: 'f-old', status: 'still-open', currentFindingId: 'f-new', evidence: 'src/a.js:1 `x`' },
  ], baseline, current), /重复/);
  assert.throws(() => validateResolutions([
    { previousFindingId: 'f-old', status: 'fixed', evidence: 'x'.repeat(501) },
  ], baseline, current), /evidence/);
  assert.throws(() => validateResolutions([
    { previousFindingId: 'f-old', status: 'still-open' },
  ], baseline, current), /currentFindingId/);
  assert.throws(() => validateResolutions([
    { previousFindingId: 'f-old', status: 'fixed', currentFindingId: 'f-new' },
  ], baseline, current), /currentFindingId/);
  assert.throws(() => validateResolutions([
    { previousFindingId: 'f-old', status: 'undetermined', currentFindingId: 'f-new' },
  ], baseline, current), /currentFindingId/);
  assert.throws(() => validateResolutions([
    { previousFindingId: 'f-old', status: 'fixed', evidence: 42 },
  ], baseline, current), /evidence/);
  // 复审结论必须建立在重读当前 head 上：fixed / still-open 都要交证据。
  assert.throws(() => validateResolutions([
    { previousFindingId: 'f-old', status: 'fixed' },
  ], baseline, current), /必须带 evidence/);
  assert.throws(() => validateResolutions([
    { previousFindingId: 'f-old', status: 'still-open', currentFindingId: 'f-new' },
  ], baseline, current), /必须带 evidence/);
});

test('evidence helpers split citations and snippets, and match real code', () => {
  const parts = evidencePartsOf('读了 src/a.ts:126-133 的 `grant.entries.splice(readIdx, 1)` 才确认');
  assert.deepEqual(parts.citations, [{ file: 'src/a.ts', start: 126, end: 133 }]);
  assert.deepEqual(parts.snippets, ['grant.entries.splice(readIdx, 1)']);
  assert.equal(samePath('src/a.ts', '/work/repo/src/a.ts'), true);
  assert.equal(samePath('src/a.ts', 'src/b.ts'), false);
  assert.equal(citationCovers({ start: 126, end: 133 }, 128), true);
  assert.equal(citationCovers({ start: 126, end: 133 }, 120), false);
  assert.equal(citationCovers({ start: 131, end: 131 }, 0), true, '行号 0 不做行核对');
  assert.equal(snippetInContent('if (x) {\n  grant.entries.splice(readIdx, 1);\n}', 'grant.entries.splice(readIdx, 1)'), true);
  assert.equal(snippetInContent('if (x) {\n  push(readIdx);\n}', 'grant.entries.splice(readIdx, 1)'), false);
  // 片段必须落在引用的行范围里，不能拿文件别处的真实代码冒充。
  const registry = [
    'if (access === \'readwrite\') {', // 1
    '  grant.entries.splice(readIdx, 1);', // 2
    '} else if (!grant.entries.some((e) => e.filePath === abs)) {', // 3
    '  grant.entries.push({ filePath: abs });', // 4
    '}', // 5
  ].join('\n');
  assert.equal(snippetInLines(registry, 'grant.entries.splice(readIdx, 1)', 1, 2), true);
  assert.equal(snippetInLines(registry, 'grant.entries.splice(readIdx, 1)', 3, 4), false, '只读分支里没有 splice');
});

test('validateFinding refuses a decision question as block', () => {
  assert.throws(
    () => validateFinding({
      file: 'src/a.js',
      line: 3,
      severity: 'block',
      problem: '请作者明确口径：附件目录注册应当不影响既有写授权还是收窄为只读。',
      fix: '先定口径，再改实现。',
    }, changed),
    /口径/,
  );
  assert.doesNotThrow(() => validateFinding({
    file: 'src/a.js',
    line: 3,
    severity: 'suggest',
    problem: '请作者明确口径：附件目录注册按哪种语义实现。',
    fix: '',
  }, changed));
  assert.doesNotThrow(() => validateFinding({
    file: 'src/a.js',
    line: 3,
    severity: 'block',
    problem: '只读分支删掉同路径读写条目，附件写授权丢失，改文件仍弹窗。',
    fix: '只读注册见同路径条目即跳过。',
  }, changed));
});

test('deltaOf uses resolutions and lists unlinked current findings as new', () => {
  const baselineFindings = [
    { id: 'f-1', file: 'src/a.js', line: 1, severity: 'block', problem: '一', fix: '' },
    { id: 'f-2', file: 'src/a.js', line: 2, severity: 'suggest', problem: '二', fix: '' },
    { id: 'f-3', file: 'src/a.js', line: 3, severity: 'suggest', problem: '三', fix: '' },
  ];
  const currentFindings = [
    { id: 'f-4', file: 'src/a.js', line: 1, severity: 'block', problem: '一', fix: '' },
    { id: 'f-5', file: 'src/a.js', line: 9, severity: 'suggest', problem: '新', fix: '' },
  ];
  const resolutions = [
    { previousFindingId: 'f-1', status: 'still-open', currentFindingId: 'f-4', evidence: 'src/a.js:1' },
    { previousFindingId: 'f-2', status: 'fixed', evidence: 'src/a.js:2' },
  ];
  const delta = deltaOf({ baselineRound: 1, baselineFindings, resolutions, currentFindings });
  assert.deepEqual(delta.resolved.map((item) => item.id), ['f-2']);
  assert.deepEqual(delta.stillOpen.map((item) => item.id), ['f-1']);
  assert.equal(delta.stillOpen[0].currentFindingId, 'f-4');
  assert.deepEqual(delta.undetermined.map((item) => item.id), ['f-3']);
  assert.deepEqual(delta.newFindings.map((item) => item.id), ['f-5']);

  assert.equal(deltaOf({ baselineRound: 0, baselineFindings: [], resolutions: [], currentFindings }), null);
  assert.equal(deltaOf({ baselineRound: undefined, baselineFindings, resolutions: [], currentFindings }), null);

  const emptyBaseline = deltaOf({ baselineRound: 1, baselineFindings: [], resolutions: [], currentFindings });
  assert.deepEqual(emptyBaseline, {
    baselineRound: 1,
    resolved: [],
    stillOpen: [],
    undetermined: [],
    newFindings: currentFindings,
  });

  const similar = deltaOf({
    baselineRound: 1,
    baselineFindings: [{ id: 'f-3', file: 'src/a.js', line: 3, severity: 'suggest', problem: '三', fix: '' }],
    resolutions: [],
    currentFindings: [{ id: 'f-3b', file: 'src/a.js', line: 3, severity: 'suggest', problem: '三', fix: '' }],
  });
  assert.deepEqual(similar.undetermined.map((item) => item.id), ['f-3']);
  assert.deepEqual(similar.newFindings.map((item) => item.id), ['f-3b']);
});

test('staleOf compares the latest snapshot with every canonical timestamp', () => {
  const snapshot = { createdAt: 100, version: 1 };
  const base = {
    rounds: [{ snapshots: [snapshot] }],
    findingsUpdatedAt: 100,
    analysesUpdatedAt: 100,
    reportUpdatedAt: 100,
    conclusionUpdatedAt: 100,
  };
  assert.equal(staleOf(base), false);
  assert.equal(staleOf({ ...base, findingsUpdatedAt: 101 }), true);
  assert.equal(staleOf({ ...base, analysesUpdatedAt: 101 }), true);
  assert.equal(staleOf({ ...base, reportUpdatedAt: 101 }), true);
  assert.equal(staleOf({ ...base, conclusionUpdatedAt: 101 }), true);
  assert.equal(staleOf({ ...base, rounds: [{ snapshots: [] }] }), false);
});

test('freezeSnapshot copies canonical data and derives the verdict', () => {
  const snapshot = freezeSnapshot({
    findings,
    report: { summary: 'r', order: [] },
    conclusion: { summary: 'c', nextSteps: ['n'], entries: null },
    coverage: { analyzed: 2, total: 2, unanalyzed: [] },
    resolutions: [],
    source: 'model',
    previousVersion: null,
    now: 123,
  });
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.createdAt, 123);
  assert.equal(snapshot.verdict, 'block');
  assert.deepEqual(snapshot.findings, findings);
  assert.equal(snapshot.findings[0] === findings[0], false);

  const report = { summary: 'r', order: [] };
  const conclusion = { summary: 'c', nextSteps: [], entries: null };
  const coverage = { analyzed: 1, total: 1, unanalyzed: [] };
  const resolutions = [{ previousFindingId: 'f-block', status: 'fixed' }];
  const copied = freezeSnapshot({ findings, report, conclusion, coverage, resolutions, source: 'model', previousVersion: null, now: 1 });
  assert.notEqual(copied.findings, findings);
  assert.notEqual(copied.report, report);
  assert.notEqual(copied.conclusion, conclusion);
  assert.notEqual(copied.coverage, coverage);
  assert.notEqual(copied.resolutions, resolutions);

  const next = freezeSnapshot({
    findings,
    report: { summary: 'r2', order: [] },
    conclusion: { summary: 'c2', nextSteps: [], entries: null },
    coverage: { analyzed: 2, total: 2, unanalyzed: [] },
    resolutions: [],
    source: 'human',
    previousVersion: snapshot,
    now: 456,
  });
  assert.equal(next.version, 2);
  assert.equal(next.createdAt, 456);
  assert.equal(next.source, 'human');

  const normalized = freezeSnapshot({
    findings,
    report: { summary: 'r', order: [] },
    conclusion: { summary: 'c', nextSteps: [], entries: null },
    coverage: { analyzed: 1, total: 1, unanalyzed: [] },
    resolutions: [],
    source: 'bogus',
    previousVersion: null,
    now: 1,
  });
  assert.equal(normalized.source, 'model');
  assert.equal(normalized.version, 1);

  const record = { rounds: [{ snapshots: [] }, { snapshots: [snapshot] }] };
  assert.equal(latestSnapshotOf(record), snapshot);
  assert.equal(latestSnapshotOf({ rounds: [] }), null);
  assert.equal(latestSnapshotOf({ rounds: [{ snapshots: [] }] }), null);
});

test('allPublished and currentFeedback read from rounds', () => {
  const record = {
    rounds: [
      { published: [{ id: 1 }], feedback: { comments: [] } },
      { published: [{ id: 2 }], feedback: null },
    ],
  };
  assert.deepEqual(allPublished(record).map((item) => item.id), [1, 2]);
  assert.equal(currentFeedback(record), null);
  assert.equal(currentFeedback({ rounds: [{ published: [], feedback: { comments: [{ id: 1 }] } }] }).comments[0].id, 1);
});

test('resolveEntries orders the default list by severity, reading order, line and id', () => {
  const list = [
    { id: 'f-z', file: 'src/a.js', line: 5, severity: 'suggest', problem: 'z', fix: '' },
    { id: 'f-b', file: 'src/b.js', line: 1, severity: 'block', problem: 'b', fix: '' },
    { id: 'f-a', file: 'src/a.js', line: 2, severity: 'suggest', problem: 'a', fix: '' },
    { id: 'f-y', file: 'src/a.js', line: 5, severity: 'suggest', problem: 'y', fix: '' },
    { id: 'f-x', file: 'src/c.js', line: 1, severity: 'suggest', problem: 'x', fix: '' },
  ];
  const order = [{ file: 'src/b.js' }, { file: 'src/c.js' }, { file: 'src/a.js' }];
  const resolved = resolveEntries({ summary: '', nextSteps: [], entries: null }, list, order);
  assert.deepEqual(resolved.all.map((item) => item.findingId), ['f-b', 'f-x', 'f-a', 'f-y', 'f-z']);
});

test('resolveEntries treats an explicit empty array as no entries', () => {
  const resolved = resolveEntries({ summary: '', nextSteps: [], entries: [] }, findings);
  assert.deepEqual(resolved.all, []);
  assert.deepEqual(resolved.blockers, []);
  assert.deepEqual(resolved.suggestions, []);
});

test('evidence helpers accept a multi-line code quote', () => {
  const parts = evidencePartsOf('读了 src/a.ts:1-3 的 `if (x) {\n  grant.entries.splice(readIdx, 1);\n}` 才确认');
  assert.equal(parts.snippets.length, 1);
  assert.equal(snippetInLines('if (x) {\n  grant.entries.splice(readIdx, 1);\n}', parts.snippets[0], 1, 3), true);
});


test('locateSnippetLines maps whitespace-insensitive snippets back to source lines', () => {
  const content = 'first\n  if (x) {\n    grant.entries.splice(readIdx, 1);\n  }\nlast';
  assert.deepEqual(locateSnippetLines(content, 'grant.entries.splice(readIdx, 1)'), [{ start: 3, end: 3 }]);
  assert.deepEqual(locateSnippetLines(content, 'if (x) { grant.entries.splice'), [{ start: 2, end: 3 }]);
  assert.deepEqual(locateSnippetLines(content, 'not here'), []);
  assert.deepEqual(locateSnippetLines(content, 'x'), []);
});

test('reanchorFinding keeps a line whose quoted snippet is still in the cited range', () => {
  const finding = { file: 'src/a.js', line: 1, problem: 'src/a.js:1 的 `const value = 1;` 有问题' };
  assert.deepEqual(reanchorFinding(finding, 'const value = 1;\n'), { status: 'ok' });
});

test('reanchorFinding moves a drifted line and rewrites the citation, preserving range offset', () => {
  const content = ['first', 'second', 'third', 'const value = 1;', 'fifth'].join('\n');
  const single = { file: 'src/a.js', line: 2, problem: 'src/a.js:2 的 `const value = 1;` 有问题' };
  const singleResult = reanchorFinding(single, content);
  assert.equal(singleResult.status, 'moved');
  assert.equal(singleResult.line, 4);
  assert.equal(singleResult.problem, 'src/a.js:4 的 `const value = 1;` 有问题');

  const rangeContent = ['a', 'foo()', '  bar()', 'b'].join('\n');
  const ranged = { file: 'src/a.js', line: 11, problem: 'src/a.js:10-12 \n`foo()\n  bar()` 有问题' };
  const rangedResult = reanchorFinding(ranged, rangeContent);
  assert.equal(rangedResult.status, 'moved');
  assert.equal(rangedResult.line, 3, 'offset 1 inside a two-line snippet maps to its second line');
  assert.match(rangedResult.problem, /src\/a\.js:2-3/);
});

test('reanchorFinding reports missing when the cited file no longer contains the snippet', () => {
  const finding = { file: 'src/a.js', line: 2, problem: 'src/a.js:2 的 `const gone = 9;` 有问题' };
  assert.deepEqual(reanchorFinding(finding, 'const other = 1;\n'), { status: 'missing' });
});

test('reanchorFinding ignores prose backticks such as identifiers, dotted names and paths', () => {
  const problem = 'src/a.js:10 建议用 `fetchJson` 包装请求，避免 `undefined`、`Promise`、`JSON.parse` 与 `src/b.js` 泄漏';
  assert.equal(reanchorFinding({ file: 'src/a.js', line: 10, problem }, 'const a = 1;\n').status, 'skipped');
});

test('reanchorFinding requires the snippet to be fully inside the cited range', () => {
  const content = ['a', 'foo()', 'bar()', 'c'].join('\n');
  const finding = { file: 'src/a.js', line: 2, problem: 'src/a.js:2 的 `foo()\n  bar()` 越界' };
  const result = reanchorFinding(finding, content);
  assert.equal(result.status, 'moved');
  assert.equal(result.line, 2);
  assert.match(result.problem, /src\/a\.js:2-3/);
});

test('reanchorFinding pins a finding line that falls outside its anchored citation range', () => {
  const content = ['x', 'foo()', 'y'].join('\n');
  const finding = { file: 'src/a.js', line: 10, problem: 'src/a.js:2 的 `foo()` 有问题' };
  const result = reanchorFinding(finding, content);
  assert.equal(result.status, 'moved');
  assert.equal(result.line, 2);
  assert.equal(result.problem, finding.problem);
});

test('reanchorFinding rewrites every drifted citation across multiple code snippets', () => {
  const content = ['l1', 'l2', 'l3', 'l4', 'l5', 'alpha()', 'l7', 'beta()'].join('\n');
  const finding = { file: 'src/a.js', line: 2, problem: 'src/a.js:2 的 `alpha()` 与 src/a.js:4 的 `beta()` 都有问题' };
  const result = reanchorFinding(finding, content);
  assert.equal(result.status, 'moved');
  assert.equal(result.line, 6);
  assert.match(result.problem, /src\/a\.js:6 的 `alpha\(\)`/);
  assert.match(result.problem, /src\/a\.js:8 的 `beta\(\)`/);
});

test('reanchorFinding reports missing when any paired code snippet is gone', () => {
  const content = ['l1', 'l2', 'l3', 'l4', 'alpha()', 'l6', 'l7', 'beta()'].join('\n');
  const missing = { file: 'src/a.js', line: 5, problem: 'src/a.js:1-5 的 `alpha()` 与 src/a.js:9 的 `gamma();` 有问题' };
  assert.deepEqual(reanchorFinding(missing, content), { status: 'missing' });
  const anchored = { file: 'src/a.js', line: 5, problem: 'src/a.js:1-5 的 `alpha()` 与 src/a.js:9 的 `beta()` 有问题' };
  const result = reanchorFinding(anchored, content);
  assert.equal(result.status, 'moved');
  assert.equal(result.line, 5, 'a line covered by an anchored pair stays put');
  assert.match(result.problem, /src\/a\.js:1-5 的 `alpha\(\)`/);
  assert.match(result.problem, /src\/a\.js:8 的 `beta\(\)`/);
});

test('reanchorFinding skips findings without same-file quoted evidence or content', () => {
  const content = 'const value = 1;\n';
  assert.equal(reanchorFinding({ file: '', line: 1, problem: 'src/a.js:1 `const value = 1;`' }, content).status, 'skipped');
  assert.equal(reanchorFinding({ file: 'src/a.js', line: 0, problem: 'src/a.js:1 `const value = 1;`' }, content).status, 'skipped');
  assert.equal(reanchorFinding({ file: 'src/a.js', line: 1, problem: '没有证据' }, content).status, 'skipped');
  assert.equal(reanchorFinding({ file: 'src/a.js', line: 1, problem: 'src/other.js:1 `const value = 1;`' }, content).status, 'skipped');
  assert.equal(reanchorFinding({ file: 'src/a.js', line: 1, problem: 'src/a.js:1 `const value = 1;`' }, '').status, 'skipped');
  // Snippet before its citation still pairs with the nearest citation.
  assert.equal(reanchorFinding({ file: 'src/a.js', line: 1, problem: '`const value = 1;` 见 src/a.js:1' }, content).status, 'ok');
});

test('blockEvidenceProblem requires own-file citation covering the line and a quoted snippet', () => {
  assert.equal(blockEvidenceProblem({ severity: 'suggest', file: 'src/a.js', line: 1, problem: 'x' }), null);
  assert.equal(blockEvidenceProblem({ severity: 'block', file: '', line: 0, problem: '整体问题' }), null);
  assert.match(blockEvidenceProblem({ severity: 'block', file: 'src/a.js', line: 1, problem: '会崩' }), /必须在 problem 里写/);
  assert.match(blockEvidenceProblem({ severity: 'block', file: 'src/a.js', line: 3, problem: 'src/a.js:1 `const value = 1;`' }), /没有覆盖/);
  assert.match(blockEvidenceProblem({ severity: 'block', file: 'src/a.js', line: 1, problem: 'src/a.js:1 这里会崩' }), /反引号/);
  assert.equal(blockEvidenceProblem({ severity: 'block', file: 'src/a.js', line: 1, problem: 'src/a.js:1 的 `const value = 1;` 会崩' }), null);
});

test('dismissedCollision matches by id or by same file and normalized problem', () => {
  const dismissed = [{ id: 'f-old', file: 'src/a.js', line: 1, problem: '旧  问题' }];
  assert.ok(dismissedCollision({ id: 'f-old', file: 'src/b.js', problem: '不同' }, dismissed));
  assert.ok(dismissedCollision({ id: 'f-new', file: 'src/a.js', problem: '旧 问题' }, dismissed));
  assert.ok(dismissedCollision({ id: 'f-new', file: './src/a.js', problem: '旧 问题' }, dismissed), './ prefix is the same file');
  assert.equal(dismissedCollision({ id: 'f-new', file: 'src/b.js', problem: '旧 问题' }, dismissed), undefined);
  assert.equal(dismissedCollision({ id: 'f-new', file: 'src/a.js', problem: '新问题' }, dismissed), undefined);
  // Missing or empty ids on both sides must not collide.
  assert.equal(dismissedCollision({ file: 'src/b.js', problem: 'q' }, [{ file: 'src/a.js', problem: 'r' }]), undefined);
  assert.equal(dismissedCollision({ id: '', file: 'src/a.js', problem: 'q' }, [{ id: '', file: 'src/a.js', problem: 'r' }]), undefined);
  assert.equal(dismissedCollision({ id: '', file: 'src/a.js', problem: '' }, [{ id: '', file: 'src/a.js', problem: '' }]), undefined);
});
