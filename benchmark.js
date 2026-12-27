/**
 * Offline review benchmark: summarize review quality metrics from saved review caches or
 * sanitized fixtures, and compare two runs (e.g. before/after a prompt, rule-pack or
 * threshold change). Pure functions only; the CLI wrapper lives in `scripts/benchmark.js`.
 *
 * Metrics are proxies computed from data the plugin already stores:
 * - `precisionProxy`: current findings / (current findings + human dismissed tombstones).
 *   Dismissed findings are the only ground-truth negatives on disk; no labelled positives
 *   exist, so this is a proxy rather than a real precision.
 * - `repeatedDismissed`: current findings that collide with a dismissed tombstone.
 * - `resolutionRate`: fixed / (fixed + still-open + undetermined) on the latest snapshot.
 * - `coverageRate`: analyzed / total changed files.
 * - `failureRate`: error or incomplete cases / all cases.
 * - durations are summed/averaged only when the cache carries timing fields.
 */

import { dismissedCollision } from './review-model.js';

const RATIO_KEYS = new Set(['precisionProxy', 'coverageRate', 'failureRate', 'resolutionRate']);
const METRICS = [
  ['cases', '病例数'],
  ['rounds', '轮次数'],
  ['findings', 'finding 数'],
  ['blocks', 'block 数'],
  ['suggests', 'suggest 数'],
  ['dismissed', '已否决数'],
  ['repeatedDismissed', '重复上报已否决'],
  ['precisionProxy', '精确率代理'],
  ['coverageRate', '覆盖率'],
  ['failureRate', '失败/未完成率'],
  ['resolutionRate', '已修复判定率'],
  ['averageDurationMs', '平均耗时(ms)'],
];

/** Accept a cache payload, a sanitized fixture, a single record, or a plain array of cases. */
export function casesOf(input) {
  if (Array.isArray(input)) return input.map((item, index) => ({ id: String(item?.id ?? item?.number ?? index + 1), case: item }));
  if (input !== null && typeof input === 'object') {
    if (Array.isArray(input.cases)) {
      return input.cases.map((item, index) => ({ id: String(item?.id ?? item?.number ?? index + 1), case: item }));
    }
    if (input.reviews !== null && typeof input.reviews === 'object' && !Array.isArray(input.reviews)) {
      return Object.entries(input.reviews).map(([key, item]) => ({ id: String(item?.number ?? key), case: item }));
    }
    if (Array.isArray(input.findings) || Array.isArray(input.rounds)) {
      return [{ id: String(input.id ?? input.number ?? '1'), case: input }];
    }
  }
  return [];
}

function analysesOf(record) {
  if (record.analyses instanceof Map) return [...record.analyses.values()];
  if (Array.isArray(record.analyses)) return record.analyses;
  if (record.analyses !== null && typeof record.analyses === 'object') return Object.values(record.analyses);
  return [];
}

