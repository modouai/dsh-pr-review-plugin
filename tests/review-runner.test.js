import test from 'node:test';
import assert from 'node:assert/strict';

import { createReviewRunner, userMessage } from '../review-runner.js';

function fakeRecord(files) {
  return {
    number: 1,
    round: 1,
    headSha: 'abc',
    pull: { number: 1, repo: 'acme/demo', platform: 'github', title: 't' },
    files: files.map((path) => ({ path })),
    analyses: new Map(),
    findings: [],
    dismissed: [],
    report: null,
    reportUpdatedAt: 0,
    conclusion: null,
    conclusionUpdatedAt: 0,
    rounds: [{
      round: 1,
      headSha: 'abc',
      startedAt: 0,
      finishedAt: 0,
      baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
      snapshots: [],
      published: [],
      feedback: null,
    }],
    run: null,
  };
}

/** Write the report + frozen conclusion a completed run needs. */
function completeReview(record) {
  const at = Date.now();
  record.report = { summary: '报告', order: [] };
  record.reportUpdatedAt = at;
  const conclusion = { summary: '结论', nextSteps: [], entries: null };
  record.conclusion = conclusion;
  record.conclusionUpdatedAt = at;
  const round = record.rounds[record.rounds.length - 1];
  round.snapshots.push({
    version: round.snapshots.length + 1,
    createdAt: at,
    source: 'model',
    findings: [],
    report: record.report,
    conclusion,
    verdict: 'pass',
    coverage: { analyzed: 0, total: 0, unanalyzed: [] },
    resolutions: [],
  });
}

function fakeCtx(onFollowup, whenIdle = async () => {}) {
  const created = [];
  const disposed = [];
  const restrictions = [];
  const mounts = [];
  const promptSections = [];
  const ctx = {
    created,
    disposed,
    restrictions,
    mounts,
    promptSections,
    get(name) {
      if (name === 'agentPresets') {
        return {
          async mount(agentCtx, id) {
            mounts.push({ agentCtx, id });
          },
        };
      }
      return undefined;
    },
    agents: {
      async create(options) {
        created.push(options);
        const agent = {
          id: options.sessionId,
          status: 'idle',
          followup(message) {
            onFollowup(message, agent, options);
          },
          async whenIdle() {
            await whenIdle();
          },
        };
        await options.setup?.({
          systemPrompt: {
            section: (definition) => {
              // Mirror the host: systemPrompt.section() rejects a missing/non-finite order,
              // so a fake that accepts anything would hide a broken registration.
              if (!Number.isFinite(definition.order)) {
                throw new TypeError(`prompt section "${definition.name}" order must be a finite number`);
              }
              promptSections.push(definition);
              return () => {};
            },
          },
          tools: {
            restrict: (filter) => {
              restrictions.push(filter);
              return () => {};
            },
          },
        }, agent);
        return { agent, async dispose() { disposed.push(options.sessionId); } };
      },
    },
  };
  return ctx;
}

function runnerFor(record, ctx, overrides = {}, extra = {}) {
  return createReviewRunner({
    ctx,
    settings: {
      reviewAgentPreset: 'pr-review-readonly',
      reviewCoverageRetries: 2,
      reviewAgentMaxTokens: 8000,
      ...overrides,
    },
    record,
    selection: { provider: 'p', model: 'm' },
    cwd: '/repo',
    ...extra,
  });
}

/** A round entry whose gate planned a change diagram for the current head. */
function planDiagram(record, overrides = {}) {
  record.rounds[record.rounds.length - 1].diagram = {
    gate: { decision: 'material', reasons: ['material-change'], forced: false },
    status: 'pending',
    error: null,
    headSha: record.headSha,
    title: '',
    summary: '',
    reason: '',
    views: [],
    updatedAt: 0,
    source: 'model',
    ...overrides,
  };
}

