/**
 * Host half of the PR review plugin.
 *
 * Responsibilities:
 * - poll one code host (GitHub, or a Gitea-compatible host such as Gitea /
 *   Forgejo / Codeberg) for open pull requests and review
 *   new heads automatically when `autoReview` is on;
 * - answer the browser half over same-origin `/pr-review-api/*` routes behind
 *   the connection trust fence;
 * - stream model calls through the Host `llm` service for the report, the
 *   per-file logic walkthrough, follow-up chat, and the final conclusion.
 *
 * The browser half owns presentation only; every fact here comes from the API
 * or the model, and a failure carries its reason.
 */

import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, lstat, readFile, readdir, realpath, rename, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { HarnessError } from '@deepseek-ai/dsh-llm';
import Schema from '@deepseek-ai/schemastery';

import { createClient, MAX_PULL_FILES, missingTokenMessage, resolveProviderConfig, resolveToken } from './providers.js';
import { parseDiff } from './diff.js';
import {
  buildChatPrompt,
  buildCommentMarkdown,
  parseChatReply,
  callModel,
  resolveSelection,
} from './llm.js';
import { loadPrompt } from './prompts.js';
import { createReviewRunner } from './review-runner.js';
import {
  allPublished,
  blockEvidenceProblem,
  citationCovers,
  conclusionViewOf,
  coverageOf,
  currentFeedback,
  deltaOf,
  dismissedCollision,
  evidencePartsOf,
  fileVerdictsOf,
  findingId,
  freezeSnapshot,
  latestSnapshotOf,
  matchFindings,
  ModelError,
  normalizeProblem,
  reanchorFinding,
  resolveEntries,
  samePath,
  snippetInLines,
  staleOf,
  validateEntries,
  validateFinding,
  validateResolutions,
  verdictOf,
} from './review-model.js';

// The gate needs only assessMateriality; the diagram write tool and the restore path use the rest.
import {
  DIAGRAM_LIMITS,
  DiagramError,
  assessMateriality,
  diagramChanges,
  diagramReasonOf,
  sanitizeDiagram,
  validateDiagramInput,
} from './diagram-model.js';
import {
  TEST_LIMITS,
  formatTestResult,
  linkDependencyTrees,
  resolveTestCommand,
  runTestCommand,
  sanitizeTestEnv,
  validateTestFilter,
} from './test-runner.js';

/** Cordis function-plugin name. */
export const name = 'pr-review';

/** The route carrier, the trust fence, and the model service. The default model is read optionally via ctx.get. */
export const inject = ['webServer', 'connection', 'llm'];

const PREFIX = '/pr-review-api';

/** mkdtemp prefix of the temporary PR head worktrees; removed when the review run ends. */
const REVIEW_WORKTREE_PREFIX = 'dsh-pr-review-head-';

/** Sidecar next to a temporary PR head worktree, recording its owning host process. */
const REVIEW_WORKTREE_LOCK_SUFFIX = '.lock';

/** Heartbeat interval that keeps a live worktree's sidecar lock fresh. */
const WORKTREE_LOCK_HEARTBEAT_MS = 30 * 1000;

/** A sidecar lock whose heartbeat is older than this is treated as orphaned even if its pid is alive. */
const WORKTREE_LOCK_STALE_MS = 10 * 60 * 1000;

/** How long a confirmed-open PR beyond the list cap is trusted before re-querying its detail. */
const OPEN_DETAIL_RECHECK_MS = 5 * 60 * 1000;

/** Whether cwd is one of this plugin's temporary PR head worktrees. */
async function isReviewWorktreeCwd(cwd) {
  const dir = typeof cwd === 'string' ? cwd.trim() : '';
  if (dir === '') return false;
  const resolved = path.resolve(dir);
  if (!path.basename(resolved).startsWith(REVIEW_WORKTREE_PREFIX)) return false;
  const parent = path.dirname(resolved);
  if (parent === path.resolve(tmpdir())) return true;
  try {
    return parent === path.resolve(await realpath(tmpdir()));
  } catch {
    // tmpdir 本身无法解析时只认字面路径。
    return false;
  }
}

/**
 * Order of the panel snapshot among the host's runtime-context contributions. Built-in
 * placements stop at 210 (harness source, Web surface); external context sorts after them.
 */
const CONTEXT_ORDER = 300;

const DEFAULTS = {
  platform: 'forgejo',
  // Empty by default: the panel follows the workspace git origin. When repo/baseUrl are set,
  // they are the polling target used before a workspace is recognized; with the defaults nothing
  // is polled. A non-git workspace activates no repository.
  baseUrl: '',
  repo: '',
  token: '',
  organizationId: '',
  projectId: '',
  pollSeconds: 60,
  autoReview: true,
  autoAnalyze: true,
  // Per-file analysis is issued in batches of this many changed files (0 = skip per-file
  // analysis and write only the report and conclusion).
  autoAnalyzeMaxFiles: 25,
  provider: '',
  model: '',
  reasoningEffort: 'off',
  maxDiffCharsPerFile: 14000,
  commentLanguage: 'zh',
  // Agent-driven review: the plugin creates a read-only agent session per round.
  reviewAgentPreset: 'pr-review-readonly',
  reviewCoverageRetries: 2,
  reviewAgentMaxTokens: 8000,
  autoDiagram: true,
  autoPublish: false,
  runTests: true,
  testCommand: [],
  testTimeoutMs: 300000,
  testOutputChars: 20000,
};

/** GUI launches can have a minimal PATH; try the common absolute locations too. */
const GIT_CANDIDATES = ['git', '/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'];

const MAX_BODY_BYTES = 64 * 1024;
const MAX_FILE_DIFF_BYTES = 400 * 1024;
/** The poll list caps the number of open pull requests: it also bounds auto-review cost. */
const MAX_LISTED_PRS = 20;
/** Safety valve for the memory/disk footprint of the review cache. */
const MAX_REVIEWS = 50;
/** Keep model-facing tool results under the preset tool-result pruner's 8192-char threshold. */
const TOOL_CHUNK_CHARS = 7000;
const MAX_LISTED_UNANALYZED = 20;

/**
 * Config schema (Schemastery, a Standard Schema): the loader validates user values
 * and fills missing keys from these defaults before `apply(ctx, config)` runs.
 * Field defaults live in DEFAULTS and are referenced here, so the values have one source.
 */
export const Config = Schema.object({
  platform: Schema.union(['github', 'gitea', 'forgejo', 'gitlab', 'gitee', 'gitcode', 'atomgit', 'codeup']).default(DEFAULTS.platform),
  baseUrl: Schema.string().default(DEFAULTS.baseUrl),
  repo: Schema.string().default(DEFAULTS.repo),
  token: Schema.string().default(DEFAULTS.token),
  organizationId: Schema.string().default(DEFAULTS.organizationId),
  projectId: Schema.string().default(DEFAULTS.projectId),
  pollSeconds: Schema.number().min(15).default(DEFAULTS.pollSeconds),
  autoReview: Schema.boolean().default(DEFAULTS.autoReview),
  autoAnalyze: Schema.boolean().default(DEFAULTS.autoAnalyze),
  autoAnalyzeMaxFiles: Schema.number().min(0).default(DEFAULTS.autoAnalyzeMaxFiles),
  provider: Schema.string().default(DEFAULTS.provider),
  model: Schema.string().default(DEFAULTS.model),
  reasoningEffort: Schema.union(['off', 'low', 'high', 'max']).default(DEFAULTS.reasoningEffort),
  maxDiffCharsPerFile: Schema.number().min(1000).default(DEFAULTS.maxDiffCharsPerFile),
  commentLanguage: Schema.union(['zh', 'en']).default(DEFAULTS.commentLanguage),
  reviewAgentPreset: Schema.string().default(DEFAULTS.reviewAgentPreset),
  reviewCoverageRetries: Schema.number().min(0).max(5).default(DEFAULTS.reviewCoverageRetries),
  reviewAgentMaxTokens: Schema.number().min(1000).default(DEFAULTS.reviewAgentMaxTokens),
  autoDiagram: Schema.boolean().default(DEFAULTS.autoDiagram),
  autoPublish: Schema.boolean().default(DEFAULTS.autoPublish),
  runTests: Schema.boolean().default(DEFAULTS.runTests),
  testCommand: Schema.array(Schema.string()).default(DEFAULTS.testCommand),
  testTimeoutMs: Schema.number().min(TEST_LIMITS.minTimeoutMs).default(DEFAULTS.testTimeoutMs),
  testOutputChars: Schema.number().min(TEST_LIMITS.minOutputChars).default(DEFAULTS.testOutputChars),
});

/** Fields the settings UI may edit: every config key except token. */
const EDITABLE_GLOBAL_FIELDS = Object.keys(DEFAULTS).filter((key) => key !== 'token');
/** Platform and repository come from the workspace origin; project overrides may not rewrite them. */
const PROJECT_READONLY_FIELDS = new Set(['platform', 'repo']);
const EDITABLE_PROJECT_FIELDS = EDITABLE_GLOBAL_FIELDS.filter((key) => !PROJECT_READONLY_FIELDS.has(key));

/** Stable tool failure codes: the tool registry keeps `error.code` for HarnessError only. */
const TOOL_ERROR = Object.freeze({
  invalidArgs: 'INVALID_ARGS',
  notFound: 'NOT_FOUND',
  conflict: 'CONFLICT',
  staleRevision: 'STALE_REVISION',
  limitExceeded: 'LIMIT_EXCEEDED',
});

/** A tool failure with a stable machine-routable code (route on the code, never the message). */
function toolError(code, message) {
  return new HarnessError(message, code);
}

/** Keep one walkthrough step inside the shape the panel expects. */
function normalizeWalkthrough(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((step) => step !== null && typeof step === 'object')
    .map((step) => ({
      title: typeof step.title === 'string' ? step.title : '',
      detail: typeof step.detail === 'string' ? step.detail : '',
      hunk: Number.isInteger(step.hunk) && step.hunk > 0 ? step.hunk : 0,
      context: (() => {
        const context = step.context;
        const startLine = typeof context?.startLine === 'number' ? Math.floor(context.startLine) : 0;
        const endLine = typeof context?.endLine === 'number' ? Math.floor(context.endLine) : 0;
        const label = typeof context?.label === 'string' ? context.label.trim() : '';
        return startLine >= 1 && endLine >= startLine && endLine - startLine <= 400 && label !== ''
          ? { label, startLine, endLine }
          : null;
      })(),
    }));
}

/** Drop conclusion entries whose finding no longer exists after a finding write. */
function pruneConclusionEntries(record) {
  const entries = record.conclusion?.entries;
  if (!Array.isArray(entries)) return false;
  const ids = new Set(record.findings.map((item) => item.id));
  const next = entries.filter((entry) => ids.has(entry.findingId));
  if (next.length === entries.length) return false;
  record.conclusion = { ...record.conclusion, entries: next };
  record.conclusionUpdatedAt = Date.now();
  return true;
}

/** JSON response helper (no-store: every answer is a live fact). */
function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

/** One structured failure for the browser half. */
function sendError(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } });
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling. */
async function readBoundedBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/** Parse a JSON body; null when the text is not a JSON object. */
function parseBody(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Browser/cache-safe view of one agent run. A live run keeps `running`; only a cache read
 * during startup converts it to an interruption (see `restoreRun`).
 */
function sanitizeRun(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const statuses = new Set(['running', 'done', 'incomplete', 'error', 'cancelled']);
  const status = statuses.has(raw.status) ? raw.status : 'error';
  const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item !== '') : []);
  return {
    round: Number.isInteger(raw.round) ? raw.round : 0,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : '',
    agentSessionId: typeof raw.agentSessionId === 'string' && raw.agentSessionId !== '' ? raw.agentSessionId : null,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : 0,
    finishedAt: Number.isFinite(raw.finishedAt) ? raw.finishedAt : 0,
    status,
    missingFiles: strings(raw.missingFiles),
    missingSections: strings(raw.missingSections),
    reusedFiles: strings(raw.reusedFiles),
    headIsolated: raw.headIsolated === true,
    analyze: raw.analyze !== false,
    analysisSkipped: typeof raw.analysisSkipped === 'string' && raw.analysisSkipped !== '' ? raw.analysisSkipped : null,
    error: typeof raw.error === 'string' ? raw.error : null,
  };
}

/** Restoring from cache: a `running` run cannot still be alive, so it is an interruption. */
function restoreRun(raw) {
  const run = sanitizeRun(raw);
  if (run !== null && run.status === 'running') {
    run.status = 'error';
    run.error = '应用重启，上一轮 Agent 审查中断。';
  }
  return run;
}

/** Coverage view for a record; marks rounds that intentionally skipped per-file analysis. */
function coverageForRecord(record) {
  const coverage = coverageOf(record.analyses, record.files);
  if (record?.run?.analyze === false) {
    return { ...coverage, skipped: true, skipReason: record.run.analysisSkipped ?? '' };
  }
  return coverage;
}

/** Serialize one review record for the browser half: canonical data plus derived views. */
function serializeReview(record) {
  if (record === undefined) return null;
  const round = record.rounds?.[record.rounds.length - 1] ?? null;
  const snapshot = latestSnapshotOf(record);
  return {
    number: record.number,
    round: record.round ?? 1,
    status: record.status,
    headSha: record.headSha,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    error: record.error,
    autoPublishError: typeof record.autoPublishError === 'string' && record.autoPublishError !== ''
      ? record.autoPublishError
      : null,
    run: sanitizeRun(record.run),
    pull: record.pull,
    files: record.files,
    filesTruncated: record.filesTruncated === true,
    analyses: [...record.analyses.entries()].map(([file, entry]) => ({ file, ...entry })),
    findings: record.findings,
    dismissed: record.dismissed ?? [],
    report: record.report,
    conclusion: record.conclusion,
    conclusionAt: record.conclusionUpdatedAt ?? 0,
    verdict: verdictOf(record.findings),
    fileVerdicts: fileVerdictsOf(record.findings, record.files),
    coverage: coverageForRecord(record),
    conclusionView: snapshot === null
      ? null
      : conclusionViewOf(record.conclusion, record.findings, record.report?.order ?? []),
    delta: deltaOf({
      baselineRound: round?.baseline?.round ?? 0,
      baselineFindings: round?.baseline?.findings ?? [],
      resolutions: snapshot?.resolutions ?? [],
      currentFindings: record.findings,
    }),
    stale: staleOf(record),
    // The round list carries no diagram: v1 shows only the current round, served at the top level.
    rounds: (Array.isArray(record.rounds) ? record.rounds : []).map((entry) => {
      const { diagram, ...rest } = entry ?? {};
      return {
        ...rest,
        snapshots: (Array.isArray(rest.snapshots) ? rest.snapshots : []).map((snapshot) => ({
          ...snapshot,
          view: conclusionViewOf(snapshot.conclusion, snapshot.findings, snapshot.report?.order ?? []),
        })),
      };
    }),
    published: allPublished(record),
    feedback: currentFeedback(record),
    diagram: diagramViewOf(round?.diagram),
    pullChat: record.pullChat ?? [],
    publishing: record.publishing === true,
    revision: record.revision ?? 0,
    audit: Array.isArray(record.audit) ? record.audit : [],
  };
}
/** Client view of the current round's diagram: stored data plus each view's derived change list. */
function diagramViewOf(diagram) {
  if (diagram === null || diagram === undefined) return null;
  return {
    ...diagram,
    views: (Array.isArray(diagram.views) ? diagram.views : []).map((view) => ({ ...view, changes: diagramChanges(view.spec) })),
  };
}

/** A quick status row for the pull list; the final conclusion wins over the initial report. */
function reviewSummary(record) {
  if (record === undefined) return null;
  return {
    status: record.status,
    headSha: record.headSha,
    verdict: verdictOf(record.findings),
    updatedAt: record.finishedAt ?? record.startedAt ?? 0,
  };
}

/** The default entry list: every current finding, in reading order. */
function defaultEntriesFor(record) {
  return resolveEntries(
    { summary: '', nextSteps: [], entries: null },
    record.findings,
    record.report?.order ?? [],
  ).all.map((entry) => ({ findingId: entry.findingId }));
}

/**
 * Apply one chat/panel batch to the canonical record. Findings are addressed by stable
 * id; conclusion edits address the entry list, whose items can only reference findings.
 * The batch is atomic: it runs on a working copy and commits only when every op succeeds,
 * so a later invalid op cannot leave earlier writes behind. Validation errors (ModelError)
 * propagate to the route, which turns them into 400s.
 */
function applyChatOps(record, ops) {
  const changedFiles = new Set((record.files ?? []).map((item) => item.path));
  const working = {
    findings: (Array.isArray(record.findings) ? record.findings : []).map((item) => ({ ...item })),
    conclusion: record.conclusion === null || record.conclusion === undefined
      ? { summary: '', nextSteps: [], entries: null }
      : {
          ...record.conclusion,
          ...(Array.isArray(record.conclusion.entries)
            ? { entries: record.conclusion.entries.map((entry) => ({ ...entry })) }
            : {}),
        },
    dismissed: (Array.isArray(record.dismissed) ? record.dismissed : []).map((item) => ({ ...item })),
    report: record.report,
  };
  let applied = 0;
  let findingsChanged = false;
  let conclusionChanged = false;
  let dismissedChanged = false;
  const duplicateKey = (file, problem) => `${file}\u0000${normalizeProblem(problem)}`;
  for (const op of Array.isArray(ops) ? ops : []) {
    if (op.op === 'updateFinding') {
      const index = working.findings.findIndex((item) => item.id === op.id);
      if (index === -1) continue;
      const current = working.findings[index];
      const next = {
        ...validateFinding({
          file: current.file,
          line: op.line ?? current.line,
          severity: op.severity ?? current.severity,
          problem: op.problem ?? current.problem,
          fix: op.fix ?? current.fix,
        }, changedFiles),
        id: current.id,
      };
      const key = duplicateKey(next.file, next.problem);
      if (working.findings.some((item) => item.id !== current.id
        && duplicateKey(item.file, item.problem) === key)) {
        throw new ModelError('同一条 finding 已存在');
      }
      working.findings = working.findings.map((item, i) => (i === index ? next : item));
      findingsChanged = true;
      applied += 1;
    } else if (op.op === 'removeFinding') {
      const index = working.findings.findIndex((item) => item.id === op.id);
      if (index === -1) continue;
      const [removed] = working.findings.splice(index, 1);
      if (pruneConclusionEntries(working)) conclusionChanged = true;
      if (op.dismiss === true) {
        working.dismissed = [...working.dismissed, {
          id: removed.id,
          file: removed.file,
          line: removed.line,
          severity: removed.severity,
          problem: removed.problem,
          dismissedAt: Date.now(),
          reason: '',
        }];
        dismissedChanged = true;
      }
      findingsChanged = true;
      applied += 1;
    } else if (op.op === 'addFinding') {
      const validated = validateFinding(op, changedFiles);
      const key = duplicateKey(validated.file, validated.problem);
      if (working.findings.some((item) => duplicateKey(item.file, item.problem) === key)) {
        throw new ModelError('同一条 finding 已存在');
      }
      // The id must be derived from the validated (trimmed) file, never the raw op.
      const finding = { ...validated, id: findingId(validated.file, validated.problem) };
      working.findings = [...working.findings, finding];
      findingsChanged = true;
      applied += 1;
    } else if (op.op === 'updateSummary') {
      working.conclusion = { ...working.conclusion, summary: String(op.summary) };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'updateNextSteps') {
      working.conclusion = { ...working.conclusion, nextSteps: Array.isArray(op.nextSteps) ? op.nextSteps : [] };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'updateEntries') {
      working.conclusion = { ...working.conclusion, entries: validateEntries(op.entries, working.findings) };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'setEntryHidden') {
      const entries = working.conclusion.entries ?? defaultEntriesFor(working);
      working.conclusion = {
        ...working.conclusion,
        entries: validateEntries(entries.map((entry) => (
          entry.findingId === op.findingId ? { ...entry, hidden: op.hidden === true } : entry
        )), working.findings),
      };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'rewriteEntry') {
      const entries = working.conclusion.entries ?? defaultEntriesFor(working);
      working.conclusion = {
        ...working.conclusion,
        entries: validateEntries(entries.map((entry) => (
          entry.findingId === op.findingId ? { ...entry, text: String(op.text ?? '') } : entry
        )), working.findings),
      };
      conclusionChanged = true;
      applied += 1;
    } else if (op.op === 'reorderEntries') {
      working.conclusion = { ...working.conclusion, entries: validateEntries(op.entries, working.findings) };
      conclusionChanged = true;
      applied += 1;
    }
  }
  if (findingsChanged) {
    record.findings = working.findings;
    record.findingsUpdatedAt = Date.now();
  }
  if (conclusionChanged) {
    record.conclusion = working.conclusion;
    record.conclusionUpdatedAt = Date.now();
  }
  if (dismissedChanged) record.dismissed = working.dismissed;
  return applied;
}

/** Depth of the persisted cache directory. */
function cacheDir() {
  return path.join(homedir(), '.dsh', 'pr-review');
}

/** One cache file per platform + repository pair. */
function cacheFile(provider) {
  const slug = `${provider.platform}-${provider.repo.replace(/[^A-Za-z0-9._-]+/g, '__')}`;
  return path.join(cacheDir(), `${slug}.json`);
}

/** Per-install saved overrides: global defaults and per-repository ("platform:repo") overrides. */
function settingsFilePath() {
  return path.join(cacheDir(), 'settings.json');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptySettingsFile() {
  return { global: {}, projects: {} };
}

/** Read saved overrides; a missing or unreadable file degrades to no overrides. */
function readSettingsFile() {
  let text;
  try {
    text = readFileSync(settingsFilePath(), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('[pr-review] 读取设置覆盖文件失败，已忽略', error);
    return emptySettingsFile();
  }
  try {
    const parsed = JSON.parse(text);
    const global = isPlainObject(parsed?.global) ? parsed.global : {};
    const projects = {};
    if (isPlainObject(parsed?.projects)) {
      for (const [key, value] of Object.entries(parsed.projects)) {
        if (isPlainObject(value)) projects[key] = value;
      }
    }
    return { global, projects };
  } catch (error) {
    console.warn('[pr-review] 设置覆盖文件解析失败，已忽略', error);
    return emptySettingsFile();
  }
}

/** Rename with short retries: Windows sync tools can briefly lock the target (EBUSY/EPERM). */
async function renameWithRetry(from, to) {
  const waitBefore = [0, 80, 240];
  for (let attempt = 0; attempt < waitBefore.length; attempt += 1) {
    if (waitBefore[attempt] > 0) await new Promise((resolve) => setTimeout(resolve, waitBefore[attempt]));
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (attempt === waitBefore.length - 1) throw error;
    }
  }
}

/** Atomic write of the overrides file (temp file + rename in the same directory). */
async function writeSettingsFile(data) {
  const target = settingsFilePath();
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await mkdir(cacheDir(), { recursive: true });
  try {
    await writeFile(temp, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      global: data.global,
      projects: data.projects,
    }), 'utf8');
    await renameWithRetry(temp, target);
  } catch (error) {
    try {
      await unlink(temp);
    } catch {
      // Temp file already gone.
    }
    throw error;
  }
}

// `buildCommentMarkdown` now lives in llm.js; re-exported to keep the old import path working.
export { buildCommentMarkdown };

// ---------- conclusion history helpers (contract §1) ----------

