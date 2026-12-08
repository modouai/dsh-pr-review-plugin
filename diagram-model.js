/**
 * Change-diagram model: the materiality gate, the DiagramSpec contract and its validation,
 * the submission-level validation around the views, the derived change list, the
 * round-completion check and the restore-time sanitizing. Pure functions, no host imports.
 *
 * A diagram orients the reviewer — what changed and where it propagates — and is never a
 * verdict. Every changed element cites a line the PR diff actually shows.
 */

import { diffHunkRanges } from './diff.js';

export const DIAGRAM_TYPES = Object.freeze(['architecture', 'sequence', 'erd']);
export const CHANGE_STATUSES = Object.freeze(['added', 'modified', 'removed']);
export const EDGE_KINDS = Object.freeze(['sync', 'async', 'return']);

/** Upper bounds of one diagram; they keep a submission small enough to read and render. */
export const DIAGRAM_LIMITS = Object.freeze({
  maxViews: 4,
  maxNodes: 24,
  maxEdges: 48,
  maxGroups: 6,
  maxInputChars: 40000,
  maxReasonChars: 600,
});

export const DIAGRAM_STATUSES = Object.freeze(['pending', 'running', 'done', 'not-applicable', 'error']);

const NODE_ID = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
/** Verdict words, matched as written: English in capitals, Chinese as whole phrases. */
const VERDICT = /\b(?:SAFE|LOW RISK|MERGEABLE|NO IMPACT|VERIFIED PR)\b|可以合并|可合并|无风险|没有影响/;

/** A validation failure; `where` names the offending element, e.g. `views/flow/nodes[3]（ledger）`. */
export class DiagramError extends Error {
  constructor(message, where = '') {
    super(message);
    this.name = 'DiagramError';
    this.where = where;
  }
}

const fail = (message, where) => {
  throw new DiagramError(message, where);
};

/** One text field: trimmed, bounded and free of verdict words. Empty when optional and absent. */
function textField(value, field, max, where, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(`${field} 不能为空`, where);
    return '';
  }
  if (typeof value !== 'string') fail(`${field} 必须是字符串`, where);
  const trimmed = value.trim();
  if (required && trimmed === '') fail(`${field} 不能为空`, where);
  if (trimmed.length > max) fail(`${field} 超过 ${max} 字（现在 ${trimmed.length} 字）`, where);
  const hit = VERDICT.exec(trimmed);
  if (hit !== null) fail(`${field} 含有判定字样「${hit[0]}」；变更图只做定向，不写可合并、无风险这类结论`, where);
  return trimmed;
}

function changeOf(value, where) {
  if (value === undefined || value === null || value === '') return undefined;
  if (!CHANGE_STATUSES.includes(value)) fail('change 必须是 added / modified / removed', where);
  return value;
}

function optionalFlag(value, field, where) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') fail(`${field} 必须是布尔值`, where);
  return value;
}

function idOf(value, where) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!NODE_ID.test(id) || id.length > 40) {
    fail('id 必须以字母开头，只含字母、数字、_、-，且不超过 40 字符', where);
  }
  return id;
}

/**
 * One change category per path. Order matters: lockfiles and tests come first (a fixture
 * under `tests/` is a test whatever its extension), then schema, docs and config. The
 * directory rules for docs and config are anchored at the repository root, so source code
 * under `src/config/` or `internal/docs/` stays code.
 */
export function classifyPath(filePath) {
  const raw = String(filePath ?? '');
  const target = raw.toLowerCase();
  const name = target.slice(target.lastIndexOf('/') + 1);
  const rawName = raw.slice(raw.lastIndexOf('/') + 1);
  const lockfile = /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb?|go\.sum)$/.test(name)
    || /\.lock$/.test(name);
  if (lockfile) return 'lockfile';
  const test = /(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)/.test(target)
    || /[._-](?:test|spec)(?:\.[^/]+|_[^/]*|$)/.test(target)
    || /(?:^|\/)test_[^/]*$/.test(target);
  if (test) return 'test';
  const schema = /(?:^|\/)schemas?(?:\/|$)/.test(target)
    || /(?:^|\/)schema\.(?:sql|rb|prisma)$/.test(target)
    || /\.schema\.(?:json|sql)$/.test(target)
    || (/(?:^|\/)migrations?(?:\/|$)/.test(target) && name.endsWith('.sql'))
    || /\.(?:proto|graphql|gql|prisma)$/.test(target);
  if (schema) return 'schema';
  const docs = /^(?:docs?|documentation)\//.test(target)
    || /\.(?:md|mdx|rst|txt|adoc)$/.test(target)
    || /^(?:LICEN[CS]E|NOTICE|COPYING)/.test(rawName)
    || /^(?:license|notice|copying)$/.test(name);
  if (docs) return 'docs';
  const config = /^(?:\.github|\.gitlab|config)\//.test(target)
    || /\.(?:json|ya?ml|toml|ini|conf|config|properties)$/.test(target)
    || /^\.(?:gitignore|gitattributes|editorconfig|npmrc|nvmrc|dockerignore)$/.test(name)
    || /^\.env(?:\..*)?$/.test(name)
    || /^\.[^/]*rc(?:\.[^/]+)?$/.test(name)
    || /^(?:Dockerfile|Makefile)(?:[.-][^/]*)?$/.test(rawName)
    || /^(?:dockerfile|makefile)$/.test(name);
  if (config) return 'config';
  return 'code';
}

