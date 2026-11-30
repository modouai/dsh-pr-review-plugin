/**
 * Model calls and prompts for the PR review plugin.
 *
 * The plugin calls the Host `llm` service directly (no Agent session) and asks
 * for strict JSON so the browser half can render a typed shape. Explanations
 * are deep by design: the model walks the changed logic hunk by hunk instead of
 * only summarizing the diff.
 */

import { fragment, renderPrompt } from './prompts.js';

/**
 * Human-readable platform names for prompts. Keep the keys in sync with the
 * `platform` values produced by providers.js (`gitea` is an alias of `forgejo`).
 */
export const PLATFORM_LABELS = Object.freeze({
  github: 'GitHub',
  gitlab: 'GitLab',
  gitea: 'Gitea/Forgejo',
  forgejo: 'Gitea/Forgejo',
  gitee: 'Gitee',
  gitcode: 'GitCode',
  atomgit: 'AtomGit',
  codeup: 'Codeup',
});

export function platformLabel(platform) {
  const raw = typeof platform === 'string' ? platform.trim() : '';
  if (raw === '') return '未知平台';
  // Keep an unexpected value short and free of control characters before it reaches a prompt.
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 40);
  if (clean === '') return '未知平台';
  return PLATFORM_LABELS[clean.toLowerCase()] ?? `未知平台（${clean}）`;
}

/** Extract the first JSON object from a model answer that may carry prose or fences. */
export function extractJson(text) {
  const trimmed = text.trim();
  const attempt = (candidate) => {
    try {
      return JSON.parse(candidate);
    } catch {
      return null;
    }
  };
  const direct = attempt(trimmed);
  if (direct !== null) return direct;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced !== null) {
    const parsed = attempt(fenced[1].trim());
    if (parsed !== null) return parsed;
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) {
    const parsed = attempt(trimmed.slice(first, last + 1));
    if (parsed !== null) return parsed;
  }
  return null;
}

/** Explicit config wins over the user's default model. */
export function resolveSelection(ctx, config) {
  const hasProvider = typeof config.provider === 'string' && config.provider !== '';
  const hasModel = typeof config.model === 'string' && config.model !== '';
  if (hasProvider && hasModel) return { provider: config.provider, model: config.model };
  const service = ctx.get('agentDefaultModel');
  if (service !== undefined && typeof service.currentSelection === 'function') {
    const selection = service.currentSelection();
    if (selection !== null && selection !== undefined && selection.provider && selection.model) {
      return {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      };
    }
  }
  throw new Error('没有可用模型：请在插件配置里设置 provider 与 model，或先在会话里选择默认模型。');
}

/** Stream one model call and return its assembled text. `request.signal` cancels the call. */
export async function callModel(ctx, config, request) {
  const selection = resolveSelection(ctx, config);
  const configuredEffort = typeof config.reasoningEffort === 'string' && config.reasoningEffort !== ''
    ? config.reasoningEffort
    : selection.reasoningEffort;
  const externalSignal = request.signal === null || request.signal === undefined ? null : request.signal;
  const cancelledByCaller = () => externalSignal !== null && externalSignal.aborted === true;
  const runStream = async (effort) => {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal !== null) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 300_000);
    let text = '';
    let finishKind = 'stop';
    try {
      const options = {
        provider: selection.provider,
        model: selection.model,
        messages: request.messages,
        signal: controller.signal,
        temperature: request.temperature ?? 0.2,
        maxTokens: request.maxTokens ?? 4000,
        ...(request.system === undefined ? {} : { system: request.system }),
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      };
      for await (const chunk of ctx.llm.stream(options)) {
        if (chunk === null || chunk === undefined) continue;
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk.type === 'finish') {
          const kind = chunk.reason?.kind;
          if (kind === 'error' || kind === 'aborted') {
            const failure = chunk.reason?.failure;
            throw new Error(`模型请求失败（${kind}）：${failure?.message ?? failure?.code ?? '未知原因'}`);
          }
          if (kind === 'max-tokens') finishKind = 'max-tokens';
        }
      }
      if (cancelledByCaller()) throw new Error('模型请求已取消。');
    } catch (error) {
      if (cancelledByCaller()) throw new Error('模型请求已取消。');
      throw error;
    } finally {
      clearTimeout(timer);
      if (externalSignal !== null) externalSignal.removeEventListener('abort', onExternalAbort);
    }
    if (text.trim() === '') {
      throw new Error(
        finishKind === 'max-tokens'
          ? '模型把 max-tokens 预算全部用在了推理上，没有产出正文；请提高 maxTokens 或降低 reasoning effort。'
          : '模型返回空内容。',
      );
    }
    return text;
  };
  try {
    return await runStream(configuredEffort);
  } catch (error) {
    // A cancelled call must report cancellation, never a retry or a model error.
    const message = error instanceof Error ? error.message : String(error);
    if (cancelledByCaller() || message.includes('已取消')) {
      throw new Error(message.includes('已取消') ? message : '模型请求已取消。');
    }
    // A model without the configured effort must not fail the whole review.
    if (configuredEffort === undefined || !/UNSUPPORTED_REASONING_EFFORT|reasoning effort|reasoningEffort/i.test(message)) throw error;
    return await runStream(undefined);
  }
}