test('the runner creates a read-only review agent and sends the task prompt', async () => {
  const record = fakeRecord(['src/a.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx).start();
  assert.equal(ctx.created.length, 1);
  assert.equal(ctx.created[0].meta.agentPreset, 'pr-review-readonly');
  assert.equal(ctx.created[0].meta.cwd, '/repo');
  assert.equal(ctx.created[0].agentOptions.provider, 'p');
  assert.equal(ctx.created[0].agentOptions.model, 'm');
  assert.equal(ctx.mounts.length, 1);
  assert.equal(ctx.mounts[0].id, 'pr-review-readonly');
  assert.deepEqual(ctx.restrictions, [{
    deny: ['bash', 'write', 'edit', 'apply_patch', 'create_worktree', 'working_directory', 'load_workspace_dependencies', 'arch_map', 'review_publish', 'review_run_agent'],
  }]);
  assert.equal(ctx.promptSections.length, 1);
  assert.equal(ctx.promptSections[0].name, 'pr-review: readonly-agent');
  assert.equal(ctx.promptSections[0].order, 70);
  assert.match(ctx.promptSections[0].text, /review_update_conclusion/);
  assert.match(ctx.promptSections[0].text, /没有 review_publish/);
  assert.match(prompts[0], /review_list_files/);
  assert.match(prompts[0], /review_update_analysis/);
  assert.match(prompts[0], /number: 1/);
  assert.equal(record.run.status, 'done');
  assert.deepEqual(record.run.missingFiles, []);
  assert.equal(ctx.disposed.length, 1);
});

test('an empty reviewAgentPreset falls back to the default read-only preset', async () => {
  const record = fakeRecord(['src/a.js']);
  const ctx = fakeCtx((message) => {
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewAgentPreset: '' }).start();
  assert.equal(ctx.created.length, 1);
  assert.equal(ctx.created[0].meta.agentPreset, 'pr-review-readonly');
  assert.equal(ctx.mounts.length, 1);
  assert.equal(ctx.mounts[0].id, 'pr-review-readonly');
});

test('the task prompt asks for a per-hunk walkthrough on every file analysis', async () => {
  const record = fakeRecord(['src/a.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx).start();
  assert.match(prompts[0], /walkthrough/);
  assert.match(prompts[0], /每个 hunk 写一条/);
  assert.match(prompts[0], /title/);
  assert.match(prompts[0], /startLine/);
  assert.match(prompts[0], /logic 只写整体/);
});

test('the task prompt asks the reviewer to reproduce before reporting a block', async () => {
  const record = fakeRecord(['src/a.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx).start();
  assert.match(prompts[0], /报 block 前先复现/);
  assert.match(prompts[0], /review_run_tests/);
  assert.match(prompts[0], /不要声称「测试覆盖不到」/);
});

test('the task prompt does not ask for a test run when tests are disabled', async () => {
  const record = fakeRecord(['src/a.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0, runTests: false }).start();
  assert.doesNotMatch(prompts[0], /review_run_tests/);
  assert.match(prompts[0], /报 block 前先复现/);
});

test('the task prompt asks for a readable logic narrative', async () => {
  const record = fakeRecord(['src/a.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx).start();
  assert.match(prompts[0], /`logic` 写给读代码的人看/);
  assert.match(prompts[0], /按执行顺序分行/);
  assert.match(prompts[0], /不要把多个函数名塞进一句/);
});

test('the runner exposes the created agent for PR binding', async () => {
  const record = fakeRecord(['src/a.js']);
  const seen = [];
  const ctx = fakeCtx((message) => {
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx, {}, { onAgent: (agent) => seen.push(agent.id) }).start();
  assert.equal(seen.length, 1);
  assert.equal(seen[0], record.run.agentSessionId);
});

test('the task prompt includes the baseline findings, dismissed tombstones and author replies', async () => {
  const record = fakeRecord(['src/a.js']);
  record.round = 2;
  record.rounds.push({
    round: 2,
    headSha: 'def',
    startedAt: 0,
    finishedAt: 0,
    baseline: {
      round: 1,
      headSha: 'old',
      findings: [
        { id: 'f-1', severity: 'block', file: 'src/a.js', problem: '旧问题', line: 3 },
        { id: 'f-2', severity: 'suggest', file: 'src/a.js', problem: '旧建议', line: 4 },
      ],
      dismissed: [
        { id: 'f-3', severity: 'suggest', file: 'src/b.js', problem: '已否决', line: 5 },
      ],
    },
    snapshots: [],
    published: [],
    feedback: {
      fetchedAt: 1,
      lastCommentId: 700,
      comments: [{ id: 700, author: 'dev', createdAt: '', body: '已修复' }],
    },
  });
  let prompt = '';
  const ctx = fakeCtx((message) => { prompt = message.content[0].text; });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.match(prompt, /上一轮（第 1 轮）的 finding/);
  assert.match(prompt, /- f-1 \[block\] src\/a\.js:3 旧问题/);
  assert.match(prompt, /- f-2 \[suggest\] src\/a\.js:4 旧建议/);
  assert.match(prompt, /已被审核人否决/);
  assert.match(prompt, /- f-3 \[suggest\] src\/b\.js:5 已否决/);
  assert.match(prompt, /作者对上一份发布评论的回复/);
  assert.match(prompt, /- dev：已修复/);
  assert.match(prompt, /resolutions/);
  assert.match(prompt, /previousFindingId/);
  assert.match(prompt, /上一轮：第 1 轮，head old/);
});

test('a dismissed-only baseline reaches the prompt even without per-file analysis', async () => {
  const record = fakeRecord(['src/a.js']);
  record.round = 2;
  record.rounds.push({
    round: 2,
    headSha: 'def',
    startedAt: 0,
    finishedAt: 0,
    baseline: {
      round: 1,
      headSha: 'old',
      findings: [],
      dismissed: [
        { id: 'f-gone', severity: 'suggest', file: 'src/a.js', problem: '已否决', line: 4 },
      ],
    },
    snapshots: [],
    published: [],
    feedback: null,
  });
  let prompt = '';
  const ctx = fakeCtx((message) => {
    prompt = message.content[0].text;
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }, { analyze: false }).start();
  // Round 1 produced no findings, but the re-review still carries its context.
  assert.match(prompt, /上一轮（第 1 轮）没有仍未解决的 finding/);
  assert.match(prompt, /已被审核人否决/);
  assert.match(prompt, /- f-gone \[suggest\] src\/a\.js:4 已否决/);
  assert.match(prompt, /上一轮：第 1 轮，head old/);
  // Only the per-file analysis instructions are skipped when autoAnalyze is off.
  assert.match(prompt, /本轮只写总体报告/);
  assert.equal(record.run.status, 'done');
});

test('an empty frozen summary still counts as a missing conclusion', async () => {
  const record = fakeRecord(['src/a.js']);
  const at = Date.now();
  const conclusion = { summary: '', nextSteps: [], entries: null };
  record.conclusion = conclusion;
  record.rounds[0].snapshots.push({
    version: 1,
    createdAt: at,
    source: 'model',
    findings: [],
    report: { summary: '', order: [] },
    conclusion,
    verdict: 'pass',
    coverage: { analyzed: 0, total: 0, unanalyzed: [] },
    resolutions: [],
  });
  const ctx = fakeCtx(() => {
    record.report = { summary: '报告', order: [] };
    record.reportUpdatedAt = Date.now();
    // The conclusion was "written" after the run started, but with an empty summary.
    record.conclusionUpdatedAt = Date.now();
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }, { analyze: false }).start();
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingSections, ['最终结论（review_update_conclusion）']);
});

test('task prompt includes PR body, finding ids and dismissed findings', async () => {
  const record = fakeRecord(['src/a.js']);
  record.pull = { number: 1, repo: 'acme/demo', platform: 'github', title: '标题', body: '描述正文' };
  record.rounds = [{
    round: 2,
    headSha: 'abc',
    startedAt: 1,
    finishedAt: 0,
    baseline: {
      round: 1,
      headSha: 'def',
      findings: [{ id: 'f-old', file: 'src/a.js', line: 3, severity: 'block', problem: '旧问题', fix: '' }],
      dismissed: [{ id: 'f-gone', file: 'src/a.js', line: 9, severity: 'suggest', problem: '误报', dismissedAt: 1 }],
    },
    snapshots: [],
    published: [],
    feedback: null,
  }];
  let prompt = '';
  const ctx = fakeCtx((message) => { prompt = message.content[0].text; });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.match(prompt, /标题/);
  assert.match(prompt, /描述正文/);
  assert.match(prompt, /f-old/);
  assert.match(prompt, /f-gone/);
  assert.match(prompt, /resolutions/);
});

test('a same-round retry counts analyses written by the failed attempt', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js']);
  record.round = 3;
  record.run = { round: 3, headSha: 'abc', status: 'error' };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  const ctx = fakeCtx(() => {});
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingFiles, ['src/b.js'], 'only the file missing from the prior attempt');
  assert.equal(record.run.missingSections.length, 2, 'report/conclusion must still be written by this run');
});

test('a same-round retry with a different head re-analyzes every file', async () => {
  const record = fakeRecord(['src/a.js']);
  record.round = 3;
  record.run = { round: 3, headSha: 'old-head', status: 'error' };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  const ctx = fakeCtx(() => {});
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.deepEqual(record.run.missingFiles, ['src/a.js']);
});

test('analyze=false asks only for report and conclusion', async () => {
  const record = fakeRecord(['src/a.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    completeReview(record);
  });
  await runnerFor(record, ctx, {}, { analyze: false }).start();
  assert.match(prompts[0], /只写总体报告/);
  assert.match(prompts[0], /本轮只要求 `review_update_report` 与 `review_update_conclusion`/);
  assert.equal(record.run.status, 'done');
  assert.deepEqual(record.run.missingFiles, []);
});

test('an unsupported reasoning effort is omitted instead of failing every review turn', async () => {
  const record = fakeRecord(['src/a.js']);
  const ctx = fakeCtx(() => {
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  ctx.llm = {
    async resolveModelInfo(provider, model) {
      assert.equal(provider, 'p');
      assert.equal(model, 'm');
      return {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      };
    },
  };
  await runnerFor(record, ctx, { reasoningEffort: 'off' }).start();
  assert.equal(record.run.status, 'done');
  assert.equal(Object.hasOwn(ctx.created[0].agentOptions, 'reasoningEffort'), false);
});

test('a supported reasoning effort is passed to the review agent', async () => {
  const record = fakeRecord(['src/a.js']);
  const ctx = fakeCtx(() => {
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  ctx.llm = {
    async resolveModelInfo(provider, model) {
      return {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }] },
      };
    },
  };
  await runnerFor(record, ctx, { reasoningEffort: 'off' }).start();
  assert.equal(record.run.status, 'done');
  assert.equal(ctx.created[0].agentOptions.reasoningEffort, 'off');
});

test('an agent turn error fails the run with the model error instead of an incomplete report', async () => {
  const record = fakeRecord(['src/a.js']);
  let onError = null;
  const ctx = fakeCtx((_message, agent) => {
    onError?.({ agent, turn: 1, step: 1, error: new Error('provider "ss" model "m" does not support reasoning effort "off"') });
  });
  ctx.on = (name, listener) => {
    if (name === 'agent/error') onError = listener;
    return () => { onError = null; };
  };
  await runnerFor(record, ctx).start();
  assert.equal(record.run.status, 'error');
  assert.match(record.run.error, /审查 Agent 运行失败.*does not support reasoning effort/);
});

test('cancel resolves a pending whenIdle instead of hanging the run', async () => {
  const record = fakeRecord(['src/a.js']);
  const never = new Promise(() => {});
  const ctx = fakeCtx(() => {}, () => never);
  const runner = runnerFor(record, ctx, { reviewCoverageRetries: 0 });
  const task = runner.start();
  await new Promise((resolve) => setImmediate(resolve));
  await runner.cancel();
  await Promise.race([
    task,
    new Promise((_, reject) => setTimeout(() => reject(new Error('start did not return after cancel')), 1000)),
  ]);
  assert.equal(record.run.status, 'cancelled');
});

test('a missing global tool mask fails closed instead of running unguarded', async () => {
  const record = fakeRecord(['src/a.js']);
  const ctx = fakeCtx(() => {});
  ctx.agents.create = async (options) => {
    await options.setup?.({ systemPrompt: { section: () => () => {} } });
    return { agent: { id: 'a', followup() {}, async whenIdle() {} }, async dispose() {} };
  };
  await runnerFor(record, ctx).start();
  assert.equal(record.run.status, 'error');
  assert.match(record.run.error, /工具面不可用/);
});

test('missing files trigger bounded follow-ups, then incomplete', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => { prompts.push(message.content[0].text); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }).start();
  assert.equal(prompts.length, 2, 'task + one coverage follow-up');
  assert.match(prompts[1], /src\/a\.js/);
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingFiles, ['src/a.js', 'src/b.js']);
  assert.equal(record.run.missingSections.length, 2);
  assert.equal(ctx.disposed.length, 1);
});

test('cancel writes a terminal run status instead of leaving running', async () => {
  const record = fakeRecord(['src/a.js']);
  let release;
  const idle = new Promise((resolve) => { release = resolve; });
  const ctx = fakeCtx(() => {}, () => idle);
  const runner = runnerFor(record, ctx, { reviewCoverageRetries: 0 });
  const task = runner.start();
  await new Promise((resolve) => setImmediate(resolve));
  await runner.cancel();
  assert.equal(record.run.status, 'cancelled');
  assert.match(record.run.error, /取消/);
  release();
  await task;
});

test('a pre-existing analysis does not satisfy this run coverage', async () => {
  const record = fakeRecord(['src/a.js']);
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  const ctx = fakeCtx(() => {});
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingFiles, ['src/a.js']);
});

test('a same-round retry still requires fresh report and conclusion', async () => {
  const record = fakeRecord(['src/a.js']);
  record.round = 3;
  record.run = { round: 3, headSha: 'abc', status: 'error' };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  record.report = { verdict: 'pass', summary: '旧报告', risks: [], order: [], focus: {} };
  record.reportUpdatedAt = 100;
  record.conclusion = { summary: '旧结论', nextSteps: [], entries: null };
  record.conclusionUpdatedAt = 100;
  const ctx = fakeCtx(() => {});
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.deepEqual(record.run.missingFiles, []);
  assert.equal(record.run.missingSections.length, 2);
  assert.equal(record.run.status, 'incomplete');
});

test('a same-round retry restates files missing from the failed attempt', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js']);
  record.round = 3;
  record.run = { round: 3, headSha: 'abc', status: 'error', missingFiles: ['src/b.js'] };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  const prompts = [];
  const ctx = fakeCtx((message) => { prompts.push(message.content[0].text); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }).start();
  assert.deepEqual(record.run.missingFiles, ['src/b.js']);
  assert.match(prompts[0], /上次未完成：src\/b\.js/);
  assert.match(prompts[1], /src\/b\.js/);
  assert.match(prompts[0], /以下 1 个文件的分析会沿用/);
});

test('a same-round retry still counts a write-failed file as missing', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js']);
  record.round = 3;
  record.run = { round: 3, headSha: 'abc', status: 'error' };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  record.analyses.set('src/b.js', { status: 'error', error: 'stale revision', updatedAt: 100 });
  const prompts = [];
  const ctx = fakeCtx((message) => { prompts.push(message.content[0].text); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }).start();
  assert.deepEqual(record.run.missingFiles, ['src/b.js']);
  assert.match(prompts[1], /写回失败/);
  assert.match(prompts[1], /stale revision/);
});

test('a cancelled prior run does not relax coverage', async () => {
  const record = fakeRecord(['src/a.js']);
  record.round = 3;
  record.run = { round: 3, headSha: 'abc', status: 'cancelled' };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  const ctx = fakeCtx(() => {});
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.deepEqual(record.run.missingFiles, ['src/a.js']);
});

test('cancel during a pending create releases the fresh handle', async () => {
  const record = fakeRecord(['src/a.js']);
  const ctx = fakeCtx(() => {});
  const baseCreate = ctx.agents.create;
  ctx.agents.create = async (options) => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return baseCreate(options);
  };
  const runner = runnerFor(record, ctx, { reviewCoverageRetries: 0 });
  const task = runner.start();
  await new Promise((resolve) => setImmediate(resolve));
  await runner.cancel();
  await Promise.race([
    task,
    new Promise((_, reject) => setTimeout(() => reject(new Error('start did not return after cancel')), 1000)),
  ]);
  assert.equal(record.run.status, 'cancelled');
  assert.equal(ctx.disposed.length, 1);
});

test('agent errors mark the run error and still dispose', async () => {
  const record = fakeRecord(['src/a.js']);
  const ctx = fakeCtx(() => { throw new Error('agent failed'); });
  await runnerFor(record, ctx).start();
  assert.equal(record.run.status, 'error');
  assert.match(record.run.error, /agent failed/);
  assert.equal(ctx.disposed.length, 1);
});

test('userMessage uses the user source and a unique id', () => {
  const a = userMessage('x');
  const b = userMessage('x');
  assert.equal(a.role, 'user');
  assert.deepEqual(a.source, { kind: 'user' });
  assert.notEqual(a.id, b.id);
});

test('a planned diagram is step 7 of the task prompt, followed by the rules', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
    record.rounds[0].diagram.status = 'done';
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.ok(prompts[0].indexOf('7. 写完结论后产出变更图') > prompts[0].indexOf('6. 调用 `review_update_conclusion`'));
  assert.match(prompts[0], /## 出图规范/);
  assert.match(prompts[0], /"type": "architecture"/);
  assert.match(prompts[0], /本轮还要求 `review_update_diagram` 写回变更图。/);
  assert.equal(record.run.status, 'done');
  assert.deepEqual(record.run.missingSections, []);
});

test('a planned diagram that is never written leaves the round incomplete', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  const prompts = [];
  const ctx = fakeCtx((message) => { prompts.push(message.content[0].text); completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }).start();
  assert.equal(prompts.length, 2, 'task + one gap follow-up for the diagram');
  assert.match(prompts[1], /变更图/);
  assert.match(prompts[1], /review_update_diagram/);
  assert.match(prompts[1], /## 出图规范/);
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingSections, ['变更图（review_update_diagram）']);
  assert.match(record.run.error, /审查未完成/);
  assert.match(record.run.error, /变更图（review_update_diagram）未写回/);
});

test('a not-applicable diagram satisfies the planned step', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  const ctx = fakeCtx(() => {
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
    record.rounds[0].diagram.status = 'not-applicable';
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.equal(record.run.status, 'done');
});

test('a diagram written for another head does not satisfy the step', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record, { status: 'done', headSha: 'old' });
  const ctx = fakeCtx(() => { completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.deepEqual(record.run.missingSections, ['变更图（review_update_diagram）']);
});

test('an immaterial gate tells the agent not to draw', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record, { gate: { decision: 'immaterial', reasons: ['only-tests-and-supporting-files'], forced: false } });
  let prompt = '';
  const ctx = fakeCtx((message) => {
    prompt = message.content[0].text;
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.match(prompt, /不满足出图门槛（only-tests-and-supporting-files）/);
  assert.doesNotMatch(prompt, /出图规范/);
  assert.equal(record.run.status, 'done');
});

test('a round without a diagram plan says nothing about diagrams', async () => {
  const record = fakeRecord(['src/a.js']);
  let prompt = '';
  const ctx = fakeCtx((message) => {
    prompt = message.content[0].text;
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.doesNotMatch(prompt, /review_update_diagram/);
  assert.equal(record.run.status, 'done');
});

test('a same-round retry keeps an existing diagram and says so', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record, { status: 'done' });
  record.run = { round: 1, headSha: 'abc', status: 'error' };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  let prompt = '';
  const ctx = fakeCtx((message) => { prompt = message.content[0].text; completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.match(prompt, /变更图已写回或已判定不适用/);
  assert.doesNotMatch(prompt, /## 出图规范/);
  assert.equal(record.run.status, 'done');
});

test('the read-only prompt lists the write and test tools', async () => {
  const record = fakeRecord(['src/a.js']);
  const ctx = fakeCtx(() => { completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }).start();
  assert.match(ctx.promptSections[0].text, /review_update_diagram/);
  assert.match(ctx.promptSections[0].text, /review_run_tests/);
  assert.match(ctx.promptSections[0].text, /不写审查数据/);
});

test('a diagram-only gap gets follow-ups in the sections-only branch too', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  const prompts = [];
  const ctx = fakeCtx((message) => { prompts.push(message.content[0].text); completeReview(record); });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }, { analyze: false }).start();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /## 出图规范/);
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingSections, ['变更图（review_update_diagram）']);
  assert.match(record.run.error, /变更图（review_update_diagram）未写回/);
});

test('a diagram written during a gap follow-up completes the round', async () => {
  const record = fakeRecord(['src/a.js']);
  planDiagram(record);
  let calls = 0;
  const ctx = fakeCtx(() => {
    calls += 1;
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    if (calls > 1) record.rounds[0].diagram.status = 'done';
    completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }).start();
  assert.equal(record.run.status, 'done');
  assert.deepEqual(record.run.missingSections, []);
});

test('carried files are reused and the prompt lists only files needing re-analysis', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js']);
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 10, summary: 'old' });
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/b.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx, {}, { carriedFiles: ['src/a.js'] }).start();
  assert.equal(record.run.status, 'done');
  assert.deepEqual(record.run.reusedFiles, ['src/a.js']);
  assert.match(prompts[0], /其中 1 个需要重新分析，1 个自上轮以来未变更/);
  assert.match(prompts[0], /本轮需要重新分析的文件（1 个）：/);
  assert.match(prompts[0], /- src\/b\.js/);
});