/** Per-case metrics from a saved review record or sanitized fixture case. */
export function metricsOfCase(raw) {
  const record = raw !== null && typeof raw === 'object' ? raw : {};
  const rounds = Array.isArray(record.rounds) ? record.rounds : [];
  const latestRound = rounds.length > 0 ? rounds[rounds.length - 1] : null;
  const snapshots = Array.isArray(latestRound?.snapshots) ? latestRound.snapshots : [];
  const latestSnapshot = snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
  const findings = Array.isArray(record.findings)
    ? record.findings
    : (Array.isArray(latestSnapshot?.findings) ? latestSnapshot.findings : []);
  const dismissed = Array.isArray(record.dismissed) ? record.dismissed : [];
  const blocks = findings.filter((item) => item?.severity === 'block').length;
  const suggests = findings.filter((item) => item?.severity === 'suggest').length;
  const repeatedDismissed = findings.filter((finding) => (
    dismissed.some((item) => dismissedCollision(finding, [item]) !== undefined)
  )).length;

  const filesTotal = Number.isFinite(record.filesTotal)
    ? record.filesTotal
    : (Array.isArray(record.files) ? record.files.length : 0);
  const filesAnalyzed = Number.isFinite(record.filesAnalyzed)
    ? record.filesAnalyzed
    : analysesOf(record).filter((entry) => entry?.status === 'done').length;
  const coverageRate = filesTotal > 0 ? filesAnalyzed / filesTotal : null;

  const resolutions = Array.isArray(record.resolutions)
    ? record.resolutions
    : (Array.isArray(latestSnapshot?.resolutions)
      ? latestSnapshot.resolutions
      : (Array.isArray(latestRound?.resolutions) ? latestRound.resolutions : []));
  const counts = { fixed: 0, stillOpen: 0, undetermined: 0 };
  for (const item of resolutions) {
    if (item?.status === 'fixed') counts.fixed += 1;
    else if (item?.status === 'still-open') counts.stillOpen += 1;
    else if (item?.status === 'undetermined') counts.undetermined += 1;
  }
  const resolvedTotal = counts.fixed + counts.stillOpen + counts.undetermined;
  const resolutionRate = resolvedTotal > 0 ? counts.fixed / resolvedTotal : null;

  const run = record.run !== null && typeof record.run === 'object' ? record.run : null;
  const status = typeof record.status === 'string' && record.status !== ''
    ? record.status
    : (typeof run?.status === 'string' ? run.status : 'unknown');
  const startedAt = Number.isFinite(run?.startedAt) ? run.startedAt : (Number.isFinite(record.startedAt) ? record.startedAt : 0);
  const finishedAt = Number.isFinite(run?.finishedAt) ? run.finishedAt : (Number.isFinite(record.finishedAt) ? record.finishedAt : 0);
  const durationMs = Number.isFinite(record.durationMs)
    ? record.durationMs
    : (finishedAt > startedAt && startedAt > 0 ? finishedAt - startedAt : null);
  const evidenceTotal = findings.length + dismissed.length;
  const precisionProxy = evidenceTotal > 0 ? findings.length / evidenceTotal : null;

  return {
    status,
    rounds: rounds.length > 0 ? rounds.length : (Number.isInteger(record.round) ? record.round : 0),
    findings: findings.length,
    blocks,
    suggests,
    dismissed: dismissed.length,
    repeatedDismissed,
    precisionProxy,
    filesTotal,
    filesAnalyzed,
    coverageRate,
    resolutions: counts,
    resolutionRate,
    durationMs,
  };
}

function summarizeCases(cases) {
  const details = cases.map(({ id, case: raw }) => ({ id, ...metricsOfCase(raw) }));
  const total = (key) => details.reduce((sum, item) => sum + (Number.isFinite(item[key]) ? item[key] : 0), 0);
  const average = (key) => {
    const values = details
      .map((item) => item[key])
      .filter((value) => typeof value === 'number' && Number.isFinite(value));
    if (values.length === 0) return null;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  };
  const findings = total('findings');
  const dismissed = total('dismissed');
  const evidenceTotal = findings + dismissed;
  const resolutions = {
    fixed: details.reduce((sum, item) => sum + item.resolutions.fixed, 0),
    stillOpen: details.reduce((sum, item) => sum + item.resolutions.stillOpen, 0),
    undetermined: details.reduce((sum, item) => sum + item.resolutions.undetermined, 0),
  };
  const resolvedTotal = resolutions.fixed + resolutions.stillOpen + resolutions.undetermined;
  const failedCases = details.filter((item) => item.status === 'error' || item.status === 'incomplete').length;
  const durations = details.map((item) => item.durationMs).filter((value) => typeof value === 'number' && Number.isFinite(value));
  return {
    cases: details.length,
    rounds: total('rounds'),
    findings,
    blocks: total('blocks'),
    suggests: total('suggests'),
    dismissed,
    repeatedDismissed: total('repeatedDismissed'),
    precisionProxy: evidenceTotal > 0 ? findings / evidenceTotal : null,
    coverageRate: average('coverageRate'),
    failureRate: details.length > 0 ? failedCases / details.length : null,
    failedCases,
    resolutions,
    resolutionRate: resolvedTotal > 0 ? resolutions.fixed / resolvedTotal : null,
    totalDurationMs: durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) : null,
    averageDurationMs: durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
    details,
  };
}

/** Aggregate metrics for one dataset (cache payload, fixture, record, or case array). */
export function summarize(input) {
  return summarizeCases(casesOf(input));
}

/** Aggregate metrics across several datasets (e.g. multiple cache files). */
export function summarizeAll(inputs) {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  const cases = list.flatMap((input) => casesOf(input));
  return summarizeCases(cases);
}