/** Categories that never make a change material on their own. */
const SUPPORTING_CATEGORIES = ['docs', 'lockfile', 'test', 'config'];

/**
 * Whether a change is worth a diagram. The first matching row wins.
 * `files` are the review record's file entries ({ path, previousPath, status, additions, deletions }).
 */
export function assessMateriality(files) {
  const list = (Array.isArray(files) ? files : []).map((file) => {
    const additions = Number(file?.additions) || 0;
    const deletions = Number(file?.deletions) || 0;
    const renamed = file?.status === 'renamed'
      || (typeof file?.previousPath === 'string' && file.previousPath !== '' && file.previousPath !== file.path);
    return {
      category: classifyPath(file?.path),
      additions,
      deletions,
      pureRename: renamed && additions === 0 && deletions === 0,
      // No line counts at all: maybe binary, maybe empty or mode-only. Never let such a
      // file make the change look small.
      noLineCounts: additions === 0 && deletions === 0 && !renamed,
    };
  });
  const immaterial = (reason) => ({ decision: 'immaterial', reasons: [reason] });
  if (list.some((file) => file.category === 'schema' && !file.pureRename)) {
    return { decision: 'material', reasons: ['schema-change'] };
  }
  if (list.length === 0) return immaterial('no-changes');
  if (list.every((file) => SUPPORTING_CATEGORIES.includes(file.category))) {
    const categories = new Set(list.map((file) => file.category));
    if (categories.has('test')) return immaterial('only-tests-and-supporting-files');
    if (categories.has('config')) return immaterial('only-configuration-and-supporting-files');
    return immaterial('only-docs-and-lockfiles');
  }
  if (list.every((file) => file.pureRename)) return immaterial('rename-only');
  const changedLines = list.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  if (list.length <= 2 && changedLines < 40 && !list.some((file) => file.noLineCounts)) return immaterial('small-change');
  return { decision: 'material', reasons: ['material-change'] };
}

/** The evidence line must fall inside a hunk the PR diff shows for that file. */
function evidenceOf(raw, where, context) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('evidence 必须是对象 { path, line } 或 { path, baseLine }', where);
  }
  const filePath = typeof raw.path === 'string' ? raw.path.trim() : '';
  if (filePath === '') fail('evidence.path 不能为空', where);
  if (!context.changedFiles.has(filePath)) fail(`evidence.path 不是本次变更的文件：${filePath}`, where);
  const diff = context.diffFiles.get(filePath);
  if (diff === undefined || diff.binary === true || typeof diff.text !== 'string' || diff.text === '') {
    fail(`${filePath} 没有可核对的 diff，换一个有 diff 的变更文件作证据`, where);
  }
  const hasLine = raw.line !== undefined && raw.line !== null;
  const hasBaseLine = raw.baseLine !== undefined && raw.baseLine !== null;
  if (hasLine === hasBaseLine) fail('evidence 的 line 与 baseLine 必须给且只给一个（新增或修改用 line，删除用 baseLine）', where);
  const field = hasLine ? 'line' : 'baseLine';
  const side = hasLine ? 'head' : 'base';
  const value = raw[field];
  if (!Number.isInteger(value) || value < 1) fail(`evidence.${field} 必须是 ≥ 1 的整数`, where);
  let ranges = context.hunkCache?.get(filePath);
  if (ranges === undefined) {
    ranges = diffHunkRanges(diff.text);
    context.hunkCache?.set(filePath, ranges);
  }
  const shown = ranges[side];
  if (!shown.some(([start, end]) => value >= start && value <= end)) {
    if (shown.length === 0 && ranges[hasLine ? 'base' : 'head'].length > 0) {
      fail(`${filePath} 的 diff 只有${hasLine ? '旧' : '新'}侧的行；请改用 ${hasLine ? 'baseLine（旧侧行号）' : 'line（新侧行号）'}`, where);
    }
    const listed = shown.map(([start, end]) => `${start}–${end}`).join('、');
    fail(listed === ''
      ? `${filePath} 没有可核对的 diff，换一个有 diff 的变更文件作证据`
      : `evidence.${field} ${value} 不在该文件 diff 的${hasLine ? '新侧' : '旧侧'} hunk 范围内（${listed}）`, where);
  }
  return hasLine ? { path: filePath, line: value } : { path: filePath, baseLine: value };
}