/** Deep copy of JSON-shaped state so history versions never alias live objects. */
function cloneJson(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

/** Build one round entry: baseline, snapshots, published comments and author feedback. */
function makeRoundEntry(round, headSha, startedAt) {
  return {
    round,
    headSha: typeof headSha === 'string' ? headSha : '',
    startedAt: startedAt ?? Date.now(),
    finishedAt: 0,
    baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots: [],
    published: [],
    feedback: null,
    diagram: null,
  };
}

/** The current round is always the last entry (ascending history). */
function currentRoundEntry(record) {
  if (!Array.isArray(record.rounds) || record.rounds.length === 0) {
    record.rounds = [makeRoundEntry(Number(record.round) || 1, record.headSha ?? '', record.startedAt ?? 0)];
  }
  return record.rounds[record.rounds.length - 1];
}

/** One persisted round entry, tolerating missing or older fields. */
function sanitizeRoundEntry(entry, index) {
  const round = Number.isFinite(entry?.round) && entry.round > 0 ? entry.round : index + 1;
  const snapshots = (Array.isArray(entry?.snapshots) ? entry.snapshots : [])
    .filter((item) => item !== null && typeof item === 'object' && Array.isArray(item.findings))
    .map((item, itemIndex) => ({
      version: Number.isFinite(item.version) && item.version > 0 ? item.version : itemIndex + 1,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
      source: item.source === 'human' ? 'human' : 'model',
      findings: item.findings,
      report: item.report ?? { summary: '', order: [] },
      conclusion: item.conclusion ?? { summary: '', nextSteps: [], entries: null },
      verdict: ['block', 'suggest', 'pass'].includes(item.verdict) ? item.verdict : 'pass',
      coverage: item.coverage ?? { analyzed: 0, total: 0, unanalyzed: [] },
      resolutions: Array.isArray(item.resolutions) ? item.resolutions : [],
    }));
  const published = (Array.isArray(entry?.published) ? entry.published : [])
    .filter((item) => item !== null && typeof item === 'object' && Number.isFinite(item.id))
    .map((item) => ({
      id: item.id,
      url: typeof item.url === 'string' ? item.url : '',
      round: item.round ?? round,
      snapshotVersion: Number.isFinite(item.snapshotVersion) ? item.snapshotVersion : 1,
      includeIds: Array.isArray(item.includeIds) ? item.includeIds : null,
      publishedAt: item.publishedAt ?? 0,
      itemCount: item.itemCount ?? 0,
    }));
  return {
    round,
    headSha: typeof entry?.headSha === 'string' ? entry.headSha : '',
    startedAt: Number.isFinite(entry?.startedAt) ? entry.startedAt : 0,
    finishedAt: Number.isFinite(entry?.finishedAt) ? entry.finishedAt : 0,
    baseline: entry?.baseline ?? { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots,
    published,
    feedback: entry?.feedback ?? null,
    diagram: sanitizeDiagram(entry?.diagram),
  };
}

/** Write feedback on the current round entry. */
function setCurrentRoundFeedback(record, feedback) {
  currentRoundEntry(record).feedback = feedback ?? null;
}

export function apply(ctx, config) {
  const configObject = typeof config === 'object' && config !== null ? config : {};

  /** Keep only allowed keys and validate them against the Config schema; bad values are dropped. */
  function sanitizedOverrides(source, allowed) {
    const candidate = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(source, key)) candidate[key] = source[key];
    }
    if (Object.keys(candidate).length === 0) return {};
    try {
      const validated = Config(candidate);
      const clean = {};
      for (const key of Object.keys(candidate)) {
        const value = validated[key];
        if (typeof value === 'number' && !Number.isFinite(value)) {
          throw new Error(`不支持的设置值：${key}`);
        }
        if (key === 'autoAnalyzeMaxFiles' && !Number.isInteger(value)) {
          throw new Error('autoAnalyzeMaxFiles 必须是整数');
        }
        clean[key] = value;
      }
      return clean;
    } catch (error) {
      console.warn('[pr-review] 设置覆盖含非法值，已忽略', error);
      return {};
    }
  }

  const savedOverrides = readSettingsFile();
  const globalOverrides = sanitizedOverrides(savedOverrides.global, EDITABLE_GLOBAL_FIELDS);
  const projectOverrides = new Map();
  for (const [key, value] of Object.entries(savedOverrides.projects)) {
    const clean = sanitizedOverrides(value, EDITABLE_PROJECT_FIELDS);
    if (Object.keys(clean).length > 0) projectOverrides.set(key, clean);
  }
  const baseSettings = { ...DEFAULTS, ...configObject, ...globalOverrides };
  const initialProvider = resolveProviderConfig(baseSettings);

  // One bucket per repository. Each workspace panel scopes its requests with
  // ?repo=&platform=&baseUrl=, and every handler + review run executes inside `bucketScope`.
  // Two open DSH workspaces (for example gwork and x) therefore never overwrite each other's
  // provider, review map, cache file or workspace directory.
  const bucketScope = new AsyncLocalStorage();
  const repoBuckets = new Map();

  function bucketKeyOf(p) {
    return `${p.platform}:${p.repo}`;
  }

  function newBucket(p) {
    return {
      repoKey: bucketKeyOf(p),
      provider: p,
      origin: null,
      created: true,
      retired: false,
      settings: null,
      cachePath: cacheFile(p),
      prs: [],
      prsTruncated: false,
      reviews: new Map(),
      refreshGeneration: 0,
      lastPollAt: 0,
      lastPollError: null,
      tokenMissing: false,
      pollRunning: false,
      client: null,
      persisted: false,
      cacheError: '',
      saveError: '',
      saveTimer: null,
      // Workspace directory of this repository; worktrees and evidence lookups start there.
      workspaceCwd: '',
      loaded: Promise.resolve(),
    };
  }

  let initialBucket = newBucket(initialProvider);
  repoBuckets.set(initialBucket.repoKey, initialBucket);
  ensureBucketSettings(initialBucket);
  // Last workspace that activated a repository: fallback for tool calls whose session has no
  // review binding and no cwd we can match.
  let lastActivatedBucket = initialBucket;

  function currentBucket() {
    return bucketScope.getStore() ?? initialBucket;
  }

  function currentProvider() {
    return currentBucket().provider;
  }

  /** The bucket a record belongs to, even when the caller runs outside its request scope. */
  function bucketOfRecord(record) {
    const key = record?.repoKey;
    return (typeof key === 'string' && repoBuckets.get(key)) || currentBucket();
  }

  /** Project overrides with empty organization/project cleared so global/origin values show through. */
  function projectOverridesFor(repoKey) {
    const raw = projectOverrides.get(repoKey) ?? {};
    const project = { ...raw };
    for (const key of ['organizationId', 'projectId']) {
      if (typeof project[key] === 'string' && project[key].trim() === '') delete project[key];
    }
    return project;
  }

  function ensureBucketSettings(bucket) {
    const project = bucket.origin === null && bucket === initialBucket
      ? {}
      : projectOverridesFor(bucket.repoKey);
    bucket.settings = {
      ...baseSettings,
      ...project,
      platform: bucket.provider.platform,
      repo: bucket.provider.repo,
      baseUrl: bucket.provider.baseUrl,
    };
    if (bucket.provider.platform === 'codeup'
      && typeof bucket.provider.organizationId === 'string'
      && bucket.provider.organizationId !== '') {
      bucket.settings.organizationId = bucket.provider.organizationId;
    }
    return bucket.settings;
  }

  function currentSettings() {
    return currentBucket().settings ?? baseSettings;
  }

  function providerIdentity(provider) {
    return JSON.stringify([
      provider.platform,
      provider.repo,
      provider.baseUrl,
      provider.organizationId ?? '',
      provider.projectId ?? '',
      provider.repoPath ?? '',
    ]);
  }

  function resetBucketForIdentityChange(bucket) {
    bucket.client = null;
    bucket.tokenMissing = false;
    bucket.lastPollError = null;
    bucket.prs = [];
    bucket.prsTruncated = false;
    bucket.reviews = new Map();
    bucket.lastPollAt = 0;
    bucket.persisted = false;
    bucket.cacheError = '';
    bucket.refreshGeneration = (bucket.refreshGeneration ?? 0) + 1;
    scheduleSave(bucket);
  }

  /** Retarget the workspace-less initial bucket after a global platform/repo change. */
  async function replaceInitialBucket(nextProvider) {
    const nextKey = bucketKeyOf(nextProvider);
    if (nextKey === initialBucket.repoKey) {
      const baseUrlChanged = initialBucket.provider.baseUrl !== nextProvider.baseUrl;
      const identityChanged = providerIdentity(initialBucket.provider) !== providerIdentity(nextProvider);
      initialBucket.provider = nextProvider;
      if (baseUrlChanged) initialBucket.cachePath = cacheFile(nextProvider);
      if (identityChanged) resetBucketForIdentityChange(initialBucket);
      ensureBucketSettings(initialBucket);
      if (identityChanged && pollActive) scheduleBucketPoll(initialBucket);
      return;
    }
    const old = initialBucket;
    clearPollTimer(old);
    if (old.saveTimer !== null) {
      clearTimeout(old.saveTimer);
      old.saveTimer = null;
    }
    old.retired = true;
    if (repoBuckets.get(old.repoKey) === old) repoBuckets.delete(old.repoKey);
    const existing = repoBuckets.get(nextKey);
    if (existing !== undefined) {
      initialBucket = existing;
      ensureBucketSettings(existing);
      if (lastActivatedBucket === old) lastActivatedBucket = existing;
      if (pollActive && !pollTimers.has(existing) && existing.created !== true) scheduleBucketPoll(existing);
      return;
    }
    const next = newBucket(nextProvider);
    next.created = false;
    next.loaded = loadCache(next);
    repoBuckets.set(nextKey, next);
    initialBucket = next;
    if (lastActivatedBucket === old) lastActivatedBucket = next;
    ensureBucketSettings(initialBucket);
    if (pollActive) scheduleBucketPoll(initialBucket);
    await next.loaded;
  }

  async function ensureBucket(nextProvider, origin = null) {
    const key = bucketKeyOf(nextProvider);
    let bucket = repoBuckets.get(key);
    if (bucket === undefined) {
      bucket = newBucket(nextProvider);
      bucket.origin = origin;
      repoBuckets.set(key, bucket);
      bucket.loaded = loadCache(bucket);
    } else {
      if (origin !== null) bucket.origin = origin;
      const baseUrlChanged = bucket.provider.baseUrl !== nextProvider.baseUrl;
      const identityChanged = providerIdentity(bucket.provider) !== providerIdentity(nextProvider);
      bucket.provider = { ...nextProvider };
      if (baseUrlChanged) {
        bucket.cachePath = cacheFile(nextProvider);
      }
      if (identityChanged) resetBucketForIdentityChange(bucket);
    }
    const previousPollSeconds = bucket.settings?.pollSeconds;
    ensureBucketSettings(bucket);
    await bucket.loaded;
    const created = bucket.created === true;
    if (created) bucket.created = false;
    if (pollActive && (created || previousPollSeconds !== bucket.settings?.pollSeconds)) {
      scheduleBucketPoll(bucket);
    }
    return bucket;
  }

  // Field facade over the current bucket: every existing `state.*` read/write inside a
  // request or review-run scope lands on that repository's bucket.
  const state = {};
  for (const field of ['repoKey', 'provider', 'prs', 'prsTruncated', 'reviews', 'lastPollAt',
    'lastPollError', 'tokenMissing', 'pollRunning', 'client', 'persisted', 'cacheError',
    'saveError', 'saveTimer', 'workspaceCwd']) {
    Object.defineProperty(state, field, {
      enumerable: true,
      get() {
        return currentBucket()[field];
      },
      set(value) {
        currentBucket()[field] = value;
      },
    });
  }

  /** Workspace cwd → resolved repository (the same workspace always maps to the same repo). */
  const repoByCwd = new Map();

  /**
   * The read-only review preset is registered programmatically on the Host's preset registry.
   * A bundle-patch declaration resolves its child plugin names from the plugin's install base,
   * where the Host tool packages are absent; the registry mounts from the Host context instead.
   */
  const REVIEW_PRESET_ID = 'pr-review-readonly';
  let presetReady = Promise.resolve(false);
  {
    const presets = ctx.get('agentPresets');
    if (presets !== undefined && presets !== null && typeof presets.register === 'function') {
      presetReady = presets.register({
        id: REVIEW_PRESET_ID,
        name: 'PR Review (read-only)',
        description: 'Read-only PR reviewer: file read/search plus review_* write-back tools.',
        order: 50,
        plugins: [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: { prefix: '你是资深代码审查员，只读地审查当前 PR。只通过 review_* 工具写回结论；不修改工作区、不发布评论。' },
          },
          {
            id: 'tool-fs',
            name: '@deepseek-ai/dsh-tool-fs',
            config: { write: false, edit: false, applyPatch: false, readImage: false },
          },
          { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
          {
            id: 'compaction',
            name: 'cordis:group',
            group: true,
            isolate: { compaction: true, toolResultPruner: true },
            config: [
              { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
              {
                id: 'tool-result-pruner',
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
                config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
              },
            ],
          },
          { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
        ],
      }).then(() => true).catch((error) => {
        console.warn('[pr-review] 注册只读审查预设失败', error);
        return false;
      });
    } else {
      console.warn('[pr-review] 宿主没有 agentPresets.register，无法注册只读审查预设');
    }
  }

  /** Effective comment language ('zh' default, 'en' opt-in). */
  function commentLanguage() {
    return currentSettings().commentLanguage === 'en' ? 'en' : 'zh';
  }

  /** Map an origin host to the platform whose API it speaks. */
  function platformForHost(host) {
    const value = String(host ?? '').toLowerCase();
    if (value === 'github.com') return 'github';
    if (value === 'gitlab.com') return 'gitlab';
    if (value === 'gitee.com') return 'gitee';
    if (value === 'gitcode.com' || value === 'gitcode.net') return 'gitcode';
    if (value === 'atomgit.com') return 'atomgit';
    if (value === 'codeup.aliyun.com') return 'codeup';
    return 'forgejo';
  }

  /** Default API base for one origin; self-hosted GitLab/Gitea reuse the origin host. */
  function baseUrlForPlatform(platform, host) {
    switch (platform) {
      case 'github': return 'https://api.github.com';
      case 'gitee': return `https://${host}/api/v5`;
      case 'gitcode': return 'https://api.gitcode.com/api/v5';
      case 'atomgit': return 'https://api.atomgit.com/api/v5';
      case 'codeup': return 'https://openapi-rdc.aliyuncs.com';
      default: return `https://${host}`;
    }
  }

  /** Parse a git remote URL into a reviewable repository description. */
  function parseRemote(remote) {
    const value = String(remote ?? '').trim();
    let host = '';
    let pathname = '';
    let match = /^(?:https?|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(value);
    if (match !== null) {
      host = match[1];
      pathname = match[2];
    } else {
      match = /^[^@]+@([^:]+):(.+)$/.exec(value);
      if (match !== null) {
        host = match[1];
        pathname = match[2];
      }
    }
    if (host === '' || pathname === '') return null;
    const repo = pathname.replace(/^\.git$/, '').replace(/\.git$/, '').replace(/^\/+/, '');
    // GitLab subgroups and Codeup group paths have more than two segments.
    if (!/^[^/]+\/.+$/.test(repo)) return null;
    const platform = platformForHost(host);
    return {
      platform,
      repo,
      baseUrl: baseUrlForPlatform(platform, host),
    };
  }

  /** Try `git -C <dir> remote get-url origin`, tolerating a GUI app's minimal PATH. */
  async function readGitRemote(dir) {
    for (const binary of GIT_CANDIDATES) {
      const result = await new Promise((resolve) => {
        execFile(binary, ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 8000 }, (error, stdout, stderr) => {
          resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        });
      });
      if (result.error === null || result.error === undefined) {
        return { ok: true, remote: result.stdout.trim() };
      }
      if (result.error.code === 'ENOENT') continue;
      const detail = result.stderr.trim().slice(0, 200);
      const lower = detail.toLowerCase();
      if (lower.includes('no such remote') || detail.includes('没有那个远程')) {
        return { ok: false, reason: 'no-origin', detail };
      }
      return { ok: false, reason: 'not-git', detail };
    }
    return { ok: false, reason: 'git-missing' };
  }

  /** Resolve the repository that owns a workspace directory (git remote origin). */
  async function resolveRepoForPath(cwd) {
    const dir = typeof cwd === 'string' ? cwd.trim() : '';
    if (dir === '') return { supported: false, reason: 'no-cwd', cwd: dir };
    const cached = repoByCwd.get(dir);
    if (cached !== undefined) return cached;
    const remote = await readGitRemote(dir);
    if (!remote.ok) return { supported: false, reason: remote.reason, detail: remote.detail, cwd: dir };
    if (remote.remote === '') return { supported: false, reason: 'no-origin', cwd: dir };
    const parsed = parseRemote(remote.remote);
    if (parsed === null) return { supported: false, reason: 'unsupported-remote', remote: remote.remote, cwd: dir };
    const result = { supported: true, ...parsed, cwd: dir };
    repoByCwd.set(dir, result);
    return result;
  }

  // ---------- persistence ----------

  /** Persist the lightweight review state (no diff text). */
  function scheduleSave(bucket = currentBucket()) {
    if (bucket.retired === true) return;
    if (bucket.saveTimer !== null) return;
    bucket.saveTimer = setTimeout(() => {
      bucket.saveTimer = null;
      void bucketScope.run(bucket, () => saveNow(bucket));
    }, 800);
  }

  /** Persist the Map-shaped analysis table as an array; drop the process-local diff caches. */
  function persistedRecord(record) {
    const rest = { ...record };
    delete rest.diffFiles;
    delete rest.fileContents;
    delete rest.carriedAnalyses;
    return {
      ...rest,
      analyses: [...record.analyses.entries()].map(([file, entry]) => ({ file, ...entry })),
    };
  }

  /** Serialize the lightweight review state (no diff text). */
  function buildCachePayload(bucket = currentBucket()) {
    const payload = { version: 2, savedAt: Date.now(), reviews: {} };
    for (const [number, record] of bucket.reviews) {
      // Persist reviewing records too: the partial round is marked stale on restore, but
      // dropping the whole record would lose its history and conclusion if the app restarts
      // mid-review.
      payload.reviews[number] = persistedRecord(record);
    }
    return payload;
  }

  /** Temp path next to the cache file: same directory keeps the rename atomic. */
  function cacheTempPath(bucket = currentBucket()) {
    return `${bucket.cachePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  }

  /**
   * Persist through a temp file + rename: a crash mid-write can never leave a
   * truncated cache behind, because the previous file stays intact until the rename.
   */
  async function saveNow(bucket = currentBucket()) {
    // Nothing to persist before a workspace (or explicit config) names the repository.
    if (bucket.provider.repo === '') return;
    const tempPath = cacheTempPath(bucket);
    try {
      const text = JSON.stringify(buildCachePayload(bucket));
      await mkdir(cacheDir(), { recursive: true });
      await writeFile(tempPath, text, 'utf8');
      await renameWithRetry(tempPath, bucket.cachePath);
      bucket.saveError = '';
    } catch (error) {
      console.warn('[pr-review] 保存审查缓存失败', error);
      bucket.saveError = `保存审查缓存失败：${error instanceof Error ? error.message : String(error)}`;
      try {
        await unlink(tempPath);
      } catch {
        // Temp file already gone or locked; the next save uses a fresh temp name.
      }
    }
  }

  /** Synchronous best-effort save for teardown, when async work may not get another turn. */
  function saveNowSync(bucket = currentBucket()) {
    if (bucket.provider.repo === '') return;
    const tempPath = cacheTempPath(bucket);
    try {
      mkdirSync(cacheDir(), { recursive: true });
      writeFileSync(tempPath, JSON.stringify(buildCachePayload(bucket)), 'utf8');
      renameSync(tempPath, bucket.cachePath);
    } catch (error) {
      console.warn('[pr-review] 退出前保存审查缓存失败', error);
      try {
        unlinkSync(tempPath);
      } catch {
        // Temp file already gone or locked.
      }
    }
  }

  /** Rebuild one persisted record; old-shape caches are ignored. */
  function restoreReviewRecord(saved, key, repoKey) {
    if (saved === null || typeof saved !== 'object') return null;
    if (!Array.isArray(saved.findings) || !Array.isArray(saved.analyses) || !Array.isArray(saved.rounds)) return null;
    const number = Number(saved.number ?? key);
    if (!Number.isInteger(number) || number <= 0) return null;
    const analyses = new Map();
    for (const entry of saved.analyses) {
      if (typeof entry?.file !== 'string') continue;
      const { file, ...rest } = entry;
      analyses.set(file, rest);
    }
    return {
      number,
      repoKey,
      round: saved.round ?? 1,
      status: saved.status === 'reviewing' ? 'error' : (saved.status ?? 'done'),
      startedAt: saved.startedAt ?? 0,
      finishedAt: saved.finishedAt ?? 0,
      headSha: saved.status === 'error' ? '' : (saved.headSha ?? ''),
      error: saved.status === 'reviewing' ? '应用重启，上一轮审查中断。' : (saved.error ?? null),
      autoPublishError: saved.status === 'reviewing'
        ? null
        : (typeof saved.autoPublishError === 'string' && saved.autoPublishError !== '' ? saved.autoPublishError : null),
      pull: saved.pull ?? null,
      files: Array.isArray(saved.files) ? saved.files : [],
      filesTruncated: saved.filesTruncated === true,
      analyses,
      findings: Array.isArray(saved.findings) ? saved.findings : [],
      report: saved.report ?? { summary: '', order: [] },
      conclusion: saved.conclusion ?? { summary: '', nextSteps: [], entries: null },
      dismissed: Array.isArray(saved.dismissed) ? saved.dismissed : [],
      rounds: Array.isArray(saved.rounds) && saved.rounds.length > 0
        ? saved.rounds.map((entry, index) => sanitizeRoundEntry(entry, index))
        : [makeRoundEntry(Number(saved.round) || 1, saved.headSha ?? '', saved.startedAt ?? 0)],
      revision: Number.isInteger(saved.revision) && saved.revision >= 0 ? saved.revision : 0,
      findingsUpdatedAt: saved.findingsUpdatedAt ?? 0,
      analysesUpdatedAt: saved.analysesUpdatedAt ?? 0,
      reportUpdatedAt: saved.reportUpdatedAt ?? 0,
      conclusionUpdatedAt: saved.conclusionUpdatedAt ?? 0,
      pullChat: Array.isArray(saved.pullChat) ? saved.pullChat : [],
      comment: saved.comment ?? null,
      publishing: false,
      diffFiles: undefined,
      fileContents: undefined,
      run: restoreRun(saved.run),
      audit: Array.isArray(saved.audit) ? saved.audit.filter((item) => item !== null && typeof item === 'object') : [],
    };
  }

  async function loadCache(bucket = currentBucket()) {
    try {
      const text = await readFile(bucket.cachePath, 'utf8');
      const payload = JSON.parse(text);
      const reviews = payload.reviews ?? {};
      for (const key of Object.keys(reviews)) {
        const record = restoreReviewRecord(reviews[key], key, bucket.repoKey);
        if (record === null) continue;
        // Older builds shared one state across workspaces and could save a foreign
        // repository's review into this cache file; keep each file's own repository only.
        const pullRepo = record.pull?.repo;
        if (typeof pullRepo === 'string' && pullRepo !== '' && bucket.provider.repo !== '' && pullRepo !== bucket.provider.repo) continue;
        bucket.reviews.set(record.number, record);
      }
      bucket.persisted = true;
    } catch (error) {
      bucket.persisted = false;
      // First run for this repository: no cache to read, start empty.
      if (error?.code === 'ENOENT') return;
      // Never let the next save overwrite a cache we could not read: keep it for recovery.
      const archivedPath = `${bucket.cachePath}.corrupt-${Date.now()}`;
      try {
        await rename(bucket.cachePath, archivedPath);
        bucket.cacheError = `审查缓存读取失败，原文件已另存为 ${path.basename(archivedPath)}（${error instanceof Error ? error.message : String(error)}）`;
      } catch (renameError) {
        bucket.cacheError = `审查缓存读取失败：${error instanceof Error ? error.message : String(error)}`;
        console.warn('[pr-review] 缓存留档失败', renameError);
      }
      console.warn('[pr-review] 审查缓存读取失败', error);
    }
  }

  /** Apply the repository's project overrides (including a non-empty baseUrl override) to an origin provider. */
  function providerWithProjectOverrides(originProvider) {
    const project = projectOverridesFor(bucketKeyOf(originProvider));
    const overrideBase = typeof project.baseUrl === 'string' ? project.baseUrl.trim() : '';
    return resolveProviderConfig({
      ...baseSettings,
      ...project,
      platform: originProvider.platform,
      repo: originProvider.repo,
      baseUrl: overrideBase !== '' ? overrideBase : originProvider.baseUrl,
    });
  }

  /** Origin-derived provider and identity for a request's ?repo=&platform=&baseUrl=, or null. */
  function requestRepoInfo(req) {
    const url = pathOf(req);
    const repo = url.searchParams.get('repo') ?? '';
    const platform = url.searchParams.get('platform') ?? '';
    if (repo === '' || platform === '') return null;
    const queryBase = platform === 'github'
      ? 'https://api.github.com'
      : (url.searchParams.get('baseUrl') ?? baseSettings.baseUrl);
    const originProvider = resolveProviderConfig({ ...baseSettings, platform, repo, baseUrl: queryBase });
    return {
      origin: { platform: originProvider.platform, repo: originProvider.repo, baseUrl: originProvider.baseUrl },
      provider: providerWithProjectOverrides(originProvider),
    };
  }

  /** Provider config named by the workspace-scoped ?repo=&platform=&baseUrl= query, or null. */
  function requestRepoConfig(req) {
    return requestRepoInfo(req)?.provider ?? null;
  }

  /** Resolve this request's repository bucket (the route wrapper already scopes it). */
  async function ensureRepoFor(req) {
    const info = requestRepoInfo(req);
    return info === null ? currentBucket() : ensureBucket(info.provider, info.origin);
  }

  /** Run `task` inside the repository bucket named by the request, when it names one. */
  async function withRequestBucket(req, task) {
    const info = requestRepoInfo(req);
    if (info === null) return bucketScope.run(currentBucket(), task);
    const known = repoBuckets.has(bucketKeyOf(info.provider));
    const bucket = await ensureBucket(info.provider, info.origin);
    if (!known) void refreshPullsIn(bucket);
    return bucketScope.run(bucket, task);
  }

  /** Per-bucket poll timers: each project polls at its own effective pollSeconds. */
  const pollTimers = new Map();
  let pollActive = false;

  function clearPollTimer(bucket) {
    const timer = pollTimers.get(bucket);
    if (timer !== undefined) {
      clearTimeout(timer);
      pollTimers.delete(bucket);
    }
  }

  function scheduleBucketPoll(bucket) {
    if (bucket.retired === true) return;
    clearPollTimer(bucket);
    const maxSeconds = Math.floor(2147483647 / 1000);
    const seconds = Math.min(maxSeconds, Math.max(15, Number(bucket.settings?.pollSeconds) || DEFAULTS.pollSeconds));
    const timer = setTimeout(() => {
      if (pollTimers.get(bucket) !== timer) return;
      pollTimers.delete(bucket);
      void refreshPullsIn(bucket);
      if (pollActive && bucket.retired !== true) scheduleBucketPoll(bucket);
    }, seconds * 1000);
    pollTimers.set(bucket, timer);
  }

  // ---------- provider client ----------

  async function ensureClient(bucket = currentBucket()) {
    if (bucket.client !== null) return bucket.client;
    const token = await resolveToken(baseSettings, bucket.provider);
    if (token === null || token === undefined) {
      bucket.tokenMissing = true;
      throw new HarnessError(
        missingTokenMessage(bucket.provider.platform),
        'MISSING_CREDENTIAL',
      );
    }
    bucket.tokenMissing = false;
    bucket.client = createClient(bucket.settings ?? baseSettings, bucket.provider, token);
    return bucket.client;
  }

  /** Refetch the diff for a review whose in-memory copy is gone (e.g. after restart). */
  async function ensureDiffFiles(record) {
    if (record.diffFiles !== undefined) return record.diffFiles;
    const client = await ensureClient(bucketOfRecord(record));
    const diff = await client.pullDiff(record.number);
    record.diffFiles = parseDiff(diff);
    if (!Array.isArray(record.files) || record.files.length === 0) {
      record.files = await client.pullFiles(record.number);
    }
    return record.diffFiles;
  }

  /** Full text of one changed file at the PR head, cached per review record. */
  async function ensureFileContent(record, filePath) {
    const cache = record.fileContents ?? new Map();
    record.fileContents = cache;
    const cached = cache.get(filePath);
    if (cached !== undefined) return cached;
    const client = await ensureClient(bucketOfRecord(record));
    const ref = record.pull?.headSha ?? record.headSha ?? '';
    const result = await client.pullFileContent(filePath, ref);
    cache.set(filePath, result);
    return result;
  }

  /**
   * 代码证据门禁：block finding 与 fixed / still-open 判定都要点名「文件:行」，并贴出
   * 当前 head 里真实存在的代码片段。这正是阻断误报跨轮复制的闸门——上一轮的结论不能
   * 靠复述维持，必须交出重读后看到的位置与原文。
   *
   * 片段核对只在拿得到文件内容时执行：审查 Agent 轮次里按需取；其他人写入时只用
   * 已有缓存，不额外打接口。取不到内容就退化为「引用 + 行号」核对，不阻断写入。
   */
  async function codeEvidenceProblem(record, agent, target, evidence, { requireLine }) {
    if (target === undefined || target.file === '') return null;
    const parts = evidencePartsOf(evidence);
    const cites = parts.citations.filter((citation) => samePath(citation.file, target.file));
    const line = target.line > 0 ? target.line : 0;
    const covered = line === 0 || cites.some((citation) => citationCovers(citation, line));
    if (cites.length === 0 || (requireLine && !covered)) {
      const where = `${target.file}${line > 0 ? `:${line}` : ''}`;
      return `必须在 problem / evidence 里写「${where}${requireLine && line > 0 ? '」（或覆盖该行的行范围）' : '」'}`;
    }
    // 片段只能算在「覆盖引用行」的那些行范围里：拿文件别处的真实代码冒充不算读到了。
    const quoted = requireLine && line > 0
      ? cites.filter((citation) => citationCovers(citation, line))
      : cites;
    let content = '';
    const cached = record.fileContents?.get?.(target.file);
    if (typeof cached?.content === 'string') {
      content = cached.content;
    } else if (isReviewRunnerAgent(record, agent)) {
      try {
        const fetched = await ensureFileContent(record, target.file);
        content = typeof fetched?.content === 'string' ? fetched.content : '';
      } catch {
        content = '';
      }
    }
    if (content === '' || parts.snippets.some((snippet) => quoted.some((citation) => (
      snippetInLines(content, snippet, citation.start, citation.end)
    )))) return null;
    const sample = content.split('\n')[Math.max(0, line - 1)]?.trim().slice(0, 60) ?? '';
    return `必须用反引号贴出该文件里真实存在的代码片段（例如 \`${sample || '你读到的那一行'}\`）；贴不出来说明没有真的重读当前 head`;
  }

  /** 写 block finding 前的门禁：problem 里必须点名位置并贴出真实代码片段。 */
  async function assertFindingEvidence(record, agent, finding) {
    if (finding.severity !== 'block' || finding.file === '') return;
    // 只约束审查 Agent：人工写 block 由审核人自己负责（面板/对话里改结论不受证据格式限制）。
    if (!isReviewRunnerAgent(record, agent)) return;
    const problem = await codeEvidenceProblem(record, agent, finding, finding.problem, { requireLine: true });
    if (problem !== null) throw toolError(TOOL_ERROR.invalidArgs, `block finding 证据不足：${problem}`);
  }

  /**
   * 结论前复核（发布前也会再跑一次）：
   * - block finding 的「路径:行 + 反引号代码片段」按当前 head 内容重锚：片段飘移就修正行号
   *   与引用，引用的代码在当前 head 找不到则拒绝（陈旧证据不能进结论）。散文里的反引号
   *   标识符与非 block finding 不参与重锚。
   * - 撞上已否决 dismissed 墓碑的 finding 拒绝。
   * - 审查 Agent 写的 block 必须满足证据格式（点名文件、行号被引用覆盖、有反引号片段）。
   * 文件内容取不到时跳过重锚（与写回证据门一致，不靠网络失败阻断）。
   */
  async function verifyFindingsForConclusion(record, findings, { strictEvidence = false } = {}) {
    const updated = [];
    const moved = [];
    const problems = [];
    for (const finding of Array.isArray(findings) ? findings : []) {
      let next = finding;
      if (finding !== null && typeof finding === 'object' && finding.severity === 'block'
        && finding.file !== '' && Number.isInteger(finding.line) && finding.line > 0) {
        const parts = evidencePartsOf(finding.problem);
        const hasFileEvidence = parts.snippets.length > 0
          && parts.citations.some((citation) => samePath(citation.file, finding.file));
        if (hasFileEvidence) {
          let content = '';
          try {
            const cached = record.fileContents?.get?.(finding.file);
            content = typeof cached?.content === 'string'
              ? cached.content
              : ((await ensureFileContent(record, finding.file))?.content ?? '');
          } catch {
            content = '';
          }
          const anchor = reanchorFinding(finding, content);
          if (anchor.status === 'moved') {
            next = {
              ...finding,
              line: anchor.line,
              ...(typeof anchor.problem === 'string' ? { problem: anchor.problem } : {}),
            };
            moved.push({ id: finding.id, from: finding.line, to: anchor.line });
          } else if (anchor.status === 'missing') {
            problems.push({
              id: finding.id,
              severity: finding.severity,
              reason: '引用的代码片段在当前 head 找不到：请用 review_get_file 重读后更新证据，或删除该 finding',
            });
          }
        }
      }
      const collision = dismissedCollision(next, record.dismissed);
      if (collision !== undefined) {
        problems.push({
          id: next.id,
          severity: next.severity,
          reason: `与已否决的 finding（${collision.id ?? 'dismissed'}）重复`,
        });
      }
      if (strictEvidence && next?.severity === 'block') {
        const evidenceProblem = blockEvidenceProblem(next);
        if (evidenceProblem !== null) {
          problems.push({ id: next.id, severity: next.severity, reason: `证据不足：${evidenceProblem}` });
        }
      }
      updated.push(next);
    }
    return { findings: updated, moved, problems };
  }

  function conclusionVerificationError(problems) {
    return [
      '结论前复核未通过：',
      ...problems.map((item) => `- ${item.id} [${item.severity}] ${item.reason}`),
      '请修正证据 / 行号 / severity 或删除这些 finding 后重试；未通过复核的 block 不能进入结论。',
    ].join('\n');
  }

  /** Pull states (lower-cased) that mean the pull request is no longer open. */
  const CLOSED_PULL_STATES = new Set(['closed', 'merged', 'declined', 'rejected', 'cancelled', 'canceled']);

  function pullIsClosed(pull) {
    if (pull === null || pull === undefined || typeof pull !== 'object') return false;
    if (pull.merged === true) return true;
    const state = typeof pull.state === 'string' ? pull.state.trim().toLowerCase() : '';
    return CLOSED_PULL_STATES.has(state);
  }

  /** Drop every host-side reference this session has to a deleted review. */
  function releaseRecordBindings(record) {
    const repoKey = record.repoKey ?? state.repoKey;
    for (const [sessionId, binding] of agentReviewBinding) {
      if (binding?.repoKey === repoKey && binding?.number === record.number) agentReviewBinding.delete(sessionId);
    }
    for (const [sessionId, binding] of activeReviewBySession) {
      if (binding?.repoKey === repoKey && binding?.number === record.number) activeReviewBySession.delete(sessionId);
    }
  }

  /** Delete one review record entirely; a running round is fenced and cancelled. */
  function deleteReviewRecord(record) {
    record.reviewGeneration = (record.reviewGeneration ?? 0) + 1;
    const runKey = runKeyFor(record);
    const runner = agentRuns.get(runKey);
    if (agentRuns.get(runKey) === runner) agentRuns.delete(runKey);
    state.reviews.delete(record.number);
    releaseRecordBindings(record);
    scheduleSave();
    if (runner !== undefined) {
      void runner.cancel().catch((error) => {
        console.warn(`[pr-review] 取消已关闭 PR #${record.number} 的审查失败`, error);
      });
    }
  }

  /** Whether a detail failure means the PR itself is permanently gone (404/410/NOT_FOUND). */
  function pullMissingFromError(error) {
    if (error?.code === 'NOT_FOUND') return true;
    const message = error instanceof Error ? error.message : String(error ?? '');
    return /HTTP (?:404|410)\b/.test(message);
  }

  /**
   * Remove review records whose PR is no longer open. A PR missing from the open list is
   * confirmed with its detail endpoint first: open PRs beyond the list cap survive (and are
   * not re-queried until OPEN_DETAIL_RECHECK_MS passes), permanent 404/410 deletes the
   * record, and a transient detail failure keeps it for the next poll. `isCurrent` fences
   * stale polls after a bucket identity reset or retirement.
   */
  async function dropClosedReviews(client, openNumbers, isCurrent) {
    const now = Date.now();
    const candidates = [...state.reviews.values()].filter((record) => !openNumbers.has(record.number)
      && now - (Number.isFinite(record.openDetailAt) ? record.openDetailAt : 0) >= OPEN_DETAIL_RECHECK_MS);
    for (const record of candidates) {
      if (!isCurrent()) return;
      let detail;
      try {
        detail = await client.pullDetail(record.number);
      } catch (error) {
        if (!isCurrent()) return;
        if (!pullMissingFromError(error)) continue;
        deleteReviewRecord(record);
        console.log(`[pr-review] PR #${record.number} 已不存在，删除审查记录`);
        continue;
      }
      if (!isCurrent()) return;
      if (pullIsClosed(detail)) {
        deleteReviewRecord(record);
        console.log(`[pr-review] PR #${record.number} 已关闭或合并，删除审查记录`);
        continue;
      }
      record.openDetailAt = Date.now();
    }
  }

  function pruneReviews() {
    if (state.reviews.size <= MAX_REVIEWS) return;
    const candidates = [...state.reviews.entries()]
      .filter(([number, record]) => record.status !== 'reviewing'
        && record.run?.status !== 'running'
        && !agentRuns.has(`${record.repoKey ?? state.repoKey}#${number}`)
        && allPublished(record).length === 0)
      .sort((left, right) => (left[1].finishedAt ?? 0) - (right[1].finishedAt ?? 0));
    let pruned = 0;
    for (const [number, record] of candidates) {
      if (state.reviews.size <= MAX_REVIEWS) break;
      state.reviews.delete(number);
      pruned += 1;
    }
    if (pruned > 0) {
      console.log(`[pr-review] 已淘汰 ${pruned} 条未发布的旧审查缓存（上限 ${MAX_REVIEWS}）`);
      scheduleSave();
    }
  }

  /** Poll one repository bucket from its own async scope. */
  function refreshPullsIn(bucket) {
    if (bucket.retired === true) return Promise.resolve();
    return bucketScope.run(bucket, () => refreshPulls());
  }

  async function refreshPulls() {
    if (state.pollRunning) return;
    // No configured repository yet: workspace sessions activate one from their git origin.
    if (state.provider.repo === '' || state.provider.baseUrl === '') return;
    state.pollRunning = true;
    const bucket = currentBucket();
    const generation = bucket.refreshGeneration ?? 0;
    try {
      const client = await ensureClient();
      // The provider asks for one extra entry: a full page means older PRs were cut off,
      // and the panel says so instead of silently hiding them.
      const fetched = await client.listOpenPulls();
      if (bucket.retired === true || (bucket.refreshGeneration ?? 0) !== generation) return;
      const prs = fetched.slice(0, MAX_LISTED_PRS);
      const prsTruncated = fetched.length > MAX_LISTED_PRS;
      const isCurrent = () => bucket.retired !== true && (bucket.refreshGeneration ?? 0) === generation;
      await dropClosedReviews(client, new Set(prs.map((pr) => pr.number)), isCurrent);
      if (!isCurrent()) return;
      state.prs = prs;
      state.prsTruncated = prsTruncated;
      state.lastPollAt = Date.now();
      state.lastPollError = null;
      if (currentSettings().autoReview !== false) {
        for (const pr of prs) {
          if (pr.headSha === '') continue;
          const record = state.reviews.get(pr.number);
          if (record === undefined) {
            startReview(pr.number, false);
            continue;
          }
          if (record.status === 'reviewing') continue;
          // A failure is not a completed round: retry it in place (throttled) before
          // looking at the head sha, so no round entry is appended by a retry.
          if (record.status === 'error') {
            if (Date.now() - (record.finishedAt ?? 0) > 300_000) startReview(pr.number, false);
            continue;
          }
          if (record.headSha !== pr.headSha) {
            startReview(pr.number, true);
            continue;
          }
        }
      }
      pruneReviews();
    } catch (error) {
      state.lastPollError = error instanceof Error ? error.message : String(error);
    } finally {
      state.pollRunning = false;
    }
  }

  // ---------- review pipeline ----------

  /** A brand-new record shell for round 1; the agent run fills it in. */
  function newReviewRecord(number, now) {
    const record = {
      number,
      repoKey: currentBucket().repoKey,
      round: 1,
      status: 'reviewing',
      startedAt: now,
      finishedAt: 0,
      headSha: '',
      error: null,
      autoPublishError: null,
      pull: null,
      files: [],
      filesTruncated: false,
      analyses: new Map(),
      findings: [],
      report: { summary: '', order: [] },
      conclusion: { summary: '', nextSteps: [], entries: null },
      dismissed: [],
      rounds: [],
      findingsUpdatedAt: 0,
      analysesUpdatedAt: 0,
      reportUpdatedAt: 0,
      conclusionUpdatedAt: 0,
      pullChat: [],
      comment: null,
      publishing: false,
      diffFiles: undefined,
      fileContents: undefined,
      run: null,
      audit: [],
      revision: 0,
    };
    record.rounds = [makeRoundEntry(1, '', now)];
    return record;
  }

  /** Start a new round: freeze the previous live findings as the baseline, clear the working fields. */
  function rollNewRound(record, now) {
    const previous = currentRoundEntry(record);
    const baseline = {
      round: previous.round,
      headSha: previous.headSha || record.headSha || '',
      findings: cloneJson(record.findings),
      dismissed: cloneJson(record.dismissed),
    };
    record.rounds.push(makeRoundEntry(previous.round + 1, '', now));
    const next = currentRoundEntry(record);
    next.baseline = baseline;
    record.round = next.round;
    // Keep the previous analyses until the worktree knows which files changed since the
    // baseline head; prepareCarriedAnalyses then carries unchanged files into the new round.
    record.carriedAnalyses = record.analyses;
    record.analyses = new Map();
    record.findings = [];
    record.report = { summary: '', order: [] };
    record.conclusion = { summary: '', nextSteps: [], entries: null };
    record.findingsUpdatedAt = 0;
    record.analysesUpdatedAt = 0;
    record.reportUpdatedAt = 0;
    record.conclusionUpdatedAt = 0;
    record.filesTruncated = false;
    record.pullChat = [];
    record.comment = null;
    record.autoPublishError = null;
    record.run = null;
    // `dismissed` is PR-level memory and survives the round.
  }

  /**
   * Decide whether this round gets a change diagram and record it on the round entry. It only
   * reads the changed-file list, so it runs before any agent starts. A retry of the same head
   * keeps the earlier decision and whatever the diagram already holds.
   */
  function evaluateDiagramGate(record, settings = currentSettings()) {
    const round = currentRoundEntry(record);
    const headSha = record.headSha ?? record.pull?.headSha ?? '';
    if (round.diagram !== null && round.diagram !== undefined && round.diagram.headSha === headSha) return round.diagram;
    if (settings.autoDiagram === false) return null;
    round.diagram = {
      gate: { ...assessMateriality(record.files), forced: false },
      status: 'pending',
      error: null,
      headSha,
      title: '',
      summary: '',
      reason: '',
      views: [],
      updatedAt: Date.now(),
      source: 'model',
    };
    return round.diagram;
  }

  /** Create the record shell and kick off the report; safe to call repeatedly. */
  function startReview(number, force) {
    const bucket = currentBucket();
    const runKey = `${bucket.repoKey}#${number}`;
    const existing = state.reviews.get(number);
    // A live runner owns the record even if a previous failure already wrote a terminal
    // status; never roll a new round underneath it.
    if (existing !== undefined && (existing.status === 'reviewing'
      || existing.run?.status === 'running'
      || agentRuns.has(runKey))) return false;
    const now = Date.now();
    let record;
    if (existing === undefined) {
      record = newReviewRecord(number, now);
    } else {
      record = existing;
      if (typeof record.repoKey !== 'string' || record.repoKey === '') record.repoKey = bucket.repoKey;
      if (force) rollNewRound(record, now);
      record.status = 'reviewing';
      record.startedAt = now;
      record.finishedAt = 0;
      record.error = null;
      record.autoPublishError = null;
      // Both caches are keyed by path only; a new head (or a retry after new commits)
      // must fetch again or the analysis would read the previous head's code.
      record.diffFiles = undefined;
      record.fileContents = undefined;
    }
    state.reviews.set(number, record);
    // Process-local generation: every startReview is a new owner. Async paths (old run
    // finishing, queued slot, catch handlers) must not write a record owned by a later one.
    const generation = (record.reviewGeneration ?? 0) + 1;
    record.reviewGeneration = generation;
    const task = runAgentReview(record, generation);
    void task.catch((error) => {
      if (record.reviewGeneration !== generation) return;
      failAgentRun(record, error instanceof Error ? error.message : String(error), generation);
    });
    return true;
  }

  /** Process-local key for one record's running agent / test process. */
  function runKeyFor(record) {
    return `${record.repoKey ?? currentBucket().repoKey}#${record.number}`;
  }

  /**
   * Long-running git call with the same PATH fallback as `runGit`. Resolves with
   * `{ ok, stdout, stderr, error }` so callers can report why git refused.
   */
  function runGitResult(cwd, args, { timeout = 60000, env } = {}) {
    return new Promise((resolve) => {
      const attempt = (at) => {
        if (at >= GIT_CANDIDATES.length) {
          resolve({ ok: false, stdout: '', stderr: '', error: new Error('git binary not found') });
          return;
        }
        execFile(GIT_CANDIDATES[at], ['-C', cwd, ...args], {
          timeout,
          maxBuffer: 4 * 1024 * 1024,
          env: env ?? process.env,
        }, (error, stdout, stderr) => {
          if (error !== null && error !== undefined && error.code === 'ENOENT') {
            attempt(at + 1);
            return;
          }
          resolve({
            ok: error === null || error === undefined,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            error: error ?? null,
          });
        });
      };
      attempt(0);
    });
  }

  /** Long-running git call with the same PATH fallback as `runGit`; null on failure. */
  async function runGitLong(cwd, args) {
    const result = await runGitResult(cwd, args);
    return result.ok ? result.stdout : null;
  }

  /** One-line reason from a failed git result, preferring stderr over the spawn error. */
  function gitFailureDetail(result) {
    const lines = String(result?.stderr ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '');
    if (lines.length > 0) return lines[lines.length - 1].slice(0, 240);
    const message = result?.error instanceof Error ? result.error.message : String(result?.error ?? '');
    return message.slice(0, 240) || '未知错误';
  }

  /** Whether the workspace repository has the commit object locally. */
  async function hasLocalCommit(workspace, sha) {
    const result = await runGitResult(workspace, ['cat-file', '-e', `${sha}^{commit}`]);
    return result.ok;
  }

  /**
   * Fetch a PR head the local clone does not have yet. Tries the platform's pull ref, the
   * branch name from the PR, the merge-request ref (GitLab family) and the raw SHA; stops at
   * the first candidate that lands the commit, or early on an unreachable remote.
   */
  async function fetchReviewHead(workspace, record, headSha) {
    if (await hasLocalCommit(workspace, headSha)) return { ok: true, detail: '' };
    const platform = bucketOfRecord(record).provider.platform;
    const number = record.number;
    const headRef = typeof record.pull?.headRef === 'string' ? record.pull.headRef.trim() : '';
    const candidates = [];
    if (['github', 'forgejo', 'gitee', 'gitcode', 'atomgit'].includes(platform)) candidates.push(`refs/pull/${number}/head`);
    if (headRef !== '') candidates.push(headRef);
    if (['gitlab', 'codeup'].includes(platform)) candidates.push(`refs/merge-requests/${number}/head`);
    if (!candidates.includes(`refs/pull/${number}/head`)) candidates.push(`refs/pull/${number}/head`);
    if (!candidates.includes(`refs/merge-requests/${number}/head`)) candidates.push(`refs/merge-requests/${number}/head`);
    candidates.push(headSha);
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    let detail = '';
    for (const ref of candidates) {
      const fetched = await runGitResult(workspace, ['fetch', '--no-tags', 'origin', ref], { timeout: 20000, env });
      if (fetched.ok && await hasLocalCommit(workspace, headSha)) return { ok: true, detail: '' };
      detail = fetched.ok ? `fetched ${ref} but ${headSha.slice(0, 8)} is still missing` : gitFailureDetail(fetched);
      const lower = detail.toLowerCase();
      if (!fetched.ok && (lower.includes('could not resolve host') || lower.includes('unable to access')
        || lower.includes('authentication failed') || lower.includes('permission denied')
        || lower.includes('could not read from remote repository'))) {
        break;
      }
    }
    return { ok: false, detail };
  }

  /** Temporary PR head worktrees this process currently owns. */
  const activeWorktreeDirs = new Set();

  /** Whether a process with this pid is still alive. */
  function processAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  }

  /** Workspace path derived from a worktree's `.git` file; '' when it cannot be derived. */
  async function workspaceOfWorktree(dir) {
    try {
      const text = await readFile(path.join(dir, '.git'), 'utf8');
      const match = /^gitdir:\s*(.+)\s*$/m.exec(text);
      if (match === null) return '';
      let gitDir = path.resolve(dir, match[1].trim());
      const parent = path.dirname(gitDir);
      if (path.basename(parent) === 'worktrees') gitDir = path.dirname(parent);
      return path.basename(gitDir) === '.git' ? path.dirname(gitDir) : '';
    } catch {
      return '';
    }
  }

  /** Remove one orphaned PR head worktree, its dependency links and its git registration. */
  async function removeOrphanWorktree(dir, workspace, linked) {
    // 先摘软链再删目录：只删链接本身，绝不跟随到主工作区的依赖树。
    for (const rel of Array.isArray(linked) ? linked : []) {
      if (typeof rel !== 'string' || rel === '') continue;
      const linkPath = path.join(dir, rel);
      try {
        const stat = await lstat(linkPath);
        if (!stat.isSymbolicLink()) continue;
        await unlink(linkPath).catch(() => rmdir(linkPath).catch(() => {}));
      } catch {
        // 链接已不在（或目录已被清理）。
      }
    }
    if (workspace !== '') {
      try {
        await runGitLong(workspace, ['worktree', 'remove', '--force', dir]);
      } catch {
        // Fall through to rm + prune.
      }
    }
    await rm(dir, { recursive: true, force: true }).catch((error) => {
      console.warn('[pr-review] 清理遗留的 PR head 临时工作区失败', error);
    });
    if (workspace !== '') await runGitLong(workspace, ['worktree', 'prune']);
    await rm(`${dir}${REVIEW_WORKTREE_LOCK_SUFFIX}`, { force: true }).catch(() => {});
  }

  /**
   * Startup sweep for PR head worktrees left behind by a crashed or killed host process.
   * Only worktrees with a valid sidecar lock are swept: same-pid locks not owned by this
   * instance are stale, dead pids are stale, and a live pid whose lock heartbeat is older
   * than WORKTREE_LOCK_STALE_MS is stale (guards pid reuse and container PID 1). Markerless
   * directories from older builds are left alone: there is no reliable way to tell a live
   * long-running review from an orphan.
   */
  async function sweepOrphanReviewWorktrees() {
    let entries;
    try {
      entries = await readdir(tmpdir(), { withFileTypes: true });
    } catch {
      return;
    }
    const dirNames = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
    for (const entry of entries) {
      if (!entry.name.startsWith(REVIEW_WORKTREE_PREFIX)) continue;
      const full = path.join(tmpdir(), entry.name);
      if (!entry.isDirectory()) {
        // A sidecar whose directory is already gone.
        if (entry.name.endsWith(REVIEW_WORKTREE_LOCK_SUFFIX)
          && !dirNames.has(entry.name.slice(0, -REVIEW_WORKTREE_LOCK_SUFFIX.length))) {
          await rm(full, { force: true }).catch(() => {});
        }
        continue;
      }
      if (activeWorktreeDirs.has(full)) continue;
      const lockPath = `${full}${REVIEW_WORKTREE_LOCK_SUFFIX}`;
      let lock = null;
      let lockStat = null;
      try {
        lock = JSON.parse(await readFile(lockPath, 'utf8'));
        lockStat = await lstat(lockPath);
      } catch {
        continue;
      }
      // A lock without a dependency list cannot be removed safely (Windows junctions).
      if (lock === null || typeof lock !== 'object' || !Array.isArray(lock.linked)) continue;
      const ownerAlive = lock.pid === process.pid
        ? false
        : processAlive(lock.pid) && lockStat !== null && Date.now() - lockStat.mtimeMs < WORKTREE_LOCK_STALE_MS;
      if (ownerAlive) continue;
      let workspace = typeof lock.workspace === 'string' ? lock.workspace : '';
      if (workspace === '') workspace = await workspaceOfWorktree(full);
      await removeOrphanWorktree(full, workspace, lock.linked);
      console.log(`[pr-review] 已清理遗留的 PR head 临时工作区 ${entry.name}`);
    }
  }

  /**
   * A detached worktree at the PR head, so the review agent's native read/grep see the same
   * tree as review_get_file/review_get_diff. Without it the agent reads the local checkout,
   * which may be on another branch and produces cross-version findings.
   */
  async function prepareReviewWorktree(record) {
    const bucket = bucketOfRecord(record);
    const workspace = bucket.workspaceCwd;
    const headSha = record.headSha ?? record.pull?.headSha ?? '';
    const unavailable = (message) => ({ cwd: null, note: '', isolated: false, message, cleanup: async () => {} });
    if (workspace === '') {
      return unavailable(`没有可用的本地工作区（${bucket.provider.repo}）；请从已打开的工作区会话启动审查。`);
    }
    if (headSha === '') {
      return unavailable('没有拿到 PR head SHA，无法创建隔离工作区。');
    }
    let dir;
    try {
      dir = await mkdtemp(path.join(tmpdir(), REVIEW_WORKTREE_PREFIX));
    } catch (error) {
      console.warn('[pr-review] 创建 PR head 工作区失败', error);
      return unavailable('无法创建临时工作区目录（tmpdir）。');
    }
    const args = ['worktree', 'add', '--detach', dir, headSha];
    let added = await runGitResult(workspace, args);
    if (!added.ok) {
      const fetched = await fetchReviewHead(workspace, record, headSha);
      if (fetched.ok) added = await runGitResult(workspace, args);
      else if (fetched.detail !== '') added = { ...added, stderr: added.stderr || fetched.detail };
    }
    if (!added.ok) {
      await rm(dir, { recursive: true, force: true });
      const detail = gitFailureDetail(added);
      console.warn(`[pr-review] 无法为 PR #${record.number} head ${headSha.slice(0, 8)} 在 ${workspace} 创建 worktree：${detail}`);
      return unavailable(`无法在 ${workspace} 为 PR #${record.number} 创建 head 工作区（${headSha.slice(0, 8)}）：git worktree add 失败（${detail}）；请确认本地仓库已拉取该 head 且 git 可用。`);
    }
    // `git worktree add` 只检出源码：没有 node_modules 时 review_run_tests 每次都在启动
    // 阶段失败（Gwork 的 test-preflight 直接报 better-sqlite3 缺失），审查 Agent 失去
    // 唯一的复现手段。这里复用主工作区已装好的依赖；软链失败不阻塞审查。
    const linked = await linkDependencyTrees(workspace, dir);
    if (linked.length === 0) {
      console.warn(`[pr-review] 主工作区没有可复用的依赖目录；PR #${record.number} 的 review_run_tests 会报环境不可用`);
    }
    activeWorktreeDirs.add(dir);
    let lockHeartbeat = null;
    try {
      await writeFile(
        `${dir}${REVIEW_WORKTREE_LOCK_SUFFIX}`,
        JSON.stringify({ pid: process.pid, workspace, linked }),
        'utf8',
      );
      lockHeartbeat = setInterval(() => {
        const now = new Date();
        void utimes(`${dir}${REVIEW_WORKTREE_LOCK_SUFFIX}`, now, now).catch(() => {});
      }, WORKTREE_LOCK_HEARTBEAT_MS);
      lockHeartbeat.unref?.();
    } catch (error) {
      // 锁文件只服务于崩溃后的孤儿清理，写失败不阻塞审查。
      console.warn(`[pr-review] 写入 PR #${record.number} 的 head 工作区锁文件失败`, error);
    }
    return {
      cwd: dir,
      note: linked.length > 0
        ? '本地工作区已检出 PR head，可直接 read/grep；测试依赖（node_modules）已从主工作区软链。'
        : '本地工作区已检出 PR head，可直接 read/grep。',
      isolated: true,
      linked,
      cleanup: async () => {
        // 先摘软链再删目录：只删链接本身，绝不跟随到主工作区的依赖树
        // （Windows 上 junction 需要 rmdir，POSIX 上 unlink 即可）。
        for (const rel of linked) {
          const linkPath = path.join(dir, rel);
          try {
            const stat = await lstat(linkPath);
            if (!stat.isSymbolicLink()) continue;
            await unlink(linkPath).catch(() => rmdir(linkPath).catch(() => {}));
          } catch {
            // 链接已不在（或目录已被清理）：无需处理。
          }
        }
        try {
          await runGitLong(workspace, ['worktree', 'remove', '--force', dir]);
        } catch (error) {
          console.warn(`[pr-review] 移除 PR #${record.number} 的 head worktree 失败`, error);
        }
        await rm(dir, { recursive: true, force: true }).catch((error) => {
          console.warn(`[pr-review] 清理 PR #${record.number} 的 head worktree 目录失败`, error);
        });
        activeWorktreeDirs.delete(dir);
        if (lockHeartbeat !== null) clearInterval(lockHeartbeat);
        await rm(`${dir}${REVIEW_WORKTREE_LOCK_SUFFIX}`, { force: true }).catch(() => {});
      },
    };
  }

  /** Fetch the PR head, changed files and parsed diff; shared by both review engines. */
  async function prepareReviewContext(record) {
    const client = await ensureClient(bucketOfRecord(record));
    const pull = await client.pullDetail(record.number);
    const previousHead = typeof record.headSha === 'string' ? record.headSha : '';
    record.pull = pull;
    record.headSha = pull.headSha;
    if (previousHead !== '' && previousHead !== pull.headSha) {
      // Same-round retry after new commits: analyses written for the old head cannot cover
      // this one, and must not be carried into a later round as if they matched the baseline.
      record.analyses = new Map();
    }
    currentRoundEntry(record).headSha = pull.headSha;
    const files = await client.pullFiles(record.number);
    record.files = files;
    // A full last page means the API has more files than the page cap; the panel says so.
    record.filesTruncated = files.length >= MAX_PULL_FILES;
    if (record.filesTruncated) console.warn(`[pr-review] PR #${record.number} 的变更文件超过 ${MAX_PULL_FILES} 个，列表已截断`);
    const diffText = await client.pullDiff(record.number);
    record.diffFiles = parseDiff(diffText);
    // The host file endpoint may cap its page; keep every path the diff knows.
    if (record.diffFiles.size > 0) {
      const fileMap = new Map(files.map((file) => [file.path, file]));
      for (const [filePath, parsed] of record.diffFiles) {
        if (!fileMap.has(filePath)) {
          fileMap.set(filePath, {
            path: filePath,
            previousPath: '',
            status: 'changed',
            additions: parsed.additions,
            deletions: parsed.deletions,
            changes: parsed.additions + parsed.deletions,
          });
        }
      }
      record.files = [...fileMap.values()];
    }
    return { pull, files };
  }

  /** Changed paths between two commits inside the PR head worktree; null when git cannot tell. */
  async function changedPathsBetween(cwd, previousHead, currentHead) {
    if (previousHead === '' || currentHead === '') return null;
    const diff = await runGitLong(cwd, ['diff', '--name-only', '--no-renames', '-z', previousHead, currentHead]);
    if (diff === null) return null;
    return new Set(diff.split('\0').filter((line) => line !== ''));
  }

  /**
   * Carry unchanged files' analyses and findings from the previous round into this round.
   * Returns the reused paths; files changed between the baseline head and this head stay
   * uncovered so the agent re-analyzes them.
   */
  async function prepareCarriedAnalyses(record, cwd) {
    const carried = record.carriedAnalyses;
    delete record.carriedAnalyses;
    if (!(carried instanceof Map) || carried.size === 0) return [];
    const baseline = currentRoundEntry(record).baseline;
    const previousHead = typeof baseline?.headSha === 'string' ? baseline.headSha : '';
    const currentHead = record.headSha ?? record.pull?.headSha ?? '';
    const changed = await changedPathsBetween(cwd, previousHead, currentHead);
    if (changed === null) return [];
    const currentFiles = new Set((record.files ?? []).map((file) => file.path));
    const reused = [];
    for (const [filePath, entry] of carried) {
      if (entry?.status !== 'done' || !currentFiles.has(filePath) || changed.has(filePath)) continue;
      // A stamped entry must come from the baseline head; unstamped legacy entries are
      // accepted because same-round head changes now clear the analyses table.
      if (typeof entry.headSha === 'string' && entry.headSha !== '' && entry.headSha !== previousHead) continue;
      record.analyses.set(filePath, {
        ...entry,
        headSha: currentHead,
        chat: Array.isArray(entry.chat) ? entry.chat : [],
      });
      reused.push(filePath);
    }
    if (reused.length > 0) {
      const reusedSet = new Set(reused);
      const existing = new Set(record.findings.map((item) => item.id));
      for (const finding of baseline?.findings ?? []) {
        if (!reusedSet.has(finding.file) || existing.has(finding.id)) continue;
        record.findings.push({ ...finding });
        existing.add(finding.id);
      }
      record.analysesUpdatedAt = Date.now();
      if ((baseline?.findings ?? []).some((item) => reusedSet.has(item.file))) {
        record.findingsUpdatedAt = Date.now();
      }
    }
    return reused;
  }

  /** Record an early agent failure as a terminal run so the panel can show a complete state. */
  function failAgentRun(record, message, generation, headIsolated = false) {
    if (record.reviewGeneration !== generation) return;
    const now = Date.now();
    record.run = {
      round: record.round ?? 0,
      headSha: record.headSha ?? record.pull?.headSha ?? '',
      agentSessionId: null,
      startedAt: now,
      finishedAt: now,
      status: 'error',
      missingFiles: [],
      missingSections: [],
      reusedFiles: [],
      headIsolated: headIsolated === true,
      error: message,
    };
    record.status = 'error';
    record.error = message;
    record.finishedAt = now;
    currentRoundEntry(record).finishedAt = now;
    scheduleSave();
  }

  /** Agent-driven review: fetch context, then let the read-only agent write results. */
  async function runAgentReview(record, generation) {
    if (record.reviewGeneration !== generation) return;
    const runSettings = currentSettings();
    // Fence any previous run before awaiting its cancel: its late completion must not write
    // this record's status after a new run owns it. The prior run is still passed to the
    // runner so a same-round retry can reuse its analyses.
    const priorRun = record.run;
    record.run = null;
    const runKey = runKeyFor(record);
    const previous = agentRuns.get(runKey);
    if (previous !== undefined) {
      try {
        await previous.cancel();
      } catch (error) {
        failAgentRun(record, error instanceof Error ? error.message : String(error), generation);
        return;
      }
      if (agentRuns.get(runKey) === previous) agentRuns.delete(runKey);
    }
    if (record.reviewGeneration !== generation) return;
    try {
      await prepareReviewContext(record);
    } catch (error) {
      failAgentRun(record, error instanceof Error ? error.message : String(error), generation);
      return;
    }
    if (record.reviewGeneration !== generation) return;
    if (!(await presetReady)) {
      failAgentRun(record, '只读审查预设注册失败；请检查宿主日志（agentPresets.register）。', generation);
      return;
    }
    if (record.reviewGeneration !== generation) return;
    evaluateDiagramGate(record, runSettings);
    const selection = resolveSelection(ctx, runSettings);
    const worktree = await prepareReviewWorktree(record);
    if (record.reviewGeneration !== generation) {
      await worktree.cleanup();
      return;
    }
    if (worktree.isolated !== true) {
      failAgentRun(record, worktree.message ?? '无法为 PR head 创建工作区，已停止审查（避免读到旧代码）。', generation);
      return;
    }
    const analyzeSetting = runSettings.autoAnalyze !== false;
    const fileCount = Array.isArray(record.files) ? record.files.length : 0;
    const rawMaxAnalyzeFiles = Number(runSettings.autoAnalyzeMaxFiles);
    const maxAnalyzeFiles = Number.isFinite(rawMaxAnalyzeFiles) && rawMaxAnalyzeFiles >= 0
      ? Math.floor(rawMaxAnalyzeFiles)
      : DEFAULTS.autoAnalyzeMaxFiles;
    // autoAnalyzeMaxFiles is the per-batch size; 0 explicitly skips per-file analysis.
    const skippedForConfig = analyzeSetting && maxAnalyzeFiles === 0;
    const analyze = analyzeSetting && !skippedForConfig;
    const analyzeNote = skippedForConfig
      ? `本轮变更文件共 ${fileCount} 个，但 autoAnalyzeMaxFiles=0 已关闭逐文件分析：只写总体报告与结论，不需要调用 review_update_analysis。`
      : '';
    let carriedFiles = [];
    if (analyze) {
      carriedFiles = await prepareCarriedAnalyses(record, worktree.cwd);
    } else {
      delete record.carriedAnalyses;
    }
    if (record.reviewGeneration !== generation) {
      await worktree.cleanup();
      return;
    }
    if (carriedFiles.length > 0) {
      console.log(`[pr-review] PR #${record.number} 第 ${record.round ?? 1} 轮沿用 ${carriedFiles.length}/${fileCount} 个未变更文件的分析`);
    }
    // Read-only tools can read the incremental diff from this run's head worktree.
    record.reviewCwd = worktree.cwd;
    let runner;
    try {
      await withAgentSlot(async () => {
        try {
          if (record.reviewGeneration !== generation) return;
          runner = createReviewRunner({
            ctx,
            settings: runSettings,
            record,
            selection,
            cwd: worktree.cwd,
            cwdNote: worktree.note,
            headIsolated: true,
            priorRun,
            onAgent: (agent, sessionId) => {
              const bound = typeof sessionId === 'string' && sessionId !== '' ? sessionId : agentSessionId(agent);
              if (bound === '') return;
              agentReviewBinding.set(bound, { repoKey: record.repoKey ?? currentBucket().repoKey, number: record.number });
            },
            analyze,
            analyzeNote,
            analysisSkipped: skippedForConfig ? 'autoAnalyzeMaxFiles' : null,
            analyzeBatchSize: analyze ? maxAnalyzeFiles : null,
            carriedFiles,
            onChange: () => scheduleSave(),
          });
          agentRuns.set(runKey, runner);
          await runner.start();
        } finally {
          if (runner !== undefined && agentRuns.get(runKey) === runner) agentRuns.delete(runKey);
          await stopTestRun(runKey);
          if (record.reviewCwd === worktree.cwd) record.reviewCwd = null;
          await worktree.cleanup();
        }
      });
    } catch (error) {
      failAgentRun(record, error instanceof Error ? error.message : String(error), generation);
      return;
    }
    if (record.reviewGeneration !== generation || runner === undefined) return;
    // A newer run replaced this one while it was finishing; its state owns the record.
    // Compare the run object itself: a restored/rebuilt record can lose a process-local token.
    const run = runner.currentRun();
    if (record.run !== run) return;
    const status = run.status ?? 'error';
    record.status = status === 'done' ? 'done'
      : status === 'incomplete' || status === 'cancelled' ? 'incomplete'
        : 'error';
    record.error = run.error ?? null;
    record.finishedAt = Date.now();
    currentRoundEntry(record).finishedAt = record.finishedAt;
    scheduleSave();
    if (record.status === 'done') {
      try {
        await maybeAutoPublish(record, generation);
      } catch (error) {
        console.warn(`[pr-review] PR #${record.number} 自动发布流程异常`, error);
      }
    }
  }

  /** PR number → active agent review runner (one per PR). */
  const agentRuns = new Map();
  /** Agent session id → PR number, so review_* calls from a runner cannot resolve another PR. */
  const agentReviewBinding = new Map();

  /** Process-local key → the test process currently running for it; one at a time per PR. */
  const activeTestRuns = new Map();

  /** Stop the PR's running test process and wait briefly for it to release the worktree. */
  async function stopTestRun(key) {
    const entry = activeTestRuns.get(key);
    if (entry === undefined) return;
    activeTestRuns.delete(key);
    try {
      entry.abort();
    } catch {
      // Already aborted.
    }
    let timer;
    try {
      await Promise.race([
        entry.done.catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  // Cross-PR agent sessions are capped so a poll cannot start one per listed PR at once.
  const AGENT_CONCURRENCY = 2;
  let agentActive = 0;
  const agentWaiters = [];
  async function withAgentSlot(task) {
    while (agentActive >= AGENT_CONCURRENCY) {
      await new Promise((resolve) => agentWaiters.push(resolve));
    }
    agentActive += 1;
    try {
      return await task();
    } finally {
      agentActive -= 1;
      const next = agentWaiters.shift();
      if (next !== undefined) next();
    }
  }
  ctx.effect(() => () => {
    for (const runner of agentRuns.values()) void runner.cancel();
    agentRuns.clear();
    agentReviewBinding.clear();
    // Wake queued runs so they observe disposal instead of waiting forever.
    for (const resolve of agentWaiters.splice(0)) resolve();
  }, 'pr-review: agent runs');

  /** Continue the conversation about one file, or about the whole PR. */
  async function chat(number, filePath, question) {
    const record = state.reviews.get(number);
    if (record === undefined) throw new Error('该 PR 还没有审查记录，请先审查。');
    const file = filePath === '' ? null : (record.files ?? []).find((item) => item.path === filePath) ?? { path: filePath, status: 'changed', additions: 0, deletions: 0 };
    const entry = filePath === '' ? null : (record.analyses.get(filePath) ?? null);
    const history = entry === null ? record.pullChat : entry.chat;
    const prompt = buildChatPrompt(
      record.pull ?? { number, title: '', repo: currentProvider().repo, platform: currentProvider().platform },
      file,
      record.findings,
      record.report,
      history,
      question,
      conclusionViewOf(record.conclusion, record.findings, record.report?.order ?? []),
      { language: commentLanguage(), analysis: entry },
    );
    const { answer, findingOps, conclusionOps } = parseChatReply(await callModel(ctx, currentSettings(), prompt));
    if (entry === null) {
      record.pullChat.push({ role: 'user', text: question }, { role: 'assistant', text: answer });
    } else {
      entry.chat.push({ role: 'user', text: question }, { role: 'assistant', text: answer });
      entry.updatedAt = Date.now();
    }
    const ops = [...findingOps, ...conclusionOps];
    const applied = ops.length > 0 ? applyChatOps(record, ops) : 0;
    scheduleSave();
    return { answer, applied };
  }

  // ---------- HTTP routes ----------

  const pathOf = (req) => new URL(String(req.url), 'http://localhost');

  function route(pathname, handlers) {
    const methods = Object.keys(handlers).join(', ');
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: pathname,
      auth: 'required',
      handler: async (req, res, peer) => {
        // The WebServer admits the request before dispatch; this plugin's routes are
        // administrative and only answer the owner Peer.
        if (peer?.principal?.kind !== 'owner') {
          res.statusCode = 403;
          res.end();
          return;
        }
        const handler = handlers[req.method];
        try {
          if (handler === undefined) {
            res.statusCode = 405;
            res.setHeader('allow', methods);
            res.end();
            return;
          }
          await withRequestBucket(req, () => handler(req, res));
        } catch (error) {
          console.warn('[pr-review]', error);
          sendError(res, 500, 'internal', error instanceof Error ? error.message : String(error));
        }
      },
    }), `pr-review: ${pathname} (${methods})`);
  }

  route(`${PREFIX}/context`, {
    GET: async (req, res) => {
      const url = pathOf(req);
      const cwd = url.searchParams.get('cwd') ?? '';
      const info = await resolveRepoForPath(cwd);
      if (!info.supported) {
        sendJson(res, 200, {
          ok: true,
          supported: false,
          reason: info.reason,
          detail: typeof info.detail === 'string' ? info.detail : '',
          cwd: typeof info.cwd === 'string' ? info.cwd : cwd,
        });
        return;
      }
      const originProvider = resolveProviderConfig({
        ...baseSettings,
        platform: info.platform,
        repo: info.repo,
        baseUrl: info.baseUrl,
      });
      const nextProvider = providerWithProjectOverrides(originProvider);
      const known = repoBuckets.has(bucketKeyOf(nextProvider));
      const bucket = await ensureBucket(nextProvider, {
        platform: originProvider.platform,
        repo: originProvider.repo,
        baseUrl: originProvider.baseUrl,
      });
      lastActivatedBucket = bucket;
      // The workspace directory is stored on this repository's own bucket, so another open
      // workspace activating its repository cannot replace it. The review agent runs inside
      // a temporary PR head worktree that is deleted when the round ends; its session may
      // report that cwd to /context, and storing it would break the next round's
      // `git -C <workspace> worktree add`.
      const reviewWorktree = await isReviewWorktreeCwd(info.cwd);
      if (!reviewWorktree) {
        bucket.workspaceCwd = typeof info.cwd === 'string' && info.repo === bucket.provider.repo ? info.cwd : '';
      }
      if (!known) void refreshPullsIn(bucket);
      sendJson(res, 200, {
        ok: true,
        supported: true,
        repo: { platform: info.platform, repo: info.repo, baseUrl: info.baseUrl },
      });
    },
  });

  route(`${PREFIX}/prs`, {
    GET: async (req, res) => {
      await ensureRepoFor(req);
      const current = currentProvider();
      const reviews = {};
      for (const [number, record] of state.reviews) reviews[number] = reviewSummary(record);
      const effective = currentSettings();
      let modelLabel = '';
      try {
        const { resolveSelection } = await import('./llm.js');
        const selection = resolveSelection(ctx, effective);
        modelLabel = `${selection.provider}/${selection.model}`;
      } catch {
        modelLabel = '';
      }
      sendJson(res, 200, {
        ok: true,
        platform: current.platform,
        repo: current.repo,
        baseUrl: current.baseUrl,
        autoReview: effective.autoReview !== false,
        autoAnalyze: effective.autoAnalyze === true,
        autoDiagram: effective.autoDiagram !== false,
        autoPublish: effective.autoPublish === true,
        runTests: effective.runTests !== false,
        pollSeconds: effective.pollSeconds,
        commentLanguage: commentLanguage(),
        lastPollAt: state.lastPollAt,
        lastPollError: state.lastPollError,
        tokenMissing: state.tokenMissing,
        model: modelLabel,
        prs: state.prs,
        truncatedList: state.prsTruncated,
        cacheError: state.cacheError,
        saveError: state.saveError,
        reviews,
      });
    },
  });

  /** Validate one settings patch against the Config schema; returns normalized values for patched keys. */
  function validateSettingsPatch(scope, overrides) {
    const allowed = scope === 'global' ? EDITABLE_GLOBAL_FIELDS : EDITABLE_PROJECT_FIELDS;
    if (!isPlainObject(overrides)) throw new Error('overrides 必须是对象');
    for (const key of Object.keys(overrides)) {
      if (!allowed.includes(key)) throw new Error(`不支持的设置字段：${key}`);
      const value = overrides[key];
      if (value === null) throw new Error(`不支持的设置值：${key}`);
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`不支持的设置值：${key}`);
      if (key === 'testCommand'
        && (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === ''))) {
        throw new Error('testCommand 必须是字符串数组');
      }
      if (key === 'autoAnalyzeMaxFiles' && !Number.isInteger(value)) {
        throw new Error('autoAnalyzeMaxFiles 必须是整数');
      }
    }
    const merged = {
      ...baseSettings,
      ...(scope === 'project' ? projectOverridesFor(currentBucket().repoKey) : {}),
      ...overrides,
    };
    const validated = Config(merged);
    for (const [key, value] of Object.entries(validated)) {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`不支持的设置值：${key}`);
      if (key === 'autoAnalyzeMaxFiles' && !Number.isInteger(value)) throw new Error('autoAnalyzeMaxFiles 必须是整数');
    }
    const normalized = {};
    for (const key of Object.keys(overrides)) {
      if (key === 'pollSeconds' && typeof validated[key] === 'number' && validated[key] > 2147483) {
        throw new Error('pollSeconds 过大');
      }
      normalized[key] = validated[key];
    }
    return normalized;
  }

  function editableView(values, fields) {
    const out = {};
    for (const key of fields) out[key] = values[key];
    return out;
  }

  function settingsResponseFor(req) {
    const bucket = currentBucket();
    const hasProject = requestRepoConfig(req) !== null;
    const effective = bucket.settings ?? baseSettings;
    return {
      ok: true,
      project: hasProject
        ? {
            key: bucket.repoKey,
            platform: bucket.provider.platform,
            repo: bucket.provider.repo,
            originBaseUrl: bucket.origin?.baseUrl ?? '',
            overrides: { ...(projectOverrides.get(bucket.repoKey) ?? {}) },
            effective: {
              platform: bucket.provider.platform,
              repo: bucket.provider.repo,
              ...editableView(effective, EDITABLE_PROJECT_FIELDS),
            },
          }
        : null,
      global: {
        overrides: { ...globalOverrides },
        effective: editableView(baseSettings, EDITABLE_GLOBAL_FIELDS),
      },
    };
  }

  /** Serialize concurrent settings saves so each write and rollback sees a consistent state. */
  let settingsWriteChain = Promise.resolve();
  function withSettingsLock(task) {
    const run = settingsWriteChain.then(task, task);
    settingsWriteChain = run.then(() => {}, () => {});
    return run;
  }

  /** Recompute providers, effective settings and timers after saved overrides change. */
  async function applySettingsChange(scope, changedBucket) {
    if (scope === 'global') Object.assign(baseSettings, DEFAULTS, configObject, globalOverrides);
    const affected = scope === 'global' ? [...repoBuckets.values()] : [changedBucket];
    for (const bucket of affected) {
      const previousPollSeconds = bucket.settings?.pollSeconds;
      if (bucket === initialBucket && bucket.origin === null) {
        await replaceInitialBucket(resolveProviderConfig(baseSettings));
        if (initialBucket === bucket && pollActive && previousPollSeconds !== initialBucket.settings?.pollSeconds) {
          scheduleBucketPoll(initialBucket);
        }
        continue;
      }
      const origin = bucket.origin;
      const nextProvider = providerWithProjectOverrides(origin !== null
        ? { platform: origin.platform, repo: origin.repo, baseUrl: origin.baseUrl }
        : resolveProviderConfig({
            ...baseSettings,
            platform: bucket.provider.platform,
            repo: bucket.provider.repo,
            baseUrl: baseSettings.baseUrl,
          }));
      const identityChanged = providerIdentity(bucket.provider) !== providerIdentity(nextProvider);
      const baseUrlChanged = bucket.provider.baseUrl !== nextProvider.baseUrl;
      bucket.provider = nextProvider;
      if (baseUrlChanged) bucket.cachePath = cacheFile(nextProvider);
      if (identityChanged) resetBucketForIdentityChange(bucket);
      ensureBucketSettings(bucket);
      if (pollActive && (identityChanged || previousPollSeconds !== bucket.settings?.pollSeconds)) {
        scheduleBucketPoll(bucket);
      }
    }
  }

  route(`${PREFIX}/settings`, {
    GET: async (req, res) => {
      sendJson(res, 200, settingsResponseFor(req));
    },
    POST: async (req, res) => {
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      if (!isPlainObject(body)) {
        sendError(res, 400, 'bad-request', '请求体必须是 JSON 对象');
        return;
      }
      const scope = body.scope === undefined ? 'project' : body.scope;
      if (scope !== 'project' && scope !== 'global') {
        sendError(res, 400, 'bad-request', 'scope 必须是 project 或 global');
        return;
      }
      if (scope === 'project' && requestRepoConfig(req) === null) {
        sendError(res, 400, 'bad-request', '没有当前项目，请先打开一个 git 工作区');
        return;
      }
      const result = await withSettingsLock(async () => {
        let normalized;
        try {
          normalized = validateSettingsPatch(scope, body.overrides);
        } catch (error) {
          return { status: 400, code: 'bad-request', message: error instanceof Error ? error.message : String(error) };
        }
        const bucket = currentBucket();
        const previousGlobal = { ...globalOverrides };
        const hadProjectOverride = projectOverrides.has(bucket.repoKey);
        const previousProject = scope === 'project'
          ? { ...(projectOverrides.get(bucket.repoKey) ?? {}) }
          : null;
        if (scope === 'global') Object.assign(globalOverrides, normalized);
        else projectOverrides.set(bucket.repoKey, { ...previousProject, ...normalized });
        const snapshot = {
          global: { ...globalOverrides },
          projects: Object.fromEntries([...projectOverrides].map(([key, value]) => [key, { ...value }])),
        };
        try {
          await writeSettingsFile(snapshot);
        } catch (error) {
          for (const key of Object.keys(globalOverrides)) delete globalOverrides[key];
          Object.assign(globalOverrides, previousGlobal);
          if (scope === 'project') {
            if (hadProjectOverride) projectOverrides.set(bucket.repoKey, previousProject);
            else projectOverrides.delete(bucket.repoKey);
          }
          return {
            status: 500,
            code: 'save-failed',
            message: `保存设置失败：${error instanceof Error ? error.message : String(error)}`,
          };
        }
        await applySettingsChange(scope, bucket);
        return { status: 200, payload: settingsResponseFor(req) };
      });
      if (result.status === 200) sendJson(res, 200, result.payload);
      else sendError(res, result.status, result.code, result.message);
    },
  });

  route(`${PREFIX}/refresh`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      await refreshPulls();
      sendJson(res, 200, { ok: true, lastPollAt: state.lastPollAt, lastPollError: state.lastPollError });
    },
  });

  route(`${PREFIX}/review`, {
    GET: async (req, res) => {
      await ensureRepoFor(req);
      const url = pathOf(req);
      const number = Number(url.searchParams.get('number'));
      if (!Number.isInteger(number) || number <= 0) {
        sendError(res, 400, 'bad-request', 'number must be a positive integer');
        return;
      }
      const record = state.reviews.get(number);
      sendJson(res, 200, { ok: true, review: serializeReview(record) });
    },
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const number = Number(body?.number);
      if (!Number.isInteger(number) || number <= 0) {
        sendError(res, 400, 'bad-request', 'number must be a positive integer');
        return;
      }
      const started = startReview(number, body?.force === true);
      sendJson(res, 200, { ok: true, started });
    },
  });

  route(`${PREFIX}/file`, {
    GET: async (req, res) => {
      await ensureRepoFor(req);
      const url = pathOf(req);
      const number = Number(url.searchParams.get('number'));
      const filePath = url.searchParams.get('path') ?? '';
      if (!Number.isInteger(number) || number <= 0 || filePath === '') {
        sendError(res, 400, 'bad-request', 'number and path are required');
        return;
      }
      const record = state.reviews.get(number);
      if (record === undefined) {
        sendError(res, 404, 'not-found', 'review not found');
        return;
      }
      const diffFiles = await ensureDiffFiles(record);
      const diff = diffFiles.get(filePath);
      sendJson(res, 200, {
        ok: true,
        file: {
          path: filePath,
          diff: diff === undefined ? '' : diff.text.slice(0, MAX_FILE_DIFF_BYTES),
          additions: diff?.additions ?? 0,
          deletions: diff?.deletions ?? 0,
          truncated: diff !== undefined && diff.text.length > MAX_FILE_DIFF_BYTES,
        },
      });
    },
  });

  route(`${PREFIX}/chat`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const number = Number(body?.number);
      const question = typeof body?.message === 'string' ? body.message.trim() : '';
      const filePath = typeof body?.path === 'string' ? body.path : '';
      if (!Number.isInteger(number) || number <= 0 || question === '') {
        sendError(res, 400, 'bad-request', 'number and message are required');
        return;
      }
      const result = await chat(number, filePath, question);
      sendJson(res, 200, { ok: true, answer: result.answer, applied: result.applied });
    },
  });

  route(`${PREFIX}/finding-ops`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const number = Number(body?.number);
      if (!Number.isInteger(number) || number <= 0) {
        sendError(res, 400, 'bad-request', 'number must be a positive integer');
        return;
      }
      const record = state.reviews.get(number);
      if (record === undefined) {
        sendError(res, 404, 'not-found', 'review not found');
        return;
      }
      try {
        const applied = applyChatOps(record, body.ops ?? []);
        if (applied > 0) scheduleSave();
        sendJson(res, 200, { ok: true, applied, review: serializeReview(record) });
      } catch (error) {
        sendError(res, 400, 'bad-request', error.message);
      }
    },
  });

  route(`${PREFIX}/file-content`, {
    GET: async (req, res) => {
      await ensureRepoFor(req);
      const url = pathOf(req);
      const number = Number(url.searchParams.get('number'));
      const filePath = url.searchParams.get('path') ?? '';
      if (!Number.isInteger(number) || number <= 0 || filePath === '') {
        sendError(res, 400, 'bad-request', 'number and path are required');
        return;
      }
      const record = state.reviews.get(number);
      if (record === undefined) {
        sendError(res, 404, 'not-found', 'review not found');
        return;
      }
      const content = await ensureFileContent(record, filePath);
      sendJson(res, 200, { ok: true, file: content });
    },
  });

  /**
   * Publish the current round's latest frozen snapshot as one PR comment. Throws a code-tagged
   * error the route turns into an HTTP status and the tool surfaces to the model.
   */
  async function publishReviewComment(record, options) {
    const snapshot = latestSnapshotOf(record);
    if (snapshot === null) {
      throw new HarnessError('请先生成最终结论，再发布审查评论', 'no-conclusion');
    }
    if (record.publishing === true) {
      throw new HarnessError('正在发布评论，请稍候。', 'publishing');
    }
    const round = record.round ?? 1;
    const versionNumber = Number(snapshot.version) || 0;
    const alreadyPublished = allPublished(record)
      .some((entry) => (entry.round ?? 1) === round && (Number(entry.snapshotVersion) || 0) === versionNumber);
    if (alreadyPublished && options.force !== true) {
      throw new HarnessError('这一轮的这个结论版本已经发布过；如需再追加一条评论请显式 force。', 'already-published');
    }
    if (staleOf(record)) {
      throw new HarnessError('结论已过期：请重新冻结后再发布', 'stale-conclusion');
    }
    const coverage = coverageOf(record.analyses, record.files);
    // A round that intentionally skipped per-file analysis (autoAnalyze off, or
    // autoAnalyzeMaxFiles=0) publishes on report + conclusion; normal rounds keep the gate.
    if (record.run?.analyze !== false && coverage.unanalyzed.length > 0) {
      throw new HarnessError('审查未完成：仍有未分析文件', 'incomplete-review');
    }
    const anchorCheck = await verifyFindingsForConclusion(record, snapshot.findings);
    if (anchorCheck.problems.length > 0) {
      const detail = anchorCheck.problems.map((item) => `${item.id}（${item.reason}）`).join('；');
      throw new HarnessError(`发布前复核未通过：${detail}`, 'stale-evidence');
    }
    if (anchorCheck.moved.length > 0) {
      throw new HarnessError('finding 引用的代码行号在当前 head 已变化：请重新生成结论或重新冻结后再发布', 'stale-evidence');
    }
    const view = conclusionViewOf(snapshot.conclusion, snapshot.findings, snapshot.report.order);
    const includeIds = Array.isArray(options.includeIds) ? options.includeIds : null;
    const nonHidden = view.all.filter((entry) => entry.hidden !== true);
    const selected = includeIds === null
      ? nonHidden
      : nonHidden.filter((entry) => includeIds.includes(entry.findingId));
    // A pass-only (or all-hidden) conclusion still has a summary to publish; only an explicit
    // empty selection is a user error.
    if (selected.length === 0 && includeIds !== null) {
      throw new HarnessError('请至少选择一条审查意见再发布。', 'empty-selection');
    }
    const hiddenIds = new Set(view.all.filter((entry) => entry.hidden === true).map((entry) => entry.findingId));
    if (includeIds !== null && includeIds.some((id) => hiddenIds.has(id))) {
      throw new HarnessError('includeIds 不能包含已隐藏的条目', 'hidden-selection');
    }
    const markdown = buildCommentMarkdown({
      verdict: snapshot.verdict,
      summary: snapshot.conclusion.summary,
      nextSteps: snapshot.conclusion.nextSteps,
      blockers: selected.filter((entry) => entry.finding.severity === 'block'),
      suggestions: selected.filter((entry) => entry.finding.severity === 'suggest'),
      coverage: snapshot.coverage,
    }, record.pull, round, {
      language: commentLanguage(),
      headSha: record.headSha,
      version: versionNumber,
      selection: { total: nonHidden.length, included: selected.length },
    });
    record.publishing = true;
    const targetEntry = currentRoundEntry(record);
    const targetRound = record.round ?? 1;
    try {
      const client = await ensureClient();
      const result = await client.createComment(record.number, markdown);
      const entry = {
        id: result.id,
        url: typeof result.url === 'string' ? result.url : '',
        round: targetRound,
        snapshotVersion: versionNumber,
        includeIds: includeIds === null ? null : [...includeIds],
        publishedAt: Date.now(),
        itemCount: selected.length,
      };
      const created = { id: result.id, url: entry.url, publishedAt: entry.publishedAt };
      targetEntry.published.push(entry);
      if (currentRoundEntry(record) === targetEntry) {
        record.comment = created;
        setCurrentRoundFeedback(record, null);
        record.autoPublishError = null;
      }
      scheduleSave();
      return { comment: created, published: allPublished(record) };
    } finally {
      record.publishing = false;
    }
  }

  /** After a complete round, publish the fresh conclusion when the project enables autoPublish. */
  async function maybeAutoPublish(record, generation) {
    const bucket = bucketOfRecord(record);
    if (bucket.retired === true || bucket.reviews.get(record.number) !== record) return;
    const startRound = record.round ?? 1;
    const startEntry = currentRoundEntry(record);
    try {
      await bucketScope.run(bucket, async () => {
        if (bucket.retired === true || bucket.reviews.get(record.number) !== record) return;
        if (currentSettings().autoPublish !== true) return;
        if (record.status !== 'done') return;
        const snapshot = latestSnapshotOf(record);
        if (snapshot === null) return;
        const round = record.round ?? 1;
        const versionNumber = Number(snapshot.version) || 0;
        const already = allPublished(record)
          .some((entry) => (entry.round ?? 1) === round && (Number(entry.snapshotVersion) || 0) === versionNumber);
        if (already) return;
        if (record.publishing === true) return;
        try {
          await publishReviewComment(record, { includeIds: null, force: false });
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : '';
          if (code === 'already-published' || code === 'publishing') return;
          const ownsRecord = (generation === undefined || record.reviewGeneration === generation)
            && (record.round ?? 1) === startRound
            && currentRoundEntry(record) === startEntry;
          const message = error instanceof Error && error.message !== ''
            ? error.message
            : (typeof error === 'string' && error !== '' ? error : '自动发布评论失败');
          if (ownsRecord) {
            record.autoPublishError = message;
            scheduleSave();
          }
          console.warn(`[pr-review] PR #${record.number} 自动发布评论失败`, error);
        }
      });
    } catch (error) {
      console.warn(`[pr-review] PR #${record.number} 自动发布流程异常`, error);
    }
  }

  /** PR page and published-comment links for the "open on the platform" actions. */
  function reviewLinksOf(record) {
    const pullUrl = typeof record.pull?.url === 'string' ? record.pull.url : '';
    const published = [...allPublished(record)]
      .filter((entry) => typeof entry.url === 'string' && entry.url !== '')
      .sort((left, right) => (right.publishedAt ?? 0) - (left.publishedAt ?? 0));
    return { pullUrl, latestCommentUrl: published[0]?.url ?? (record.comment?.url ?? '') };
  }

  function commentMarkdown(record, snapshot = latestSnapshotOf(record), options = {}) {
    if (snapshot === null) return '';
    const view = conclusionViewOf(snapshot.conclusion, snapshot.findings, snapshot.report.order);
    const includeIds = Array.isArray(options.includeIds) ? options.includeIds : null;
    const selected = includeIds === null
      ? view.all.filter((entry) => entry.hidden !== true)
      : view.all.filter((entry) => entry.hidden !== true && includeIds.includes(entry.findingId));
    const nonHidden = view.all.filter((entry) => entry.hidden !== true);
    return buildCommentMarkdown({
      verdict: snapshot.verdict,
      summary: snapshot.conclusion.summary,
      nextSteps: snapshot.conclusion.nextSteps,
      blockers: selected.filter((entry) => entry.finding.severity === 'block'),
      suggestions: selected.filter((entry) => entry.finding.severity === 'suggest'),
      coverage: snapshot.coverage,
    }, record.pull, record.round, {
      language: commentLanguage(),
      headSha: record.headSha,
      version: snapshot.version,
      selection: { total: nonHidden.length, included: selected.length },
    });
  }

  route(`${PREFIX}/comment/preview`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const number = Number(body?.number);
      if (!Number.isInteger(number) || number <= 0) {
        sendError(res, 400, 'bad-request', 'number must be a positive integer');
        return;
      }
      const record = state.reviews.get(number);
      if (record === undefined) {
        sendError(res, 404, 'not-found', 'review not found');
        return;
      }
      const snapshot = latestSnapshotOf(record);
      if (snapshot === null) {
        sendError(res, 400, 'bad-request', '请先生成最终结论，再预览 PR 评论');
        return;
      }
      if (staleOf(record)) {
        sendError(res, 400, 'stale-conclusion', '结论已过期：请重新冻结后再预览');
        return;
      }
      // Optional publish selection: only the checked item ids go into the markdown.
      const includeIds = Array.isArray(body?.includeIds) ? body.includeIds : undefined;
      const view = conclusionViewOf(snapshot.conclusion, snapshot.findings, snapshot.report.order);
      const items = view.all.map((entry) => ({
        id: entry.findingId,
        kind: entry.finding.severity === 'block' ? 'blocker' : 'suggestion',
        file: entry.finding.file,
        point: entry.text,
        line: entry.finding.line,
        hidden: entry.hidden === true,
      }));
      sendJson(res, 200, {
        ok: true,
        markdown: commentMarkdown(record, snapshot, { includeIds }),
        language: commentLanguage(),
        items,
      });
    },
  });

  route(`${PREFIX}/refreeze`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const number = Number(body?.number);
      if (!Number.isInteger(number) || number <= 0) {
        sendError(res, 400, 'bad-request', 'number must be a positive integer');
        return;
      }
      const record = state.reviews.get(number);
      if (record === undefined) {
        sendError(res, 404, 'not-found', 'review not found');
        return;
      }
      const verification = await verifyFindingsForConclusion(record, record.findings);
      if (verification.problems.length > 0) {
        sendError(res, 400, 'stale-evidence', conclusionVerificationError(verification.problems));
        return;
      }
      const now = Date.now();
      // Commit the re-anchored lines only after verification passed.
      if (verification.moved.length > 0) {
        record.findings = verification.findings;
        record.findingsUpdatedAt = now;
      }
      pruneConclusionEntries(record);
      const round = currentRoundEntry(record);
      const previous = round.snapshots[round.snapshots.length - 1] ?? null;
      const snapshot = freezeSnapshot({
        findings: record.findings,
        report: record.report,
        conclusion: record.conclusion,
        coverage: coverageForRecord(record),
        resolutions: previous?.resolutions ?? [],
        source: 'human',
        previousVersion: previous,
        now,
      });
      round.snapshots.push(snapshot);
      record.conclusionUpdatedAt = now;
      scheduleSave();
      sendJson(res, 200, { ok: true, review: serializeReview(record) });
    },
  });

  route(`${PREFIX}/comment`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const number = Number(body?.number);
      if (!Number.isInteger(number) || number <= 0) {
        sendError(res, 400, 'bad-request', 'number must be a positive integer');
        return;
      }
      const record = state.reviews.get(number);
      if (record === undefined) {
        sendError(res, 404, 'not-found', 'review not found');
        return;
      }
      try {
        const published = await publishReviewComment(record, {
          includeIds: Array.isArray(body?.includeIds) ? body.includeIds : null,
          force: body?.force === true,
        });
        sendJson(res, 200, { ok: true, ...published });
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'publish-failed';
        const status = code === 'publishing' || code === 'already-published' ? 409 : 400;
        sendError(res, status, code, error instanceof Error ? error.message : String(error));
      }
    },
  });

  // ---------- developer feedback on our published comment ----------
  route(`${PREFIX}/feedback`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const number = Number(body?.number);
      if (!Number.isInteger(number) || number <= 0) {
        sendError(res, 400, 'bad-request', 'number must be a positive integer');
        return;
      }
      const record = state.reviews.get(number);
      if (record === undefined) {
        sendError(res, 404, 'not-found', 'review not found');
        return;
      }
      // Feedback answers the review comment of the round before this one: the implementer
      // replies to what we published for the previous round. The current round therefore does
      // NOT need to be published first — only an earlier published comment must exist.
      const published = allPublished(record);
      const latest = published.length === 0 ? null : published[published.length - 1];
      if (latest === null) {
        sendJson(res, 200, { ok: true, feedback: currentFeedback(record), parsed: false, reason: 'no-previous-review' });
        return;
      }
      const client = await ensureClient();
      const comments = await client.listIssueComments(number);
      const lastPublishedId = latest.id;
      const lastIndex = comments.findIndex((comment) => comment.id === lastPublishedId);
      const ourIds = new Set(published.map((entry) => entry.id));
      const candidates = (lastIndex >= 0 ? comments.slice(lastIndex + 1) : [])
        .filter((comment) => comment.body.trim() !== '' && !ourIds.has(comment.id));
      const round = currentRoundEntry(record);
      const knownCommentId = round.feedback?.lastCommentId ?? 0;
      const fresh = candidates.filter((comment) => comment.id > knownCommentId);
      if (fresh.length === 0) {
        sendJson(res, 200, { ok: true, feedback: currentFeedback(record), parsed: false });
        return;
      }
      const feedback = {
        fetchedAt: Date.now(),
        lastCommentId: fresh.reduce((max, comment) => Math.max(max, comment.id), knownCommentId),
        comments: fresh.slice(-20).map((comment) => ({
          id: comment.id,
          author: comment.author,
          createdAt: comment.createdAt,
          body: comment.body.slice(0, 6000),
        })),
      };
      round.feedback = feedback;
      scheduleSave();
      sendJson(res, 200, { ok: true, feedback, parsed: false });
    },
  });

  // ---------- review tools (the main conversation agent reads review data) ----------

  /** Session → { repoKey, number } the reviewer currently has open in the review panel. */
  const activeReviewBySession = new Map();

  /** The session id a tool call runs for, when the runtime exposes one. */
  function agentSessionId(agent) {
    const session = agent && typeof agent === 'object' ? agent.session : undefined;
    // Agent.id is the SessionId on the Host; tool wrappers may expose only .session.
    const id = session?.id ?? session?.sessionId ?? agent?.sessionId ?? agent?.id ?? '';
    return typeof id === 'string' ? id : '';
  }

  /** Resolve one `{ repoKey, number }` binding to its live record, across repository buckets. */
  function recordFromBinding(binding) {
    if (binding === null || binding === undefined || typeof binding !== 'object') return null;
    const bucket = repoBuckets.get(binding.repoKey);
    const record = bucket?.reviews.get(binding.number);
    return record ?? null;
  }

  /** The record a session is bound to, whether as a review runner or as the panel's viewer. */
  function boundRecordForAgent(agent) {
    const sessionId = agentSessionId(agent);
    if (sessionId === '') return null;
    return recordFromBinding(agentReviewBinding.get(sessionId))
      ?? recordFromBinding(activeReviewBySession.get(sessionId));
  }

  /** The repository bucket a tool call runs for: its bound record, its session cwd, or the last activation. */
  function bucketForAgent(agent) {
    const bound = boundRecordForAgent(agent);
    if (bound !== null) return bucketOfRecord(bound);
    const cwd = agent?.session?.cwd ?? agent?.cwd ?? '';
    if (typeof cwd === 'string' && cwd !== '') {
      const info = repoByCwd.get(cwd);
      if (info?.supported === true) {
        const bucket = repoBuckets.get(bucketKeyOf(info));
        if (bucket !== undefined) return bucket;
      }
    }
    return lastActivatedBucket ?? currentBucket();
  }

  /** Resolve the record a tool call means: explicit number → session binding → newest review. */
  function resolveToolReview(agent, explicitNumber) {
    if (Number.isInteger(explicitNumber) && explicitNumber > 0) {
      const scoped = state.reviews.get(explicitNumber);
      if (scoped !== undefined) return scoped;
      const boundRecord = boundRecordForAgent(agent);
      if (boundRecord !== null && boundRecord.number === explicitNumber) return boundRecord;
      return null;
    }
    const boundRecord = boundRecordForAgent(agent);
    if (boundRecord !== null) return boundRecord;
    if (state.reviews.size === 1) return [...state.reviews.values()][0];
    let latest = null;
    let latestAt = -1;
    for (const record of state.reviews.values()) {
      const at = record.finishedAt ?? record.startedAt ?? 0;
      if (at > latestAt) {
        latest = record;
        latestAt = at;
      }
    }
    return latest;
  }

  /** Like resolveToolReview, but a missing record is a teaching error for the model. */
  function requireToolReview(agent, explicitNumber) {
    const record = resolveToolReview(agent, explicitNumber);
    if (record === null) {
      throw toolError(TOOL_ERROR.notFound, '找不到对应的审查：请先在右侧「审查」面板打开该 PR，或在调用里带上 number。');
    }
    return record;
  }

  /** Whether the caller is the read-only review runner, which may write results but not publish. */
  function isReviewRunnerAgent(record, agent) {
    const sessionId = record?.run?.agentSessionId;
    return typeof sessionId === 'string' && sessionId !== '' && agentSessionId(agent) === sessionId;
  }

  /** Coverage of the current round, derived from the analysis table. */
  function toolCoverage(record) {
    return coverageForRecord(record);
  }

  /** Model-facing text from lines, dropping the empty ones. */
  function toolText(lines) {
    return lines.filter((line) => typeof line === 'string' && line.trim() !== '').join('\n');
  }

  /** One report as markdown text: overview plus the whole-PR findings. */
  function reportText(record) {
    const report = record.report ?? {};
    const whole = record.findings.filter((item) => item.file === '');
    return [
      `改动概述：${report.summary ?? ''}`,
      '阅读顺序：',
      ...(report.order ?? []).map((item) => `- ${item.file}${item.reason ? ` — ${item.reason}` : ''}`),
      `整体性 findings：${whole.length} 条`,
      ...whole.map((item) => `- ${item.id} [${item.severity}] ${item.problem}`),
    ].join('\n');
  }

  /** One file's diff text, paged so a single tool result stays under the pruner threshold. */
  async function diffText(record, filePath, offset = 0) {
    const diffFiles = await ensureDiffFiles(record);
    const diff = diffFiles.get(filePath);
    if (diff === undefined) return `${filePath}：没有找到该文件的 diff（可能没有变更或路径不对）。`;
    const configured = Math.max(4000, Number(currentSettings().maxDiffCharsPerFile) || 14000);
    const limit = Math.min(TOOL_CHUNK_CHARS, configured);
    const start = Number.isInteger(offset) && offset > 0 ? offset : 0;
    if (start >= diff.text.length && start > 0) {
      return `${filePath}：offset ${start} 超出 diff 长度（共 ${diff.text.length} 字符）。`;
    }
    const chunk = diff.text.slice(start, start + limit);
    const next = start + chunk.length;
    const prefix = start > 0 ? `（从第 ${start} 字符开始）\n` : '';
    const suffix = next < diff.text.length
      ? `\n…（已截断，共 ${diff.text.length} 字符；继续读请带 offset=${next}）`
      : '';
    return `${prefix}${chunk}${suffix}`;
  }

  /** Reject a write from a runner session that no longer owns the current run. */
  function assertActiveRunnerWrite(record, agent) {
    const sessionId = agentSessionId(agent);
    if (sessionId === '') return;
    if (!agentReviewBinding.has(sessionId)) return;
    if (record.run?.agentSessionId === sessionId && record.run.status === 'running') return;
    throw toolError(TOOL_ERROR.conflict, '该审查会话已被新一轮替换或已结束，不能再写入；请使用当前审查会话。');
  }

  /** Only the session running this record's review owns the diagram plan and may write it. */
  function assertDiagramRunner(record, agent) {
    const sessionId = agentSessionId(agent);
    if (sessionId !== '' && record.run?.status === 'running' && record.run.agentSessionId === sessionId) return;
    if (sessionId !== '' && agentReviewBinding.has(sessionId)) {
      throw toolError(TOOL_ERROR.conflict, '该审查会话已被新一轮替换或已结束，不能再写入；请使用当前审查会话。');
    }
    throw toolError(TOOL_ERROR.conflict, '变更图只能由审查 Agent 写入，且须在本轮审查轮次内。');
  }

  /** Only the session running this record's review may execute tests for it. */
  function assertTestRunner(record, agent) {
    const sessionId = agentSessionId(agent);
    if (sessionId !== '' && record.run?.status === 'running' && record.run.agentSessionId === sessionId) return;
    if (sessionId !== '' && agentReviewBinding.has(sessionId)) {
      const bound = agentReviewBinding.get(sessionId);
      if (bound?.number !== record.number || bound?.repoKey !== record.repoKey) {
        throw toolError(TOOL_ERROR.conflict, '该审查会话绑定的是其他 PR，不能运行本 PR 的测试；请使用绑定本 PR 的审查会话。');
      }
      throw toolError(TOOL_ERROR.conflict, '该审查会话已被新一轮替换或已结束，不能再运行测试；请使用当前审查会话。');
    }
    throw toolError(TOOL_ERROR.conflict, '测试只能由审查 Agent 在本轮审查轮次内运行。');
  }

  /** Reject a write whose revision is stale: the model re-reads and retries. */
  function assertToolRevision(record, revision) {
    const current = record.revision ?? 0;
    if (revision !== current) {
      throw toolError(TOOL_ERROR.staleRevision, `审查数据已被更新（当前 revision ${current}，传入 ${revision}）：请重新调用 review_get 读取 revision 后再改。`);
    }
  }

  /** Append one audit entry; a test run passes bumpRevision: false so it never dirties review data. */
  function recordToolAudit(record, exec, tool, summary, { bumpRevision = true } = {}) {
    const audit = Array.isArray(record.audit) ? record.audit : [];
    audit.push({
      at: Date.now(),
      tool,
      sessionId: agentSessionId(exec.agent),
      summary,
    });
    if (audit.length > 100) audit.splice(0, audit.length - 100);
    record.audit = audit;
    if (bumpRevision) record.revision = (record.revision ?? 0) + 1;
  }

  /** One write's before/after summary for the audit trail. */
  function writeSummary(before, after) {
    const beforeText = before === null || before === undefined ? 0 : JSON.stringify(before).length;
    const afterText = after === null || after === undefined ? 0 : JSON.stringify(after).length;
    return `${beforeText} → ${afterText} 字符`;
  }

  /** What the reviewer currently has on screen in the panel (reported by the client). */
  const focusBySession = new Map();

  /** Build the compact review snapshot the model reads as runtime context (§5). */
  function reviewSnapshotText(record, focus) {
    const round = focus && Number.isInteger(focus.round) ? focus.round : (record.round ?? 1);
    const latest = latestSnapshotOf(record);
    const roundEntry = (Array.isArray(record.rounds) ? record.rounds : [])
      .find((entry) => entry.round === round) ?? currentRoundEntry(record);
    const roundSnapshots = Array.isArray(roundEntry.snapshots) ? roundEntry.snapshots : [];
    const snapshot = roundSnapshots.length > 0 ? roundSnapshots[roundSnapshots.length - 1] : latest;
    // Publication is recorded on the round, per frozen snapshot version.
    const published = snapshot !== null
      && (Array.isArray(roundEntry.published) ? roundEntry.published : [])
        .some((entry) => entry.snapshotVersion === snapshot.version);
    const coverage = toolCoverage(record);
    const lines = [
      '<review-context>',
      `${bucketOfRecord(record).provider.repo} · PR #${record.number} · ${record.pull?.title ?? ''}`,
      `head ${String(record.headSha ?? record.pull?.headSha ?? '').slice(0, 8)} · 第 ${round} 轮 · 结论：${snapshot === null ? '尚未生成' : `${snapshot.verdict ?? verdictOf(record.findings) ?? ''}（v${snapshot.version ?? '?'}，${published ? '已发布' : '未发布'}）`}`,
      `覆盖率：${coverage.skipped === true ? `已跳过逐文件分析（共 ${coverage.total ?? (record.files ?? []).length} 个变更文件，仅总体报告与结论）` : `已分析 ${coverage.analyzed ?? 0}/${coverage.total ?? (record.files ?? []).length} 个文件`}${staleOf(record) ? ' · 结论之后有新的改动' : ''}`,
    ];
    const view = focus && typeof focus.view === 'string' ? focus.view : 'overview';
    if (view === 'file' && typeof focus.path === 'string' && focus.path !== '') {
      const entry = record.analyses.get(focus.path);
      const count = (record.findings ?? []).filter((item) => item.file === focus.path).length;
      const analysis = entry === undefined
        ? '未分析'
        : entry.status === 'done'
          ? `已分析（${count} 条 finding）`
          : entry.status === 'error' ? '分析失败' : '分析中';
      lines.push(`当前查看：文件 ${focus.path}（${analysis}${focus.pane === 'analysis' ? '，分析面板' : '，代码变更面板'}）`);
    } else {
      lines.push('当前查看：总览');
    }
    lines.push(
      `revision：${record.revision ?? 0}`,
      '提示：用户说“这条/这里”时指上述范围；读取细节用 review_* 工具；写入必须带上面的 revision。',
      '</review-context>',
    );
    return lines.join('\n');
  }

  /**
   * Render the snapshot for one session, or '' when the panel shows no review. It runs inside
   * the host's runtime-context assembly, which re-reads contributed text before every admitted
   * step, so the focus and the review record are both whatever the panel shows right now.
   */
  function reviewContextText(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return '';
    const record = recordFromBinding(activeReviewBySession.get(sessionId));
    if (record === null) return '';
    try {
      return reviewSnapshotText(record, focusBySession.get(sessionId) ?? null);
    } catch (error) {
      console.warn('[pr-review] 生成审查上下文失败', error);
      return '';
    }
  }

  /**
   * Record the reviewer's current view. Nothing is pushed to the agent here: the snapshot is
   * registered as a runtime-context contribution, and the host renders it into its own
   * superseding snapshot on the next step. A message injected with `source.kind:
   * 'runtime-context'` is owned by the agent loop and dropped at admission, so that path never
   * reaches the model.
   */
  function recordReviewFocus(sessionId, focus) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    focusBySession.set(sessionId, focus);
  }

  /** Read-only review tools: they never mutate review data. */
  function readOnlyToolDefinitions(numberProperty, textOutput) {
    return [
      {
        name: 'review_list_prs',
        description: '列出当前仓库的 open PR 及其审查状态（审查中/已报告/结论/是否已发布），用来发现可审查的 PR 编号。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
        output: textOutput,
        async execute() {
          const prs = Array.isArray(state.prs) ? state.prs : [];
          const current = currentProvider();
          const lines = [`${current.repo}（${current.platform}）open PR：${prs.length} 个`];
          for (const pr of prs) {
            const record = state.reviews.get(pr.number);
            const summary = record === undefined ? null : reviewSummary(record);
            const verdict = summary?.verdict ?? null;
            const progress = record === undefined
              ? '未审查'
              : record.status === 'reviewing'
                ? '审查中'
                : record.status === 'incomplete'
                  ? `审查未完成${Array.isArray(record.run?.missingFiles) && record.run.missingFiles.length > 0 ? `（缺 ${record.run.missingFiles.length} 个文件）` : ''}`
                  : record.status === 'error'
                    ? `审查失败：${record.error ?? ''}`
                    : latestSnapshotOf(record) === null
                      ? '已报告，未生成结论'
                      : `结论 ${verdict ?? ''}`;
            lines.push(`- #${pr.number} ${pr.title ?? ''}（${progress}；第 ${record?.round ?? 1} 轮；head ${String(pr.headSha ?? '').slice(0, 8)}）`);
          }
          if (prs.length === 0) lines.push('- 暂无 open PR（列表可能还没轮询到，可稍后再试）。');
          return toolText(lines);
        },
      },
      {
        name: 'review_get',
        description: '读取一个 PR 审查的概要：轮次、状态、head、结论版本与发布状态、覆盖率、是否过期、变更文件数。',
        parameters: { type: 'object', additionalProperties: false, properties: { number: numberProperty } },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          const snapshot = latestSnapshotOf(record);
          const coverage = coverageForRecord(record);
          return toolText([
            `PR #${record.number} · ${record.pull?.title ?? ''}`,
            `状态：${record.status === 'incomplete' ? '审查未完成' : (record.status ?? '?')}${record.error ? `（${record.error}）` : ''} · 第 ${record.round ?? 1} 轮 · head ${String(record.headSha ?? record.pull?.headSha ?? '').slice(0, 8)}`,
            `结论：${snapshot === null ? '尚未生成' : `${snapshot.verdict}（v${snapshot.version}，${snapshot.source}）`}`,
            `当前 verdict：${verdictOf(record.findings)}（由 findings 派生）`,
            `覆盖率：${coverage.skipped === true ? `已跳过逐文件分析（共 ${coverage.total} 个变更文件，仅总体报告与结论）` : `已分析 ${coverage.analyzed}/${coverage.total} 个文件${coverage.unanalyzed.length > 0 ? `（未分析 ${coverage.unanalyzed.length} 个：${coverage.unanalyzed.slice(0, MAX_LISTED_UNANALYZED).join('、')}${coverage.unanalyzed.length > MAX_LISTED_UNANALYZED ? ` 等，完整清单用 review_list_files 分页查看` : ''}）` : ''}`}`,
            `过期：${staleOf(record) ? '结论之后有新的改动，发布前需要重新冻结' : '无'}`,
            `findings：${record.findings.length} 条（review_get_findings 可按 file/severity 过滤）`,
            `revision：${record.revision ?? 0}（写入工具必须带回这个值）`,
          ]);
        },
      },
      {
        name: 'review_get_report',
        description: '读取总体报告：改动概述、阅读顺序与整体性 findings（file 为空的条目）。',
        parameters: { type: 'object', additionalProperties: false, properties: { number: numberProperty } },
        output: textOutput,
        async execute(args, exec) {
          return reportText(requireToolReview(exec.agent, args.number));
        },
      },
      {
        name: 'review_list_files',
        description: '列出变更文件及逐文件分析状态（未分析/分析中/已分析、审查意见数量），按审查顺序分页排列（offset/limit，默认前 50 个）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            offset: { type: 'integer', description: '起始序号（0 起，默认 0）。' },
            limit: { type: 'integer', description: '返回数量（1-200，默认 50）。' },
            number: numberProperty,
          },
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          const files = Array.isArray(record.files) ? record.files : [];
          const order = Array.isArray(record.report?.order) ? record.report.order.map((item) => item.file) : [];
          const rank = (filePath) => {
            const index = order.indexOf(filePath);
            return index < 0 ? order.length + files.findIndex((file) => file.path === filePath) : index;
          };
          const sorted = [...files].sort((left, right) => rank(left.path) - rank(right.path));
          const start = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0;
          if (files.length > 0 && start >= files.length) {
            return toolText([`offset ${start} 超出文件数（共 ${files.length}）。`]);
          }
          const requested = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 50;
          const limit = Math.min(200, requested);
          const verdicts = fileVerdictsOf(record.findings, files);
          const itemLines = [];
          let used = 0;
          for (const file of sorted.slice(start, start + limit)) {
            const entry = record.analyses.get(file.path);
            const count = record.findings.filter((item) => item.file === file.path).length;
            const progress = entry === undefined
              ? '未分析'
              : entry.status === 'done'
                ? `已分析（${count} 条 finding）`
                : entry.status === 'error'
                  ? '分析失败'
                  : '分析中';
            const line = `- ${file.path}（${verdicts[file.path] ?? ''} · ${file.status ?? ''} +${file.additions ?? 0}/-${file.deletions ?? 0}；${progress}）`;
            if (itemLines.length > 0 && used + line.length + 1 > TOOL_CHUNK_CHARS - 220) break;
            itemLines.push(line);
            used += line.length + 1;
          }
          const end = start + itemLines.length;
          const lines = [
            files.length === 0
              ? '变更文件 0 个。'
              : `变更文件 ${files.length} 个（按审查顺序，显示第 ${start + 1}-${end} 个）：`,
            ...itemLines,
          ];
          if (end < files.length) lines.push(`…还有 ${files.length - end} 个文件；用 offset=${end} 继续查看。`);
          return toolText(lines);
        },
      },
      {
        name: 'review_get_analysis',
        description: '读取单个变更文件的逐文件分析：结论、代码逻辑、逐段分析与审查意见（含建议与行号）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: '变更文件路径（相对仓库根）。' },
            number: numberProperty,
          },
          required: ['path'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          if (typeof args.path !== 'string' || args.path === '') throw toolError(TOOL_ERROR.invalidArgs, 'path 不能为空');
          const analysis = record.analyses.get(args.path);
          const findings = record.findings.filter((item) => item.file === args.path);
          return toolText([
            `${args.path}：${analysis?.status ?? '未分析'}`,
            `摘要：${analysis?.summary ?? ''}`,
            `逻辑：${analysis?.logic ?? ''}`,
            `walkthrough：${analysis?.walkthrough?.length ?? 0} 段`,
            `findings：${findings.length} 条`,
            ...findings.map((item) => `- ${item.id} [${item.severity}] ${item.line > 0 ? `行 ${item.line}：` : ''}${item.problem}${item.fix === '' ? '' : ` —— 修法：${item.fix}`}`),
          ]);
        },
      },
      {
        name: 'review_get_diff',
        description: '读取单个变更文件的 diff 文本（分页返回，单次不超过约 7000 字符；继续读带 offset）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: '变更文件路径（相对仓库根）。' },
            offset: { type: 'integer', description: '字符偏移（0 起，默认 0）；上一段结尾会给出下一次的 offset。' },
            number: numberProperty,
          },
          required: ['path'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          if (typeof args.path !== 'string' || args.path === '') throw toolError(TOOL_ERROR.invalidArgs, 'path 不能为空');
          return diffText(record, args.path, args.offset);
        },
      },
      {
        name: 'review_get_incremental_diff',
        description: '读取上一轮 head 到本轮 head 的增量 diff（大增量先返回变更文件清单；可带 path 只看单个文件，带 offset 分页）。用于逐项核对上一轮结论是否真的修复。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: '可选：只看这个文件的增量 diff。' },
            offset: { type: 'integer', description: '字符偏移（0 起，默认 0）；上一段结尾会给出下一次的 offset。' },
            number: numberProperty,
          },
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          const previous = currentRoundEntry(record).baseline?.headSha;
          const current = record.headSha ?? record.pull?.headSha;
          if (typeof previous !== 'string' || previous === '') {
            return toolText(['没有上一轮 head（这是首轮审查），没有增量 diff。']);
          }
          if (typeof current !== 'string' || current === '') {
            return toolText(['没有本轮 head，无法生成增量 diff。']);
          }
          const cwd = record.reviewCwd || bucketOfRecord(record).workspaceCwd;
          if (typeof cwd !== 'string' || cwd === '') {
            return toolText(['没有可用的本地工作区，无法生成增量 diff；请用 review_get_file 读当前 head。']);
          }
          const target = typeof args.path === 'string' && args.path !== '' ? args.path : '';
          const start = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0;
          if (target === '' && start > 0) {
            return toolText(['offset 仅用于带 path 的单文件增量；请先不带 offset 查看变更文件清单，再带 path 读取单个文件。']);
          }
          const range = `${previous.slice(0, 8)}..${current.slice(0, 8)}`;
          const parseNames = (text) => {
            const found = [];
            const re = /^diff --git a\/(.+) b\/(.+)$/gm;
            let match = re.exec(text);
            while (match !== null) {
              found.push(match[2]);
              match = re.exec(text);
            }
            return [...new Set(found)];
          };
          if (target === '') {
            const names = await runGitLong(cwd, ['diff', '--name-only', '--no-renames', '-z', previous, current]);
            const listed = typeof names === 'string'
              ? names.split('\0').filter((line) => line !== '')
              : null;
            const summarize = (list, detail) => {
              const lines = [
                `增量 diff：${range}`,
                detail,
                ...list.map((path) => `- ${path}`),
                '变更文件较多；请对需要的文件调用 review_get_incremental_diff 并带 path 参数查看该文件增量；或用 review_get_diff 查看当前 PR diff。',
              ];
              return lines;
            };
            if (listed !== null && listed.length > 20) {
              const budget = TOOL_CHUNK_CHARS - 260;
              const shown = [];
              let used = 0;
              for (const path of listed) {
                if (shown.length > 0 && used + path.length + 3 > budget) break;
                shown.push(path);
                used += path.length + 3;
              }
              return toolText(summarize(shown, `变更文件 ${listed.length} 个（多于 20 个，不展开完整增量 diff）；`));
            }
            const diff = await runGitLong(cwd, ['--literal-pathspecs', 'diff', '--unified=3', previous, current]);
            if (diff === null) {
              return toolText([
                `无法读取 ${range} 的完整增量 diff（可能超过 4MB 或本地缺少上一轮 commit）。`,
                '请带 path 参数逐文件调用 review_get_incremental_diff，或用 review_get_diff 查看单文件 diff。',
              ]);
            }
            if (diff === '') {
              return toolText([`增量 diff：${range}`, '（两个 head 之间没有代码差异）']);
            }
            if (diff.length <= TOOL_CHUNK_CHARS) {
              return toolText([`增量 diff：${range}`, diff]);
            }
            const list = listed !== null && listed.length > 0 ? listed : parseNames(diff);
            const budget = TOOL_CHUNK_CHARS - 300;
            const shown = [];
            let used = 0;
            for (const path of list) {
              if (shown.length > 0 && used + path.length + 3 > budget) break;
              shown.push(path);
              used += path.length + 3;
            }
            return toolText(summarize(shown, `完整增量 diff 共 ${diff.length} 字符（超过单次上限 ${TOOL_CHUNK_CHARS}）；变更文件 ${list.length} 个：`));
          }
          const diff = await runGitLong(cwd, ['--literal-pathspecs', 'diff', '--unified=3', previous, current, '--', target]);
          if (diff === null) {
            return toolText([
              `无法读取 ${target} 在 ${range} 的增量 diff（文件过大超过 4MB 或本地缺少上一轮 commit）。`,
              '请用 review_get_file 配合 start/end 按行读取当前 head。',
            ]);
          }
          if (diff === '') {
            return toolText([`增量 diff（${target}）：${range}`, `（${target} 没有增量差异）`]);
          }
          if (start >= diff.length) {
            return toolText([`增量 diff（${target}）：offset ${start} 超出增量长度（共 ${diff.length} 字符）。`]);
          }
          const chunk = diff.slice(start, start + TOOL_CHUNK_CHARS);
          const next = start + chunk.length;
          return toolText([
            `增量 diff（${target}）：${range}`,
            ...(start > 0 ? [`（从第 ${start} 字符开始）`] : []),
            `${chunk}${next < diff.length ? `\n…（已截断，共 ${diff.length} 字符；继续读请带 offset=${next}）` : ''}`,
          ]);
        },
      },
      {
        name: 'review_get_file',
        description: '读取 PR head 版本的文件内容；默认从第 1 行起返回约 200 行（单次最多约 7000 字符），用 start/end 按行区间翻页。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: '文件路径（相对仓库根）。' },
            start: { type: 'integer', description: '起始行（1 起，含）；省略时从第 1 行开始。' },
            end: { type: 'integer', description: '结束行（1 起，含）；省略且给了 start 时最多 200 行。' },
            number: numberProperty,
          },
          required: ['path'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          if (typeof args.path !== 'string' || args.path === '') throw toolError(TOOL_ERROR.invalidArgs, 'path 不能为空');
          const file = await ensureFileContent(record, args.path);
          const text = typeof file?.content === 'string' ? file.content : '';
          const lines = text.split('\n');
          const total = lines.length;
          const start = Number.isInteger(args.start) && args.start > 0 ? args.start : 1;
          if (start > total) {
            return `（文件共 ${total} 行，start ${start} 超出范围）`;
          }
          const requestedEnd = Math.min(
            Number.isInteger(args.end) && args.end >= start ? args.end : start + 199,
            total,
          );
          let end = start - 1;
          let body = '';
          let clippedLine = false;
          for (let lineNo = start; lineNo <= requestedEnd; lineNo += 1) {
            const line = lines[lineNo - 1];
            const candidate = end < start ? line : `${body}\n${line}`;
            if (candidate.length > TOOL_CHUNK_CHARS) {
              if (end < start) {
                body = line.slice(0, TOOL_CHUNK_CHARS);
                end = lineNo;
                clippedLine = true;
              }
              break;
            }
            body = candidate;
            end = lineNo;
          }
          let more = '';
          let clipped = '';
          if (clippedLine) {
            clipped = `；第 ${end} 行超过 ${TOOL_CHUNK_CHARS} 字符，仅返回该行前 ${TOOL_CHUNK_CHARS} 字符`;
            if (end < total) more = `；后续行用 start=${end + 1}`;
          } else if (end < total) {
            more = `；继续读用 start=${end + 1}`;
          }
          const fetched = file?.truncated === true ? '；远端读取已截断文件内容' : '';
          return `${body}\n（显示第 ${start}-${end} 行，共 ${total} 行${more}${clipped}${fetched}）`;
        },
      },
      {
        name: 'review_list_rounds',
        description: '列出审查轮次：每轮 head、结论版本数、是否发布与实现者反馈。',
        parameters: { type: 'object', additionalProperties: false, properties: { number: numberProperty } },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          const rounds = Array.isArray(record.rounds) ? record.rounds : [];
          if (rounds.length === 0) return '（还没有轮次记录）';
          const lines = [`PR #${record.number} 共 ${rounds.length} 轮：`];
          for (const entry of rounds) {
            const snapshots = Array.isArray(entry.snapshots) ? entry.snapshots : [];
            const latest = snapshots[snapshots.length - 1];
            const published = (Array.isArray(entry.published) ? entry.published : [])
              .some((item) => latest !== undefined && item.snapshotVersion === latest.version);
            lines.push(
              `- 第 ${entry.round} 轮 · head ${String(entry.headSha ?? '').slice(0, 8)} · 结论 ${latest === undefined ? '无' : `v${latest.version ?? '?'}（${published ? '已发布' : '未发布'}）`} · 反馈状态 ${Array.isArray(entry.feedback?.comments) ? entry.feedback.comments.length : 0} 条`,
            );
          }
          return toolText(lines);
        },
      },
      {
        name: 'review_get_round',
        description: '读取指定轮次的结论与实现者反馈状态；不传 round 时读当前轮。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: { round: { type: 'integer', description: '轮次编号（从 1 开始）。' }, number: numberProperty },
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          const round = record.rounds.find((entry) => entry.round === (args.round ?? record.round)) ?? currentRoundEntry(record);
          const snapshot = round.snapshots[round.snapshots.length - 1] ?? null;
          return toolText([
            `第 ${round.round} 轮 · head ${round.headSha}`,
            `baseline：第 ${round.baseline?.round ?? 0} 轮，${round.baseline?.findings?.length ?? 0} 条 finding`,
            `结论：${snapshot === null ? '无' : `${snapshot.verdict}（v${snapshot.version}，${snapshot.source}）`}`,
            `resolutions：${snapshot?.resolutions?.length ?? 0} 条`,
            ...(snapshot?.resolutions ?? []).map((item) => `- ${item.previousFindingId} ${item.status}${item.currentFindingId ? ` -> ${item.currentFindingId}` : ''}${item.evidence ? `（${item.evidence}）` : ''}`),
            `反馈：${round.feedback?.comments?.length ?? 0} 条`,
            ...(round.feedback?.comments ?? []).slice(-5).map((item) => `- ${item.author}：${item.body.slice(0, 300)}`),
          ]);
        },
      },
      {
        name: 'review_get_comments',
        description: '读取代码平台上该 PR 的实现者回复（markdown），优先使用当前轮已缓存的反馈。',
        parameters: { type: 'object', additionalProperties: false, properties: { number: numberProperty } },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          const round = currentRoundEntry(record);
          let comments = Array.isArray(round.feedback?.comments) ? round.feedback.comments : null;
          if (comments === null) {
            const client = await ensureClient();
            const fetched = await client.listIssueComments(record.number);
            const ours = new Set(allPublished(record).map((entry) => entry.id));
            comments = (Array.isArray(fetched) ? fetched : [])
              .filter((comment) => typeof comment?.body === 'string' && comment.body.trim() !== '' && !ours.has(comment.id))
              .slice(-20)
              .map((comment) => ({
                id: comment.id,
                author: comment.author,
                createdAt: comment.createdAt,
                body: comment.body.slice(0, 6000),
              }));
            setCurrentRoundFeedback(record, {
              ...(currentFeedback(record) ?? {}),
              fetchedAt: Date.now(),
              comments,
            });
            scheduleSave();
          }
          if (comments.length === 0) return '（暂无作者回复）';
          const lines = [`PR #${record.number} 评论 ${comments.length} 条（从旧到新）：`];
          for (const comment of comments) {
            lines.push(`\n--- ${comment.author ?? '?'} · ${new Date(comment.createdAt ?? 0).toISOString().slice(0, 16)}`);
            lines.push(String(comment.body ?? '').slice(0, 6000));
          }
          return toolText(lines);
        },
      },
      {
        name: 'review_get_findings',
        description: '读取当前轮的 finding 清单（带稳定 id），可按 file / severity 过滤；结论 entries 与 resolutions 都引用这里的 id。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            file: { type: 'string', description: '只看这个变更文件；整体性问题用空串。' },
            severity: { type: 'string', enum: ['block', 'suggest'] },
            number: numberProperty,
          },
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          const list = record.findings.filter((item) => (
            (args.file === undefined || item.file === args.file)
            && (args.severity === undefined || item.severity === args.severity)
          ));
          return toolText([
            `findings ${list.length} 条（revision ${record.revision}）：`,
            ...list.map((item) => `- ${item.id} [${item.severity}] ${item.file === '' ? '' : `${item.file}${item.line > 0 ? `:${item.line}` : ''} — `}${item.problem}`),
          ]);
        },
      },
    ];
  }

  /** Mutating review tools: they rewrite review data or drive conclude/publish. */
  /** Phase-1 manual entry: start an agent-driven review run in the background. */
  function agentReviewToolDefinitions(numberProperty, textOutput) {
    return [
      {
        name: 'review_run_agent',
        description: '为当前 PR 开新一轮只读 Agent 审查。等价于面板的「开始新一轮审查」，不会在原轮上覆盖。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: { number: numberProperty },
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          if (isReviewRunnerAgent(record, exec.agent)) {
            throw toolError(TOOL_ERROR.conflict, '审查 Agent 不能嵌套启动另一个审查 Agent。');
          }
          if (record.status === 'reviewing') {
            return toolText([`PR #${record.number} 正在审查中，请等当前轮结束后再开始新一轮。`]);
          }
          if (!startReview(record.number, true)) {
            return toolText([`无法开始新一轮：PR #${record.number} 正在审查中。`]);
          }
          return toolText([
            `已开始新一轮审查：PR #${record.number}`,
            '引擎：独立只读 Agent',
            '进度用 review_get 查看；不会覆盖原轮的分析。',
          ]);
        },
      },
    ];
  }

  /** The bounded test runner: one command from config or detection, one safe filter. */
  function testToolDefinitions(numberProperty, textOutput) {
    return [
      {
        name: 'review_run_tests',
        description: '在 PR head 的临时 worktree 里运行项目测试（profile 配置的 testCommand，或按仓库 manifest 探测），返回退出码、耗时和输出尾部；只用于核实 finding，不写审查数据。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            number: numberProperty,
            filter: {
              type: 'string',
              description: `可选的测试过滤串，作为单个参数追加到命令末尾；只允许字母、数字、_ . / : -，不超过 ${TEST_LIMITS.maxFilterChars} 字符。`,
            },
          },
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertTestRunner(record, exec.agent);
          const testSettings = currentSettings();
          if (testSettings.runTests === false) {
            throw toolError(TOOL_ERROR.conflict, '测试执行已关闭（runTests: false）。');
          }
          const cwd = record.reviewCwd;
          if (typeof cwd !== 'string' || cwd === '') {
            throw toolError(TOOL_ERROR.conflict, '测试只能在审查轮次内运行（当前没有 PR head 工作区）。');
          }
          let filter;
          try {
            filter = validateTestFilter(args.filter);
          } catch (error) {
            throw toolError(TOOL_ERROR.invalidArgs, error instanceof Error ? error.message : String(error));
          }
          const resolved = resolveTestCommand(testSettings, cwd);
          if (resolved === null) {
            throw toolError(TOOL_ERROR.invalidArgs, '未配置测试命令，且无法从仓库 manifest 探测；请在 cordis.patch.yml 配置 testCommand。');
          }
          if (filter !== '' && resolved.command[0] === 'go') {
            throw toolError(TOOL_ERROR.invalidArgs, 'go test 不支持把 filter 作为位置参数；请不加 filter，或把过滤条件写进 testCommand。');
          }
          const testKey = runKeyFor(record);
          if (activeTestRuns.has(testKey)) {
            throw toolError(TOOL_ERROR.conflict, '已有测试在运行，等它结束再试。');
          }
          const controller = new AbortController();
          const onExecAbort = () => controller.abort();
          exec.signal?.addEventListener('abort', onExecAbort, { once: true });
          if (exec.signal?.aborted === true) controller.abort();
          const run = runTestCommand({
            command: resolved.command,
            filter,
            cwd,
            env: sanitizeTestEnv(),
            timeoutMs: testSettings.testTimeoutMs,
            outputChars: testSettings.testOutputChars,
            signal: controller.signal,
            spawn: typeof testSettings.testSpawn === 'function' ? testSettings.testSpawn : undefined,
          });
          activeTestRuns.set(testKey, { abort: () => controller.abort(), done: run });
          let result;
          try {
            result = await run;
          } finally {
            exec.signal?.removeEventListener('abort', onExecAbort);
            activeTestRuns.delete(testKey);
          }
          const outcome = result.timedOut ? '超时' : result.aborted ? '取消' : `exit ${result.exitCode ?? result.signal ?? '?'}`;
          const label = `${resolved.source === 'config' ? '配置' : '探测'}：${resolved.command.join(' ')}${filter === '' ? '' : ` ${filter}`} → ${outcome}`;
          recordToolAudit(record, exec, 'review_run_tests', label, { bumpRevision: false });
          scheduleSave();
          return toolText([formatTestResult(result)]);
        },
      },
    ];
  }

  /** Write review tools: they rewrite analyses, report or conclusion in place. */
  function writeToolDefinitions(numberProperty, textOutput) {
    return [
      {
        name: 'review_update_analysis',
        description: '更新单个变更文件的逐文件分析（摘要/代码逻辑/逐段分析）和该文件的 finding（一次原子写入），改写审查数据，右栏面板随后可见。必须带最新 revision（review_get 或上一次写回工具返回） 做乐观锁。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: '变更文件路径（相对仓库根）。' },
            revision: { type: 'integer', description: '最新 revision（review_get 或上一次写回工具返回的值）。' },
            summary: { type: 'string', description: '该文件的一句话结论。' },
            logic: { type: 'string', description: '代码逻辑说明（整体，不复述 diff）。' },
            walkthrough: {
              type: 'array',
              description: '逐段分析（传入即整体替换，不传保留原值）：每个 diff hunk 一条，按 @@ 出现顺序。',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  title: { type: 'string' },
                  detail: { type: 'string' },
                  hunk: { type: 'integer' },
                  context: {
                    type: ['object', 'null'],
                    additionalProperties: false,
                    properties: { label: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } },
                    required: ['label', 'startLine', 'endLine'],
                  },
                },
                required: ['title', 'detail'],
              },
            },
            findings: {
              type: 'array',
              description: '该文件的 finding（传入即整体替换）；每条 { file, line, severity, problem, fix }。',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  file: { type: 'string', description: '变更文件路径。' },
                  line: { type: 'integer', description: 'PR head 行号；不定位到行写 0。' },
                  severity: { type: 'string', enum: ['block', 'suggest'] },
                  problem: { type: 'string', description: '什么输入/状态下会坏、影响是什么；≤500 字。' },
                  fix: { type: 'string', description: '怎么改；≤1000 字。' },
                },
                required: ['file', 'severity', 'problem'],
              },
            },
            number: numberProperty,
          },
          required: ['path', 'revision'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertActiveRunnerWrite(record, exec.agent);
          if (typeof args.path !== 'string' || args.path === '') throw toolError(TOOL_ERROR.invalidArgs, 'path 不能为空');
          const file = (record.files ?? []).find((item) => item.path === args.path);
          if (file === undefined) throw toolError(TOOL_ERROR.notFound, `path 不在变更文件里：${args.path}`);
          assertToolRevision(record, args.revision);
          const changedFiles = new Set((record.files ?? []).map((item) => item.path));
          const before = record.analyses.get(args.path) ?? {
            status: 'done',
            error: null,
            summary: '',
            logic: '',
            walkthrough: [],
            chat: [],
            updatedAt: 0,
          };
          let nextFindings;
          try {
            nextFindings = args.findings === undefined
              ? record.findings.filter((item) => item.file === args.path)
              : matchFindings(
                  record.findings.filter((item) => item.file === args.path),
                  args.findings.map((raw) => ({ ...raw, file: args.path })),
                  changedFiles,
                  args.path,
                );
          } catch (error) {
            throw toolError(TOOL_ERROR.invalidArgs, error.message);
          }
          for (const finding of nextFindings) {
            await assertFindingEvidence(record, exec.agent, finding);
          }
          if (JSON.stringify(nextFindings).length > 12_000) {
            throw toolError(TOOL_ERROR.limitExceeded, '该文件 findings 超过 12000 字符，请精简后重试。');
          }
          const next = {
            status: 'done',
            error: null,
            summary: args.summary ?? before.summary,
            logic: args.logic ?? before.logic,
            walkthrough: normalizeWalkthrough(args.walkthrough === undefined ? before.walkthrough : args.walkthrough),
            chat: before.chat,
            headSha: record.headSha ?? record.pull?.headSha ?? '',
            updatedAt: Date.now(),
          };
          record.analyses.set(args.path, next);
          record.findings = [...record.findings.filter((item) => item.file !== args.path), ...nextFindings];
          pruneConclusionEntries(record);
          record.analysesUpdatedAt = Date.now();
          record.findingsUpdatedAt = Date.now();
          recordToolAudit(record, exec, 'review_update_analysis', `${args.path}: ${writeSummary(before, next)}`);
          scheduleSave();
          return toolText([
            `已更新分析：${args.path}（revision ${record.revision}）`,
            `摘要：${next.summary}`,
            `findings ${nextFindings.length} 条`,
            ...nextFindings.map((item) => `- ${item.id} [${item.severity}] ${item.problem}`),
            '下一次写回可直接使用这里的 revision；只有收到 revision 过期错误时再 review_get。',
          ]);
        },
      },
      {
        name: 'review_update_report',
        description: '更新总体报告（改动概述/阅读顺序/整体性 finding），改写审查数据，右栏面板随后可见。必须带最新 revision（review_get 或上一次写回工具返回） 做乐观锁。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            revision: { type: 'integer', description: '最新 revision（review_get 或上一次写回工具返回的值）。' },
            summary: { type: 'string', description: '改动概述。' },
            order: {
              type: 'array',
              items: { type: 'object', additionalProperties: true },
              description: '阅读顺序（传入即整体替换）；每条 { file, reason? }。',
            },
            findings: {
              type: 'array',
              items: { type: 'object', additionalProperties: true },
              description: '整体性 finding（传入即整体替换，file 强制空串）；每条 { severity, problem, fix }。',
            },
            number: numberProperty,
          },
          required: ['revision'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertActiveRunnerWrite(record, exec.agent);
          assertToolRevision(record, args.revision);
          const changedFiles = new Set((record.files ?? []).map((item) => item.path));
          const before = record.report;
          const next = { ...before };
          if (args.summary !== undefined) next.summary = String(args.summary);
          if (args.order !== undefined) {
            next.order = args.order.map((item) => {
              if (item === null || typeof item !== 'object') throw toolError(TOOL_ERROR.invalidArgs, 'order 的每一行必须是对象');
              const file = typeof item.file === 'string' ? item.file : '';
              if (file === '') throw toolError(TOOL_ERROR.invalidArgs, 'order 每行需要 file');
              return { file, reason: typeof item.reason === 'string' ? item.reason : '' };
            });
          }
          let nextFindings;
          if (args.findings === undefined) {
            nextFindings = record.findings.filter((item) => item.file === '');
          } else {
            try {
              nextFindings = matchFindings(
                record.findings.filter((item) => item.file === ''),
                args.findings.map((raw) => ({ ...raw, file: '' })),
                changedFiles,
                '',
              );
            } catch (error) {
              throw toolError(TOOL_ERROR.invalidArgs, error.message);
            }
          }
          if (JSON.stringify(next).length > 12_000) {
            throw toolError(TOOL_ERROR.limitExceeded, '报告超过 12000 字符，请精简后重试。');
          }
          record.report = next;
          record.findings = [...record.findings.filter((item) => item.file !== ''), ...nextFindings];
          pruneConclusionEntries(record);
          record.reportUpdatedAt = Date.now();
          record.findingsUpdatedAt = Date.now();
          recordToolAudit(record, exec, 'review_update_report', `报告: ${writeSummary(before, next)}`);
          scheduleSave();
          return toolText([
            `已更新总体报告（revision ${record.revision}）`,
            `摘要：${String(next.summary ?? '').slice(0, 160)}`,
            `阅读顺序 ${next.order.length} 个文件 · 整体性 findings ${nextFindings.length} 条`,
            ...nextFindings.map((item) => `- ${item.id} [${item.severity}] ${item.problem}`),
            '下一次写回可直接使用这里的 revision。',
          ]);
        },
      },
      {
        name: 'review_add_finding',
        description: '新增一条审查发现（finding）。severity 只有 block / suggest；problem 写触发条件与影响，fix 写修法。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            revision: { type: 'integer', description: '最新 revision（review_get 或上一次写回工具返回的值）。' },
            file: { type: 'string', description: '变更文件路径；整体性问题写空串。' },
            line: { type: 'integer', description: 'PR head 行号；不定位到行写 0。' },
            severity: { type: 'string', enum: ['block', 'suggest'], description: 'block=必须修复才能合并；suggest=可以不修。' },
            problem: { type: 'string', description: '什么输入/状态下会坏、影响是什么；≤500 字。' },
            fix: { type: 'string', description: '怎么改；≤1000 字。' },
            number: numberProperty,
          },
          required: ['revision', 'severity', 'problem'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertActiveRunnerWrite(record, exec.agent);
          assertToolRevision(record, args.revision);
          const changedFiles = new Set((record.files ?? []).map((item) => item.path));
          let finding;
          try {
            finding = validateFinding(
              { file: args.file ?? '', line: args.line ?? 0, severity: args.severity, problem: args.problem, fix: args.fix ?? '' },
              changedFiles,
            );
          } catch (error) {
            throw toolError(TOOL_ERROR.invalidArgs, error.message);
          }
          await assertFindingEvidence(record, exec.agent, finding);
          finding = { ...finding, id: findingId(finding.file, finding.problem) };
          if (record.findings.some((item) => item.file === finding.file && normalizeProblem(item.problem) === normalizeProblem(finding.problem))) {
            throw toolError(TOOL_ERROR.invalidArgs, '同一条 finding 已存在');
          }
          record.findings = [...record.findings, finding];
          record.findingsUpdatedAt = Date.now();
          recordToolAudit(record, exec, 'review_add_finding', `${finding.id}: ${finding.problem}`);
          scheduleSave();
          return toolText([`已新增 finding：${finding.id} [${finding.severity}] ${finding.problem}（revision ${record.revision}）`]);
        },
      },
      {
        name: 'review_update_finding',
        description: '编辑一条 finding（severity / problem / fix / line）。file 不可改；要移动请删除后新增。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            revision: { type: 'integer', description: '最新 revision（review_get 或上一次写回工具返回的值）。' },
            id: { type: 'string', description: 'finding id（review_get_findings 返回）。' },
            severity: { type: 'string', enum: ['block', 'suggest'] },
            problem: { type: 'string' },
            fix: { type: 'string' },
            line: { type: 'integer' },
            number: numberProperty,
          },
          required: ['revision', 'id'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertActiveRunnerWrite(record, exec.agent);
          assertToolRevision(record, args.revision);
          const index = record.findings.findIndex((item) => item.id === args.id);
          if (index === -1) throw toolError(TOOL_ERROR.notFound, `finding 不存在：${args.id}`);
          const changedFiles = new Set((record.files ?? []).map((item) => item.path));
          const current = record.findings[index];
          let next;
          try {
            next = validateFinding({
              file: current.file,
              line: args.line ?? current.line,
              severity: args.severity ?? current.severity,
              problem: args.problem ?? current.problem,
              fix: args.fix ?? current.fix,
            }, changedFiles);
          } catch (error) {
            throw toolError(TOOL_ERROR.invalidArgs, error.message);
          }
          next = { ...next, id: current.id };
          const key = `${next.file}\u0000${normalizeProblem(next.problem)}`;
          if (record.findings.some((item) => item.id !== current.id
            && `${item.file}\u0000${normalizeProblem(item.problem)}` === key)) {
            throw toolError(TOOL_ERROR.invalidArgs, '同一条 finding 已存在');
          }
          await assertFindingEvidence(record, exec.agent, next);
          record.findings = record.findings.map((item, i) => (i === index ? next : item));
          record.findingsUpdatedAt = Date.now();
          recordToolAudit(record, exec, 'review_update_finding', `${current.id}: ${next.problem}`);
          scheduleSave();
          return toolText([`已更新 finding：${next.id} [${next.severity}] ${next.problem}（revision ${record.revision}）`]);
        },
      },
      {
        name: 'review_remove_finding',
        description: '删除一条 finding。dismiss=true 表示“这条不成立”，写墓碑并让下一轮不再重报；否则只是删除（例如重复条目）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            revision: { type: 'integer', description: '最新 revision（review_get 或上一次写回工具返回的值）。' },
            id: { type: 'string', description: 'finding id。' },
            dismiss: { type: 'boolean', description: 'true=写墓碑；false/省略=直接删除。' },
            number: numberProperty,
          },
          required: ['revision', 'id'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertActiveRunnerWrite(record, exec.agent);
          assertToolRevision(record, args.revision);
          const index = record.findings.findIndex((item) => item.id === args.id);
          if (index === -1) throw toolError(TOOL_ERROR.notFound, `finding 不存在：${args.id}`);
          const [removed] = record.findings.splice(index, 1);
          pruneConclusionEntries(record);
          if (args.dismiss === true) {
            record.dismissed = [...(record.dismissed ?? []), {
              id: removed.id,
              file: removed.file,
              line: removed.line,
              severity: removed.severity,
              problem: removed.problem,
              dismissedAt: Date.now(),
              reason: '',
            }];
          }
          record.findingsUpdatedAt = Date.now();
          recordToolAudit(record, exec, 'review_remove_finding', `${removed.id}: ${args.dismiss === true ? 'dismiss' : 'remove'}`);
          scheduleSave();
          return toolText([`已删除 finding：${removed.id}${args.dismiss === true ? '（已写墓碑）' : ''}（revision ${record.revision}）`]);
        },
      },
      {
        name: 'review_update_conclusion',
        description: '写入当前轮次的最终结论（摘要/下一步/条目/上一轮判定）。条目引用 finding id，可改写或隐藏；这是下一份「发布」评论的正文来源，改完再点发布即可。必须带最新 revision（review_get 或上一次写回工具返回）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            revision: { type: 'integer', description: '最新 revision（review_get 或上一次写回工具返回的值）。' },
            summary: { type: 'string', description: '最终判断（能不能合并、为什么）；不复述 findings。' },
            nextSteps: { type: 'array', items: { type: 'string' }, description: '下一步清单（传入即整体替换）。' },
            entries: {
              type: ['array', 'null'],
              items: { type: 'object', additionalProperties: true },
              description: '发布条目（传入即整体替换）：每条 { findingId, text?, hidden? }；省略保留原值，null 表示默认全量，[] 表示没有条目。',
            },
            resolutions: {
              type: 'array',
              items: { type: 'object', additionalProperties: true },
              description: '上一轮 finding 的逐项判定（传入即整体替换）：[{ previousFindingId, status, currentFindingId?, evidence }]。',
            },
            number: numberProperty,
          },
          required: ['revision'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertActiveRunnerWrite(record, exec.agent);
          assertToolRevision(record, args.revision);
          const before = record.conclusion ?? { summary: '', nextSteps: [], entries: null };
          // The first frozen conclusion carries the decision; an empty summary would freeze
          // a version that cannot be published as a meaningful comment.
          if (latestSnapshotOf(record) === null
            && (typeof args.summary !== 'string' || args.summary.trim() === '')) {
            throw toolError(TOOL_ERROR.invalidArgs, '首次写结论需要 summary');
          }
          const next = {
            summary: args.summary ?? before.summary,
            nextSteps: args.nextSteps === undefined
              ? before.nextSteps
              : args.nextSteps.map((item) => {
                  if (typeof item !== 'string' || item.trim() === '') throw toolError(TOOL_ERROR.invalidArgs, 'nextSteps 每条必须是非空字符串');
                  return item.trim();
                }),
            entries: args.entries === undefined ? before.entries : args.entries,
          };
          let entries;
          let resolutions;
          const baselineFindings = currentRoundEntry(record).baseline?.findings ?? [];
          try {
            entries = next.entries === null ? null : validateEntries(next.entries, record.findings);
            resolutions = args.resolutions === undefined
              ? (latestSnapshotOf(record)?.resolutions ?? [])
              : validateResolutions(args.resolutions, baselineFindings, record.findings);
          } catch (error) {
            throw toolError(TOOL_ERROR.invalidArgs, error.message);
          }
          // 只校验本轮显式提交的判定；沿用上一版结论时不重复核对。
          if (args.resolutions !== undefined) {
            for (const item of resolutions) {
              if (item.status === 'undetermined') continue;
              const target = item.status === 'still-open'
                ? record.findings.find((finding) => finding.id === item.currentFindingId)
                : baselineFindings.find((finding) => finding.id === item.previousFindingId);
              const problem = await codeEvidenceProblem(record, exec.agent, target, item.evidence ?? '', {
                requireLine: item.status === 'still-open',
              });
              if (problem !== null) {
                throw toolError(TOOL_ERROR.invalidArgs, `${item.previousFindingId}（${item.status}）的证据不足：${problem}`);
              }
            }
          }
          const verification = await verifyFindingsForConclusion(record, record.findings, {
            strictEvidence: isReviewRunnerAgent(record, exec.agent),
          });
          // Re-check the optimistic lock after the async content fetches: a concurrent writer
          // may have bumped the revision while we awaited.
          assertToolRevision(record, args.revision);
          if (verification.problems.length > 0) {
            throw toolError(TOOL_ERROR.invalidArgs, conclusionVerificationError(verification.problems));
          }
          const conclusion = { ...next, entries };
          const round = currentRoundEntry(record);
          const now = Date.now();
          // Commit the re-anchored lines only after every validation passed.
          if (verification.moved.length > 0) {
            record.findings = verification.findings;
            record.findingsUpdatedAt = now;
          }
          const snapshot = freezeSnapshot({
            findings: record.findings,
            report: record.report,
            conclusion,
            coverage: coverageForRecord(record),
            resolutions,
            source: isReviewRunnerAgent(record, exec.agent) ? 'model' : 'human',
            previousVersion: round.snapshots[round.snapshots.length - 1] ?? null,
            now,
          });
          round.snapshots.push(snapshot);
          record.conclusion = conclusion;
          record.conclusionUpdatedAt = now;
          recordToolAudit(record, exec, 'review_update_conclusion', `结论: ${snapshot.verdict} · ${conclusion.summary.slice(0, 160)}`);
          scheduleSave();
          return toolText([
            `已写入结论（revision ${record.revision}）：${snapshot.verdict} · ${conclusion.summary.slice(0, 160)}`,
            `阻塞项 ${conclusionViewOf(conclusion, record.findings, record.report?.order ?? []).blockers.length} 条 · 修改建议 ${conclusionViewOf(conclusion, record.findings, record.report?.order ?? []).suggestions.length} 条`,
            '这就是下一份发布评论的正文；在审查面板点「发布」并按需勾选后即可发出。',
          ]);
        },
      },
      {
        name: 'review_update_diagram',
        description: '写回本轮的变更图（1–4 张带变更标记的视图，一次整体替换），显示在审查面板总览的「变更图」一节。只在任务消息要求出图时调用；必须带最新 revision（review_get 或上一次写回工具返回） 做乐观锁。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            revision: { type: 'integer', description: '最新 revision（review_get 或上一次写回工具返回的值）。' },
            applicable: { type: 'boolean', description: 'false：读完代码后确认没有值得画的结构性变化，此时 reason 必填。' },
            reason: { type: 'string', description: 'applicable 为 false 时的理由；不超过 600 字。' },
            title: { type: 'string', description: '这组变更图的标题；1–160 字。' },
            summary: { type: 'string', description: '一两句话说明这组图看什么；不超过 1200 字。' },
            views: {
              type: 'array',
              description: '1–4 张视图；每张 { id, type, title, caption?, diagram }。diagram 是出图规范里的图结构 { type, title, caption?, nodes, edges, groups? }。',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', description: '视图 id：字母开头，只含字母、数字、_、-，不超过 40 字符。' },
                  type: { type: 'string', enum: ['architecture', 'sequence', 'erd'], description: '图种。' },
                  title: { type: 'string', description: '视图标题；1–80 字。' },
                  caption: { type: 'string', description: '这张图看什么；不超过 300 字。' },
                  diagram: { type: 'object', additionalProperties: true, description: '图结构，字段见出图规范。' },
                },
                required: ['id', 'type', 'title', 'diagram'],
              },
            },
            number: numberProperty,
          },
          required: ['revision', 'applicable'],
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          assertDiagramRunner(record, exec.agent);
          const round = currentRoundEntry(record);
          const diagram = round.diagram;
          if (diagram === null || diagram === undefined || diagram.gate?.decision === 'immaterial') {
            throw toolError(TOOL_ERROR.conflict, '本轮未计划变更图（改动不满足出图门槛，或未启用变更图），不需要写入。');
          }
          assertToolRevision(record, args.revision);
          if (JSON.stringify(args).length > DIAGRAM_LIMITS.maxInputChars) {
            throw toolError(TOOL_ERROR.limitExceeded, `变更图超过 ${DIAGRAM_LIMITS.maxInputChars} 字符，请精简后重试。`);
          }
          const now = Date.now();
          if (args.applicable === false) {
            let reason;
            try {
              reason = diagramReasonOf(args.reason);
            } catch (error) {
              if (!(error instanceof DiagramError)) throw error;
              throw toolError(TOOL_ERROR.invalidArgs, error.message);
            }
            round.diagram = { ...diagram, status: 'not-applicable', error: null, reason, title: '', summary: '', views: [], updatedAt: now, source: 'model' };
            recordToolAudit(record, exec, 'review_update_diagram', `不适用：${reason.slice(0, 80)}`);
            scheduleSave();
            return toolText(['已记录：本轮没有需要画的变更图。', `理由：${reason}`, `（revision ${record.revision}）`]);
          }
          const diffFiles = await ensureDiffFiles(record);
          // Re-check after the await: a newer round may have replaced this session or bumped the revision.
          assertDiagramRunner(record, exec.agent);
          assertToolRevision(record, args.revision);
          let input;
          try {
            input = validateDiagramInput(args, {
              diffFiles,
              changedFiles: new Set((record.files ?? []).map((item) => item.path)),
            });
          } catch (error) {
            if (!(error instanceof DiagramError)) throw error;
            throw toolError(TOOL_ERROR.invalidArgs, error.where === '' ? error.message : `${error.where}：${error.message}`);
          }
          round.diagram = { ...diagram, ...input, status: 'done', error: null, reason: '', updatedAt: now, source: 'model' };
          recordToolAudit(record, exec, 'review_update_diagram', `${input.views.length} 个视图`);
          scheduleSave();
          return toolText([
            `已写入变更图：${input.views.length} 个视图（revision ${record.revision}）`,
            ...input.views.map((view) => `- ${view.id}（${view.type}）：${view.title}，${view.spec.nodes.length} 个节点、${view.spec.edges.length} 条边`),
            '需要修改请使用本次返回的 revision 后整体重写。',
          ]);
        },
      },
    ];
  }

  /** Action review tools: they drive conclude, publish and platform links. */
  function actionToolDefinitions(numberProperty, textOutput) {
    return [
      {
        name: 'review_publish',
        description: '把当前轮的最终结论发布为一条新的 PR 评论（等同于审查面板的「发布」按钮）。默认全量选中；传 includeIds 只发布列出的条目（id 见 review_get_round 的结论条目）。会真实写入代码平台，用户明确要求发布时才调用；同一轮同一版本重复发布需要 force。若用户没说清发布范围、或是否要追加一条重复评论，先用 ask_user_question 列出候选让用户选，不要猜。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            number: numberProperty,
            force: { type: 'boolean', description: '同一轮同一结论版本已发布过时，是否仍然追加一条评论。' },
            includeIds: {
              type: 'array',
              items: { type: 'string' },
              description: '只发布这些阻塞项/修改建议的 id（来自 review_get_round 的结论条目）；省略或空数组外的省略即全量。',
            },
          },
        },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          if (isReviewRunnerAgent(record, exec.agent)) {
            throw toolError(TOOL_ERROR.conflict, '审查 Agent 不能发布评论；发布只能由用户在主对话明确触发。');
          }
          const includeIds = Array.isArray(args.includeIds)
            ? args.includeIds.filter((id) => typeof id === 'string' && id !== '')
            : null;
          const result = await publishReviewComment(record, {
            force: args.force === true,
            includeIds,
          });
          const url = typeof result.comment?.url === 'string' ? result.comment.url : '';
          return toolText([
            `已发布审查评论：PR #${record.number} 第 ${record.round ?? 1} 轮（版本 v${latestSnapshotOf(record)?.version ?? '?'}）`,
            url === '' ? '' : `评论链接：${url}`,
            `已发布评论总数：${Array.isArray(result.published) ? result.published.length : 0}`,
            includeIds === null ? '' : `本次仅纳入 ${includeIds.length} 条勾选条目（其余未发布）。`,
          ]);
        },
      },
      {
        name: 'review_get_links',
        description: '返回该 PR 的代码平台链接与最新一条审查评论链接，用于「在代码平台打开 / 查看评论」。',
        parameters: { type: 'object', additionalProperties: false, properties: { number: numberProperty } },
        output: textOutput,
        async execute(args, exec) {
          const record = requireToolReview(exec.agent, args.number);
          const links = reviewLinksOf(record);
          return toolText([
            `PR #${record.number} · ${record.pull?.title ?? ''}`,
            links.pullUrl === '' ? 'PR 链接：无' : `代码平台：${links.pullUrl}`,
            links.latestCommentUrl === '' ? '最新审查评论：还没有发布过评论' : `最新审查评论：${links.latestCommentUrl}`,
            `已发布评论：${allPublished(record).length} 条`,
          ]);
        },
      },
    ];
  }

  /** Register the review tools on the context that carries a tool registry (root or agent). */
  function registerReviewTools(ownerCtx) {
    const toolsService = ownerCtx.get('tools') ?? ownerCtx.tools;
    if (toolsService === undefined || toolsService === null || typeof toolsService.register !== 'function') return;
    const numberProperty = {
      type: 'integer',
      description: 'PR 编号；省略时使用当前会话在审查面板打开的 PR（没有绑定时取最近一次审查的 PR）。',
    };
    const textOutput = {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    };
    const definitions = [
      ...readOnlyToolDefinitions(numberProperty, textOutput),
      ...agentReviewToolDefinitions(numberProperty, textOutput),
      ...testToolDefinitions(numberProperty, textOutput),
      ...writeToolDefinitions(numberProperty, textOutput),
      ...actionToolDefinitions(numberProperty, textOutput),
    ];
    ownerCtx.effect(() => {
      const disposers = [];
      for (const definition of definitions) {
        // Tool calls arrive outside any HTTP request: scope them to the bucket of the record
        // the calling session is bound to, so review_* sees its own repository's state.
        const wrapped = {
          ...definition,
          execute(args, exec) {
            return bucketScope.run(bucketForAgent(exec?.agent), () => definition.execute(args, exec));
          },
        };
        try {
          const dispose = toolsService.register(wrapped);
          if (typeof dispose === 'function') disposers.push(dispose);
        } catch (error) {
          console.warn(`[pr-review] 注册工具 ${definition.name} 失败`, error);
        }
      }
      return () => {
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            // registration cleanup is best-effort during unload
          }
        }
      };
    }, 'pr-review: review tools');
  }

  // The registry is a root service in some profiles; the Web composition mounts tools on each
  // agent instead, so register there through agent/created and let the agent own the lifetime.
  if (ctx.get('tools') !== undefined) {
    registerReviewTools(ctx);
  } else {
    ctx.on('agent/created', ({ agent }) => {
      if (agent === undefined || agent === null || agent.ctx === undefined) return;
      registerReviewTools(agent.ctx);
    });
  }

  // Steer the model to the local-data workflow: the platform comment is a render of the panel
  // data, so edits belong in review_* before publishing, not in published comments.
  const systemPrompt = ctx.get('systemPrompt');
  if (systemPrompt !== undefined && systemPrompt !== null && typeof systemPrompt.section === 'function') {
    try {
      systemPrompt.section({
        name: 'pr-review: review-data',
        order: 60,
        text: loadPrompt('review-data'),
      });
    } catch (error) {
      console.warn('[pr-review] 注册提示词段落失败', error);
    }
  }

  // The panel's snapshot is runtime context, not a pushed message: the host renders contributed
  // context into the user-role snapshot it owns, dedupes unchanged sections, and supersedes the
  // previous one, which is what keeps "这个文件" pointing at what the reviewer sees right now.
  if (systemPrompt !== undefined && systemPrompt !== null && typeof systemPrompt.context === 'function') {
    try {
      systemPrompt.context({
        name: 'pr-review: focus',
        order: CONTEXT_ORDER,
        interpolate: false,
        text: (context) => reviewContextText(context?.session?.id ?? agentSessionId(context?.agent)),
      });
    } catch (error) {
      console.warn('[pr-review] 注册运行时上下文失败', error);
    }
  }

  /** Read the optional panel focus fields a client reports alongside the active PR. */
  function focusOfBody(body) {
    if (body === null || typeof body !== 'object') return null;
    return {
      view: body.view === 'file' ? 'file' : 'overview',
      path: typeof body.path === 'string' ? body.path : '',
      pane: body.pane === 'analysis' ? 'analysis' : 'diff',
      round: Number.isInteger(body.round) && body.round > 0 ? body.round : 0,
    };
  }

  // The panel reports the PR it shows so tools default to what the reviewer is reading, and so
  // the runtime-context snapshot follows the panel; see `pr-review: focus` above.
  route(`${PREFIX}/active`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
      const number = Number(body?.number);
      if (sessionId === '') {
        sendError(res, 400, 'bad-request', 'sessionId is required');
        return;
      }
      const focus = focusOfBody(body);
      if (Number.isInteger(number) && number > 0) {
        activeReviewBySession.set(sessionId, { repoKey: currentBucket().repoKey, number });
        recordReviewFocus(sessionId, focus);
      } else {
        activeReviewBySession.delete(sessionId);
        focusBySession.delete(sessionId);
      }
      sendJson(res, 200, { ok: true, active: Number.isInteger(number) && number > 0 ? number : null });
    },
  });

  // View/file changes update the recorded focus; the host re-reads it on the next step.
  route(`${PREFIX}/focus`, {
    POST: async (req, res) => {
      await ensureRepoFor(req);
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
      const number = Number(body?.number);
      if (sessionId === '' || !Number.isInteger(number) || number <= 0) {
        sendError(res, 400, 'bad-request', 'sessionId and number are required');
        return;
      }
      // Focus is also a binding report: a late `/active` release must not leave the panel
      // invisible to the agent, so a focus event re-binds the session to the PR on screen.
      activeReviewBySession.set(sessionId, { repoKey: currentBucket().repoKey, number });
      recordReviewFocus(sessionId, focusOfBody(body));
      sendJson(res, 200, { ok: true, active: number });
    },
  });

  // ---------- lifecycle ----------

  void sweepOrphanReviewWorktrees().catch((error) => {
    console.warn('[pr-review] 启动时清理遗留 PR head 工作区失败', error);
  });
  initialBucket.loaded = loadCache(initialBucket);
  void initialBucket.loaded.then(() => refreshPullsIn(initialBucket));

  ctx.effect(() => {
    pollActive = true;
    for (const bucket of repoBuckets.values()) {
      bucket.created = false;
      scheduleBucketPoll(bucket);
    }
    return () => {
      pollActive = false;
      for (const bucket of [...pollTimers.keys()]) clearPollTimer(bucket);
    };
  }, 'pr-review: poll open pull requests');

  ctx.effect(() => () => {
    // Synchronous flush for every repository: teardown may be the last turn the event loop gets.
    for (const bucket of repoBuckets.values()) {
      if (bucket.saveTimer !== null) {
        clearTimeout(bucket.saveTimer);
        bucket.saveTimer = null;
      }
      saveNowSync(bucket);
    }
  }, 'pr-review: flush cache on unload');

  console.log(initialProvider.repo === ''
    ? '[pr-review] ready: 未配置仓库，等待工作区会话从 git origin 识别（也可在插件配置中填写 baseUrl/repo）'
    : `[pr-review] ready: ${initialProvider.label} → ${initialProvider.baseUrl}`);
}
