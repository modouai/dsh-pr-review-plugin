/**
 * One agent-driven review run: create a read-only agent, send the task, wait for idle,
 * and close coverage gaps with bounded follow-ups. No direct LLM calls.
 */

import { randomUUID } from 'node:crypto';

import { fragment, renderPrompt } from './prompts.js';
import { rulePacksPrompt } from './rules.js';
import { diagramSatisfied } from './diagram-model.js';
import { latestSnapshotOf } from './review-model.js';

export function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  };
}

function allFiles(record) {
  return (Array.isArray(record.files) ? record.files : []).map((file) => file.path);
}

/** The current round's baseline: the previous round's findings and dismissed tombstones. */
function currentBaseline(record) {
  const round = record.rounds?.[record.rounds.length - 1];
  return round?.baseline ?? { round: 0, headSha: '', findings: [], dismissed: [] };
}

function baselinePrompt(record) {
  const baseline = currentBaseline(record);
  if (baseline === null || baseline === undefined) return '';
  const findings = Array.isArray(baseline.findings) ? baseline.findings : [];
  const dismissed = Array.isArray(baseline.dismissed) ? baseline.dismissed : [];
  const round = record.rounds?.[record.rounds.length - 1];
  const feedback = round?.feedback;
  const comments = feedback !== null && feedback !== undefined && Array.isArray(feedback.comments)
    ? feedback.comments
    : [];
  const baselineRound = Number.isInteger(baseline.round) ? baseline.round : 0;
  // A re-review carries context even when the previous round had no findings: dismissed
  // tombstones and author replies must still reach the model.
  if (baselineRound <= 0 && findings.length === 0 && dismissed.length === 0 && comments.length === 0) return '';
  const lines = [];
  if (findings.length === 0) {
    if (baselineRound > 0) lines.push(`上一轮（第 ${baselineRound} 轮）没有仍未解决的 finding。`);
  } else {
    lines.push(`上一轮（第 ${baselineRound} 轮）的 finding：`);
    for (const item of findings) {
      const line = Number.isInteger(item.line) && item.line > 0 ? `:${item.line}` : '';
      lines.push(`- ${item.id} [${item.severity}] ${item.file ?? ''}${line} ${item.problem}`);
    }
    lines.push('逐项写 resolutions：[{ previousFindingId, status, currentFindingId?, evidence }]。status 只能是 fixed / still-open / undetermined；只有读过当前 head 的代码或测试、确认修复才写 fixed；确认仍存在写 still-open 并用 currentFindingId 链接本轮 finding；无法确认写 undetermined。fixed 与 still-open 必须带 evidence：写「路径:行」并用反引号照抄原文（不要省略号改写）引用你重读时看到的真实代码片段；still-open 引用的行必须覆盖本轮 finding 的引用行，否则会被拒写。');
  }
  if (dismissed.length > 0) {
    lines.push('以下 finding 已被审核人否决，不要重报；除非代码变化让它重新成立，并在 problem 里说明原因：');
    for (const item of dismissed) {
      lines.push(`- ${item.id} [${item.severity}] ${item.file ?? ''}${item.line > 0 ? `:${item.line}` : ''} ${item.problem}`);
    }
  }
  if (comments.length > 0) {
    lines.push('作者对上一份发布评论的回复（复审时逐项核对）：');
    for (const comment of comments.slice(-5)) {
      lines.push(`- ${comment.author}：${comment.body.slice(0, 300)}`);
    }
  }
  return lines.join('\n');
}

function currentDiagram(record) {
  const diagram = record.rounds?.[record.rounds.length - 1]?.diagram;
  return diagram === null || diagram === undefined ? null : diagram;
}

/** Whether this round still owes a diagram: planned, material, and not written for this head. */
function diagramPending(record) {
  const diagram = currentDiagram(record);
  if (diagram === null || diagram.gate?.decision === 'immaterial') return false;
  return !diagramSatisfied(diagram, record.headSha ?? record.pull?.headSha ?? '');
}

/** The diagram part of the task message: step 7 plus the rules, why there is no diagram, or that it is done. */
function diagramSectionOf(record) {
  const diagram = currentDiagram(record);
  if (diagram === null) return '';
  if (diagram.gate?.decision === 'immaterial') {
    const reasons = (diagram.gate?.reasons ?? []).join('、');
    return `本轮不产出变更图：改动不满足出图门槛（${reasons}），不需要调用 \`review_update_diagram\`。`;
  }
  if (!diagramPending(record)) {
    return '7. 变更图已写回或已判定不适用，本轮不需要再调用 `review_update_diagram`。';
  }
  return [
    '7. 写完结论后产出变更图：门槛已判定本轮为实质改动，默认应当出图。按下面的出图规范选 1–3 张视图，基于已读代码（必要时补读调用方）用 `review_update_diagram` 提交。只有读完相关代码后确认调用关系、数据结构和流程顺序都没有结构性变化，才提交 `applicable: false`，并在理由里写明核对过哪些文件。',
    '',
    fragment('diagram-rules'),
  ].join('\n');
}

