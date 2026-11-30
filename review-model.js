/**
 * Pure review data model: one finding list, derived verdict, conclusion entries,
 * round snapshots, delta and stale. No I/O, no host imports.
 */

export const SEVERITIES = Object.freeze(['block', 'suggest']);
export const RESOLUTION_STATUSES = Object.freeze(['fixed', 'still-open', 'undetermined']);
export const MAX_PROBLEM_CHARS = 500;
export const MAX_FIX_CHARS = 1000;
export const MAX_TEXT_CHARS = 500;
export const MAX_EVIDENCE_CHARS = 500;

export class ModelError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModelError';
  }
}

/** Lowercase, collapse whitespace, trim: the comparable form of a problem statement. */
export function normalizeProblem(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Stable content id: same file + same normalized problem -> same id. */
export function findingId(file, problem) {
  const seed = `${file ?? ''}\u0000${normalizeProblem(problem)}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `f-${hash.toString(16).padStart(8, '0').slice(0, 8)}`;
}

/**
 * Validate one incoming finding. `changedFiles` is a Set of changed paths.
 * `id` stays null until matchFindings assigns or reuses one.
 */
export function validateFinding(input, changedFiles) {
  if (input === null || typeof input !== 'object') throw new ModelError('finding 必须是对象');
  if (input.file !== undefined && input.file !== null && typeof input.file !== 'string') {
    throw new ModelError(`file 必须是字符串：${String(input.file)}`);
  }
  const file = typeof input.file === 'string' ? input.file.trim() : '';
  if (file !== '' && !changedFiles.has(file)) {
    throw new ModelError(`file 不在变更文件里：${file}`);
  }
  if (!SEVERITIES.includes(input.severity)) {
    throw new ModelError(`severity 必须是 block 或 suggest：${String(input.severity)}`);
  }
  const problem = typeof input.problem === 'string' ? input.problem.trim() : '';
  if (problem === '') throw new ModelError('problem 不能为空');
  if (problem.length > MAX_PROBLEM_CHARS) throw new ModelError(`problem 超过 ${MAX_PROBLEM_CHARS} 字`);
  const fix = typeof input.fix === 'string' ? input.fix.trim() : '';
  if (fix.length > MAX_FIX_CHARS) throw new ModelError(`fix 超过 ${MAX_FIX_CHARS} 字`);
  const line = Number.isInteger(input.line) && input.line >= 0 ? input.line : 0;
  return {
    id: typeof input.id === 'string' && input.id !== '' ? input.id : null,
    file,
    line,
    severity: input.severity,
    problem,
    fix,
  };
}

/** 0..1 similarity; identical normalized text scores 1. Kept local to avoid a dependency on llm.js. */
function similarity(left, right) {
  const a = normalizeProblem(left);
  const b = normalizeProblem(right);
  if (a === '' || b === '') return a === b ? 1 : 0;
  if (a === b) return 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  let previous = new Array(cols);
  let current = new Array(cols);
  for (let j = 0; j < cols; j += 1) previous[j] = j;
  for (let i = 1; i < rows; i += 1) {
    current[0] = i;
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return 1 - previous[cols - 1] / Math.max(a.length, b.length);
}

/**
 * Assign stable ids to one file's incoming findings.
 * Order: explicit id -> exact normalized problem -> best similarity >= 0.62 -> new id.
 */
export function matchFindings(existing, incoming, changedFiles, file) {
  if (typeof file !== 'string') throw new ModelError('matchFindings 需要文件作用域');
  const pool = (Array.isArray(existing) ? existing : []).filter((item) => item.file === file);
  const used = new Set();
  const byId = new Map();
  const byProblem = new Map();
  for (const item of pool) {
    byId.set(item.id, item);
    const key = `${item.file}\u0000${normalizeProblem(item.problem)}`;
    if (!byProblem.has(key)) byProblem.set(key, []);
    byProblem.get(key).push(item);
  }
  const seenProblems = new Set();
  return (Array.isArray(incoming) ? incoming : []).map((raw) => {
    const candidate = validateFinding(raw, changedFiles);
    if (candidate.file !== file) throw new ModelError(`finding 的 file 与作用域不一致：${candidate.file}`);
    const key = `${candidate.file}\u0000${normalizeProblem(candidate.problem)}`;
    if (seenProblems.has(key)) throw new ModelError(`同一次写入内重复的 finding：${candidate.problem}`);
    seenProblems.add(key);
    let match = null;
    if (candidate.id !== null && byId.has(candidate.id) && !used.has(candidate.id)) {
      match = byId.get(candidate.id);
    }
    if (match === null) {
      const bucket = byProblem.get(key) ?? [];
      match = bucket.find((item) => !used.has(item.id)) ?? null;
    }
    if (match === null) {
      let best = null;
      let bestScore = 0;
      for (const item of pool) {
        if (used.has(item.id)) continue;
        const score = similarity(item.problem, candidate.problem);
        if (score >= 0.62 && score > bestScore) {
          best = item;
          bestScore = score;
        }
      }
      match = best;
    }
    if (match !== null) {
      used.add(match.id);
      return { ...candidate, id: match.id };
    }
    return { ...candidate, id: findingId(candidate.file, candidate.problem) };
  });
}

/** block > suggest > pass. */
export function verdictOf(findings) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.some((item) => item?.severity === 'block')) return 'block';
  if (list.some((item) => item?.severity === 'suggest')) return 'suggest';
  return 'pass';
}

/** One verdict per changed file; whole-PR findings (file '') never leak into a file. */
export function fileVerdictsOf(findings, files) {
  const result = {};
  for (const file of Array.isArray(files) ? files : []) {
    const path = typeof file === 'string' ? file : file?.path;
    if (typeof path !== 'string') continue;
    result[path] = verdictOf((Array.isArray(findings) ? findings : []).filter((item) => item.file === path));
  }
  return result;
}

/** analyzed = done analyses; unanalyzed = changed files without a done analysis. */
export function coverageOf(analyses, files) {
  const map = analyses instanceof Map ? analyses : new Map();
  const list = Array.isArray(files) ? files : [];
  let analyzed = 0;
  const unanalyzed = [];
  for (const file of list) {
    const path = typeof file === 'string' ? file : file?.path;
    if (typeof path !== 'string') continue;
    if (map.get(path)?.status === 'done') analyzed += 1;
    else unanalyzed.push(path);
  }
  return { analyzed, total: list.length, unanalyzed };
}