test('an analyze skip note replaces the per-file analysis instruction', async () => {
  const record = fakeRecord(['src/a.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    completeReview(record);
  });
  await runnerFor(record, ctx, {}, {
    analyze: false,
    analyzeNote: '自动跳过逐文件分析说明',
    analysisSkipped: 'autoAnalyzeMaxFiles',
  }).start();
  assert.match(prompts[0], /自动跳过逐文件分析说明/);
  assert.equal(record.run.analyze, false);
  assert.equal(record.run.analysisSkipped, 'autoAnalyzeMaxFiles');
});

test('the task prompt allows chaining the revision returned by write tools', async () => {
  const record = fakeRecord(['src/a.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx).start();
  assert.match(prompts[0], /写回工具成功的结果会返回最新 revision/);
  assert.doesNotMatch(prompts[0], /每次写回前如果 revision 可能已变/);
});

test('the task prompt includes rule packs matched by changed file paths', async () => {
  const record = fakeRecord(['src/a.ts', 'pkg/b.go', 'README.md']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    prompts.push(message.content[0].text);
    for (const file of record.files) record.analyses.set(file.path, { status: 'done', updatedAt: Date.now() });
    completeReview(record);
  });
  await runnerFor(record, ctx).start();
  assert.match(prompts[0], /## 路径专项规则/);
  assert.match(prompts[0], /### JS\/TS 与 React（1 个文件）\n命中文件：src\/a\.ts/);
  assert.match(prompts[0], /### Go（1 个文件）\n命中文件：pkg\/b\.go/);
  assert.match(prompts[0], /### 通用（1 个文件）\n命中文件：README\.md/);
  assert.doesNotMatch(prompts[0], /### GitHub Actions 工作流/);
  assert.doesNotMatch(prompts[0], /### JSON/);
  assert.match(prompts[0], /不要为了规则包凑 finding/);
});

test('files over the batch size are analyzed in sequential batches; report and conclusion wait for the last one', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js', 'src/c.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    const text = message.content[0].text;
    prompts.push(text);
    for (const file of ['src/a.js', 'src/b.js', 'src/c.js']) {
      if (text.includes(`- ${file}`)) record.analyses.set(file, { status: 'done', updatedAt: Date.now() });
    }
    if (text.includes('这是最后一批')) completeReview(record);
  });
  await runnerFor(record, ctx, {}, { analyzeBatchSize: 2 }).start();
  assert.equal(record.run.status, 'done');
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /本批文件（第 1\/2 批，共 2 个文件）/);
  assert.match(prompts[0], /- src\/a\.js/);
  assert.match(prompts[0], /- src\/b\.js/);
  assert.doesNotMatch(prompts[0], /- src\/c\.js/);
  assert.match(prompts[0], /全部批次完成前不要调用 `review_update_report`/);
  assert.match(prompts[1], /继续逐文件分析：第 2\/2 批（共 1 个文件）/);
  assert.match(prompts[1], /- src\/c\.js/);
  assert.match(prompts[1], /这是最后一批/);
  assert.match(prompts[1], /review_update_conclusion/);
});

test('batch gaps are chased per batch before moving on', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    const text = message.content[0].text;
    prompts.push(text);
    if (text.includes('以下文件还没有完成 `review_update_analysis`：')) {
      if (text.includes('- src/a.js')) record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
      return;
    }
    if (text.includes('继续逐文件分析：第 2/2 批')) {
      record.analyses.set('src/b.js', { status: 'done', updatedAt: Date.now() });
      completeReview(record);
    }
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }, { analyzeBatchSize: 1 }).start();
  assert.equal(record.run.status, 'done');
  assert.equal(prompts.length, 3, 'task + batch-1 gap + batch-2');
  assert.match(prompts[1], /以下文件还没有完成 `review_update_analysis`/);
  assert.match(prompts[1], /- src\/a\.js/);
  assert.match(prompts[2], /第 2\/2 批/);
});