/** The shared system prompt, with the output language the comment language asks for. */
function reviewerSystem(language) {
  return renderPrompt('reviewer', {
    reviewFramework: fragment('review-framework'),
    languageRule: languageRule(language),
  });
}

/**
 * `zh`/`en` from any case or region form ('EN', 'en-US', 'en_us'); anything else — including a
 * missing or malformed value — reads as the Chinese default. One normalizer for the prompt
 * builders and the published comment, so the two can never disagree about the language.
 */
function normalizeLanguage(value) {
  const tag = typeof value === 'string' ? value.trim().toLowerCase().split(/[-_]/)[0] : '';
  return tag === 'en' ? 'en' : 'zh';
}

/** Builder options carry the comment language; anything else keeps the Chinese default. */
function languageOf(options) {
  return normalizeLanguage(options !== null && typeof options === 'object' ? options.language : undefined);
}

/** Output-language rule for the shared reviewer prompt. */
function languageRule(language) {
  const suffix = language === 'en' ? 'en' : 'zh';
  return fragment(`language-${suffix}`);
}

const FILE_LIST_LIMIT = 80;


/** One line per finding; the id is the handle the chat contract edits by. */
function findingLines(items) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '（无）';
  return list.map((item) => {
    const location = item.file === '' ? '整体' : `${item.file}${Number.isInteger(item.line) && item.line > 0 ? `:${item.line}` : ''}`;
    const fix = typeof item.fix === 'string' && item.fix !== '' ? `\n   —— 修法：${item.fix}` : '';
    return `- ${item.id} [${item.severity}] ${location} ${item.problem}${fix}`;
  }).join('\n');
}

/** Follow-up conversation about one file (or the whole PR when file is null). */
export function buildChatPrompt(pull, file, findings, report, history, question, conclusion, options = {}) {
  const transcript = history
    .slice(-8)
    .map((turn) => `${turn.role === 'assistant' ? '助手' : '用户'}：${String(turn.text).slice(0, 3000)}`)
    .join('\n');
  const isFileScope = file !== null && file !== undefined;
  const allFindings = Array.isArray(findings) ? findings : [];

  const numbered = (items, mapper) => (items.length === 0 ? '（无）' : items.map(mapper).join('\n'));
  const overviewLines = () => {
    const lines = ['## 当前总览内容（finding 用 id 引用）'];
    lines.push('### 改动概述');
    lines.push(typeof report?.summary === 'string' && report.summary !== '' ? report.summary : '（无）');
    const order = Array.isArray(report?.order) ? report.order : [];
    if (order.length > 0) {
      lines.push('### 阅读顺序');
      lines.push(numbered(order, (item, i) => `${i + 1}. ${item.file}${item.reason ? `：${item.reason}` : ''}`));
    }
    lines.push('### finding 清单');
    lines.push(findingLines(allFindings));
    if (conclusion !== null && conclusion !== undefined) {
      const entries = Array.isArray(conclusion.all) ? conclusion.all : [];
      const nextSteps = Array.isArray(conclusion.nextSteps) ? conclusion.nextSteps : [];
      lines.push('### 最终结论');
      lines.push(`总体判断：${conclusion.summary ?? ''}`);
      lines.push('#### 下一步');
      lines.push(numbered(nextSteps, (item, i) => `${i + 1}. ${item}`));
      lines.push('#### 发布条目（entries）');
      lines.push(numbered(entries, (entry, i) => `${i + 1}. ${entry.findingId} [${entry.finding.severity}] ${entry.hidden ? '不发布' : '发布'}：${entry.text}`));
    } else {
      lines.push('### 最终结论：尚未生成（此时只能改 finding）');
    }
    return lines.join('\n');
  };

  const scopeSection = isFileScope
    ? `## 该文件当前的 finding（按 id 修改）\n${findingLines(allFindings.filter((item) => item.file === file.path))}`
    : overviewLines();

  const user = renderPrompt('chat', {
    platform: platformLabel(pull?.platform ?? ''),
    repo: pull?.repo ?? '',
    pullNumber: pull?.number ?? '',
    title: pull?.title ?? '',
    scopeLabel: file === null ? '讨论范围：整个 PR（总览）' : `讨论文件：${file.path}`,
    reportLine: report === null || report === undefined ? '' : `PR 报告概述：${report.summary ?? ''}`,
    explanation: options.analysis === null || options.analysis === undefined
      ? ''
      : `已有文件分析：\n${JSON.stringify(options.analysis).slice(0, 8000)}`,
    scopeSection,
    transcriptSection: transcript === '' ? '' : `## 已有对话\n${transcript}`,
    question,
    outputContract: fragment(isFileScope ? 'chat-file-contract' : 'chat-overview-contract'),
  });
  return {
    system: reviewerSystem(languageOf(options)),
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    maxTokens: 4000,
    timeoutMs: 300_000,
    temperature: 0.3,
  };
}