function reportStepsText(pullNumber) {
  return [
    `5. 调用 \`review_update_report\`（\`number: ${pullNumber}\`）写改动概述、阅读顺序与整体性 findings（\`file: ''\`）。`,
    `6. 调用 \`review_update_conclusion\`（\`number: ${pullNumber}\`）写最终判断（summary / nextSteps / 可选 entries / resolutions）。首次写结论必须带 summary。`,
    '写结论前逐条自检 block：problem 是否写了触发路径（什么输入/状态 → 经过哪些变更行 → 什么错误结果）、引用片段是否仍在当前 head、是否撞了已否决的 dismissed 墓碑；工具会在写结论时复核证据、行号与墓碑，未通过会被拒绝，通过的 block 才能进入结论。',
  ].join('\n');
}

function chunkFiles(files, size) {
  const chunks = [];
  for (let index = 0; index < files.length; index += size) chunks.push(files.slice(index, index + size));
  return chunks;
}

function taskPrompt(record, cwd, analyzeFiles, cwdNote, retryNote = '', runTests = true, options = {}) {
  const files = allFiles(record);
  const reused = new Set(analyzeFiles && Array.isArray(options.reusedFiles) ? options.reusedFiles : []);
  const toAnalyze = files.filter((path) => !reused.has(path));
  const hasReuse = analyzeFiles && reused.size > 0;
  const analyzeNote = typeof options.analyzeNote === 'string' ? options.analyzeNote : '';
  const batch = options.batch !== null && typeof options.batch === 'object' ? options.batch : null;
  const pullNumber = record.pull?.number ?? record.number;
  const scope = batch !== null
    ? `本轮变更文件共 ${files.length} 个${hasReuse ? `，其中 ${reused.size} 个自上轮以来未变更、沿用上一轮分析` : ''}；需分析的 ${toAnalyze.length} 个文件分 ${batch.total} 批进行，本次是第 ${batch.index} 批（${batch.files.length} 个文件）`
    : hasReuse
      ? `本轮变更文件共 ${files.length} 个，其中 ${toAnalyze.length} 个需要重新分析，${reused.size} 个自上轮以来未变更、沿用上一轮分析`
      : `全部变更文件（${files.length} 个）`;
  const baseline = currentBaseline(record);
  const reuseSection = (() => {
    if (!hasReuse) return '';
    const lines = [
      `上一轮以来未变更的文件（${reused.size} 个）已沿用上一轮分析，不需要对它们调用 \`review_update_analysis\`；覆盖率检查已把它们算作已分析。`,
    ];
    if (batch !== null) {
      lines.push(`本轮需要重新分析的文件共 ${toAnalyze.length} 个，分 ${batch.total} 批下发；本批文件见下方「本批文件」清单。`);
    } else {
      lines.push(`本轮需要重新分析的文件（${toAnalyze.length} 个）：`);
      for (const path of toAnalyze.slice(0, 100)) lines.push(`- ${path}`);
      if (toAnalyze.length > 100) lines.push(`…（还有 ${toAnalyze.length - 100} 个文件，用 review_list_files 分页查看）`);
    }
    lines.push('已沿用的未变更文件的上一轮 finding 已自动保留在本轮：确认仍存在的，resolution 写 still-open、currentFindingId 填同一个 finding id 并附 evidence；确认已由其他文件的改动修复的，先用 `review_remove_finding` 删除该 finding，再写 fixed 并附 evidence。');
    lines.push('整体性 finding（file 为空）不会自动沿用：需要在本轮 `review_update_report` 里重新写入，resolution 的 currentFindingId 应关联本轮新 finding id。');
    return lines.join('\n');
  })();
  const batchFiles = batch !== null ? batch.files : files;
  const batchSection = batch !== null
    ? [
        `本批文件（第 ${batch.index}/${batch.total} 批，共 ${batch.files.length} 个文件）：`,
        ...batch.files.map((path) => `- ${path}`),
      ].join('\n')
    : '';
  return renderPrompt('review-task', {
    pullNumber,
    repo: record.pull?.repo ?? '',
    headSha: record.headSha ?? record.pull?.headSha ?? '',
    pullTitle: record.pull?.title ?? '',
    pullBody: record.pull?.body ?? '',
    previousSection: Number.isInteger(baseline.round) && baseline.round > 0
      ? `上一轮：第 ${baseline.round} 轮，head ${baseline.headSha || '（未知）'}。`
      : '这是首轮审查，没有上一轮 finding。',
    cwd,
    cwdNote: typeof cwdNote === 'string' && cwdNote !== '' ? cwdNote : '本轮工作区已检出 PR head。',
    scope,
    baselineSection: baselinePrompt(record),
    diagramSection: diagramSectionOf(record),
    retrySection: typeof retryNote === 'string' ? retryNote : '',
    reuseSection,
    batchSection,
    rulePacksSection: rulePacksPrompt(batchFiles),
    fileAnalysisStep: analyzeFiles
      ? '对每个需要重新分析的文件：`review_get_diff` 获取该文件 diff（大文件用 offset 分页）；按需读取调用方、定义、测试；分析后调用 `review_update_analysis` 写回叙述与 findings。'
      : (analyzeNote !== '' ? analyzeNote : '本轮只写总体报告与结论，不逐文件分析；用户点开文件时再分析。'),
    fileAnalysisRules: analyzeFiles
      ? [
          '   - 每分析完一个文件立即调用 `review_update_analysis` 写回，不要攒到最后；上下文压缩可能丢失未写回的内容。',
          '   - path 必须是变更文件清单中的路径，revision 用最近一次 `review_get` 或写回工具返回的最新值；写回成功后会返回新 revision，可直接连续使用。',
          '   - 每个 hunk 写一条 walkthrough 段落：`walkthrough: [{ title, detail, hunk, context }]`；hunk 是该文件 diff 中 `@@` 的序号（从 1 开始，按出现顺序）。',
          '   - title 写「段落/函数名 + 一句话作用」，不要写 hunk 编号；detail 2-5 句，讲清这段做了什么、为什么需要、影响谁、有什么风险，面向第一次读这段代码的人；context 写该段所属完整函数/类的 { label, startLine, endLine }（行号基于 PR head 文件），不在任何函数/类内或不确定写 null。',
          '   - `logic` 写给读代码的人看，不是压缩版调用图：先用 1-2 句说这个文件/函数原本做什么、这次整体变成怎样，再按执行顺序分行讲关键步骤与分支，每行只讲一件事。',
          '   - `logic` 里每个标识符第一次出现时说清它是什么（例如「Xxx：读取配置并合并默认值」），不要把多个函数名塞进一句、用分号串成一段；「短路 / 透传 / 兜底 / 三支」这类代码腔换成直白说法。',
          '   - logic 只写整体链路，walkthrough 只写局部改动，两者不要互相复述；审查意见只写进 findings。',
          '   - findings 每条只写一个核心问题：severity 必填（block / suggest），problem 写触发条件与影响，fix 写修法。',
          runTests
            ? '   - 报 block 前先复现：先调用 `review_run_tests` 跑相关测试（可带 filter），并读相关测试确认覆盖面；没有覆盖就沿真实调用链把触发条件走通，并把触发路径（什么输入/状态、经过哪些变更行、得到什么错误结果）写进 problem。没跑成（报错、超时、未配置或已关闭）时，不要声称「测试覆盖不到」或「测试会红」；只凭代码形态推断、走不通触发路径的怀疑不写 block，最多写 suggest。'
            : '   - 报 block 前先复现：先读相关测试确认覆盖面；没有覆盖就沿真实调用链把触发条件走通，并把触发路径（什么输入/状态、经过哪些变更行、得到什么错误结果）写进 problem。走不通触发路径的怀疑不写 block，最多写 suggest。',
          '   - block 的 problem 必须带证据：写「路径:行」并用反引号照抄原文（不要省略号改写）贴出那几行真实代码（片段必须出现在所引用的行范围里，例如 `src/a.ts:126-133 \\`if (...) { ... }\\``）；贴不出真实片段就不要报 block，降为 suggest。',
          '   - 口径 / 取舍 / 「请先明确按哪种语义实现」这类决策问题不报 block：写成 suggest，并写清需要确认什么；block 只用于能指出「什么输入会坏、坏在哪一行」的缺陷。',
          '   - 没有发现问题时 findings 写空数组，并在 summary 里说明依据。',
        ].join('\n')
      : '   - 本轮跳过逐文件分析，不需要调用 `review_update_analysis`。',
    reportStepsSection: batch !== null
      ? `5–6. 本轮逐文件分析分批进行（第 ${batch.index}/${batch.total} 批）：全部批次完成前不要调用 \`review_update_report\` 或 \`review_update_conclusion\`；最后一批完成后会提示写回。`
      : reportStepsText(pullNumber),
    coverageRequirement: [
      analyzeFiles
        ? (batch !== null
            ? `本批列出的 ${batch.files.length} 个文件都必须有新的 \`review_update_analysis\`。无法读取的文件写进 summary；不要猜测。`
            : hasReuse
              ? `除已沿用的 ${reused.size} 个未变更文件外，本轮需要重新分析的每个文件都必须有新的 \`review_update_analysis\`。无法读取的文件写进 summary；不要猜测。`
              : '上面范围内的每个文件都必须有 `review_update_analysis`。无法读取的文件写进 summary；不要猜测。')
        : '本轮只要求 `review_update_report` 与 `review_update_conclusion` 写回；逐文件分析由用户后续触发。',
      diagramPending(record) && (batch === null || batch.index === batch.total) ? '本轮还要求 `review_update_diagram` 写回变更图。' : '',
    ].filter((line) => line !== '').join(' '),
  });
}