function formatValue(key, value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (RATIO_KEYS.has(key)) return value.toFixed(3);
  if (key === 'averageDurationMs') return Math.round(value).toString();
  return String(value);
}

/** Compare two summaries metric by metric; returns numeric rows and a text table. */
export function compareSummaries(baseline, candidate) {
  const rows = METRICS.map(([key, label]) => {
    const before = baseline?.[key] ?? null;
    const after = candidate?.[key] ?? null;
    const delta = Number.isFinite(before) && Number.isFinite(after) ? after - before : null;
    return { key, label, baseline: before, candidate: after, delta };
  });
  const labelWidth = Math.max(...rows.map((row) => row.label.length));
  const cell = (text, width) => String(text).padEnd(width);
  const lines = [
    `${cell('指标', labelWidth)}  ${cell('基线', 10)}  ${cell('候选', 10)}  差值`,
    ...rows.map((row) => {
      const delta = row.delta === null
        ? '—'
        : `${row.delta >= 0 ? '+' : ''}${RATIO_KEYS.has(row.key) ? row.delta.toFixed(3) : Math.round(row.delta)}`;
      return `${cell(row.label, labelWidth)}  ${cell(formatValue(row.key, row.baseline), 10)}  ${cell(formatValue(row.key, row.candidate), 10)}  ${delta}`;
    }),
  ];
  return { rows, text: lines.join('\n') };
}

function redactText(value) {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s)]+/g, '<url>')
    .replace(/[\w.+-]+@[\w.-]+(?:\.[\w.-]+)+/g, '<email>');
}

function sanitizeFinding(finding) {
  if (finding === null || typeof finding !== 'object') return null;
  return {
    id: typeof finding.id === 'string' ? finding.id : '',
    file: typeof finding.file === 'string' ? finding.file : '',
    line: Number.isInteger(finding.line) ? finding.line : 0,
    severity: finding.severity === 'block' ? 'block' : 'suggest',
    problem: redactText(finding.problem).slice(0, 500),
    fix: redactText(finding.fix ?? '').slice(0, 1000),
  };
}

/**
 * Build a sanitized fixture from cache records: drop pull metadata / prose / hosts / repo
 * identity, redact URLs and emails, keep the structural fields metrics and rule matching need.
 */
export function extractFixtures(input) {
  return {
    schema: 1,
    cases: casesOf(input).map(({ id, case: record }) => {
      const source = record !== null && typeof record === 'object' ? record : {};
      const metrics = metricsOfCase(source);
      const sourceRounds = Array.isArray(source.rounds) ? source.rounds : [];
      const latestRound = sourceRounds.length > 0 ? sourceRounds[sourceRounds.length - 1] : null;
      const latestSnapshots = Array.isArray(latestRound?.snapshots) ? latestRound.snapshots : [];
      const latestSnapshot = latestSnapshots.length > 0 ? latestSnapshots[latestSnapshots.length - 1] : null;
      const rounds = sourceRounds.map((round, index) => {
        const snapshots = Array.isArray(round?.snapshots) ? round.snapshots : [];
        const snapshot = snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
        const rawResolutions = Array.isArray(round?.resolutions)
          ? round.resolutions
          : (Array.isArray(snapshot?.resolutions) ? snapshot.resolutions : []);
        return {
          round: round?.round ?? index + 1,
          headSha: typeof round?.headSha === 'string' ? round.headSha : '',
          startedAt: Number.isFinite(round?.startedAt) ? round.startedAt : 0,
          finishedAt: Number.isFinite(round?.finishedAt) ? round.finishedAt : 0,
          resolutions: rawResolutions.map((item) => ({ status: item?.status ?? 'undetermined' })),
        };
      });
      const sourceFindings = Array.isArray(source.findings)
        ? source.findings
        : (Array.isArray(latestSnapshot?.findings) ? latestSnapshot.findings : []);
      return {
        id,
        status: metrics.status,
        round: Number.isInteger(source.round) ? source.round : (rounds.length > 0 ? rounds.length : 1),
        filesTotal: metrics.filesTotal,
        filesAnalyzed: metrics.filesAnalyzed,
        durationMs: metrics.durationMs,
        findings: sourceFindings.map(sanitizeFinding).filter(Boolean),
        dismissed: (Array.isArray(source.dismissed) ? source.dismissed : []).map(sanitizeFinding).filter(Boolean),
        rounds,
      };
    }),
  };
}