/** The change mark and its evidence come together or not at all. `kind` names the element in errors. */
function changeAndEvidenceOf(element, at, context, kind) {
  const change = changeOf(element.change, at);
  const hasEvidence = element.evidence !== undefined && element.evidence !== null;
  if (change === undefined) {
    if (hasEvidence) fail(`没有 change 的${kind}不写 evidence`, at);
    return {};
  }
  if (!hasEvidence) fail(`带 change 的${kind}必须给 evidence，指向 PR diff 里可见的一行`, at);
  return { change, evidence: evidenceOf(element.evidence, at, context) };
}

/**
 * Validate one view's diagram against the DiagramSpec contract and the PR diff.
 * `context` is { diffFiles, changedFiles }. Returns the normalized spec: trimmed text,
 * absent optional fields left out.
 */
export function validateDiagram(raw, context, where = '') {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('图结构必须是对象', where);
  if (!DIAGRAM_TYPES.includes(raw.type)) fail(`type 必须是 ${DIAGRAM_TYPES.join(' / ')}`, where);
  const type = raw.type;
  const title = textField(raw.title, 'title', 80, where, { required: true });
  const caption = textField(raw.caption, 'caption', 300, where);
  if (!Array.isArray(raw.nodes)) fail('nodes 必须是数组', where);
  if (raw.nodes.length < 1 || raw.nodes.length > DIAGRAM_LIMITS.maxNodes) {
    fail(`节点数量须在 1–${DIAGRAM_LIMITS.maxNodes} 之间`, where);
  }
  if (!Array.isArray(raw.edges)) fail('edges 必须是数组', where);
  if (raw.edges.length > DIAGRAM_LIMITS.maxEdges) fail(`边不能超过 ${DIAGRAM_LIMITS.maxEdges} 条`, where);

  const groups = [];
  // An empty list is what a model emits for "no groups"; it counts as absent.
  if (raw.groups !== undefined && raw.groups !== null && raw.groups !== '') {
    if (!Array.isArray(raw.groups)) fail('groups 必须是数组', where);
    if (raw.groups.length > 0 && type !== 'architecture') fail('只有 architecture 使用 groups', where);
    if (raw.groups.length > DIAGRAM_LIMITS.maxGroups) fail(`groups 不能超过 ${DIAGRAM_LIMITS.maxGroups} 个`, where);
    const seen = new Set();
    raw.groups.forEach((group, index) => {
      const at = `${where}/groups[${index}]`;
      const id = idOf(group?.id, at);
      if (seen.has(id)) fail(`group id 重复：${id}`, at);
      seen.add(id);
      groups.push({ id, label: textField(group.label, 'label', 40, at, { required: true }) });
    });
  }
  const groupIds = new Set(groups.map((group) => group.id));

  const nodeIds = new Set();
  const nodes = raw.nodes.map((node, index) => {
    const id = idOf(node?.id, `${where}/nodes[${index}]`);
    const at = `${where}/nodes[${index}]（${id}）`;
    if (nodeIds.has(id)) fail(`节点 id 重复：${id}`, at);
    nodeIds.add(id);
    const next = { id, label: textField(node.label, 'label', 60, at, { required: true }) };
    const sublabel = textField(node.sublabel, 'sublabel', 80, at);
    if (sublabel !== '') next.sublabel = sublabel;
    const note = textField(node.note, 'note', 300, at);
    if (note !== '') next.note = note;
    Object.assign(next, changeAndEvidenceOf(node, at, context, '节点'));
    if (optionalFlag(node.emphasis, 'emphasis', at)) next.emphasis = true;
    if (node.group !== undefined && node.group !== null && typeof node.group !== 'string') fail('group 必须是字符串', at);
    const group = typeof node.group === 'string' ? node.group.trim() : '';
    if (group !== '') {
      if (type !== 'architecture') fail('只有 architecture 的节点使用 group', at);
      if (!groupIds.has(group)) fail(`group 引用了不存在的分组：${group}`, at);
      next.group = group;
    }
    return next;
  });

  const edges = raw.edges.map((edge, index) => {
    for (const end of ['from', 'to']) {
      if (typeof edge?.[end] !== 'string' || !nodeIds.has(edge[end].trim())) {
        fail(`${end} 引用了不存在的节点：${String(edge?.[end])}`, `${where}/edges[${index}]`);
      }
    }
    const from = edge.from.trim();
    const to = edge.to.trim();
    const at = `${where}/edges[${index}]（${from}→${to}）`;
    if (from === to && type !== 'sequence') fail('只有 sequence 允许自调用（from 与 to 相同）', at);
    const next = { from, to };
    const label = textField(edge.label, 'label', 40, at);
    if (label !== '') next.label = label;
    if (edge.kind !== undefined && edge.kind !== null && edge.kind !== '') {
      if (type !== 'sequence') fail('只有 sequence 的边使用 kind', at);
      if (!EDGE_KINDS.includes(edge.kind)) fail('kind 必须是 sync / async / return', at);
      next.kind = edge.kind;
    }
    Object.assign(next, changeAndEvidenceOf(edge, at, context, '边'));
    return next;
  });

  if (!nodes.some((node) => node.change !== undefined) && !edges.some((edge) => edge.change !== undefined)) {
    fail('至少一个节点或边要标 change；只有上下文的图没有意义', where);
  }

  return {
    type,
    title,
    ...(caption !== '' ? { caption } : {}),
    nodes,
    edges,
    ...(groups.length > 0 ? { groups } : {}),
  };
}