/** The terminal writes a round needs besides per-file analyses; the diagram only when planned. */
function missingSectionsOf(record, beforeReportAt, beforeConclusionAt, headSha) {
  const missing = [];
  if (record.report === null || record.report === undefined || (record.reportUpdatedAt ?? 0) <= beforeReportAt) {
    missing.push('总体报告（review_update_report）');
  }
  const snapshot = latestSnapshotOf(record);
  const summary = typeof snapshot?.conclusion?.summary === 'string' ? snapshot.conclusion.summary.trim() : '';
  if (snapshot === null || summary === '' || (record.conclusionUpdatedAt ?? 0) <= beforeConclusionAt) {
    missing.push('最终结论（review_update_conclusion）');
  }
  if (!diagramSatisfied(currentDiagram(record), headSha)) {
    missing.push('变更图（review_update_diagram）');
  }
  return missing;
}

function failedFilesOf(record) {
  const failed = [];
  for (const path of allFiles(record)) {
    const entry = record.analyses?.get(path);
    if (entry?.status === 'error') {
      failed.push({ path, error: typeof entry.error === 'string' && entry.error !== '' ? entry.error : '写回失败' });
    }
  }
  return failed;
}

function gapPrompt(files, sections, failed = [], diagramRules = '') {
  const lines = [];
  if (files.length > 0) {
    lines.push('以下文件还没有完成 `review_update_analysis`：');
    for (const path of files.slice(0, 50)) lines.push(`- ${path}`);
    if (files.length > 50) lines.push(`…（还有 ${files.length - 50} 个文件，用 review_list_files 分页查看）`);
  }
  if (failed.length > 0) {
    lines.push('以下文件上次写回失败，需要重新分析并写回：');
    for (const item of failed.slice(0, 20)) lines.push(`- ${item.path}：${item.error}`);
    if (failed.length > 20) lines.push(`…（还有 ${failed.length - 20} 个失败文件）`);
  }
  if (sections.length > 0) {
    lines.push('本轮终稿还缺少：');
    for (const item of sections) lines.push(`- ${item}`);
    if (sections.some((item) => item.startsWith('变更图'))) {
      lines.push('变更图：按下面的出图规范，用 `review_update_diagram` 提交；确实没有结构性变化就提交 `applicable: false` 并写理由。');
    }
    lines.push('请用最近一次写回返回的 revision 继续写回；若不确定或收到 revision 过期错误，再调用 `review_get`。首次写结论必须带 summary。');
    if (diagramRules !== '') lines.push('', diagramRules);
  }
  lines.push('不要修改代码、不要发布评论。');
  return lines.join('\n');
}

