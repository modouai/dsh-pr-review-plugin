/**
 * One-time migration from the pre-single-source cache shape to the finding model.
 * Old conclusions, issues, risks and per-file explanations are folded into one finding
 * list; verdicts are dropped; the latest round gets a synthesized snapshot.
 */
import {
  ModelError,
  coverageOf,
  findingId,
  normalizeProblem,
  verdictOf,
} from './review-model.js';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pushFinding(list, seen, candidate) {
  const key = `${candidate.file}\u0000${normalizeProblem(candidate.problem)}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ ...candidate, id: findingId(candidate.file, candidate.problem) });
}

function oldSeverity(value, counters) {
  if (value === 'block' || value === 'suggest') return value;
  counters.defaultedSeverity += 1;
  return 'suggest';
}

function analysisOf(entry) {
  const explanation = entry?.explanation ?? {};
  return {
    status: entry?.status ?? 'done',
    error: entry?.error ?? null,
    summary: typeof explanation.summary === 'string' ? explanation.summary : '',
    logic: typeof explanation.logic === 'string' ? explanation.logic : '',
    walkthrough: Array.isArray(explanation.walkthrough) ? explanation.walkthrough : [],
    chat: Array.isArray(entry?.chat) ? entry.chat : [],
    updatedAt: entry?.updatedAt ?? 0,
  };
}

function findingFromIssue(file, issue, counters) {
  const problem = typeof issue?.point === 'string' ? issue.point.trim() : '';
  if (problem === '') return null;
  return {
    file,
    line: Number.isInteger(issue?.line) && issue.line > 0 ? issue.line : 0,
    severity: oldSeverity(issue?.severity, counters),
    problem,
    fix: typeof issue?.suggestion === 'string' ? issue.suggestion.trim() : '',
  };
}

/**
 * @returns {object} new-shape record
 * @throws {ModelError} when the record cannot be reconstructed
 */
export function migrateRecord(saved, key) {
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  const number = Number(saved.number ?? key);
  if (!Number.isInteger(number) || number <= 0) throw new ModelError('needs-re-review: 记录缺少 PR 编号');
  if (saved.files !== undefined && !Array.isArray(saved.files)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  if (saved.explanations !== undefined && !Array.isArray(saved.explanations)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  if (saved.report !== undefined && saved.report !== null && !isRecord(saved.report)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  if (saved.conclusion !== undefined && saved.conclusion !== null && !isRecord(saved.conclusion)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  if (saved.roundHistory !== undefined && !Array.isArray(saved.roundHistory)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  if (saved.published !== undefined && !Array.isArray(saved.published)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  if (saved.feedback !== undefined && saved.feedback !== null && !isRecord(saved.feedback)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  const files = Array.isArray(saved.files) ? saved.files : [];
  for (const file of files) {
    if (!isRecord(file) || typeof file.path !== 'string') {
      throw new ModelError('needs-re-review: 无法构造审查记录');
    }
  }
  if (Array.isArray(saved.published)) {
    for (const entry of saved.published) {
      if (!isRecord(entry) || !Number.isFinite(entry.id)) {
        throw new ModelError('needs-re-review: 无法构造审查记录');
      }
    }
  }
  if (isRecord(saved.report) && saved.report.risks !== undefined && !Array.isArray(saved.report.risks)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  if (isRecord(saved.conclusion)) {
    if (saved.conclusion.blockers !== undefined && !Array.isArray(saved.conclusion.blockers)) {
      throw new ModelError('needs-re-review: 无法构造审查记录');
    }
    if (saved.conclusion.suggestions !== undefined && !Array.isArray(saved.conclusion.suggestions)) {
      throw new ModelError('needs-re-review: 无法构造审查记录');
    }
  }
  if (isRecord(saved.feedback) && saved.feedback.comments !== undefined && !Array.isArray(saved.feedback.comments)) {
    throw new ModelError('needs-re-review: 无法构造审查记录');
  }
  const counters = { defaultedSeverity: 0 };
  const findings = [];
  const seen = new Set();
  const analyses = new Map();
  for (const entry of Array.isArray(saved.explanations) ? saved.explanations : []) {
    if (typeof entry?.file !== 'string') continue;
    analyses.set(entry.file, analysisOf(entry));
    for (const issue of Array.isArray(entry.explanation?.issues) ? entry.explanation.issues : []) {
      if (issue === null || typeof issue !== 'object') continue;
      const candidate = findingFromIssue(entry.file, issue, counters);
      if (candidate === null) continue;
      pushFinding(findings, seen, candidate);
    }
  }
  for (const risk of Array.isArray(saved.report?.risks) ? saved.report.risks : []) {
    if (risk === null || typeof risk !== 'object' || typeof risk.point !== 'string' || risk.point.trim() === '') continue;
    pushFinding(findings, seen, {
      file: typeof risk.file === 'string' ? risk.file : '',
      line: 0,
      severity: oldSeverity(risk.severity, counters),
      problem: risk.point.trim(),
      fix: '',
    });
  }
  const report = {
    summary: typeof saved.report?.summary === 'string' ? saved.report.summary : '',
    order: Array.isArray(saved.report?.order) ? saved.report.order : [],
  };

  const oldConclusion = saved.conclusion ?? null;
  const entries = [];
  const seenEntryIds = new Set();
  const byProblem = new Map();
  for (const finding of findings) {
    const key2 = `${finding.file}\u0000${normalizeProblem(finding.problem)}`;
    if (!byProblem.has(key2)) byProblem.set(key2, []);
    byProblem.get(key2).push(finding);
  }
  const addEntry = (kind, item) => {
    if (item === null || typeof item !== 'object' || typeof item.point !== 'string' || item.point.trim() === '') return;
    const file = typeof item.file === 'string' ? item.file : '';
    const key2 = `${file}\u0000${normalizeProblem(item.point)}`;
    const bucket = byProblem.get(key2) ?? [];
    let finding = bucket[0];
    if (finding === undefined) {
      finding = {
        id: findingId(file, item.point),
        file,
        line: Number.isInteger(item.line) && item.line > 0 ? item.line : 0,
        severity: kind === 'blocker' ? 'block' : 'suggest',
        problem: item.point.trim(),
        fix: '',
      };
      findings.push(finding);
      byProblem.set(key2, [finding]);
      seen.add(key2);
    }
    const entry = { findingId: finding.id };
    if (seenEntryIds.has(entry.findingId)) return;
    seenEntryIds.add(entry.findingId);
    if (item.point.trim() !== finding.problem) entry.text = item.point.trim();
    entries.push(entry);
  };
  for (const item of Array.isArray(oldConclusion?.blockers) ? oldConclusion.blockers : []) addEntry('blocker', item);
  for (const item of Array.isArray(oldConclusion?.suggestions) ? oldConclusion.suggestions : []) addEntry('suggestion', item);

  const conclusion = {
    summary: typeof oldConclusion?.summary === 'string' ? oldConclusion.summary : '',
    nextSteps: Array.isArray(oldConclusion?.nextSteps) ? oldConclusion.nextSteps : [],
    entries: entries.length === 0 ? null : entries,
  };
  const coverage = coverageOf(analyses, files);
  const snapshot = {
    version: 1,
    createdAt: saved.conclusionAt || saved.finishedAt || saved.startedAt || Date.now(),
    source: 'model',
    findings: clone(findings),
    report: clone(report),
    conclusion: clone(conclusion),
    verdict: verdictOf(findings),
    coverage,
    resolutions: [],
  };
  const round = {
    round: Number.isFinite(saved.round) && saved.round > 0 ? saved.round : 1,
    headSha: saved.headSha ?? '',
    startedAt: saved.startedAt ?? 0,
    finishedAt: saved.finishedAt ?? 0,
    baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots: [snapshot],
    published: (Array.isArray(saved.published) ? saved.published : []).map((entry) => ({
      id: entry.id,
      url: typeof entry.url === 'string' ? entry.url : '',
      round: entry.round ?? 1,
      snapshotVersion: Number.isFinite(entry.version) ? entry.version : 1,
      includeIds: null,
      publishedAt: entry.publishedAt ?? 0,
      itemCount: Array.isArray(saved.publishedItems) ? saved.publishedItems.length : 0,
    })),
    feedback: saved.feedback
      ? {
          fetchedAt: saved.feedback.fetchedAt ?? 0,
          lastCommentId: saved.feedback.lastCommentId ?? 0,
          comments: Array.isArray(saved.feedback.comments) ? saved.feedback.comments : [],
        }
      : null,
  };
  return {
    number,
    round: round.round,
    status: saved.status === 'reviewing' ? 'error' : (saved.status ?? 'done'),
    startedAt: saved.startedAt ?? 0,
    finishedAt: saved.finishedAt ?? 0,
    headSha: saved.headSha ?? '',
    error: saved.status === 'reviewing' ? '应用重启，上一轮审查中断。' : (saved.error ?? null),
    pull: saved.pull ?? null,
    files,
    filesTruncated: saved.filesTruncated === true,
    analyses,
    findings,
    report,
    conclusion,
    dismissed: [],
    rounds: [round],
    revision: Number.isInteger(saved.revision) && saved.revision >= 0 ? saved.revision : 0,
    findingsUpdatedAt: saved.conclusionAt ?? 0,
    analysesUpdatedAt: saved.conclusionAt ?? 0,
    reportUpdatedAt: saved.reportUpdatedAt ?? 0,
    conclusionUpdatedAt: saved.conclusionAt ?? 0,
    migration: { from: 1, at: Date.now(), defaultedSeverity: counters.defaultedSeverity },
    audit: Array.isArray(saved.audit) ? saved.audit : [],
    run: saved.run ?? null,
  };
}