test('a batch file that stays missing marks the round incomplete', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    const text = message.content[0].text;
    prompts.push(text);
    if (text.includes('继续逐文件分析：第 2/2 批')) {
      record.analyses.set('src/b.js', { status: 'done', updatedAt: Date.now() });
      completeReview(record);
    }
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }, { analyzeBatchSize: 1 }).start();
  assert.equal(record.run.status, 'incomplete');
  assert.deepEqual(record.run.missingFiles, ['src/a.js']);
  assert.ok(prompts.some((text) => text.includes('以下文件还没有完成 `review_update_analysis`：') && text.includes('- src/a.js')));
});

test('a same-round retry in batch mode keeps the reused files in the task prompt', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js', 'src/c.js']);
  record.round = 3;
  record.run = { round: 3, headSha: 'abc', status: 'error' };
  record.analyses.set('src/a.js', { status: 'done', updatedAt: 100 });
  const prompts = [];
  const ctx = fakeCtx((message) => {
    const text = message.content[0].text;
    prompts.push(text);
    for (const file of ['src/b.js', 'src/c.js']) {
      if (text.includes(`- ${file}`)) record.analyses.set(file, { status: 'done', updatedAt: Date.now() });
    }
    if (text.includes('这是最后一批')) completeReview(record);
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 0 }, { analyzeBatchSize: 1 }).start();
  assert.equal(record.run.status, 'done');
  assert.match(prompts[0], /其中 1 个自上轮以来未变更、沿用上一轮分析/);
  assert.match(prompts[0], /需分析的 2 个文件分 2 批进行/);
});

test('a batch gap that succeeds clears the stale missing file before a later agent error', async () => {
  const record = fakeRecord(['src/a.js', 'src/b.js']);
  const prompts = [];
  const ctx = fakeCtx((message) => {
    const text = message.content[0].text;
    prompts.push(text);
    if (text.includes('以下文件还没有完成 `review_update_analysis`：') && text.includes('- src/a.js')) {
      record.analyses.set('src/a.js', { status: 'done', updatedAt: Date.now() });
      return;
    }
    if (text.includes('继续逐文件分析：第 2/2 批')) throw new Error('agent failed');
  });
  await runnerFor(record, ctx, { reviewCoverageRetries: 1 }, { analyzeBatchSize: 1 }).start();
  assert.equal(record.run.status, 'error');
  assert.match(record.run.error, /agent failed/);
  assert.deepEqual(record.run.missingFiles, []);
});