/**
 * Validate one review_update_diagram submission into what the round stores. Every view is
 * checked, so one round of repair can fix several broken views at once.
 */
export function validateDiagramInput(input, context) {
  const title = textField(input?.title, 'title', 160, 'title', { required: true });
  const summary = textField(input?.summary, 'summary', 1200, 'summary');
  const views = input?.views;
  if (!Array.isArray(views) || views.length < 1 || views.length > DIAGRAM_LIMITS.maxViews) {
    fail(`须有 1–${DIAGRAM_LIMITS.maxViews} 张视图`, 'views');
  }
  const seen = new Set();
  const problems = [];
  const cached = { ...context, hunkCache: new Map() };
  const validated = views.flatMap((view, index) => {
    try {
      const id = idOf(view?.id, `views[${index}]/id`);
      if (seen.has(id)) fail(`视图 id 重复：${id}`, `views[${index}]/id`);
      seen.add(id);
      if (!DIAGRAM_TYPES.includes(view.type)) fail(`type 必须是 ${DIAGRAM_TYPES.join(' / ')}`, `views[${index}]/type`);
      const at = `views/${id}`;
      const viewTitle = textField(view.title, 'title', 80, `${at}/title`, { required: true });
      const caption = textField(view.caption, 'caption', 300, `${at}/caption`);
      // Name the inner field first: a missing diagram.type would otherwise read as a wrong view.type.
      if (!DIAGRAM_TYPES.includes(view.diagram?.type)) {
        fail(`diagram.type 必须是 ${DIAGRAM_TYPES.join(' / ')}，与视图的 type 一致`, `${at}/diagram`);
      }
      const spec = validateDiagram(view.diagram, cached, at);
      if (spec.type !== view.type) fail(`diagram.type（${spec.type}）与视图 type（${view.type}）不一致`, `${at}/diagram`);
      return [{ id, type: view.type, title: viewTitle, caption, spec }];
    } catch (error) {
      if (!(error instanceof DiagramError)) throw error;
      problems.push(`${error.where}：${error.message}`);
      return [];
    }
  });
  if (problems.length > 0) fail(problems.join('\n'), '');
  return { title, summary, views: validated };
}

/** The not-applicable reason: required, bounded and free of verdict words. */
export function diagramReasonOf(value) {
  return textField(value, 'reason', DIAGRAM_LIMITS.maxReasonChars, 'reason', { required: true });
}

/**
 * Flat list of the changed elements for the panel: nodes first, then edges, each in array
 * order, each with the diff line to open. Tolerates restored specs with malformed elements:
 * an element that is not an object, or whose change or evidence is incomplete, yields no row.
 */