/** Follow-up task for the next per-file batch in a large PR. */
function batchPrompt(files, index, total, isLast, pullNumber, diagramPending) {
  const lines = [
    `继续逐文件分析：第 ${index}/${total} 批（共 ${files.length} 个文件）。只分析本批文件，不要重复分析已完成或已沿用的文件：`,
    ...files.map((path) => `- ${path}`),
  ];
  const ruleSection = rulePacksPrompt(files);
  if (ruleSection !== '') lines.push('', ruleSection);
  lines.push('', '对每个文件：用 `review_get_diff` 读 diff 与相关代码，分析完立即调用 `review_update_analysis` 写回；写回规则（walkthrough / logic / findings / 证据与复现要求）同任务书。');
  if (isLast) {
    lines.push(`这是最后一批：完成本批分析后，调用 \`review_update_report\` 与 \`review_update_conclusion\` 写回总体报告与结论（\`number: ${pullNumber}\`）。`);
    if (diagramPending) lines.push('本轮还要求 `review_update_diagram` 写回变更图，按任务书里的出图规范提交。');
    lines.push('请用最近一次写回返回的 revision 继续写回；若不确定或收到 revision 过期错误，再调用 `review_get`。首次写结论必须带 summary。');
    lines.push('写结论前逐条自检 block：problem 是否写了触发路径、引用片段是否仍在当前 head、是否撞了已否决的 dismissed 墓碑；未通过复核的 block 不能进入结论。');
  } else {
    lines.push('本批完成后等待下一条批次指令；暂不要调用 `review_update_report` 或 `review_update_conclusion`。');
  }
  lines.push('不要修改代码、不要发布评论。');
  return lines.join('\n');
}