/** Ops the chat contract allows; anything else is a model error, not a silent no-op. */
export const FINDING_OPS = Object.freeze(['updateFinding', 'removeFinding', 'addFinding']);
export const CONCLUSION_OPS = Object.freeze([
  'updateSummary', 'updateNextSteps', 'updateEntries', 'setEntryHidden', 'rewriteEntry', 'reorderEntries',
]);

function checkedOps(raw, allowed, label) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`${label} 必须是数组`);
  return raw.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label} 每条必须是对象`);
    }
    if (!allowed.includes(item.op)) {
      throw new Error(`${label} 含未知 op：${String(item.op)}`);
    }
    return item;
  });
}

/** Split one chat reply into its answer text and the finding/conclusion mutations it asks for. */
export function parseChatReply(raw) {
  const fallback = String(raw ?? '').trim();
  const parsed = extractJson(raw);
  if (parsed === null || typeof parsed.answer !== 'string') {
    return { answer: fallback, findingOps: [], conclusionOps: [] };
  }
  return {
    answer: parsed.answer.trim(),
    findingOps: checkedOps(parsed.findingOps, FINDING_OPS, 'findingOps'),
    conclusionOps: checkedOps(parsed.conclusionOps, CONCLUSION_OPS, 'conclusionOps'),
  };
}

const VERDICTS = new Set(['block', 'suggest', 'pass']);

/** Clamp one verdict to the known set; unknown values fall back (never trust a model enum). */
export function normalizeVerdict(value, fallback = 'suggest') {
  return VERDICTS.has(value) ? value : fallback;
}

/**
 * How much of the changed-file list has a finished per-file explanation.
 * `explanations` accepts the record's Map (path → entry or explanation), an array
 * of {file}, or a plain object keyed by path.
 */
export function conclusionCoverage(explanations, files) {
  const fileList = (Array.isArray(files) ? files : [])
    .map((file) => (typeof file === 'string' ? file : file?.path))
    .filter((file) => typeof file === 'string' && file !== '');
  const analyzedPaths = new Set();
  const accept = (filePath, value) => {
    if (typeof filePath !== 'string' || filePath === '') return;
    if (value === null || value === undefined) return;
    if (typeof value === 'object' && typeof value.status === 'string' && value.status !== 'done') return;
    analyzedPaths.add(filePath);
  };
  if (explanations instanceof Map) {
    for (const [filePath, value] of explanations) accept(filePath, value);
  } else if (Array.isArray(explanations)) {
    for (const value of explanations) {
      if (value !== null && typeof value === 'object') accept(value.file, value);
    }
  } else if (explanations !== null && typeof explanations === 'object') {
    for (const filePath of Object.keys(explanations)) accept(filePath, explanations[filePath]);
  }
  const unanalyzed = fileList.filter((filePath) => !analyzedPaths.has(filePath));
  return { analyzed: fileList.length - unanalyzed.length, total: fileList.length, unanalyzed };
}

const COMMENT_VERDICT_LABELS = {
  zh: {
    block: '阻塞（必须修复后才能合并）',
    suggest: '建议（可不修，择机处理）',
    pass: '通过（无阻塞项）',
  },
  en: {
    block: 'Block (must fix before merge)',
    suggest: 'Suggest (optional)',
    pass: 'Pass (no blockers)',
  },
};

const COMMENT_FOOTER = {
  zh: '由 DeepSeek harness PR 审查插件生成',
  en: 'Generated by DeepSeek harness PR review plugin',
};

/** Compose the pull-request comment from a resolved snapshot view. */
export function buildCommentMarkdown(view, pull, round, options = {}) {
  const language = normalizeLanguage(options.language);
  const zh = language === 'zh';
  const labels = COMMENT_VERDICT_LABELS[language];
  const verdict = labels[view.verdict] ?? labels.suggest;
  const title = typeof pull?.title === 'string' ? pull.title.trim() : '';
  const number = typeof pull?.number === 'number' ? pull.number : 0;
  const roundNumber = typeof round === 'number' && round > 0 ? round : 1;
  const roundLabel = roundNumber > 1
    ? (zh ? `（第 ${roundNumber} 轮复审）` : ` (round ${roundNumber} re-review)`)
    : '';
  const lines = [];
  lines.push(zh
    ? `## PR 审查结论${roundLabel}：${verdict}`
    : `## PR review conclusion${roundLabel}: ${verdict}`);
  lines.push('');
  if (number > 0) {
    lines.push(`> #${number}${title === '' ? '' : ` ${title}`}`);
    lines.push('');
  }
  const headSha = typeof options.headSha === 'string' ? options.headSha.trim() : '';
  const version = Number.isFinite(options.version) ? Number(options.version) : 0;
  if (headSha !== '' || version > 0) {
    const metaParts = [];
    if (headSha !== '') metaParts.push(`\`commit ${headSha.slice(0, 8)}\``);
    metaParts.push(zh ? `第 ${roundNumber} 轮` : `round ${roundNumber}`);
    if (version > 0) metaParts.push(zh ? `结论 v${version}` : `conclusion v${version}`);
    lines.push(metaParts.join(' · '));
    lines.push('');
  }
  if (view.summary !== '') {
    lines.push(view.summary);
    lines.push('');
  }
  const coverage = view.coverage ?? null;
  if (coverage !== null && typeof coverage === 'object') {
    const analyzed = Number.isFinite(coverage.analyzed) ? coverage.analyzed : 0;
    const total = Number.isFinite(coverage.total) ? coverage.total : 0;
    const unanalyzed = Array.isArray(coverage.unanalyzed) ? coverage.unanalyzed : [];
    const suffix = unanalyzed.length === 0
      ? ''
      : (zh
          ? `（${unanalyzed.length} 个未分析：${unanalyzed.join('、')}）`
          : ` (${unanalyzed.length} unanalyzed: ${unanalyzed.join(', ')})`);
    lines.push(zh
      ? `覆盖：已分析 ${analyzed}/${total} 个变更文件${suffix}。`
      : `Coverage: analyzed ${analyzed}/${total} changed files${suffix}.`);
    lines.push('');
  }
  const selection = options.selection ?? null;
  if (selection !== null && selection.total > selection.included) {
    lines.push(zh
      ? `本次评论仅纳入 ${selection.included}/${selection.total} 条审查意见；未纳入的条目保留在审查面板，可在下一轮复审前处理。`
      : `This comment includes ${selection.included}/${selection.total} review items; the rest stay in the review panel until the next round.`);
    lines.push('');
  }
  const section = (heading, empty, items) => {
    const visible = items.filter((entry) => entry.hidden !== true);
    lines.push(`### ${heading}`);
    if (visible.length === 0) {
      lines.push(empty);
    } else {
      visible.forEach((entry, index) => {
        const file = entry.finding.file;
        const line = entry.finding.line > 0 ? `:${entry.finding.line}` : '';
        lines.push(`${index + 1}. ${file === '' ? '' : `\`${file}${line}\` — `}${entry.text}`);
      });
    }
    lines.push('');
  };
  section(zh ? '阻塞项' : 'Blockers', zh ? '无阻塞项。' : 'No blockers.', view.blockers);
  section(zh ? '修改建议' : 'Suggestions', zh ? '暂无。' : 'None.', view.suggestions);
  if (view.nextSteps.length > 0) {
    lines.push(`### ${zh ? '下一步' : 'Next steps'}`);
    for (const step of view.nextSteps) lines.push(`- ${step}`);
    lines.push('');
  }
  lines.push(`> ${COMMENT_FOOTER[zh ? 'zh' : 'en']}`);
  return lines.join('\n').trim();
}