export function diagramChanges(spec) {
  const nodes = Array.isArray(spec?.nodes) ? spec.nodes : [];
  const edges = Array.isArray(spec?.edges) ? spec.edges : [];
  const labelOf = new Map(nodes.filter((node) => typeof node?.id === 'string').map((node) => [node.id, node.label]));
  // One rule for both the filter and the row: a usable integer line wins the head side,
  // otherwise a usable baseLine. Restored specs may carry null or fractional values.
  const lineOf = (evidence) => {
    if (Number.isInteger(evidence.line) && evidence.line >= 1) return { line: evidence.line, side: 'head' };
    if (Number.isInteger(evidence.baseLine) && evidence.baseLine >= 1) return { line: evidence.baseLine, side: 'base' };
    return null;
  };
  const changed = (element) => element !== null && typeof element === 'object'
    && typeof element.change === 'string' && CHANGE_STATUSES.includes(element.change)
    && element.evidence !== null && typeof element.evidence === 'object'
    && typeof element.evidence.path === 'string' && element.evidence.path !== ''
    && lineOf(element.evidence) !== null;
  const row = (subject, nodeId, element) => {
    const at = lineOf(element.evidence);
    return { subject, nodeId, change: element.change, path: element.evidence.path, line: at.line, side: at.side };
  };
  const rows = [];
  for (const node of nodes) {
    if (!changed(node) || typeof node.id !== 'string') continue;
    rows.push(row(typeof node.label === 'string' && node.label !== '' ? node.label : node.id, node.id, node));
  }
  for (const edge of edges) {
    if (!changed(edge)) continue;
    if (typeof edge.from !== 'string' || edge.from === '' || typeof edge.to !== 'string' || edge.to === '') continue;
    rows.push(row(`${labelOf.get(edge.from) ?? edge.from} → ${labelOf.get(edge.to) ?? edge.to}`, null, edge));
  }
  return rows;
}

/**
 * Whether the round's diagram requirement is met. Nothing planned counts as met; a planned
 * diagram is met once it was written, or judged not applicable, for this head. A diagram
 * object without a gate is read as material, the same as `sanitizeDiagram`: "not enabled"
 * is null, so a lost decision must not make the requirement disappear.
 */
export function diagramSatisfied(diagram, headSha) {
  if (diagram === null || diagram === undefined) return true;
  if (diagram.gate?.decision === 'immaterial') return true;
  if (diagram.status !== 'done' && diagram.status !== 'not-applicable') return false;
  return diagram.headSha === headSha;
}

/** One view that kept its shape. Element contents are not checked; see `sanitizeDiagram`. */
function isSoundView(view) {
  return view !== null && typeof view === 'object'
    && DIAGRAM_TYPES.includes(view.type)
    && typeof view.id === 'string' && view.id !== ''
    && typeof view.title === 'string'
    && view.spec !== null && typeof view.spec === 'object'
    && view.spec.type === view.type
    && Array.isArray(view.spec.nodes) && Array.isArray(view.spec.edges)
    && [...view.spec.nodes, ...view.spec.edges].every((element) => element !== null && typeof element === 'object');
}

/**
 * One persisted diagram, tolerating missing or malformed fields. Views that lost their shape,
 * or repeat an id, are dropped. A status that no longer holds becomes an explicit error, never
 * a silent pass; a missing gate is read as material, because "not enabled" is null and a
 * diagram object without a gate only means the decision was lost. Evidence is not re-checked
 * here: the diff is not available on restore, and a later tightening of the rules must not
 * invalidate diagrams that were accepted when they were written. Element contents are not
 * checked either: consumers fall back to the id when a label is missing and skip evidence
 * that is not an object.
 */
export function sanitizeDiagram(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const knownDecision = raw.gate?.decision === 'material' || raw.gate?.decision === 'immaterial';
  const gate = {
    decision: knownDecision ? raw.gate.decision : 'material',
    reasons: Array.isArray(raw.gate?.reasons) ? raw.gate.reasons.filter((reason) => typeof reason === 'string') : [],
    forced: raw.gate?.forced === true,
  };
  const seen = new Set();
  const views = [];
  for (const view of Array.isArray(raw.views) ? raw.views : []) {
    if (!isSoundView(view) || seen.has(view.id)) continue;
    seen.add(view.id);
    views.push({
      id: view.id,
      type: view.type,
      title: view.title,
      caption: typeof view.caption === 'string' ? view.caption : '',
      spec: view.spec,
    });
  }
  const knownStatus = DIAGRAM_STATUSES.includes(raw.status);
  let status = knownStatus ? raw.status : 'error';
  // An error state always carries something to show: the stored text, or a fallback line.
  let error = typeof raw.error === 'string' ? raw.error : (knownStatus ? null : '变更图状态未知');
  if (status === 'error' && error === null) error = '变更图生成失败，原因未记录';
  if (status === 'running') {
    status = 'error';
    error = '应用重启，变更图生成中断。';
  } else if (status === 'done' && views.length === 0) {
    status = 'error';
    error = '变更图数据损坏，没有可显示的视图';
  }
  return {
    gate,
    status,
    error,
    headSha: typeof raw.headSha === 'string' ? raw.headSha : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    views,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    source: 'model',
  };
}