/** Files with a completed analysis from the previous attempt in this same round. */
function reusedFilesOf(record) {
  return allFiles(record).filter((path) => {
    const entry = record.analyses?.get(path);
    return entry?.status === 'done';
  });
}

function missingFilesOf(record, before, reused = new Set()) {
  return allFiles(record).filter((path) => {
    if (reused.has(path)) return false;
    const entry = record.analyses?.get(path);
    // Missing and write-failed entries are both gaps; reuse only applies to status 'done'.
    if (entry === undefined || entry.status !== 'done') return true;
    // A file analyzed in an earlier round is not evidence for this run. Only a write that
    // lands after the run starts (updatedAt increased) satisfies coverage.
    const updated = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
    return updated <= (before.get(path) ?? 0);
  });
}

/** Pending paths among one batch (same coverage rule as missingFilesOf). */
function missingAmong(record, before, reused, paths) {
  const pending = new Set(missingFilesOf(record, before, reused));
  return paths.filter((path) => pending.has(path));
}

/** Failed writes among one batch. */
function failedAmong(record, paths) {
  const scoped = new Set(paths);
  return failedFilesOf(record).filter((item) => scoped.has(item.path));
}

/** Global tools the review agent must never inherit, even when a preset or profile adds them. */
const DANGEROUS_GLOBAL_TOOLS = [
  'bash', 'write', 'edit', 'apply_patch',
  'create_worktree', 'working_directory', 'load_workspace_dependencies', 'arch_map',
  'review_publish', 'review_run_agent',
];

/** Prompt clarification for the read-only agent: the global review-data section names
 * publish/conclude, but this agent has neither. Keep its self-description aligned with the
 * actual tool set. */
export const READONLY_AGENT_PROMPT = [
  '你是通过 pr-review-readonly 预设运行的只读审查 Agent。',
  '可用的写回工具只有 review_update_analysis、review_update_report、review_add_finding、review_update_finding、review_remove_finding、review_update_conclusion、review_update_diagram。',
  '你的工具集里没有 review_publish、write、bash、create_worktree。',
  '不要建议或尝试发布评论、重新生成结论，也不要在最终答复里声称这些工具可用。',
  '可以用 review_run_tests 运行项目测试（不写审查数据）；测试失败不等于 finding 成立，先看输出。',
].join('\n');

/** Where the read-only clarification sits relative to other prompt sections: just after the
 * plugin's global review-data section (`order: 60`), before the tool sections start at 1000. */
export const READONLY_PROMPT_ORDER = 70;

export function registerReadOnlyPrompt(agentCtx) {
  if (agentCtx?.systemPrompt !== undefined && agentCtx?.systemPrompt !== null && typeof agentCtx.systemPrompt.section === 'function') {
    agentCtx.systemPrompt.section({ name: 'pr-review: readonly-agent', order: READONLY_PROMPT_ORDER, text: READONLY_AGENT_PROMPT });
  }
}

/** Restrict the agent's global tool mask; scoped preset tools stay visible. */
export function restrictAgentTools(agentCtx) {
  const tools = agentCtx?.tools;
  if (tools === undefined || tools === null || typeof tools.restrict !== 'function') {
    // Without the global mask, a Host profile could expose bash/write/review_publish to the
    // review agent. Fail the run instead of relying on the prompt for a security boundary.
    throw new Error('审查 Agent 的工具面不可用（缺少 tools.restrict），为避免只读边界失效已停止。');
  }
  // Host 0.3 accepts deny names before anything offers them; no schema-list probe is needed.
  tools.restrict({ deny: DANGEROUS_GLOBAL_TOOLS });
}

