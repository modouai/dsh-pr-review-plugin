/**
 * Benchmark metrics and sanitized fixtures: pure calculations over saved review data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  compareSummaries,
  extractFixtures,
  metricsOfCase,
  summarize,
  summarizeAll,
} from '../benchmark.js';

const fixturePath = fileURLToPath(new URL('../benchmarks/sample-fixture.json', import.meta.url));
const scriptPath = fileURLToPath(new URL('../scripts/benchmark.js', import.meta.url));

function sampleRecord() {
  return {
    number: 7,
    status: 'done',
    files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
    analyses: [
      { file: 'src/a.ts', status: 'done' },
      { file: 'src/b.ts', status: 'error' },
    ],
    findings: [
      { id: 'f-1', file: 'src/a.ts', line: 3, severity: 'block', problem: '旧问题' },
      { id: 'f-2', file: 'src/b.ts', line: 4, severity: 'suggest', problem: '新建议' },
    ],
    dismissed: [
      { id: 'f-old', file: 'src/a.ts', line: 3, severity: 'block', problem: '旧问题' },
    ],
    rounds: [{
      round: 2,
      snapshots: [{
        resolutions: [{ status: 'fixed' }, { status: 'still-open' }, { status: 'undetermined' }],
      }],
    }],
    run: { status: 'done', startedAt: 1000, finishedAt: 4000 },
  };
}

test('metricsOfCase computes findings, coverage, resolutions and duration proxies', () => {
  const metrics = metricsOfCase(sampleRecord());
  assert.equal(metrics.status, 'done');
  assert.equal(metrics.rounds, 1);
  assert.equal(metrics.findings, 2);
  assert.equal(metrics.blocks, 1);
  assert.equal(metrics.suggests, 1);
  assert.equal(metrics.dismissed, 1);
  assert.equal(metrics.repeatedDismissed, 1);
  assert.equal(metrics.coverageRate, 0.5);
  assert.deepEqual(metrics.resolutions, { fixed: 1, stillOpen: 1, undetermined: 1 });
  assert.equal(metrics.resolutionRate, 1 / 3);
  assert.equal(metrics.durationMs, 3000);
  assert.equal(metrics.precisionProxy, 2 / 3);
});

test('summarize aggregates a cache payload and accepts fixture cases', () => {
  const errored = {
    number: 8,
    status: 'error',
    files: [{ path: 'src/c.ts' }],
    analyses: [],
    findings: [],
    dismissed: [],
    rounds: [],
    run: { status: 'error', startedAt: 5000, finishedAt: 7000 },
  };
  const summary = summarize({ reviews: { 7: sampleRecord(), 8: errored } });
  assert.equal(summary.cases, 2);
  assert.equal(summary.findings, 2);
  assert.equal(summary.dismissed, 1);
  assert.equal(summary.repeatedDismissed, 1);
  assert.equal(summary.precisionProxy, 2 / 3);
  assert.equal(summary.coverageRate, 0.25);
  assert.equal(summary.failureRate, 0.5);
  assert.equal(summary.resolutionRate, 1 / 3);
  assert.equal(summary.averageDurationMs, 2500);
  assert.equal(summary.details.length, 2);

  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const fromFixture = summarize(fixture);
  assert.equal(fromFixture.cases, 1);
  assert.equal(fromFixture.findings, 2);
  assert.equal(fromFixture.blocks, 1);
  assert.equal(fromFixture.dismissed, 1);
  assert.equal(fromFixture.coverageRate, 1);
  assert.equal(fromFixture.precisionProxy, 2 / 3);
  assert.equal(fromFixture.averageDurationMs, 120000);

  const combined = summarizeAll([fixture, { reviews: { 8: errored } }]);
  assert.equal(combined.cases, 2);
});

test('extractFixtures drops repository prose and redacts URLs and emails', () => {
  const record = sampleRecord();
  record.pull = { title: '修复 https://secret.example/pull/7', body: '作者 dev@example.com', repo: 'acme/private' };
  record.findings[0].problem = '见 https://secret.example/x?token=abc 由 dev@example.com 提交';
  const fixture = extractFixtures({ reviews: { 7: record } });
  assert.equal(fixture.schema, 1);
  assert.equal(fixture.cases.length, 1);
  const text = JSON.stringify(fixture);
  assert.doesNotMatch(text, /secret\.example/);
  assert.doesNotMatch(text, /dev@example\.com/);
  assert.doesNotMatch(text, /acme\/private/);
  assert.match(fixture.cases[0].findings[0].problem, /<url>/);
  assert.match(fixture.cases[0].findings[0].problem, /<email>/);
  // The sanitized fixture still summarizes to the same structural metrics.
  const before = summarize({ reviews: { 7: record } });
  const after = summarize(fixture);
  assert.equal(after.findings, before.findings);
  assert.equal(after.dismissed, before.dismissed);
  assert.equal(after.repeatedDismissed, before.repeatedDismissed);
  assert.equal(after.coverageRate, before.coverageRate);
  assert.equal(after.precisionProxy, before.precisionProxy);
  assert.deepEqual(after.resolutions, before.resolutions);
  assert.equal(after.resolutionRate, before.resolutionRate);
});

test('extractFixtures keeps resolution judgements and snapshot-only legacy findings', () => {
  const record = {
    number: 9,
    status: 'done',
    files: [{ path: 'src/a.js' }],
    analyses: [{ file: 'src/a.js', status: 'done' }],
    // Legacy shape: no live findings array, only the latest snapshot has findings.
    rounds: [{
      round: 1,
      startedAt: 1,
      finishedAt: 2,
      snapshots: [{
        findings: [{ id: 'f-snap', file: 'src/a.js', line: 1, severity: 'block', problem: '快照里的问题' }],
        resolutions: [{ status: 'fixed' }, { status: 'still-open' }],
      }],
    }],
  };
  const before = summarize({ reviews: { 9: record } });
  assert.equal(before.findings, 1);
  assert.deepEqual(before.resolutions, { fixed: 1, stillOpen: 1, undetermined: 0 });
  assert.equal(before.resolutionRate, 0.5);

  const fixture = extractFixtures({ reviews: { 9: record } });
  const after = summarize(fixture);
  assert.equal(after.findings, 1);
  assert.deepEqual(after.resolutions, before.resolutions);
  assert.equal(after.resolutionRate, 0.5);

  const again = summarize(extractFixtures(fixture));
  assert.deepEqual(again.resolutions, before.resolutions);
  assert.equal(again.resolutionRate, 0.5);
});

test('repeatedDismissed ignores empty ids and matches normalized file paths', () => {
  const noIds = {
    findings: [{ file: 'src/a.ts', line: 1, severity: 'suggest', problem: 'p' }],
    dismissed: [{ file: 'src/b.ts', line: 1, severity: 'suggest', problem: 'q' }],
  };
  assert.equal(metricsOfCase(noIds).repeatedDismissed, 0);
  const prefixed = {
    findings: [{ file: './src/a.ts', line: 1, severity: 'suggest', problem: '旧  问题' }],
    dismissed: [{ file: 'src/a.ts', line: 1, severity: 'suggest', problem: '旧 问题' }],
  };
  assert.equal(metricsOfCase(prefixed).repeatedDismissed, 1);
  const fixture = extractFixtures({ reviews: { 1: noIds } });
  assert.equal(summarize(fixture).repeatedDismissed, 0);
});

test('compareSummaries reports per-metric deltas as rows and text', () => {
  const baseline = summarize({ reviews: { 7: sampleRecord() } });
  const changed = sampleRecord();
  changed.findings = changed.findings.slice(0, 1);
  changed.dismissed = [];
  const candidate = summarize({ reviews: { 7: changed } });
  const comparison = compareSummaries(baseline, candidate);
  const precision = comparison.rows.find((row) => row.key === 'precisionProxy');
  assert.equal(precision.baseline, 2 / 3);
  assert.equal(precision.candidate, 1);
  assert.equal(Math.round(precision.delta * 1000) / 1000, 0.333);
  assert.match(comparison.text, /精确率代理/);
  assert.match(comparison.text, /\+0\.333/);
  assert.match(comparison.text, /finding 数/);
});

test('the benchmark CLI summarizes, compares and extracts fixtures', () => {
  const summarized = spawnSync(process.execPath, [scriptPath, 'summarize', fixturePath], { encoding: 'utf8' });
  assert.equal(summarized.status, 0, summarized.stderr);
  assert.match(summarized.stdout, /cases: 1/);
  assert.match(summarized.stdout, /precisionProxy: 0\.667/);

  const compared = spawnSync(process.execPath, [scriptPath, 'compare', fixturePath, fixturePath], { encoding: 'utf8' });
  assert.equal(compared.status, 0, compared.stderr);
  assert.match(compared.stdout, /精确率代理/);
  assert.match(compared.stdout, /\+0\.000/);

  const extracted = spawnSync(process.execPath, [scriptPath, 'extract', fixturePath], { encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  const parsed = JSON.parse(extracted.stdout);
  assert.equal(parsed.cases.length, 1);
  assert.equal(summarize(parsed).findings, 2);
});
