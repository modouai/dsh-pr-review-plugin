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

/**
 * 口径 / 取舍 / 语义待定这类问题是在问「按哪种规则实现」，不是可复现的行为缺陷：
 * 一律降为 suggest。block 只留给能指出「什么输入会坏、坏在哪一行」的问题。
 */
const DECISION_AS_BLOCK = /(口径|取舍).{0,16}(不明确|待定|待确认|请.{0,6}(明确|确认|决定|拍板))|请.{0,8}(明确|确认|决定|拍板).{0,8}(口径|取舍|语义)|先.{0,2}定(口径|语义)/;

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

/** 「路径:行」或「路径:起-止」引用（block 证据与 resolutions 证据共用）。 */
const CITATION_PATTERN = /([A-Za-z0-9_@./+~-]+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?/g;
const SNIPPET_PATTERN = /`([^`]{4,400})`/g;

/** 把一段证据文本拆成「路径:行」引用与反引号代码片段。 */
export function evidencePartsOf(text) {
  const source = typeof text === 'string' ? text : '';
  const citations = [];
  for (const match of source.matchAll(CITATION_PATTERN)) {
    const start = Number(match[2]);
    if (!Number.isInteger(start) || start <= 0) continue;
    const end = match[3] === undefined ? start : Number(match[3]);
    citations.push({
      file: match[1],
      start,
      end: Number.isInteger(end) && end > start ? end : start,
    });
  }
  const snippets = [...source.matchAll(SNIPPET_PATTERN)].map((match) => match[1]);
  return { citations, snippets };
}

/** 路径比较：忽略 ./ 与反斜杠，允许一侧带目录前缀。 */
export function samePath(left, right) {
  const normalize = (value) => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const a = normalize(left);
  const b = normalize(right);
  if (a === '' || b === '') return false;
  if (a === b) return true;
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** 引用是否覆盖某一行；行号 0（不定位）视为覆盖。 */
export function citationCovers(citation, line) {
  if (!Number.isInteger(line) || line <= 0) return true;
  return citation.start <= line && line <= citation.end;
}

/** Collapse whitespace to single spaces and trim: the comparable form of code snippets. */
function squashText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** 片段是否真实出现在文件内容里（空白归一化后比较）：贴不出来就是没读过代码。 */
export function snippetInContent(content, snippet) {
  const needle = squashText(snippet);
  if (needle.length < 4) return false;
  return squashText(content).includes(needle);
}

/**
 * 片段是否出现在引用的行范围里：证据必须贴在它声称读到的那几行上，不能拿文件别处
 * 的真实代码冒充（#858 的误报就是把读写分支的 splice 说成只读分支的）。
 */
export function snippetInLines(content, snippet, start, end) {
  const lines = String(content ?? '').split('\n');
  const from = Number.isInteger(start) && start > 0 ? start : 1;
  const to = Number.isInteger(end) && end >= from ? end : from;
  return snippetInContent(lines.slice(from - 1, to).join('\n'), snippet);
}

/** Same normalization as snippet matching, remembering which source line each char came from. */
function squashWithLines(content) {
  const lines = String(content ?? '').split('\n');
  const chars = [];
  const lineOf = [];
  let started = false;
  let pendingSpace = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (let col = 0; col < line.length; col += 1) {
      const ch = line[col];
      if (/\s/.test(ch)) {
        if (started) pendingSpace = true;
        continue;
      }
      if (pendingSpace) {
        chars.push(' ');
        lineOf.push(index + 1);
        pendingSpace = false;
      }
      chars.push(ch);
      lineOf.push(index + 1);
      started = true;
    }
    if (started) pendingSpace = true;
  }
  return { text: chars.join(''), lineOf };
}

/** Every line range where `snippet` occurs in `content` (whitespace-insensitive). */
export function locateSnippetLines(content, snippet) {
  const needle = squashText(snippet);
  if (needle.length < 4) return [];
  const { text, lineOf } = squashWithLines(content);
  if (text.length < needle.length) return [];
  const found = [];
  let from = 0;
  while (from <= text.length - needle.length) {
    const at = text.indexOf(needle, from);
    if (at === -1) break;
    found.push({ start: lineOf[at], end: lineOf[at + needle.length - 1] });
    from = at + 1;
  }
  return found;
}

const EVIDENCE_TOKEN_PATTERN = /([A-Za-z0-9_@./+~-]+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?|`([^`]{4,400})`/g;

/** Citations and quoted snippets in text order with their character offsets. */
function evidenceTokensOf(text) {
  const source = typeof text === 'string' ? text : '';
  const tokens = [];
  for (const match of source.matchAll(EVIDENCE_TOKEN_PATTERN)) {
    if (match[4] !== undefined) {
      tokens.push({ kind: 'snippet', value: match[4], index: match.index, length: match[0].length });
      continue;
    }
    const start = Number(match[2]);
    if (!Number.isInteger(start) || start <= 0) continue;
    const rawEnd = match[3] === undefined ? start : Number(match[3]);
    tokens.push({
      kind: 'citation',
      file: match[1],
      start,
      end: Number.isInteger(rawEnd) && rawEnd > start ? rawEnd : start,
      index: match.index,
      length: match[0].length,
    });
  }
  return tokens;
}

/**
 * Deterministic re-anchor of one finding against the file's current content.
 *
 * - `ok`: a quoted snippet (paired with its nearest citation for the same file) still lies
 *   inside the cited range.
 * - `moved`: the snippet exists elsewhere in the file; the line (preserving its offset in
 *   the old citation) and the citation text in `problem` are moved onto the snippet.
 * - `missing`: the cited file has quoted snippets, but none of them is in the content.
 * - `skipped`: nothing to anchor (whole-PR finding, line 0, no same-file citation pair, no content).
 */
export function reanchorFinding(finding, content) {
  if (finding === null || typeof finding !== 'object') return { status: 'skipped' };
  const file = typeof finding.file === 'string' ? finding.file : '';
  const line = Number.isInteger(finding.line) && finding.line > 0 ? finding.line : 0;
  if (file === '' || line === 0) return { status: 'skipped' };
  if (typeof content !== 'string' || content === '') return { status: 'skipped' };
  const tokens = evidenceTokensOf(finding.problem);
  const citations = tokens.filter((token) => token.kind === 'citation');
  const snippets = tokens.filter((token) => token.kind === 'snippet');
  if (citations.length === 0 || snippets.length === 0) return { status: 'skipped' };
  if (!citations.some((citation) => samePath(citation.file, file))) return { status: 'skipped' };
  const pairs = [];
  for (const snippet of snippets) {
    let nearest = null;
    let best = Number.POSITIVE_INFINITY;
    for (const citation of citations) {
      const distance = Math.abs(citation.index - snippet.index);
      if (distance < best) {
        best = distance;
        nearest = citation;
      }
    }
    if (nearest !== null && samePath(nearest.file, file)) pairs.push({ snippet, citation: nearest });
  }
  if (pairs.length === 0) return { status: 'skipped' };
  let moved = null;
  for (const pair of pairs) {
    const occurrences = locateSnippetLines(content, pair.snippet.value);
    if (occurrences.length === 0) continue;
    for (const occurrence of occurrences) {
      // Still inside the cited range: the current line is valid.
      if (occurrence.start <= pair.citation.end && occurrence.end >= pair.citation.start) {
        return { status: 'ok' };
      }
      const offset = Math.max(0, line - pair.citation.start);
      const span = Math.max(0, occurrence.end - occurrence.start);
      const target = occurrence.start + Math.min(offset, span);
      const distance = Math.abs(target - line);
      if (moved === null || distance < moved.distance) moved = { distance, occurrence, target, pair };
    }
  }
  if (moved === null) return { status: 'missing' };
  const occurrence = moved.occurrence;
  const range = occurrence.end > occurrence.start ? `${occurrence.start}-${occurrence.end}` : String(occurrence.start);
  const replacement = `${moved.pair.citation.file}:${range}`;
  const problem = typeof finding.problem === 'string'
    ? `${finding.problem.slice(0, moved.pair.citation.index)}${replacement}${finding.problem.slice(moved.pair.citation.index + moved.pair.citation.length)}`
    : finding.problem;
  return { status: 'moved', line: moved.target, problem };
}

/** 结论前复核：file finding 的 block 必须点名自己的文件、行号被引用范围覆盖，并贴有代码片段。 */
export function blockEvidenceProblem(finding) {
  if (finding?.severity !== 'block' || finding.file === '') return null;
  const { citations, snippets } = evidencePartsOf(finding.problem);
  const cites = citations.filter((citation) => samePath(citation.file, finding.file));
  if (cites.length === 0) {
    return `必须在 problem 里写「${finding.file}${finding.line > 0 ? `:${finding.line}` : ''}」`;
  }
  const line = Number.isInteger(finding.line) && finding.line > 0 ? finding.line : 0;
  if (line > 0 && !cites.some((citation) => citationCovers(citation, line))) {
    return `引用行范围没有覆盖 finding 行号 ${finding.file}:${line}`;
  }
  if (snippets.length === 0) return '必须用反引号贴出该文件里真实存在的代码片段';
  return null;
}

/** 撞上已否决墓碑：同 id，或同文件同 problem（规范化后）。 */
export function dismissedCollision(finding, dismissed) {
  return (Array.isArray(dismissed) ? dismissed : []).find((item) => {
    if (item === null || typeof item !== 'object') return false;
    if (item.id === finding?.id) return true;
    const left = String(item.file ?? '');
    const right = String(finding?.file ?? '');
    if (left !== right) return false;
    return normalizeProblem(item.problem) === normalizeProblem(finding?.problem);
  });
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
  if (input.severity === 'block' && DECISION_AS_BLOCK.test(`${problem} ${fix}`)) {
    throw new ModelError('口径 / 取舍类问题不能报 block：请改成 suggest，并写清需要确认什么；block 只用于可复现的行为缺陷。');
  }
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

/** Sort findings for the default entry list: severity, reading order, line, id. */
function defaultEntryOrder(findings, order) {
  const rank = new Map((Array.isArray(order) ? order : []).map((item, index) => [item.file, index]));
  const weight = (severity) => (severity === 'block' ? 0 : 1);
  return [...(Array.isArray(findings) ? findings : [])]
    .sort((a, b) => weight(a.severity) - weight(b.severity)
      || (rank.get(a.file) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.file) ?? Number.MAX_SAFE_INTEGER)
      || a.line - b.line
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Validate explicit entries: existing finding id, no duplicate id. */
export function validateEntries(entries, findings) {
  if (entries !== null && entries !== undefined && !Array.isArray(entries)) {
    throw new ModelError('entries 必须是数组或 null');
  }
  const ids = new Set((Array.isArray(findings) ? findings : []).map((item) => item.id));
  const seen = new Set();
  const output = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== 'object') throw new ModelError('entries 每条必须是对象');
    if (typeof entry.findingId !== 'string' || !ids.has(entry.findingId)) {
      throw new ModelError(`entries 引用了不存在的 findingId：${String(entry.findingId)}`);
    }
    if (seen.has(entry.findingId)) throw new ModelError(`entries 重复引用 findingId：${entry.findingId}`);
    seen.add(entry.findingId);
    if (entry.text !== undefined && (typeof entry.text !== 'string' || entry.text.length > MAX_TEXT_CHARS)) {
      throw new ModelError(`entries.text 必须是字符串且不超过 ${MAX_TEXT_CHARS} 字`);
    }
    if (entry.hidden !== undefined && typeof entry.hidden !== 'boolean') {
      throw new ModelError('entries.hidden 必须是布尔值');
    }
    output.push({
      findingId: entry.findingId,
      ...(typeof entry.text === 'string' ? { text: entry.text } : {}),
      ...(entry.hidden === true ? { hidden: true } : {}),
    });
  }
  return output;
}

/**
 * Resolve the conclusion's entry list against the current findings.
 * `entries === null` means the default full list; an array is explicit order/overrides.
 */
export function resolveEntries(conclusion, findings, order = []) {
  const list = Array.isArray(findings) ? findings : [];
  const byId = new Map(list.map((item) => [item.id, item]));
  let entries;
  if (conclusion?.entries === null || conclusion?.entries === undefined) {
    entries = defaultEntryOrder(list, order).map((item) => ({ findingId: item.id }));
  } else {
    entries = validateEntries(conclusion.entries, list);
  }
  const resolved = entries.map((entry) => {
    const finding = byId.get(entry.findingId);
    return {
      finding,
      findingId: entry.findingId,
      text: typeof entry.text === 'string' ? entry.text : finding.problem,
      hidden: entry.hidden === true,
    };
  });
  return {
    all: resolved,
    blockers: resolved.filter((item) => item.finding.severity === 'block'),
    suggestions: resolved.filter((item) => item.finding.severity === 'suggest'),
  };
}

/** The conclusion page and the published comment render from this resolved view. */
export function conclusionViewOf(conclusion, findings, order = []) {
  const resolved = resolveEntries(conclusion, findings, order);
  return {
    verdict: verdictOf(findings),
    summary: typeof conclusion?.summary === 'string' ? conclusion.summary : '',
    nextSteps: Array.isArray(conclusion?.nextSteps) ? [...conclusion.nextSteps] : [],
    all: resolved.all,
    blockers: resolved.blockers,
    suggestions: resolved.suggestions,
  };
}

/** Validate the current round's per-previous-finding judgements. */
export function validateResolutions(resolutions, baselineFindings, currentFindings) {
  const baseline = new Set((Array.isArray(baselineFindings) ? baselineFindings : []).map((item) => item.id));
  const current = new Set((Array.isArray(currentFindings) ? currentFindings : []).map((item) => item.id));
  const seen = new Set();
  const output = [];
  for (const item of Array.isArray(resolutions) ? resolutions : []) {
    if (item === null || typeof item !== 'object') throw new ModelError('resolutions 每条必须是对象');
    if (!baseline.has(item.previousFindingId)) {
      throw new ModelError(`previousFindingId 不在上一轮 baseline：${String(item.previousFindingId)}`);
    }
    if (seen.has(item.previousFindingId)) throw new ModelError(`resolutions 重复 previousFindingId：${item.previousFindingId}`);
    seen.add(item.previousFindingId);
    if (!RESOLUTION_STATUSES.includes(item.status)) {
      throw new ModelError(`resolution status 必须是 fixed / still-open / undetermined：${String(item.status)}`);
    }
    if (item.currentFindingId !== undefined && !current.has(item.currentFindingId)) {
      throw new ModelError(`currentFindingId 不存在：${String(item.currentFindingId)}`);
    }
    if (item.status === 'still-open' && typeof item.currentFindingId !== 'string') {
      throw new ModelError('still-open 必须关联 currentFindingId');
    }
    if (item.status !== 'still-open' && item.currentFindingId !== undefined) {
      throw new ModelError(`${item.status} 不能携带 currentFindingId`);
    }
    if (item.evidence !== undefined && typeof item.evidence !== 'string') {
      throw new ModelError('evidence 必须是字符串');
    }
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : '';
    if (evidence.length > MAX_EVIDENCE_CHARS) throw new ModelError(`evidence 超过 ${MAX_EVIDENCE_CHARS} 字`);
    // 复审的结论必须建立在「重读当前 head」上：判定已修或仍存在，都要交出读到的位置
    // 与代码片段。否则上一轮的误报会原样复制到本轮（#858 第四轮实证）。
    if (item.status !== 'undetermined' && evidence === '') {
      throw new ModelError(`${item.status} 必须带 evidence：写「路径:行」并用反引号引用你在当前 head 读到的真实代码`);
    }
    output.push({
      previousFindingId: item.previousFindingId,
      status: item.status,
      ...(typeof item.currentFindingId === 'string' ? { currentFindingId: item.currentFindingId } : {}),
      ...(evidence === '' ? {} : { evidence }),
    });
  }
  return output;
}

/** Previous baseline + resolutions -> resolved / stillOpen / undetermined / new. */
export function deltaOf({ baselineRound, baselineFindings, resolutions, currentFindings }) {
  if (!Number.isInteger(baselineRound) || baselineRound <= 0) return null;
  const baseline = Array.isArray(baselineFindings) ? baselineFindings : [];
  const current = Array.isArray(currentFindings) ? currentFindings : [];
  const list = Array.isArray(resolutions) ? resolutions : [];
  const byPrevious = new Map(list.map((item) => [item.previousFindingId, item]));
  const resolved = [];
  const stillOpen = [];
  const undetermined = [];
  for (const finding of baseline) {
    const resolution = byPrevious.get(finding.id);
    if (resolution === undefined || resolution.status === 'undetermined') {
      undetermined.push(finding);
      continue;
    }
    if (resolution.status === 'fixed') {
      resolved.push(finding);
      continue;
    }
    stillOpen.push({ ...finding, currentFindingId: resolution.currentFindingId ?? null });
  }
  const linked = new Set(
    list
      .map((item) => item.currentFindingId)
      .filter((id) => typeof id === 'string'),
  );
  const newFindings = current.filter((item) => !linked.has(item.id));
  return { baselineRound, resolved, stillOpen, undetermined, newFindings };
}

/** The newest snapshot of the current round, or null. */
export function latestSnapshotOf(record) {
  const round = record?.rounds?.[record.rounds.length - 1];
  return round?.snapshots?.[round.snapshots.length - 1] ?? null;
}

/** True when any canonical object changed after the latest snapshot. */
export function staleOf(record) {
  const snapshot = latestSnapshotOf(record);
  if (snapshot === null) return false;
  const latest = Math.max(
    record.findingsUpdatedAt ?? 0,
    record.analysesUpdatedAt ?? 0,
    record.reportUpdatedAt ?? 0,
    record.conclusionUpdatedAt ?? 0,
  );
  return latest > snapshot.createdAt;
}

/** Freeze one immutable conclusion version. `now` is injectable for tests. */
export function freezeSnapshot({ findings, report, conclusion, coverage, resolutions, source, previousVersion, now = Date.now() }) {
  return {
    version: (previousVersion?.version ?? 0) + 1,
    createdAt: now,
    source: source === 'human' ? 'human' : 'model',
    findings: JSON.parse(JSON.stringify(Array.isArray(findings) ? findings : [])),
    report: JSON.parse(JSON.stringify(report ?? { summary: '', order: [] })),
    conclusion: JSON.parse(JSON.stringify(conclusion ?? { summary: '', nextSteps: [], entries: null })),
    verdict: verdictOf(findings),
    coverage: JSON.parse(JSON.stringify(coverage ?? { analyzed: 0, total: 0, unanalyzed: [] })),
    resolutions: JSON.parse(JSON.stringify(Array.isArray(resolutions) ? resolutions : [])),
  };
}

/** Every published comment across every round, in round order. */
export function allPublished(record) {
  return (Array.isArray(record?.rounds) ? record.rounds : [])
    .flatMap((round) => (Array.isArray(round?.published) ? round.published : []));
}

/** The current round's author feedback (raw comments), or null. */
export function currentFeedback(record) {
  const round = record?.rounds?.[record.rounds.length - 1];
  return round?.feedback ?? null;
}