/**
 * Pick the reasoning effort the selected model actually accepts. Host 0.3 validates the effort
 * before the first step and fails the turn when it is unsupported, so drop an unsupported level
 * (matching the legacy direct-call retry) instead of letting every review turn fail.
 */
export async function resolveAgentEffort(ctx, selection, configured) {
  const requested = typeof configured === 'string' && configured !== ''
    ? configured
    : (typeof selection?.reasoningEffort === 'string' ? selection.reasoningEffort : '');
  if (requested === '') return undefined;
  const fetched = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined;
  const llm = fetched ?? ctx?.llm;
  if (llm === undefined || llm === null || typeof llm.resolveModelInfo !== 'function') return undefined;
  try {
    const info = await llm.resolveModelInfo(selection.provider, selection.model);
    const efforts = info?.reasoning?.efforts;
    if (!Array.isArray(efforts)) return undefined;
    return efforts.some((effort) => effort?.id === requested) ? requested : undefined;
  } catch {
    return undefined;
  }
}

/** Model-facing text of a Host agent error payload. */
function agentErrorText(error) {
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return typeof error === 'string' ? error : String(error ?? '');
}

export function createReviewRunner({ ctx, settings, record, selection, cwd, analyze = true, analyzeNote = '', analysisSkipped = null, analyzeBatchSize = null, carriedFiles = [], cwdNote = '', headIsolated = false, priorRun, onAgent, onChange }) {
  const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined;
  const service = agents ?? ctx?.agents;
  let handle = null;
  let cancelled = false;
  let cancelPromise = null;
  let cancelResolve = null;

  const changed = () => {
    if (typeof onChange === 'function') onChange(record);
  };

  const dispose = async () => {
    const current = handle;
    handle = null;
    if (current !== null) {
      try {
        await current.dispose();
      } catch (error) {
        // A failed dispose must not turn a completed review into an error.
        console.warn('[pr-review] 释放审查 Agent 失败', error);
      }
    }
  };

  let activeRun = null;

  const finish = (status, missing, sections, error) => {
    if (activeRun === null) return;
    activeRun.status = status;
    activeRun.missingFiles = missing;
    activeRun.missingSections = sections;
    activeRun.error = error ?? null;
    activeRun.finishedAt = Date.now();
    changed();
  };

  /** Wait for idle, but never hang past a cancel: cancellation is a terminal outcome. */
  const waitIdle = async (agent) => {
    const idle = Promise.resolve(agent.whenIdle());
    if (cancelPromise === null) {
      await idle;
      return;
    }
    await Promise.race([idle, cancelPromise]);
  };

  const start = async () => {
    cancelled = false;
    cancelPromise = new Promise((resolve) => {
      cancelResolve = resolve;
    });
    // A prior run in the same round (e.g. a retry after error/incomplete) already wrote
    // analyses for this head; those writes belong to the round, not to this attempt. Counting
    // them avoids re-reviewing every file while still requiring a fresh report/conclusion.
    // Requiring the same head prevents an error retry after new commits from reusing old-code
    // analyses. An explicit `priorRun` is passed before the record's run is fenced.
    const previousRun = priorRun === undefined ? record.run : priorRun;
    const headSha = record.headSha ?? record.pull?.headSha ?? '';
    const carried = new Set(Array.isArray(carriedFiles) ? carriedFiles : []);
    const sameRoundRetry = previousRun !== null && previousRun !== undefined
      && (previousRun.status === 'error' || previousRun.status === 'incomplete')
      && previousRun.round === record.round
      && previousRun.headSha === headSha;
    activeRun = {
      round: record.round ?? 0,
      headSha,
      agentSessionId: null,
      startedAt: Date.now(),
      finishedAt: 0,
      status: 'running',
      missingFiles: [],
      missingSections: [],
      reusedFiles: [],
      headIsolated: headIsolated === true,
      analyze: analyze !== false,
      analysisSkipped: typeof analysisSkipped === 'string' && analysisSkipped !== '' ? analysisSkipped : null,
      error: null,
    };
    record.run = activeRun;
    changed();
    if (service === undefined || service === null || typeof service.create !== 'function') {
      finish('error', [], [], '宿主没有提供 ctx.agents.create；无法启动 Agent 审查。');
      return;
    }
    let agentError = null;
    let agentId = '';
    let stopAgentError = null;
    try {
      const reasoningEffort = await resolveAgentEffort(ctx, selection, settings.reasoningEffort);
      handle = await service.create({
        sessionId: randomUUID(),
        meta: { cwd, agentPreset: settings.reviewAgentPreset || 'pr-review-readonly' },
        agentOptions: {
          provider: selection.provider,
          model: selection.model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          maxTokens: settings.reviewAgentMaxTokens ?? 8000,
        },
        // meta.agentPreset only records the selection; the preset composition must be
        // mounted onto the new agent's scoped context before any turn starts.
        setup: async (agentCtx) => {
          const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined;
          if (presets !== undefined && presets !== null && typeof presets.mount === 'function') {
            await presets.mount(agentCtx, settings.reviewAgentPreset || 'pr-review-readonly');
          }
          restrictAgentTools(agentCtx);
          registerReadOnlyPrompt(agentCtx);
        },
      });
      const { agent } = handle;
      agentId = typeof agent?.session?.id === 'string' && agent.session.id !== '' ? agent.session.id : String(agent?.id ?? '');
      if (typeof ctx?.on === 'function') {
        stopAgentError = ctx.on('agent/error', (payload) => {
          const failedId = typeof payload?.agent?.session?.id === 'string' && payload.agent.session.id !== ''
            ? payload.agent.session.id
            : String(payload?.agent?.id ?? '');
          if (agentId === '' || failedId !== agentId) return;
          const text = agentErrorText(payload?.error);
          if (text !== '') agentError = text;
        });
      }
      const sessionId = typeof agent?.session?.id === 'string' && agent.session.id !== '' ? agent.session.id : agent.id;
      activeRun.agentSessionId = sessionId;
      changed();
      if (typeof onAgent === 'function') onAgent(agent, sessionId);
      if (cancelled) {
        // The caller cancelled while agents.create was still pending; release the fresh
        // handle immediately instead of making a turn and disposing later.
        await dispose();
        return;
      }
      // Snapshot before the first turn: unless this is a same-round retry or a cross-round
      // carried file, only writes that land during this run count as coverage.
      const reusedFiles = sameRoundRetry
        ? reusedFilesOf(record)
        : [...carried].filter((path) => record.analyses?.get(path)?.status === 'done');
      const reusedSet = new Set(reusedFiles);
      activeRun.reusedFiles = reusedFiles;
      const before = sameRoundRetry
        ? new Map()
        : new Map(allFiles(record).map((path) => [path, record.analyses?.get(path)?.updatedAt ?? 0]));
      const beforeReportAt = record.reportUpdatedAt ?? 0;
      const beforeConclusionAt = record.conclusionUpdatedAt ?? 0;
      let retryNote = '';
      if (sameRoundRetry) {
        const previousMissing = Array.isArray(previousRun.missingFiles) ? previousRun.missingFiles : [];
        const previousSections = Array.isArray(previousRun.missingSections) ? previousRun.missingSections : [];
        retryNote = [
          `本轮是同一轮重试：以下 ${reusedFiles.length} 个文件的分析会沿用，不要重复分析：${reusedFiles.length > 0 ? reusedFiles.join('、') : '无'}。`,
          `上次未完成：${[...previousMissing, ...previousSections].join('、') || '无'}。只补缺口，并重新写 report/conclusion（本轮必须重新写，不能沿用上次时间戳）。`,
        ].join('\n');
      }
      const toAnalyze = analyze ? allFiles(record).filter((path) => !reusedSet.has(path)) : [];
      const batchSize = Number.isInteger(analyzeBatchSize) && analyzeBatchSize > 0 ? analyzeBatchSize : 0;
      const batches = analyze && batchSize > 0 && toAnalyze.length > batchSize ? chunkFiles(toAnalyze, batchSize) : null;
      agent.followup(userMessage(taskPrompt(record, cwd, analyze, cwdNote, retryNote, settings.runTests !== false, {
        reusedFiles,
        analyzeNote,
        batch: batches === null ? null : { index: 1, total: batches.length, files: batches[0] },
      })));
      await waitIdle(agent);
      if (cancelled) return;
      if (agentError !== null) {
        finish('error', activeRun.missingFiles, activeRun.missingSections, `审查 Agent 运行失败：${agentError}`);
        return;
      }

      const retries = Number.isInteger(settings.reviewCoverageRetries) ? settings.reviewCoverageRetries : 2;
      if (!analyze) {
        let sections = missingSectionsOf(record, beforeReportAt, beforeConclusionAt, headSha);
        for (let attempt = 0; attempt < retries && sections.length > 0; attempt += 1) {
          activeRun.missingSections = sections;
          changed();
          agent.followup(userMessage(gapPrompt([], sections, [], diagramPending(record) ? fragment('diagram-rules') : '')));
          await waitIdle(agent);
          if (cancelled) return;
          if (agentError !== null) {
            finish('error', [], sections, `审查 Agent 运行失败：${agentError}`);
            return;
          }
          sections = missingSectionsOf(record, beforeReportAt, beforeConclusionAt, headSha);
        }
        finish(
          sections.length === 0 ? 'done' : 'incomplete',
          [],
          sections,
          sections.length === 0 ? null : `审查未完成：${sections.join('、')}未写回`,
        );
        return;
      }

      if (batches !== null) {
        const pullNumber = record.pull?.number ?? record.number;
        let batchMissingTotal = [];
        for (let index = 0; index < batches.length; index += 1) {
          if (index > 0) {
            agent.followup(userMessage(batchPrompt(
              batches[index],
              index + 1,
              batches.length,
              index === batches.length - 1,
              pullNumber,
              diagramPending(record),
            )));
            await waitIdle(agent);
            if (cancelled) return;
            if (agentError !== null) {
              finish('error', activeRun.missingFiles, activeRun.missingSections, `审查 Agent 运行失败：${agentError}`);
              return;
            }
          }
          let batchMissing = missingAmong(record, before, reusedSet, batches[index]);
          for (let attempt = 0; attempt < retries && batchMissing.length > 0; attempt += 1) {
            activeRun.missingFiles = [...new Set([...batchMissingTotal, ...batchMissing])];
            changed();
            agent.followup(userMessage(gapPrompt(batchMissing, [], failedAmong(record, batches[index]), '')));
            await waitIdle(agent);
            if (cancelled) return;
            if (agentError !== null) {
              finish('error', activeRun.missingFiles, activeRun.missingSections, `审查 Agent 运行失败：${agentError}`);
              return;
            }
            batchMissing = missingAmong(record, before, reusedSet, batches[index]);
          }
          if (batchMissing.length > 0) batchMissingTotal = [...new Set([...batchMissingTotal, ...batchMissing])];
          activeRun.missingFiles = [...batchMissingTotal];
          changed();
        }
      }

      let files = missingFilesOf(record, before, reusedSet);
      let sections = missingSectionsOf(record, beforeReportAt, beforeConclusionAt, headSha);
      for (let attempt = 0; attempt < retries && (files.length > 0 || sections.length > 0); attempt += 1) {
        activeRun.missingFiles = files;
        activeRun.missingSections = sections;
        changed();
        agent.followup(userMessage(gapPrompt(files, sections, failedFilesOf(record), diagramPending(record) ? fragment('diagram-rules') : '')));
        await waitIdle(agent);
        if (cancelled) return;
        if (agentError !== null) {
          finish('error', files, sections, `审查 Agent 运行失败：${agentError}`);
          return;
        }
        files = missingFilesOf(record, before, reusedSet);
        sections = missingSectionsOf(record, beforeReportAt, beforeConclusionAt, headSha);
      }
      const complete = files.length === 0 && sections.length === 0;
      const gaps = [];
      if (files.length > 0) gaps.push(`${files.length} 个文件未写分析`);
      if (sections.length > 0) gaps.push(`${sections.join('、')}未写回`);
      finish(
        complete ? 'done' : 'incomplete',
        files,
        sections,
        complete ? null : `审查未完成：${gaps.join('，')}`,
      );
    } catch (error) {
      finish('error', activeRun?.missingFiles ?? [], activeRun?.missingSections ?? [], error instanceof Error ? error.message : String(error));
    } finally {
      if (typeof stopAgentError === 'function') {
        try {
          stopAgentError();
        } catch {
          // Event unsubscription is best-effort when the owning context is already unwinding.
        }
      }
      await dispose();
      // A runner may be reused by a test or a retry path; a stale resolved promise would
      // make the next run's whenIdle return immediately after any cancel.
      cancelPromise = null;
      cancelResolve = null;
    }
  };

  const cancel = async () => {
    cancelled = true;
    if (cancelResolve !== null) {
      const resolve = cancelResolve;
      cancelResolve = null;
      resolve();
    }
    if (activeRun !== null && activeRun !== undefined && activeRun.status === 'running') {
      activeRun.status = 'cancelled';
      activeRun.error = '审查已取消';
      activeRun.finishedAt = Date.now();
      changed();
    }
    await dispose();
  };

  return { start, cancel, dispose, changed, currentRun: () => activeRun };
}
