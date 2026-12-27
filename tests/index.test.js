/**
 * Integration tests for the host half (index.js) against the conclusion-history
 * contract (§1/§3): legacy cache migration, async /conclude with stages and
 * cancellation, idempotent publishing, human versions + locked item ids and
 * auto-regeneration.
 *
 * The Host services (webServer / connection / llm / fetch) are faked; no network
 * and no real `~/.dsh/pr-review` cache is touched (HOME points at a temp dir).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstatSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { promisify } from 'node:util';

import { loadPrompt } from '../prompts.js';
import { findingId } from '../review-model.js';

const execFileAsync = promisify(execFile);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolve with the promise, or a sentinel value after `ms` (clears its timer either way). */
function within(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ status: -1, json: null }), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        resolve({ status: -2, json: null, error: String(error) });
      },
    );
  });
}

const CACHE_SLUG = 'forgejo-acme__demo.json';

function textResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return JSON.parse(body);
    },
    async text() {
      return body;
    },
  };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    },
    async text() {
      return JSON.stringify(payload);
    },
  };
}

/** Default fake fetch: only the pull-list poll is allowed, everything else fails loudly. */
async function defaultFetch(url) {
  const target = String(url);
  if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
  throw new Error(`unexpected fetch in test: ${target}`);
}

/** LLM stream helper: yield one text answer and a stop finish chunk. */
function llmFromText(text) {
  return () => (async function* () {
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}

/** LLM stream that only completes after `ms` (or rejects when the call is aborted). */
function llmSlow(ms, text = '{}') {
  return (options) => (async function* () {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('This operation was aborted'));
      };
      if (options.signal.aborted) return onAbort();
      options.signal.addEventListener('abort', onAbort, { once: true });
    });
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}

function legacyReview(overrides = {}) {
  return {
    number: 1,
    round: 1,
    status: 'done',
    headSha: 'abc123',
    startedAt: 100,
    finishedAt: 200,
    error: null,
    pull: {
      number: 1,
      title: 'PR 标题',
      body: '',
      author: 'dev',
      state: 'open',
      merged: false,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      headRef: 'feature',
      headSha: 'abc123',
      baseRef: 'main',
      baseSha: 'def456',
      url: 'https://git.example/acme/demo/pulls/1',
      platform: 'forgejo',
      repo: 'acme/demo',
    },
    files: [{ path: 'src/a.js', previousPath: '', status: 'modified', additions: 1, deletions: 0, changes: 1 }],
    filesTruncated: false,
    analyses: [{
      file: 'src/a.js',
      status: 'done',
      error: null,
      summary: '文件分析',
      logic: '',
      walkthrough: [],
      chat: [],
      updatedAt: 150,
    }],
    findings: [],
    report: {
      summary: '初步报告',
      order: [{ file: 'src/a.js', reason: '' }],
    },
    conclusion: {
      summary: '旧结论',
      nextSteps: ['旧下一步'],
      entries: null,
    },
    dismissed: [],
    rounds: [{
      round: 1,
      headSha: 'abc123',
      startedAt: 100,
      finishedAt: 200,
      baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
      snapshots: [{
        version: 1,
        createdAt: 500,
        source: 'model',
        findings: [],
        report: { summary: '初步报告', order: [] },
        conclusion: { summary: '旧结论', nextSteps: ['旧下一步'], entries: null },
        verdict: 'pass',
        coverage: { analyzed: 1, total: 1, unanalyzed: [] },
        resolutions: [],
      }],
      published: [{
        id: 555,
        url: 'https://git.example/comment/555',
        round: 1,
        snapshotVersion: 1,
        includeIds: null,
        publishedAt: 300,
        itemCount: 1,
      }],
      feedback: null,
    }],
    findingsUpdatedAt: 0,
    analysesUpdatedAt: 150,
    reportUpdatedAt: 0,
    conclusionUpdatedAt: 500,
    pullChat: [],
    comment: { id: 555, url: 'https://git.example/comment/555', publishedAt: 300 },
    revision: 1,
    audit: [],
    ...overrides,
  };
}

/** One round with a single frozen snapshot, for publish/re-render tests. */
function roundWithSnapshot(findings, conclusion, extra = {}) {
  return {
    round: 1,
    headSha: 'abc123',
    startedAt: 100,
    finishedAt: 200,
    baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots: [{
      version: 1,
      createdAt: 500,
      source: 'model',
      findings,
      report: { summary: '初步报告', order: [{ file: 'src/a.js', reason: '' }] },
      conclusion,
      verdict: findings.some((item) => item.severity === 'block') ? 'block' : 'suggest',
      coverage: { analyzed: 1, total: 1, unanalyzed: [] },
      resolutions: [],
    }],
    published: [],
    feedback: null,
    ...extra,
  };
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) this.body += String(chunk);
    },
  };
}

function makeReq(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return {
    method,
    url,
    headers: {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
    resume() {},
  };
}

/** Boot one plugin instance on faked Host services and a temp HOME cache. */
async function setup(options = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-test-'));
  const cachePath = path.join(home, '.dsh', 'pr-review', CACHE_SLUG);
  await mkdir(path.dirname(cachePath), { recursive: true });
  const reviews = options.reviews === undefined ? { 1: legacyReview() } : options.reviews;
  // `cacheText` writes a pre-baked (possibly corrupt) cache instead of the legacy payload.
  await writeFile(cachePath, options.cacheText ?? JSON.stringify({ savedAt: 1, reviews }), 'utf8');
  if (options.settings !== undefined) {
    await writeFile(
      path.join(home, '.dsh', 'pr-review', 'settings.json'),
      typeof options.settings === 'string' ? options.settings : JSON.stringify(options.settings),
      'utf8',
    );
  }

  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const previousFetch = globalThis.fetch;
  const fetchState = { handler: options.fetch ?? defaultFetch };
  globalThis.fetch = (...args) => fetchState.handler(...args);
  const llmState = { handler: options.llm ?? llmFromText('{}') };

  const routes = new Map();
  const routesByPath = new Map();
  const cleanups = [];
  const toolRegistry = new Map();
  const promptContexts = [];
  const promptSections = [];
  const agentState = { mounts: [], restrictions: [], followups: [], disposed: [], createOptions: null };
  // Tools are executed exactly as the Host would expose them to an agent, so an agent
  // scenario can write through the real review_* handlers instead of faking a record.
  async function executeTool(name, args, agent) {
    const definition = toolRegistry.get(name);
    if (definition === undefined) throw new Error(`tool ${name} is not registered`);
    return definition.execute(args, { agent, signal: AbortSignal.timeout(5000) });
  }
  const agentPresets = options.agentPresets ?? {
    async register() {
      return () => {};
    },
    async mount(_agentCtx, id) {
      agentState.mounts.push(id);
    },
  };
  const agentsService = options.agents ?? {
    async create(createOptions) {
      agentState.createOptions = createOptions;
      let pending = Promise.resolve();
      const agent = {
        id: createOptions.sessionId,
        followup(message) {
          agentState.followups.push(message);
          if (typeof options.onAgentFollowup === 'function') {
            pending = pending.then(() => options.onAgentFollowup({ message, agent, executeTool, agentState }));
          }
        },
        async whenIdle() {
          await pending;
        },
      };
      await createOptions.setup?.({
        systemPrompt: {
          section(definition) {
            promptSections.push(definition);
            return () => {};
          },
        },
        tools: {
          restrict(filter) {
            agentState.restrictions.push(filter);
            return () => {};
          },
        },
      });
      return {
        agent,
        async dispose() {
          agentState.disposed.push(agent.id);
        },
      };
    },
  };
  const ctx = {
    tools: {
      register(definition) {
        toolRegistry.set(definition.name, definition);
        return () => toolRegistry.delete(definition.name);
      },
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    get(name) {
      if (name === 'tools') return ctx.tools;
      if (name === 'systemPrompt') return ctx.systemPrompt;
      if (name === 'agentPresets') return agentPresets;
      if (name === 'agents') return agentsService;
      return undefined;
    },
    agents: agentsService,
    agentPresets,
    systemPrompt: {
      section(definition) {
        promptSections.push(definition);
        return () => {};
      },
      context(definition) {
        if (options.promptContextThrows === true) throw new Error('prompt context rejected');
        promptContexts.push(definition);
        return () => {};
      },
    },
    on() {
      return () => {};
    },
    webServer: {
      register(entry) {
        routes.set(entry.path, entry.handler);
        routesByPath.set(entry.path, entry);
        return () => {
          routes.delete(entry.path);
          routesByPath.delete(entry.path);
        };
      },
    },
    llm: {
      stream: (streamOptions) => llmState.handler(streamOptions),
    },
  };

  const { apply } = await import('../index.js');
  apply(ctx, {
    platform: 'forgejo',
    baseUrl: 'https://git.example',
    repo: 'acme/demo',
    token: 'test-token',
    provider: 'test-provider',
    model: 'test-model',
    pollSeconds: 3600,
    commentLanguage: options.commentLanguage ?? 'zh',
    // The Agent only includes per-file analysis when autoAnalyze is on; most tests keep it
    // off to avoid the review-runner work unless the test is about that path.
    ...(options.useDefaultAutoAnalyze === true ? {} : { autoAnalyze: options.autoAnalyze === true }),
    ...(options.reviewCoverageRetries === undefined ? {} : { reviewCoverageRetries: options.reviewCoverageRetries }),
    ...(options.autoDiagram === undefined ? {} : { autoDiagram: options.autoDiagram }),
    ...(options.runTests === undefined ? {} : { runTests: options.runTests }),
    ...(options.testCommand === undefined ? {} : { testCommand: options.testCommand }),
    ...(options.testTimeoutMs === undefined ? {} : { testTimeoutMs: options.testTimeoutMs }),
    ...(options.testOutputChars === undefined ? {} : { testOutputChars: options.testOutputChars }),
    ...(options.testSpawn === undefined ? {} : { testSpawn: options.testSpawn }),
    ...(options.config ?? {}),
  });

  const ownerPeer = { principal: { kind: 'owner' } };

  async function call(pathname, method = 'GET', body) {
    const url = new URL(pathname, 'http://localhost');
    const handler = routes.get(url.pathname);
    assert.ok(handler !== undefined, `route ${url.pathname} is registered`);
    const res = makeRes();
    await handler(makeReq(method, pathname, body), res, ownerPeer);
    return { status: res.statusCode, json: res.body === '' ? null : JSON.parse(res.body) };
  }

  async function review(number = 1) {
    const response = await call(`/pr-review-api/review?number=${number}`);
    return response.json.review;
  }

  // Wait until the async cache load has put the legacy record in place.
  // Corrupt-cache and prune-only setups have no record 1 to wait for.
  if (options.skipLoadedCheck !== true) {
    let loaded = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      loaded = await review();
      if (loaded !== null) break;
      await delay(10);
    }
    assert.notEqual(loaded, null, 'legacy review record loaded from cache');
  }

  return {
    home,
    ctx,
    call,
    routesByPath,
    review,
    tools: toolRegistry,
    promptContexts,
    promptSections,
    /** Snapshot text the registered runtime-context provider returns for one session. */
    promptContext(sessionId = 'session-a', name = 'pr-review: focus') {
      const provider = promptContexts.find((entry) => entry.name === name);
      assert.ok(provider, `runtime context ${name} is registered`);
      return provider.text({ session: { id: sessionId } });
    },
    async runTool(name, args = {}, agent = { session: { id: 'session-a' } }) {
      const definition = toolRegistry.get(name);
      assert.ok(definition, `tool ${name} is registered`);
      const value = await definition.execute(args, { agent, signal: AbortSignal.timeout(5000) });
      const blocks = definition.output.render(args, value);
      assert.ok(Array.isArray(blocks), 'output.render returns content blocks');
      return blocks.map((block) => String(block.text ?? '')).join('\n');
    },
    llmState,
    fetchState,
    agentState,
    async waitForConcluding(number = 1, timeout = 4000) {
      const deadline = Date.now() + timeout;
      let current = null;
      while (Date.now() < deadline) {
        current = await review(number);
        if (current !== null && current.concluding === null) return current;
        await delay(15);
      }
      throw new Error('timed out waiting for the conclusion job to finish');
    },
    async waitFor(number, predicate, timeout = 4000) {
      const deadline = Date.now() + timeout;
      let current = null;
      while (Date.now() < deadline) {
        current = await review(number);
        if (current !== null && predicate(current)) return current;
        await delay(15);
      }
      throw new Error('timed out waiting for the expected review state');
    },
    async dispose() {
      for (const cleanup of cleanups.reverse()) cleanup();
      process.env.HOME = previousHome;
      globalThis.fetch = previousFetch;
      await rm(home, { recursive: true, force: true });
    },
  };
}

test('review routes declare required auth and only answer the owner peer', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord() } });
  try {
    for (const entry of plugin.routesByPath.values()) assert.equal(entry.auth, 'required');
    const entry = plugin.routesByPath.get('/pr-review-api/prs');
    assert.ok(entry, 'prs route is registered');
    for (const peer of [undefined, { principal: { kind: 'guest' } }]) {
      const res = {
        statusCode: 200,
        body: '',
        setHeader() {},
        end(chunk) {
          if (chunk !== undefined) this.body += String(chunk);
        },
      };
      await entry.handler({ method: 'GET', url: '/pr-review-api/prs' }, res, peer);
      assert.equal(res.statusCode, 403);
    }
  } finally {
    await plugin.dispose();
  }
});

test('chat finding ops map to finding ids and dismiss/remove semantics', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      findings: [{ file: 'src/a.js', line: 3, severity: 'suggest', problem: '补测试', fix: '' }],
    });
    const id = (await plugin.review()).findings[0].id;
    const ops = await plugin.call('/pr-review-api/finding-ops', 'POST', {
      number: 1,
      ops: [
        { op: 'updateFinding', id, severity: 'block' },
        { op: 'removeFinding', id, dismiss: true },
      ],
    });
    assert.equal(ops.status, 200);
    assert.equal(ops.json.applied, 2);
    assert.equal(ops.json.review.findings.length, 0);
    assert.equal(ops.json.review.dismissed[0].id, id);
  } finally {
    await plugin.dispose();
  }
});

test('a file chat applies findingOps by id to the canonical findings list', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      findings: [{ file: 'src/a.js', line: 3, severity: 'suggest', problem: '原问题', fix: '' }],
    });
    const id = (await plugin.review()).findings[0].id;
    plugin.llmState.handler = llmFromText(JSON.stringify({
      answer: '好',
      findingOps: [
        { op: 'updateFinding', id, severity: 'block', problem: '改写后的问题' },
        { op: 'addFinding', file: 'src/a.js', line: 9, severity: 'suggest', problem: '新增意见', fix: '修法' },
      ],
    }));
    const chat = await plugin.call('/pr-review-api/chat', 'POST', { number: 1, message: '改成阻塞并补一条', path: 'src/a.js' });
    assert.equal(chat.status, 200);
    assert.equal(chat.json.applied, 2);
    const review = await plugin.review();
    assert.equal(review.findings.length, 2);
    const updated = review.findings.find((item) => item.id === id);
    assert.equal(updated.severity, 'block');
    assert.equal(updated.problem, '改写后的问题');
    assert.ok(review.findings.some((item) => item.problem === '新增意见'));
  } finally {
    await plugin.dispose();
  }
});

test('an overview chat applies conclusionOps to the entry list', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '' }],
    });
    const id = (await plugin.review()).findings[0].id;
    plugin.llmState.handler = llmFromText(JSON.stringify({
      answer: '好',
      conclusionOps: [
        { op: 'updateSummary', summary: '新的最终判断' },
        { op: 'updateNextSteps', nextSteps: ['第一步'] },
        { op: 'setEntryHidden', findingId: id, hidden: true },
      ],
    }));
    const chat = await plugin.call('/pr-review-api/chat', 'POST', { number: 1, message: '这条不发布' });
    assert.equal(chat.status, 200);
    assert.equal(chat.json.applied, 3);
    const review = await plugin.review();
    assert.equal(review.conclusion.summary, '新的最终判断');
    assert.deepEqual(review.conclusion.nextSteps, ['第一步']);
    assert.deepEqual(review.conclusion.entries, [{ findingId: id, hidden: true }]);
    assert.equal(review.conclusionView, null, 'edits before a snapshot stay pending');
    // Freezing publishes the live conclusion as the current view.
    await plugin.runTool('review_update_conclusion', {
      number: 1,
      revision: review.revision,
      summary: review.conclusion.summary,
    });
    const frozen = await plugin.review();
    assert.equal(frozen.conclusionView.all[0].hidden, true);
  } finally {
    await plugin.dispose();
  }
});

test('a chat reply with an unknown op is rejected at the route', async () => {
  const plugin = await setup();
  try {
    plugin.llmState.handler = llmFromText(JSON.stringify({
      answer: '好',
      findingOps: [{ op: 'remove', index: 1 }],
    }));
    const chat = await plugin.call('/pr-review-api/chat', 'POST', { number: 1, message: '删掉第一条' });
    assert.equal(chat.status, 500);
    assert.match(chat.json.error.message, /未知 op/);
  } finally {
    await plugin.dispose();
  }
});

test('chat finding ops are atomic: a later invalid op leaves no changes', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      findings: [{ file: 'src/a.js', line: 3, severity: 'suggest', problem: '原问题', fix: '' }],
    });
    const before = await plugin.review();
    const id = before.findings[0].id;
    const result = await plugin.call('/pr-review-api/finding-ops', 'POST', {
      number: 1,
      ops: [
        { op: 'updateFinding', id, severity: 'block', problem: '改写后的问题' },
        { op: 'updateSummary', summary: '不该写入的摘要' },
        { op: 'addFinding', file: 'src/a.js', line: 9, severity: 'fatal', problem: '坏 op' },
      ],
    });
    assert.equal(result.status, 400);
    assert.match(result.json.error.message, /severity/);
    const after = await plugin.review();
    assert.equal(after.findings.length, 1);
    assert.equal(after.findings[0].severity, 'suggest', 'the valid update must not stick');
    assert.equal(after.findings[0].problem, '原问题');
    assert.equal(after.conclusion.summary, before.conclusion.summary);
  } finally {
    await plugin.dispose();
  }
});

test('chat finding ops reject duplicate file+normalized-problem keys', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      findings: [
        { file: 'src/a.js', line: 3, severity: 'suggest', problem: '会崩', fix: '' },
        { file: 'src/a.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
      ],
    });
    const before = await plugin.review();
    const add = await plugin.call('/pr-review-api/finding-ops', 'POST', {
      number: 1,
      ops: [{ op: 'addFinding', file: '  src/a.js  ', line: 7, severity: 'block', problem: '  会崩  ' }],
    });
    assert.equal(add.status, 400);
    assert.match(add.json.error.message, /同一条 finding 已存在/);
    assert.equal((await plugin.review()).findings.length, before.findings.length);

    const second = before.findings.find((item) => item.problem === '补测试');
    const update = await plugin.call('/pr-review-api/finding-ops', 'POST', {
      number: 1,
      ops: [{ op: 'updateFinding', id: second.id, problem: ' 会崩 ' }],
    });
    assert.equal(update.status, 400);
    assert.match(update.json.error.message, /同一条 finding 已存在/);
    const after = await plugin.review();
    assert.equal(after.findings.find((item) => item.id === second.id).problem, '补测试');
  } finally {
    await plugin.dispose();
  }
});

test('addFinding derives the id from the validated trimmed file', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    const result = await plugin.call('/pr-review-api/finding-ops', 'POST', {
      number: 1,
      ops: [{ op: 'addFinding', file: '  src/a.js  ', line: 3, severity: 'suggest', problem: '新问题', fix: '' }],
    });
    assert.equal(result.status, 200);
    const finding = result.json.review.findings.find((item) => item.problem === '新问题');
    assert.equal(finding.file, 'src/a.js');
    assert.equal(finding.id, findingId('src/a.js', '新问题'));
  } finally {
    await plugin.dispose();
  }
});

test('a failed review is retried in the same round, never as a new round', async () => {
  // The poll sees the same head sha: retrying must not bump `round` or grow the history.
  const fetchWithSameHead = async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) {
      return jsonResponse(200, [{
        number: 1,
        title: 'PR 标题',
        user: { login: 'dev' },
        head: { ref: 'feature', sha: 'abc123' },
        base: { ref: 'main', sha: 'def456' },
        additions: 1,
        deletions: 0,
        changed_files: 1,
        html_url: 'https://git.example/acme/demo/pulls/1',
      }]);
    }
    throw new Error(`unexpected fetch in retry test: ${target}`);
  };
  const plugin = await setup({
    reviews: { 1: legacyReview({ status: 'error', finishedAt: 1, error: '第一次审查失败' }) },
    fetch: fetchWithSameHead,
  });
  try {
    const review = await plugin.waitFor(1, (current) => current.status === 'error' && current.finishedAt > 1);
    assert.equal(review.rounds.length, 1, 'retry must not append a round entry');
    assert.equal(review.rounds[0].round, 1, 'retry must stay in round 1');
    assert.equal(review.rounds[0].snapshots.length, 1, 'the old conclusion version is kept');
  } finally {
    await plugin.dispose();
  }
});

test('/feedback stores raw implementer replies without calling the model', async () => {
  const previousFinding = { id: 'f-1', severity: 'block', file: 'src/a.js', line: 3, problem: '旧问题' };
  const round1 = roundWithSnapshot([], { summary: '上一轮结论', nextSteps: [], entries: null }, {
    published: [{ id: 555, url: 'https://git.example/comment/555', round: 1, snapshotVersion: 1, includeIds: null, publishedAt: 300, itemCount: 1 }],
  });
  const round2 = {
    round: 2,
    headSha: 'abc123',
    startedAt: 600,
    finishedAt: 700,
    baseline: { round: 1, headSha: 'abc123', findings: [previousFinding], dismissed: [] },
    snapshots: [],
    published: [],
    feedback: null,
  };
  const comments = [
    { id: 555, user: { login: 'reviewer' }, created_at: '2026-01-01T00:00:00Z', body: '审查评论' },
    { id: 700, user: { login: 'dev' }, created_at: '2026-01-02T00:00:00Z', body: '**已修复** 第 1 条' },
  ];
  let modelCalls = 0;
  const plugin = await setup({
    reviews: { 1: legacyReview({ round: 2, conclusion: null, rounds: [round1, round2], feedback: null }) },
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/issues/1/comments')) return jsonResponse(200, comments);
      throw new Error(`unexpected fetch in feedback test: ${target}`);
    },
    llm: (options) => {
      modelCalls += 1;
      return llmFromText('{}')(options);
    },
  });
  try {
    const result = await plugin.call('/pr-review-api/feedback', 'POST', { number: 1 });
    assert.equal(result.status, 200);
    assert.equal(result.json.parsed, false);
    assert.equal(modelCalls, 0, 'feedback never calls the model');
    // Only the implementer's reply is kept, markdown intact for the client renderer.
    assert.equal(result.json.feedback.comments.length, 1);
    assert.equal(result.json.feedback.comments[0].body, '**已修复** 第 1 条');

    const stored = await plugin.review();
    const currentRound = stored.rounds[stored.rounds.length - 1];
    assert.equal(currentRound.round, 2);
    assert.equal(currentRound.published.length, 0, 'the current round stays unpublished');
    assert.equal(stored.feedback.comments[0].body, '**已修复** 第 1 条');
    assert.equal(stored.feedback.lastCommentId, 700);
    assert.equal(stored.feedback.states, undefined, 'raw comments are not parsed into states');
  } finally {
    await plugin.dispose();
  }
});

test('/feedback reports no-previous-review before any comment is published', async () => {
  const round = roundWithSnapshot([], { summary: '结论', nextSteps: [], entries: null });
  const plugin = await setup({
    reviews: { 1: legacyReview({ rounds: [round], feedback: null, comment: null }) },
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      throw new Error(`unexpected fetch in feedback test: ${target}`);
    },
  });
  try {
    const result = await plugin.call('/pr-review-api/feedback', 'POST', { number: 1 });
    assert.equal(result.status, 200);
    assert.equal(result.json.parsed, false);
    assert.equal(result.json.reason, 'no-previous-review');
  } finally {
    await plugin.dispose();
  }
});

test('registers the read-only review tools on the host registry', async () => {
  const plugin = await setup();
  try {
    for (const name of [
      'review_list_prs',
      'review_get',
      'review_get_report',
      'review_list_files',
      'review_get_analysis',
      'review_get_findings',
      'review_get_diff',
      'review_get_file',
      'review_list_rounds',
      'review_get_round',
      'review_get_comments',
      'review_update_analysis',
      'review_update_report',
      'review_update_conclusion',
      'review_add_finding',
      'review_update_finding',
      'review_remove_finding',
      'review_run_agent',
      'review_publish',
      'review_get_links',
    ]) {
      assert.ok(plugin.tools.has(name), `tool ${name} is registered`);
    }
    for (const definition of plugin.tools.values()) {
      assert.equal(typeof definition.description, 'string');
      assert.equal(typeof definition.execute, 'function');
      assert.equal(typeof definition.output.render, 'function');
      assert.equal(definition.parameters.type, 'object');
    }
  } finally {
    await plugin.dispose();
  }
});

test('review_get and review_list_files read the loaded review', async () => {
  const plugin = await setup({
    reviews: {
      1: newShapeRecord({
        findings: [{ id: 'f-11112222', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
        report: { summary: '初步报告', order: [{ file: 'src/a.js', reason: '' }] },
      }),
    },
  });
  try {
    const summary = await plugin.runTool('review_get');
    assert.match(summary, /PR #1/);
    assert.match(summary, /第 1 轮/);
    assert.match(summary, /已分析 1\/1/);
    assert.match(summary, /findings：1 条/);

    const files = await plugin.runTool('review_list_files');
    assert.match(files, /src\/a\.js/);
    assert.match(files, /已分析（1 条 finding）/);

    const report = await plugin.runTool('review_get_report');
    assert.match(report, /改动概述：初步报告/);
    assert.match(report, /阅读顺序：/);
  } finally {
    await plugin.dispose();
  }
});

test('review_get_analysis renders one findings section with inline suggestions', async () => {
  const plugin = await setup({
    reviews: {
      1: newShapeRecord({
        findings: [
          { id: 'f-11112222', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '加判空' },
          { id: 'f-33334444', file: 'src/a.js', line: 0, severity: 'suggest', problem: '补测试', fix: '' },
        ],
      }),
    },
  });
  try {
    const analysis = await plugin.runTool('review_get_analysis', { path: 'src/a.js' });
    assert.match(analysis, /findings：2 条/);
    assert.match(analysis, /- f-11112222 \[block\] 行 3：会崩 —— 修法：加判空/);
    assert.match(analysis, /^- f-33334444 \[suggest\] 补测试$/m);
  } finally {
    await plugin.dispose();
  }
});

test('/active binds a session to the PR the panel shows; tools default to it', async () => {
  const second = legacyReview({
    number: 2,
    headSha: 'def789',
    finishedAt: 300,
    pull: { ...legacyReview().pull, number: 2, title: '第二个 PR', headSha: 'def789', url: 'https://git.example/acme/demo/pulls/2' },
    files: [{ path: 'src/b.js', previousPath: '', status: 'modified', additions: 2, deletions: 0, changes: 2 }],
    conclusion: null,
    comment: null,
  });
  const plugin = await setup({ reviews: { 1: legacyReview(), 2: second } });
  try {
    const bound = await plugin.call('/pr-review-api/active', 'POST', { sessionId: 'session-a', number: 2 });
    assert.equal(bound.status, 200);
    assert.equal(bound.json.active, 2);

    const picked = await plugin.runTool('review_get');
    assert.match(picked, /PR #2/);

    const explicit = await plugin.runTool('review_get', { number: 1 });
    assert.match(explicit, /PR #1/);

    // Another session is not affected by that binding.
    const other = await plugin.runTool('review_get', {}, { session: { id: 'session-b' } });
    assert.match(other, /PR #2/, 'without a binding the newest review is used');
  } finally {
    await plugin.dispose();
  }
});

test('review_get_comments returns the platform comments oldest first', async () => {
  const plugin = await setup({
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/issues/1/comments')) {
        return jsonResponse(200, [
          { id: 10, user: { login: 'dev' }, created_at: '2026-11-01T09:00:00Z', body: '第一条评论' },
          { id: 11, user: { login: 'reviewer' }, created_at: '2026-11-01T10:00:00Z', body: '**已修复**' },
        ]);
      }
      throw new Error(`unexpected fetch in comments test: ${target}`);
    },
  });
  try {
    const comments = await plugin.runTool('review_get_comments');
    assert.match(comments, /评论 2 条/);
    assert.ok(comments.indexOf('第一条评论') < comments.indexOf('已修复'), 'oldest comment comes first');
  } finally {
    await plugin.dispose();
  }
});

test('review_update_analysis writes with an optimistic lock and records audit', async () => {
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0 }) },
  });
  try {
    const summary = await plugin.runTool('review_get');
    assert.match(summary, /revision：0/);

    await assert.rejects(
      () => plugin.runTool('review_update_analysis', { path: 'src/a.js', revision: 7, summary: '过期写入' }),
      /revision/,
    );

    await assert.rejects(
      () => plugin.runTool('review_update_analysis', { path: 'src/missing.js', revision: 0, summary: 'x' }),
      /不在变更文件/,
    );

    const written = await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      summary: '改写后的摘要',
      logic: '新的逻辑',
      findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '人写的问题', fix: '人写的修法' }],
    });
    assert.match(written, /已更新分析/);
    assert.match(written, /revision 1/);
    assert.match(written, /findings 1 条/);

    const stored = await plugin.review();
    assert.equal(stored.revision, 1);
    const analysis = stored.analyses.find((item) => item.file === 'src/a.js');
    assert.equal(analysis.summary, '改写后的摘要');
    assert.equal(analysis.logic, '新的逻辑');
    assert.deepEqual(analysis.walkthrough, []);
    assert.equal(stored.findings.length, 1);
    assert.equal(stored.findings[0].problem, '人写的问题');
    assert.equal(stored.findings[0].fix, '人写的修法');
    assert.equal(stored.findings[0].severity, 'block');
    assert.equal(stored.audit.length, 1);
    assert.equal(stored.audit[0].tool, 'review_update_analysis');
    assert.match(stored.audit[0].summary, /src\/a\.js/);

    // A stale revision is rejected after the write bumped the record.
    await assert.rejects(
      () => plugin.runTool('review_update_analysis', { path: 'src/a.js', revision: 0, summary: 'again' }),
      /revision 1/,
    );
  } finally {
    await plugin.dispose();
  }
});

test('review_update_report rewrites the report and marks the conclusion stale', async () => {
  const plugin = await setup({
    reviews: {
      1: newShapeRecord({
        revision: 0,
        conclusionUpdatedAt: 500,
        rounds: [{
          round: 1,
          headSha: 'abc',
          startedAt: 1,
          finishedAt: 2,
          baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
          snapshots: [{
            version: 1,
            createdAt: 500,
            source: 'model',
            findings: [],
            report: { summary: '', order: [] },
            conclusion: { summary: '', nextSteps: [], entries: null },
            verdict: 'pass',
            coverage: { analyzed: 1, total: 1, unanalyzed: [] },
            resolutions: [],
          }],
          published: [],
          feedback: null,
        }],
      }),
    },
  });
  try {
    const written = await plugin.runTool('review_update_report', {
      revision: 0,
      summary: '人写的总体摘要',
      order: [{ file: 'src/a.js', reason: '先看这里' }],
      findings: [{ severity: 'suggest', problem: '人写的整体问题', fix: '' }],
    });
    assert.match(written, /已更新总体报告/);

    const stored = await plugin.review();
    assert.equal(stored.revision, 1);
    assert.equal(stored.report.summary, '人写的总体摘要');
    assert.equal(stored.report.order[0].reason, '先看这里');
    assert.equal(stored.findings.length, 1);
    assert.equal(stored.findings[0].file, '');
    assert.equal(stored.stale, true);

    const summary = await plugin.runTool('review_get');
    assert.match(summary, /revision：1/);
    assert.match(summary, /结论之后有新的改动/);
  } finally {
    await plugin.dispose();
  }
});

test('/active binds the panel focus to the runtime-context snapshot', async () => {
  const plugin = await setup();
  try {
    const result = await plugin.call('/pr-review-api/active', 'POST', {
      sessionId: 'session-a',
      number: 1,
      view: 'file',
      path: 'src/a.js',
      pane: 'analysis',
      round: 1,
    });
    assert.equal(result.status, 200);
    assert.equal(result.json.active, 1);

    const text = plugin.promptContext('session-a');
    assert.match(text, /<review-context>/);
    assert.match(text, /PR #1/);
    assert.match(text, /第 1 轮/);
    assert.match(text, /当前查看：文件 src\/a\.js/);
    assert.match(text, /revision：1/);

    // Another session has no binding, so it contributes nothing.
    assert.equal(plugin.promptContext('session-b'), '');

    // A binding whose review record is not loaded (yet) has nothing to describe.
    await plugin.call('/pr-review-api/active', 'POST', { sessionId: 'session-c', number: 42 });
    assert.equal(plugin.promptContext('session-c'), '');

    // Clearing the binding removes the snapshot.
    await plugin.call('/pr-review-api/active', 'POST', { sessionId: 'session-a' });
    assert.equal(plugin.promptContext('session-a'), '');
  } finally {
    await plugin.dispose();
  }
});

test('/active and /focus bind each session to its own repository review', async () => {
  const plugin = await setup();
  try {
    const otherRecord = legacyReview({
      pull: { ...legacyReview().pull, number: 1, title: 'PR other', repo: 'other/proj', url: 'https://git.example/other/proj/pulls/1' },
    });
    await writeFile(
      path.join(plugin.home, '.dsh', 'pr-review', 'forgejo-other__proj.json'),
      JSON.stringify({ savedAt: 1, reviews: { 1: otherRecord } }),
      'utf8',
    );
    const otherQuery = 'repo=other%2Fproj&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example';
    const ownQuery = 'repo=acme%2Fdemo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example';
    const boundOther = await plugin.call(`/pr-review-api/active?${otherQuery}`, 'POST', { sessionId: 'session-other', number: 1 });
    assert.equal(boundOther.json.active, 1);
    const boundOwn = await plugin.call(`/pr-review-api/focus?${ownQuery}`, 'POST', { sessionId: 'session-own', number: 1 });
    assert.equal(boundOwn.json.active, 1);
    const otherText = plugin.promptContext('session-other');
    const ownText = plugin.promptContext('session-own');
    assert.match(otherText, /other\/proj · PR #1 · PR other/);
    assert.match(ownText, /acme\/demo · PR #1 · PR 标题/);
    await plugin.call(`/pr-review-api/active?${otherQuery}`, 'POST', { sessionId: 'session-other' });
    assert.equal(plugin.promptContext('session-other'), '');
    assert.match(plugin.promptContext('session-own'), /acme\/demo · PR #1/);
  } finally {
    await plugin.dispose();
  }
});

test('/focus makes the snapshot follow the panel', async () => {
  const plugin = await setup();
  try {
    // A focus report is itself a binding: it must work even if the panel's /active report was
    // released by a late cleanup request.
    await plugin.call('/pr-review-api/focus', 'POST', {
      sessionId: 'session-a',
      number: 1,
      view: 'overview',
    });
    assert.match(plugin.promptContext('session-a'), /当前查看：总览/);

    // Same focus again: the snapshot text is unchanged, so the host sees no new section.
    const same = await plugin.call('/pr-review-api/focus', 'POST', {
      sessionId: 'session-a',
      number: 1,
      view: 'overview',
    });
    assert.equal(same.json.active, 1);
    assert.match(plugin.promptContext('session-a'), /当前查看：总览/);
    // The host dedupes by comparing the contributed text, so an unchanged panel has to render
    // byte-identical text — otherwise every step would re-emit a snapshot.
    assert.equal(plugin.promptContext('session-a'), plugin.promptContext('session-a'));

    // Switching to a file changes the snapshot, so the agent learns what "this file" means.
    await plugin.call('/pr-review-api/focus', 'POST', {
      sessionId: 'session-a',
      number: 1,
      view: 'file',
      path: 'src/a.js',
      pane: 'diff',
    });
    assert.match(plugin.promptContext('session-a'), /当前查看：文件 src\/a\.js/);
    assert.match(plugin.promptContext('session-a'), /已分析（0 条 finding）/);
    assert.doesNotMatch(plugin.promptContext('session-a'), / \/ 建议/);
  } finally {
    await plugin.dispose();
  }
});

test('a rejected runtime-context registration leaves the plugin usable', async () => {
  const plugin = await setup({ promptContextThrows: true });
  try {
    assert.equal(plugin.promptContexts.length, 0);
    // The panel and its tools keep working without a snapshot: the routes and data are the
    // contract, the context contribution is an enhancement.
    const bound = await plugin.call('/pr-review-api/active', 'POST', {
      sessionId: 'session-a',
      number: 1,
      view: 'overview',
    });
    assert.equal(bound.status, 200);
    const loaded = await plugin.call('/pr-review-api/review?number=1');
    assert.equal(loaded.status, 200);
    assert.notEqual(loaded.json.review, null);
  } finally {
    await plugin.dispose();
  }
});

test('the review-data system prompt section comes from prompts/review-data.md', async () => {
  const plugin = await setup();
  try {
    const section = plugin.promptSections.find((entry) => entry.name === 'pr-review: review-data');
    assert.ok(section !== undefined, 'review-data section is registered');
    assert.equal(section.text, loadPrompt('review-data'));
    assert.match(section.text, /review_update_finding/);
    assert.match(section.text, /review_run_agent/);
  } finally {
    await plugin.dispose();
  }
});

test('review_update_analysis writes with an optimistic lock and records audit', async () => {
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0 }) },
  });
  try {
    const summary = await plugin.runTool('review_get');
    assert.match(summary, /revision：0/);

    await assert.rejects(
      () => plugin.runTool('review_update_analysis', { path: 'src/a.js', revision: 7, summary: '过期写入' }),
      /revision/,
    );

    await assert.rejects(
      () => plugin.runTool('review_update_analysis', { path: 'src/missing.js', revision: 0, summary: 'x' }),
      /不在变更文件/,
    );

    const written = await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      summary: '改写后的摘要',
      logic: '新的逻辑',
      findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '人写的问题', fix: '人写的修法' }],
    });
    assert.match(written, /已更新分析/);
    assert.match(written, /revision 1/);
    assert.match(written, /findings 1 条/);

    const stored = await plugin.review();
    assert.equal(stored.revision, 1);
    const analysis = stored.analyses.find((item) => item.file === 'src/a.js');
    assert.equal(analysis.summary, '改写后的摘要');
    assert.equal(analysis.logic, '新的逻辑');
    assert.deepEqual(analysis.walkthrough, []);
    assert.equal(stored.findings.length, 1);
    assert.equal(stored.findings[0].problem, '人写的问题');
    assert.equal(stored.findings[0].fix, '人写的修法');
    assert.equal(stored.findings[0].severity, 'block');
    assert.equal(stored.audit.length, 1);
    assert.equal(stored.audit[0].tool, 'review_update_analysis');
    assert.match(stored.audit[0].summary, /src\/a\.js/);

    // A stale revision is rejected after the write bumped the record.
    await assert.rejects(
      () => plugin.runTool('review_update_analysis', { path: 'src/a.js', revision: 0, summary: 'again' }),
      /revision 1/,
    );
  } finally {
    await plugin.dispose();
  }
});

test('review_update_report rewrites the report and marks the conclusion stale', async () => {
  const plugin = await setup({
    reviews: {
      1: newShapeRecord({
        revision: 0,
        conclusionUpdatedAt: 500,
        rounds: [{
          round: 1,
          headSha: 'abc',
          startedAt: 1,
          finishedAt: 2,
          baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
          snapshots: [{
            version: 1,
            createdAt: 500,
            source: 'model',
            findings: [],
            report: { summary: '', order: [] },
            conclusion: { summary: '', nextSteps: [], entries: null },
            verdict: 'pass',
            coverage: { analyzed: 1, total: 1, unanalyzed: [] },
            resolutions: [],
          }],
          published: [],
          feedback: null,
        }],
      }),
    },
  });
  try {
    const written = await plugin.runTool('review_update_report', {
      revision: 0,
      summary: '人写的总体摘要',
      order: [{ file: 'src/a.js', reason: '先看这里' }],
      findings: [{ severity: 'suggest', problem: '人写的整体问题', fix: '' }],
    });
    assert.match(written, /已更新总体报告/);

    const stored = await plugin.review();
    assert.equal(stored.revision, 1);
    assert.equal(stored.report.summary, '人写的总体摘要');
    assert.equal(stored.report.order[0].reason, '先看这里');
    assert.equal(stored.findings.length, 1);
    assert.equal(stored.findings[0].file, '');
    assert.equal(stored.stale, true);

    const summary = await plugin.runTool('review_get');
    assert.match(summary, /revision：1/);
    assert.match(summary, /结论之后有新的改动/);
  } finally {
    await plugin.dispose();
  }
});

test('review_update_analysis ignores the legacy issues argument', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    // `issues`/`suggestions` 参数已从 schema 移除：只有 findings 会写入审查数据。
    const written = await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      summary: '新形状',
      issues: [{ point: '旧的逐文件意见', suggestion: '旧修法', line: 1, severity: 'block' }],
      suggestions: [{ point: '旧参数建议', line: 7 }],
      findings: [{ file: 'src/a.js', line: 1, severity: 'block', problem: '阻塞 finding', fix: '修法' }],
    });
    assert.match(written, /findings 1 条/);

    const stored = await plugin.review();
    assert.equal(stored.findings.length, 1);
    assert.equal(stored.findings[0].problem, '阻塞 finding');
    assert.equal(stored.findings[0].fix, '修法');
    assert.ok(!JSON.stringify(stored.findings).includes('旧参数建议'));
    assert.ok(!JSON.stringify(stored.findings).includes('旧的逐文件意见'));
    assert.ok(!('explanations' in stored));
  } finally {
    await plugin.dispose();
  }
});

test('review_update_analysis writes the per-segment walkthrough and keeps it across partial edits', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    const walkthrough = [
      { title: 'loadConfig：读取配置', detail: '读取环境变量并合并默认值。', hunk: 1, context: { label: 'loadConfig', startLine: 10, endLine: 24 } },
      { title: 'applyPatch：应用覆盖', detail: '把覆盖项写回配置。', hunk: 2, context: null },
    ];
    const written = await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: 0,
      summary: '逐段分析写回',
      walkthrough,
    });
    assert.match(written, /已更新分析/);

    const stored = await plugin.review();
    assert.deepEqual(stored.analyses.find((item) => item.file === 'src/a.js').walkthrough, walkthrough);

    // 只改 summary 的写回不能丢掉已有段落：walkthrough 未传即保留。
    const partial = await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: stored.revision,
      summary: '只改摘要',
    });
    assert.match(partial, /已更新分析/);
    const kept = await plugin.review();
    assert.deepEqual(kept.analyses.find((item) => item.file === 'src/a.js').walkthrough, walkthrough);

    // 显式传空数组才是清空。
    await plugin.runTool('review_update_analysis', {
      path: 'src/a.js',
      revision: kept.revision,
      walkthrough: [],
    });
    const cleared = await plugin.review();
    assert.deepEqual(cleared.analyses.find((item) => item.file === 'src/a.js').walkthrough, []);
  } finally {
    await plugin.dispose();
  }
});

test('review_get_analysis reports the walkthrough count', async () => {
  const plugin = await setup({
    reviews: {
      1: newShapeRecord({
        analyses: [{
          file: 'src/a.js',
          status: 'done',
          error: null,
          summary: '文件分析',
          logic: '读取配置',
          walkthrough: [{ title: 'loadConfig：读取配置', detail: '读取环境变量并合并默认值。', hunk: 1 }],
          chat: [],
          updatedAt: 1,
        }],
      }),
    },
  });
  try {
    const text = await plugin.runTool('review_get_analysis', { path: 'src/a.js' });
    assert.match(text, /walkthrough：1 段/);
    assert.match(text, /逻辑：读取配置/);
  } finally {
    await plugin.dispose();
  }
});

test('review_update_conclusion rewrites the current conclusion (the next publish body)', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    const written = await plugin.runTool('review_update_conclusion', {
      revision: 0,
      summary: '人工调整后的摘要',
      entries: [],
      nextSteps: ['合并前确认边界'],
    });
    assert.match(written, /已写入结论/);
    assert.match(written, /阻塞项 0 条/);

    const stored = await plugin.review();
    assert.equal(stored.revision, 1);
    assert.equal(stored.conclusion.summary, '人工调整后的摘要');
    assert.deepEqual(stored.conclusion.entries, []);
    assert.deepEqual(stored.conclusion.nextSteps, ['合并前确认边界']);

    const round = stored.rounds[stored.rounds.length - 1];
    assert.equal(round.snapshots.length, 1, 'a human version is appended to the round history');
    assert.equal(round.snapshots[0].source, 'human');
    assert.ok(round.snapshots[0].createdAt > 0);
    assert.equal(stored.audit[0].tool, 'review_update_conclusion');

    await assert.rejects(
      () => plugin.runTool('review_update_conclusion', { revision: 0, summary: 'again' }),
      /revision 1/,
    );
  } finally {
    await plugin.dispose();
  }
});

test('review_update_conclusion creates the first conclusion for a round without one', async () => {
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0 }) },
  });
  try {
    const text = await plugin.runTool('review_update_conclusion', { revision: 0, summary: 'x' });
    assert.match(text, /已写入结论/);
    const review = await plugin.review();
    assert.equal(review.conclusion.summary, 'x');
    assert.equal(review.rounds[0].snapshots.length, 1);
  } finally {
    await plugin.dispose();
  }
});

test('review_update_conclusion requires a summary for the first snapshot', async () => {
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0 }) },
  });
  try {
    await assert.rejects(
      () => plugin.runTool('review_update_conclusion', { revision: 0, entries: [] }),
      /首次写结论需要 summary/,
    );
    await assert.rejects(
      () => plugin.runTool('review_update_conclusion', { revision: 0, summary: '   ' }),
      /首次写结论需要 summary/,
    );
    const review = await plugin.review();
    assert.deepEqual(review.rounds[0].snapshots, [], 'no snapshot may be frozen without a summary');
  } finally {
    await plugin.dispose();
  }
});

test('review_update_report creates the first report for a round without one', async () => {
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0, report: null }) },
  });
  try {
    const text = await plugin.runTool('review_update_report', { revision: 0, summary: '新报告', findings: [] });
    assert.match(text, /已更新总体报告/);
    const review = await plugin.review();
    assert.equal(review.report.summary, '新报告');
  } finally {
    await plugin.dispose();
  }
});


test('the review payload carries the current round number', async () => {
  const plugin = await setup({ reviews: { 1: legacyReview({ round: 2 }) } });
  try {
    const review = await plugin.review();
    assert.equal(review.round, 2);
  } finally {
    await plugin.dispose();
  }
});

test('a restored incomplete agent run stays visible through review_get', async () => {
  const plugin = await setup({
    reviews: {
      1: legacyReview({
        run: {
          status: 'incomplete',
          agentSessionId: 'agent-1',
          startedAt: 1,
          finishedAt: 2,
          missingFiles: ['src/a.js'],
          missingSections: ['最终结论（review_update_conclusion）'],
          error: '审查未完成：1 个文件、1 个收口项缺失',
        },
      }),
    },
  });
  try {
    const review = await plugin.review();
    assert.equal(review.run.status, 'incomplete');
    assert.deepEqual(review.run.missingFiles, ['src/a.js']);
    assert.deepEqual(review.run.missingSections, ['最终结论（review_update_conclusion）']);
  } finally {
    await plugin.dispose();
  }
});

test('a run left running by a restart is restored as an interruption', async () => {
  const plugin = await setup({
    reviews: { 1: legacyReview({ run: { status: 'running', agentSessionId: 'agent-1', startedAt: 1 } }) },
  });
  try {
    const review = await plugin.review();
    assert.equal(review.run.status, 'error');
    assert.match(review.run.error, /应用重启/);
  } finally {
    await plugin.dispose();
  }
});

test('review_get_links returns the PR and latest comment links', async () => {
  const plugin = await setup();
  try {
    const text = await plugin.runTool('review_get_links');
    assert.match(text, /PR #1/);
    assert.match(text, /https:\/\/git\.example\/acme\/demo\/pulls\/1/);
    assert.match(text, /https:\/\/git\.example\/comment\/555/);
  } finally {
    await plugin.dispose();
  }
});

test('review_publish posts the current conclusion as a PR comment', async () => {
  const finding = { id: 'f-1', severity: 'block', file: 'src/a.js', line: 3, problem: '必须修' };
  const conclusion = { summary: '旧结论', nextSteps: ['旧下一步'], entries: null };
  const plugin = await setup({
    reviews: {
      1: legacyReview({
        findings: [finding],
        conclusion,
        rounds: [roundWithSnapshot([finding], conclusion)],
      }),
    },
    fetch: async (url, init) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/issues/1/comments') && init?.method === 'POST') {
        return jsonResponse(201, { id: 901, html_url: 'https://git.example/comment/901' });
      }
      throw new Error(`unexpected fetch in publish tool test: ${target}`);
    },
  });
  try {
    const text = await plugin.runTool('review_publish');
    assert.match(text, /已发布审查评论/);
    assert.match(text, /https:\/\/git\.example\/comment\/901/);

    const stored = await plugin.review();
    const published = stored.published.find((entry) => entry.id === 901);
    assert.ok(published, 'the publish entry is recorded on the round');
    assert.equal(published.url, 'https://git.example/comment/901');
    assert.equal(published.snapshotVersion, 1);
    assert.equal(published.itemCount, 1);

    // The same round/version cannot be published twice without force.
    await assert.rejects(() => plugin.runTool('review_publish'), /已经发布过/);
    const forced = await plugin.runTool('review_publish', { force: true });
    assert.match(forced, /已发布审查评论/);
  } finally {
    await plugin.dispose();
  }
});

test('review_publish allows a summary-only comment when there are no findings', async () => {
  const conclusion = { summary: '没有发现问题，可以直接合并。', nextSteps: [], entries: null };
  const captured = [];
  const plugin = await setup({
    reviews: {
      1: legacyReview({
        findings: [],
        conclusion,
        rounds: [roundWithSnapshot([], conclusion)],
      }),
    },
    fetch: async (url, init) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/issues/1/comments') && init?.method === 'POST') {
        captured.push(JSON.parse(String(init.body)));
        return jsonResponse(201, { id: 904, html_url: 'https://git.example/comment/904' });
      }
      throw new Error(`unexpected fetch in summary-only publish test: ${target}`);
    },
  });
  try {
    const text = await plugin.runTool('review_publish');
    assert.match(text, /已发布审查评论/);
    assert.equal(captured.length, 1);
    assert.match(captured[0].body, /没有发现问题/);
    assert.match(captured[0].body, /无阻塞项/);
    const stored = await plugin.review();
    assert.equal(stored.published.find((entry) => entry.id === 904).itemCount, 0);

    // An explicit empty selection is still a user error.
    await assert.rejects(
      () => plugin.runTool('review_publish', { includeIds: [], force: true }),
      /至少选择一条/,
    );
  } finally {
    await plugin.dispose();
  }
});

test('review_publish blocks a stale conclusion or incomplete coverage', async () => {
  const finding = { id: 'f-1', severity: 'block', file: 'src/a.js', line: 3, problem: '必须修' };
  const conclusion = { summary: '旧结论', nextSteps: [], entries: null };
  const stale = await setup({
    reviews: {
      1: legacyReview({
        findings: [finding],
        conclusion,
        findingsUpdatedAt: 600,
        rounds: [roundWithSnapshot([finding], conclusion)],
      }),
    },
  });
  try {
    await assert.rejects(() => stale.runTool('review_publish'), /结论已过期/);
  } finally {
    await stale.dispose();
  }

  const partial = await setup({
    reviews: {
      1: legacyReview({
        files: [
          { path: 'src/a.js', previousPath: '', status: 'modified', additions: 1, deletions: 0, changes: 1 },
          { path: 'src/b.js', previousPath: '', status: 'modified', additions: 1, deletions: 0, changes: 1 },
        ],
        findings: [finding],
        conclusion,
        rounds: [roundWithSnapshot([finding], conclusion)],
      }),
    },
  });
  try {
    await assert.rejects(() => partial.runTool('review_publish'), /审查未完成/);
  } finally {
    await partial.dispose();
  }
});


test('review_publish honours includeIds for a partial comment', async () => {
  const captured = [];
  const findings = [
    { id: 'f-keep', severity: 'suggest', file: 'src/a.js', line: 1, problem: '保留的建议' },
    { id: 'f-drop', severity: 'suggest', file: 'src/a.js', line: 2, problem: '不要发的建议' },
    { id: 'f-hidden', severity: 'suggest', file: 'src/a.js', line: 3, problem: '已隐藏的建议' },
  ];
  const conclusion = {
    summary: '部分发布测试',
    nextSteps: ['旧下一步'],
    entries: [
      { findingId: 'f-keep' },
      { findingId: 'f-drop' },
      { findingId: 'f-hidden', hidden: true },
    ],
  };
  const plugin = await setup({
    reviews: {
      1: legacyReview({
        findings,
        conclusion,
        rounds: [roundWithSnapshot(findings, conclusion)],
        comment: null,
      }),
    },
    fetch: async (url, init) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/issues/1/comments') && init?.method === 'POST') {
        captured.push(JSON.parse(String(init.body)));
        return jsonResponse(201, { id: 902, html_url: 'https://git.example/comment/902' });
      }
      throw new Error(`unexpected fetch in partial publish test: ${target}`);
    },
  });
  try {
    const written = await plugin.runTool('review_publish', { includeIds: ['f-keep'] });
    assert.match(written, /已发布审查评论/);
    assert.match(written, /本次仅纳入 1 条勾选条目/);
    assert.equal(captured.length, 1);
    assert.match(captured[0].body, /保留的建议/);
    assert.doesNotMatch(captured[0].body, /不要发的建议/);
    assert.doesNotMatch(captured[0].body, /已隐藏的建议/);
    assert.match(captured[0].body, /旧下一步/);

    // Selecting nothing is rejected instead of publishing an empty review.
    await assert.rejects(
      () => plugin.runTool('review_publish', { includeIds: ['missing-id'], force: true }),
      /至少选择一条/,
    );
    // Hidden entries can never be re-included through includeIds.
    await assert.rejects(
      () => plugin.runTool('review_publish', { includeIds: ['f-keep', 'f-hidden'], force: true }),
      /不能包含已隐藏/,
    );
  } finally {
    await plugin.dispose();
  }
});

test('/comment/preview renders the latest snapshot and blocks a stale conclusion', async () => {
  const findings = [
    { id: 'f-1', severity: 'suggest', file: 'src/a.js', line: 1, problem: '可见问题' },
    { id: 'f-2', severity: 'suggest', file: 'src/a.js', line: 2, problem: '隐藏问题' },
  ];
  const conclusion = {
    summary: '预览测试',
    nextSteps: ['下一步'],
    entries: [{ findingId: 'f-1' }, { findingId: 'f-2', hidden: true }],
  };
  const plugin = await setup({
    reviews: { 1: legacyReview({ findings, conclusion, rounds: [roundWithSnapshot(findings, conclusion)] }) },
  });
  try {
    const result = await plugin.call('/pr-review-api/comment/preview', 'POST', { number: 1 });
    assert.equal(result.status, 200);
    assert.match(result.json.markdown, /预览测试/);
    assert.match(result.json.markdown, /可见问题/);
    assert.doesNotMatch(result.json.markdown, /隐藏问题/);
    assert.match(result.json.markdown, /下一步/);
    assert.deepEqual(
      result.json.items.map((item) => [item.id, item.hidden]),
      [['f-1', false], ['f-2', true]],
    );
  } finally {
    await plugin.dispose();
  }

  const stale = await setup({
    reviews: {
      1: legacyReview({ findings, conclusion, findingsUpdatedAt: 600, rounds: [roundWithSnapshot(findings, conclusion)] }),
    },
  });
  try {
    const result = await stale.call('/pr-review-api/comment/preview', 'POST', { number: 1 });
    assert.equal(result.status, 400);
    assert.equal(result.json.error.code, 'stale-conclusion');
  } finally {
    await stale.dispose();
  }
});

// ---------- cache durability, list truncation, pruning, explain dedupe ----------

test('an unreadable cache is archived aside and surfaced rather than silently overwritten', async () => {
  const plugin = await setup({ cacheText: '{"reviews": {', skipLoadedCheck: true });
  try {
    let prs = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      prs = await plugin.call('/pr-review-api/prs');
      if (String(prs.json.cacheError) !== '') break;
      await delay(10);
    }
    assert.equal(prs.status, 200);
    assert.match(String(prs.json.cacheError), /另存为/);
    const dir = path.join(plugin.home, '.dsh', 'pr-review');
    const files = await readdir(dir);
    assert.equal(files.some((name) => name.includes('.corrupt-')), true, 'corrupt cache kept for recovery');
    assert.equal(files.includes(CACHE_SLUG), false, 'the unreadable file is moved, not left to be overwritten');
  } finally {
    await plugin.dispose();
  }
});

test('cache saves go through a temp file and leave no stray files behind', async () => {
  const plugin = await setup();
  try {
    const before = await plugin.review();
    await plugin.runTool('review_update_report', {
      revision: before.revision,
      verdict: 'pass',
      summary: '缓存写入测试',
    });
    await delay(950); // scheduleSave debounce
    const dir = path.join(plugin.home, '.dsh', 'pr-review');
    const files = await readdir(dir);
    assert.deepEqual(files, [CACHE_SLUG], 'only the cache file remains (temp file was renamed away)');
    const payload = JSON.parse(await readFile(path.join(dir, CACHE_SLUG), 'utf8'));
    assert.ok(payload.reviews['1'], 'cache parses and still carries the review');
  } finally {
    await plugin.dispose();
  }
});

test('the pull list flags when older open pull requests were cut off', async () => {
  const pulls = Array.from({ length: 21 }, (_, index) => ({
    number: index + 2,
    title: `PR ${index + 2}`,
    user: { login: 'dev' },
    head: { ref: 'feature', sha: '' },
    base: { ref: 'main' },
    updated_at: '',
    created_at: '',
    additions: 0,
    deletions: 0,
    changed_files: 0,
    html_url: '',
  }));
  const fetchHandler = async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) return jsonResponse(200, pulls);
    throw new Error(`unexpected fetch in test: ${target}`);
  };
  const plugin = await setup({ fetch: fetchHandler });
  try {
    let list = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      list = (await plugin.call('/pr-review-api/prs')).json;
      if (list.lastPollAt > 0) break;
      await delay(10);
    }
    assert.equal(list.prs.length, 20, 'the list is capped at the newest 20');
    assert.equal(list.prs[0].number, 2);
    assert.equal(list.truncatedList, true, 'the cut-off is flagged for the panel');
  } finally {
    await plugin.dispose();
  }
});

test('the cache prunes the oldest unpublished reviews and keeps published history', async () => {
  const reviews = {};
  for (let number = 2; number <= 52; number += 1) {
    reviews[number] = legacyReview({
      number,
      headSha: `h${number}`,
      finishedAt: number * 10,
      rounds: [roundWithSnapshot([], { summary: '', nextSteps: [], entries: null }, {
        round: 1,
        headSha: `h${number}`,
        startedAt: number * 10,
        finishedAt: number * 10,
        published: [],
      })],
      comment: null,
    });
  }
  // Oldest record of all, but published: must survive the prune.
  reviews[100] = legacyReview({
    number: 100,
    headSha: 'h100',
    finishedAt: 1,
    rounds: [roundWithSnapshot([], { summary: '', nextSteps: [], entries: null }, {
      round: 1,
      headSha: 'h100',
      startedAt: 1,
      finishedAt: 1,
      published: [{ id: 900, url: 'https://git.example/comment/900', round: 1, snapshotVersion: 1, publishedAt: 1, itemCount: 1 }],
    })],
  });
  const plugin = await setup({ reviews, skipLoadedCheck: true });
  try {
    let list = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      list = (await plugin.call('/pr-review-api/prs')).json;
      if (list.lastPollAt > 0) break;
      await delay(10);
    }
    const kept = Object.keys(list.reviews).map(Number);
    assert.equal(kept.length, 50, 'the cache is capped at 50 records');
    assert.equal(kept.includes(2), false, 'oldest unpublished record was pruned');
    assert.equal(kept.includes(3), false);
    assert.equal(kept.includes(52), true, 'newest record survives');
    assert.equal(kept.includes(100), true, 'published history is never pruned');
  } finally {
    await plugin.dispose();
  }
});
test('polling deletes closed and merged PR reviews entirely, including published ones', async () => {
  const basePull = legacyReview().pull;
  const reviews = {
    1: legacyReview({ number: 1, pull: { ...basePull, number: 1 } }),
    2: legacyReview({ number: 2, pull: { ...basePull, number: 2 } }),
    3: legacyReview({ number: 3, pull: { ...basePull, number: 3 } }),
    4: legacyReview({ number: 4, pull: { ...basePull, number: 4 } }),
  };
  const detailState = {
    1: { state: 'closed', merged: false },
    2: { state: 'closed', merged: true },
    3: { state: 'open', merged: false },
  };
  const fetchHandler = async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
    const detail = /\/pulls\/(\d+)(?:\?.*)?$/.exec(target);
    if (detail !== null) {
      const number = Number(detail[1]);
      if (detailState[number] === undefined) throw new Error(`pull ${number} detail unavailable`);
      return jsonResponse(200, {
        number,
        title: `PR ${number}`,
        body: '',
        user: { login: 'dev' },
        state: detailState[number].state,
        merged: detailState[number].merged,
        additions: 1,
        deletions: 0,
        changed_files: 1,
        head: { ref: 'feature', sha: 'abc123' },
        base: { ref: 'main', sha: 'def456' },
        html_url: `https://git.example/acme/demo/pulls/${number}`,
      });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
  const plugin = await setup({
    reviews,
    fetch: fetchHandler,
    skipLoadedCheck: true,
    config: { autoReview: false },
  });
  try {
    let list = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      list = (await plugin.call('/pr-review-api/prs')).json;
      if (list.lastPollAt > 0) break;
      await delay(10);
    }
    assert.equal(list.reviews['1'], undefined, 'closed PR review is deleted');
    assert.equal(list.reviews['2'], undefined, 'merged PR review is deleted');
    assert.notEqual(list.reviews['3'], undefined, 'open PR review is kept');
    assert.notEqual(list.reviews['4'], undefined, 'PR whose state cannot be verified is kept');
    await delay(950);
    const cached = JSON.parse(await readFile(path.join(plugin.home, '.dsh', 'pr-review', CACHE_SLUG), 'utf8'));
    assert.deepEqual(Object.keys(cached.reviews).sort(), ['3', '4'], 'the deletion is persisted');
  } finally {
    await plugin.dispose();
  }
});

test('polling cancels a running review and removes its worktree when the PR closes', async () => {
  const workspace = await makeGitWorkspace();
  const baseFetch = agentFetch(workspace.headSha);
  const fetchHandler = async (url) => {
    const target = String(url);
    if (/\/pulls\/1(?:\?.*)?$/.test(target)) {
      return jsonResponse(200, {
        number: 1,
        title: 'PR 标题',
        body: '',
        user: { login: 'dev' },
        state: 'closed',
        merged: false,
        additions: 1,
        deletions: 0,
        changed_files: 1,
        head: { ref: 'feature', sha: workspace.headSha },
        base: { ref: 'main', sha: 'def456' },
        html_url: 'https://git.example/acme/demo/pulls/1',
      });
    }
    return baseFetch(url);
  };
  let resolveFollowup;
  const followupStarted = new Promise((resolve) => {
    resolveFollowup = resolve;
  });
  const plugin = await setup({
    fetch: fetchHandler,
    skipLoadedCheck: true,
    config: { autoReview: false },
    onAgentFollowup: async () => {
      resolveFollowup();
      await new Promise(() => {});
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    await followupStarted;
    const agentId = plugin.agentState.createOptions.sessionId;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await plugin.call('/pr-review-api/refresh', 'POST');
      if ((await plugin.review(1)) === null) break;
      await delay(20);
    }
    assert.equal(await plugin.review(1), null, 'closed PR record is deleted');
    for (let attempt = 0; attempt < 200 && !plugin.agentState.disposed.includes(agentId); attempt += 1) {
      await delay(10);
    }
    assert.ok(plugin.agentState.disposed.includes(agentId), 'running agent is disposed');
    let worktrees = '';
    for (let attempt = 0; attempt < 200; attempt += 1) {
      ({ stdout: worktrees } = await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'list', '--porcelain']));
      if (!worktrees.includes('dsh-pr-review-head-')) break;
      await delay(20);
    }
    assert.equal(worktrees.includes('dsh-pr-review-head-'), false, 'temporary worktree is removed');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('startup sweep leaves a markerless legacy worktree alone', async () => {
  const workspace = await makeGitWorkspace();
  const legacy = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-head-'));
  await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'add', '--detach', legacy, workspace.headSha]);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(legacy, old, old);
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: async (url) => {
      if (String(url).includes('/pulls?state=open')) return jsonResponse(200, []);
      throw new Error(`unexpected fetch in test: ${String(url)}`);
    },
  });
  try {
    await delay(150);
    assert.doesNotThrow(() => lstatSync(legacy), 'markerless legacy worktree is not auto-removed');
    const { stdout } = await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'list', '--porcelain']);
    assert.equal(stdout.includes('dsh-pr-review-head-'), true, 'legacy git registration is left intact');
  } finally {
    await plugin.dispose();
    await rm(legacy, { recursive: true, force: true });
    await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'prune']);
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('startup sweep removes a fresh worktree whose owning process is gone', async () => {
  const workspace = await makeGitWorkspace();
  const orphan = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-head-'));
  await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'add', '--detach', orphan, workspace.headSha]);
  const deadPid = 2147483646;
  assert.throws(() => process.kill(deadPid, 0));
  await writeFile(`${orphan}.lock`, JSON.stringify({ pid: deadPid, workspace: workspace.dir, linked: [] }), 'utf8');
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: async (url) => {
      if (String(url).includes('/pulls?state=open')) return jsonResponse(200, []);
      throw new Error(`unexpected fetch in test: ${String(url)}`);
    },
  });
  try {
    let gone = false;
    let lockGone = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        lstatSync(orphan);
      } catch {
        gone = true;
      }
      try {
        lstatSync(`${orphan}.lock`);
      } catch {
        lockGone = true;
      }
      if (gone && lockGone) break;
      await delay(10);
    }
    assert.equal(gone, true, 'dead-owner worktree directory is removed');
    assert.equal(lockGone, true, 'lock file is removed');
  } finally {
    await plugin.dispose();
    await rm(orphan, { recursive: true, force: true });
    await rm(`${orphan}.lock`, { force: true });
    await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'prune']);
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('startup sweep removes a stale lock owned by the current pid', async () => {
  const workspace = await makeGitWorkspace();
  const orphan = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-head-'));
  await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'add', '--detach', orphan, workspace.headSha]);
  await writeFile(`${orphan}.lock`, JSON.stringify({ pid: process.pid, workspace: workspace.dir, linked: [] }), 'utf8');
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: async (url) => {
      if (String(url).includes('/pulls?state=open')) return jsonResponse(200, []);
      throw new Error(`unexpected fetch in test: ${String(url)}`);
    },
  });
  try {
    let gone = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        lstatSync(orphan);
      } catch {
        gone = true;
      }
      if (gone) break;
      await delay(10);
    }
    assert.equal(gone, true, 'stale same-pid worktree is removed');
  } finally {
    await plugin.dispose();
    await rm(orphan, { recursive: true, force: true });
    await rm(`${orphan}.lock`, { force: true });
    await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'prune']);
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('startup sweep removes a lock whose owner pid is alive but heartbeat is stale', async () => {
  const workspace = await makeGitWorkspace();
  const orphan = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-head-'));
  await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'add', '--detach', orphan, workspace.headSha]);
  await writeFile(`${orphan}.lock`, JSON.stringify({ pid: process.ppid, workspace: workspace.dir, linked: [] }), 'utf8');
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(orphan, old, old);
  await utimes(`${orphan}.lock`, old, old);
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: async (url) => {
      if (String(url).includes('/pulls?state=open')) return jsonResponse(200, []);
      throw new Error(`unexpected fetch in test: ${String(url)}`);
    },
  });
  try {
    let gone = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        lstatSync(orphan);
      } catch {
        gone = true;
      }
      if (gone) break;
      await delay(10);
    }
    assert.equal(gone, true, 'stale-heartbeat worktree is removed');
  } finally {
    await plugin.dispose();
    await rm(orphan, { recursive: true, force: true });
    await rm(`${orphan}.lock`, { force: true });
    await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'prune']);
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('startup sweep keeps a worktree owned by a live process', async () => {
  const workspace = await makeGitWorkspace();
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-head-'));
  const stale = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-head-'));
  await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'add', '--detach', dir, workspace.headSha]);
  await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'add', '--detach', stale, workspace.headSha]);
  await writeFile(`${dir}.lock`, JSON.stringify({ pid: process.ppid, workspace: workspace.dir, linked: [] }), 'utf8');
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(dir, old, old);
  await utimes(stale, old, old);
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: async (url) => {
      if (String(url).includes('/pulls?state=open')) return jsonResponse(200, []);
      throw new Error(`unexpected fetch in test: ${String(url)}`);
    },
  });
  try {
    await delay(150);
    assert.doesNotThrow(() => lstatSync(dir), 'live worktree is kept');
    assert.doesNotThrow(() => lstatSync(`${dir}.lock`), 'live lock file is kept');
    assert.doesNotThrow(() => lstatSync(stale), 'markerless sibling is kept');
  } finally {
    await plugin.dispose();
    await rm(dir, { recursive: true, force: true });
    await rm(`${dir}.lock`, { force: true });
    await rm(stale, { recursive: true, force: true });
    await execFileAsync('git', ['-C', workspace.dir, 'worktree', 'prune']);
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a finished review removes its worktree lock file', async () => {
  const workspace = await makeGitWorkspace();
  let worktreeCwd = '';
  const plugin = await setup({
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      worktreeCwd = plugin.agentState.createOptions.meta.cwd;
      assert.doesNotThrow(() => lstatSync(`${worktreeCwd}.lock`), 'worktree lock exists while running');
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.status, 'done', JSON.stringify(done.run));
    assert.ok(worktreeCwd.includes('dsh-pr-review-head-'));
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        lstatSync(worktreeCwd);
      } catch {
        break;
      }
      await delay(10);
    }
    assert.throws(() => lstatSync(worktreeCwd), 'worktree is removed');
    assert.throws(() => lstatSync(`${worktreeCwd}.lock`), 'worktree lock file is removed');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a failed poll keeps existing review records', async () => {
  const plugin = await setup({
    reviews: { 1: legacyReview() },
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: async (url) => {
      if (String(url).includes('/pulls?state=open')) throw new Error('network down');
      throw new Error(`unexpected fetch in test: ${String(url)}`);
    },
  });
  try {
    let loaded = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      loaded = await plugin.review(1);
      if (loaded !== null) break;
      await delay(10);
    }
    assert.notEqual(loaded, null, 'legacy record loaded');
    let refreshed = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      refreshed = (await plugin.call('/pr-review-api/refresh', 'POST')).json;
      if (refreshed.lastPollError === 'network down') break;
      await delay(10);
    }
    assert.equal(refreshed.lastPollError, 'network down');
    assert.notEqual(await plugin.review(1), null, 'a failed list request deletes nothing');
  } finally {
    await plugin.dispose();
  }
});
test('polling deletes a record when its PR detail is permanently missing', async () => {
  let resolveDetail;
  const detailSeen = new Promise((resolve) => {
    resolveDetail = resolve;
  });
  const plugin = await setup({
    reviews: { 1: legacyReview() },
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (/\/pulls\/1(?:\?.*)?$/.test(target)) {
        resolveDetail();
        return textResponse(404, 'not found');
      }
      throw new Error(`unexpected fetch in test: ${target}`);
    },
  });
  try {
    await detailSeen;
    let deleted = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((await plugin.review(1)) === null) {
        deleted = true;
        break;
      }
      await delay(10);
    }
    assert.equal(deleted, true, 'a permanently missing PR deletes its review record');
  } finally {
    await plugin.dispose();
  }
});

test('polling throttles detail checks for PRs confirmed open beyond the list cap', async () => {
  let detailCalls = 0;
  const plugin = await setup({
    reviews: { 1: legacyReview() },
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (/\/pulls\/1(?:\?.*)?$/.test(target)) {
        detailCalls += 1;
        return jsonResponse(200, {
          number: 1,
          title: 'PR 标题',
          body: '',
          user: { login: 'dev' },
          state: 'open',
          merged: false,
          additions: 1,
          deletions: 0,
          changed_files: 1,
          head: { ref: 'feature', sha: 'abc123' },
          base: { ref: 'main', sha: 'def456' },
          html_url: 'https://git.example/acme/demo/pulls/1',
        });
      }
      throw new Error(`unexpected fetch in test: ${target}`);
    },
  });
  try {
    let list = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      list = (await plugin.call('/pr-review-api/prs')).json;
      if (list.lastPollAt > 0) break;
      await delay(10);
    }
    assert.equal(detailCalls, 1, 'the initial poll confirms the PR state once');
    await plugin.call('/pr-review-api/refresh', 'POST');
    await plugin.call('/pr-review-api/refresh', 'POST');
    assert.equal(detailCalls, 1, 'confirmed-open PRs are not re-queried every poll');
    assert.notEqual(await plugin.review(1), null, 'the open PR record is kept');
  } finally {
    await plugin.dispose();
  }
});

test('a poll that resumes after an identity reset does not write stale state', async () => {
  let releaseDetail;
  let resolveDetailStarted;
  const detailStarted = new Promise((resolve) => {
    resolveDetailStarted = resolve;
  });
  let detailRequests = 0;
  const fetchHandler = async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
    if (/\/pulls\/1(?:\?.*)?$/.test(target)) {
      detailRequests += 1;
      if (detailRequests === 1) {
        resolveDetailStarted();
        await new Promise((resolve) => {
          releaseDetail = resolve;
        });
      }
      return jsonResponse(200, {
        number: 1,
        title: 'PR 标题',
        body: '',
        user: { login: 'dev' },
        state: 'closed',
        merged: false,
        additions: 1,
        deletions: 0,
        changed_files: 1,
        head: { ref: 'feature', sha: 'abc123' },
        base: { ref: 'main', sha: 'def456' },
        html_url: 'https://git.example/acme/demo/pulls/1',
      });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
  const plugin = await setup({
    reviews: { 1: legacyReview() },
    skipLoadedCheck: true,
    config: { autoReview: false },
    fetch: fetchHandler,
  });
  try {
    await detailStarted;
    const query = '?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example';
    const saved = await plugin.call(`/pr-review-api/settings${query}`, 'POST', {
      scope: 'project',
      overrides: { baseUrl: 'https://other.example' },
    });
    assert.equal(saved.status, 200);
    releaseDetail();
    await delay(100);
    const list = (await plugin.call('/pr-review-api/prs')).json;
    assert.equal(list.lastPollAt, 0, 'the stale poll does not record a poll time after reset');
    assert.deepEqual(list.reviews, {}, 'the stale poll does not resurrect the deleted record');
  } finally {
    await plugin.dispose();
  }
});


// ---------- batch file analysis ----------

const BATCH_DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1 +1 @@',
  '-a',
  '+b',
  'diff --git a/src/b.js b/src/b.js',
  '--- a/src/b.js',
  '+++ b/src/b.js',
  '@@ -1 +1 @@',
  '-c',
  '+d',
].join('\n');

/** Fetch fake for the batch tests: diff plus file contents for both files. */
async function batchFetch(url) {
  const target = String(url);
  if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
  if (target.includes('/pulls/1.diff')) return textResponse(200, BATCH_DIFF);
  // b's content is unavailable on purpose: the analysis must fall back to the diff.
  if (target.includes('/contents/src/b.js')) return jsonResponse(404, { message: 'not found' });
  if (target.includes('/contents/')) {
    return jsonResponse(200, {
      encoding: 'base64',
      content: Buffer.from('const a = 1;\n', 'utf8').toString('base64'),
      size: 13,
    });
  }
  throw new Error(`unexpected fetch in test: ${target}`);
}

const BATCH_EXPLANATION = JSON.stringify({
  verdict: 'suggest',
  summary: '讲解',
  logic: '逻辑',
  changes: '改动',
  issues: [],
  suggestions: [],
});

/** Fetch fake for tests that force a new round: detail, files, diff and file contents. */
async function roundReviewFetch(url) {
  const target = String(url);
  if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
  if (target.endsWith('/pulls/1.diff')) return textResponse(200, BATCH_DIFF);
  if (target.includes('/pulls/1/files')) {
    return jsonResponse(200, [
      { filename: 'src/a.js', status: 'modified', additions: 1, deletions: 0, changes: 1 },
      { filename: 'src/b.js', status: 'modified', additions: 1, deletions: 1, changes: 2 },
    ]);
  }
  if (target.includes('/contents/')) {
    return jsonResponse(200, {
      encoding: 'base64',
      content: Buffer.from('const value = 1;\n', 'utf8').toString('base64'),
      size: 17,
    });
  }
  if (/\/pulls\/1$/.test(target)) {
    return jsonResponse(200, {
      number: 1,
      title: 'PR 标题',
      body: '',
      user: { login: 'dev' },
      state: 'open',
      merged: false,
      additions: 2,
      deletions: 1,
      changed_files: 2,
      head: { ref: 'feature', sha: 'newsha' },
      base: { ref: 'main', sha: 'def456' },
      html_url: 'https://git.example/acme/demo/pulls/1',
    });
  }
  throw new Error(`unexpected fetch in test: ${target}`);
}

/** Fetch fake for several pull requests at once (analysis slot tests). */
async function multiPrFetch(url) {
  const target = String(url);
  if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
  if (target.includes('/contents/')) {
    return jsonResponse(200, {
      encoding: 'base64',
      content: Buffer.from('const value = 1;\n', 'utf8').toString('base64'),
      size: 17,
    });
  }
  if (target.includes('.diff')) return textResponse(200, BATCH_DIFF);
  if (/\/pulls\/\d+\/files(?:\?.*)?$/.test(target)) {
    return jsonResponse(200, [
      { filename: 'src/a.js', status: 'modified', additions: 1, deletions: 0, changes: 1 },
      { filename: 'src/b.js', status: 'modified', additions: 1, deletions: 1, changes: 2 },
    ]);
  }
  const detail = /\/pulls\/(\d+)(?:\?.*)?$/.exec(target);
  if (detail !== null) {
    const number = Number(detail[1]);
    return jsonResponse(200, {
      number,
      title: `PR ${number}`,
      body: '',
      user: { login: 'dev' },
      state: 'open',
      merged: false,
      additions: 2,
      deletions: 1,
      changed_files: 2,
      head: { ref: 'feature', sha: `sha${number}` },
      base: { ref: 'main', sha: 'def456' },
      html_url: `https://git.example/acme/demo/pulls/${number}`,
    });
  }
  throw new Error(`unexpected fetch in test: ${target}`);
}

// ---------- DSH plugin conventions ----------

test('Config schema fills defaults and rejects invalid values', async () => {
  const { Config } = await import('../index.js');
  const filled = Config({ platform: 'github' });
  assert.equal(filled.platform, 'github');
  assert.equal(filled.pollSeconds, 60);
  assert.equal(filled.commentLanguage, 'zh');
  assert.equal(filled.autoReview, true);
  assert.equal(filled.autoAnalyze, true);
  assert.equal(filled.reasoningEffort, 'off');
  assert.equal(Config({ platform: 'gitea' }).platform, 'gitea');
  assert.equal(Config({ platform: 'forgejo' }).platform, 'forgejo');
  assert.equal(Config({ platform: 'gitlab' }).platform, 'gitlab');
  assert.equal(Config({ platform: 'gitee' }).platform, 'gitee');
  assert.equal(Config({ platform: 'gitcode' }).platform, 'gitcode');
  assert.equal(Config({ platform: 'atomgit' }).platform, 'atomgit');
  assert.equal(Config({ platform: 'codeup' }).platform, 'codeup');
  assert.equal(Config({ platform: 'codeup' }).organizationId, '');
  assert.equal(Config({ platform: 'codeup' }).projectId, '');
  assert.throws(() => Config({ platform: 'bitbucket' }), /platform/);
  assert.throws(() => Config({ pollSeconds: 5 }), /pollSeconds/);
  assert.throws(() => Config({ reasoningEffort: 'ultra' }), /reasoningEffort/);
  assert.equal(Config({}).autoPublish, false);
  assert.throws(() => Config({ autoPublish: 'yes' }), /autoPublish/);
  assert.equal(Config({}).autoAnalyzeMaxFiles, 25);
  assert.throws(() => Config({ autoAnalyzeMaxFiles: -1 }), /autoAnalyzeMaxFiles/);
});

test('settings overrides file is read at startup and layered over config', async () => {
  const plugin = await setup({
    config: { autoReview: true },
    settings: {
      global: { autoReview: false },
      projects: { 'forgejo:acme/demo': { commentLanguage: 'en' } },
    },
  });
  try {
    const prs = await plugin.call('/pr-review-api/prs?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(prs.status, 200);
    assert.equal(prs.json.autoReview, false);
  } finally {
    await plugin.dispose();
  }
});

test('tool failures carry stable HarnessError codes', async () => {
  const plugin = await setup();
  try {
    await assert.rejects(
      plugin.runTool('review_update_analysis', { path: '', revision: 0 }),
      (error) => {
        assert.equal(error.code, 'INVALID_ARGS');
        return true;
      },
    );
    await assert.rejects(
      plugin.runTool('review_update_analysis', { path: 'src/a.js', revision: 99 }),
      (error) => {
        assert.equal(error.code, 'STALE_REVISION');
        return true;
      },
    );
  } finally {
    await plugin.dispose();
  }
});

test('gitea is an alias for the Forgejo adapter and keeps the same cache slug', async () => {
  const { resolveProviderConfig, resolveToken } = await import('../providers.js');
  const gitea = resolveProviderConfig({ platform: 'gitea', baseUrl: 'https://codeberg.org', repo: 'forgejo/forgejo' });
  const forgejo = resolveProviderConfig({ platform: 'forgejo', baseUrl: 'https://codeberg.org', repo: 'forgejo/forgejo' });
  assert.equal(gitea.platform, 'forgejo', 'cache slug stays forgejo, so old caches keep loading');
  assert.equal(gitea.label, 'Gitea/Forgejo forgejo/forgejo');
  assert.deepEqual(gitea, forgejo);
  const github = resolveProviderConfig({ platform: 'github', repo: 'acme/demo' });
  assert.equal(github.platform, 'github');
  assert.equal(github.baseUrl, 'https://api.github.com');

  const previous = { gitea: process.env.GITEA_TOKEN, forgejo: process.env.FORGEJO_TOKEN };
  process.env.GITEA_TOKEN = 'gitea-token';
  process.env.FORGEJO_TOKEN = 'forgejo-token';
  try {
    const token = await resolveToken({}, { platform: 'forgejo', baseUrl: 'https://git.example', repo: 'acme/demo' });
    assert.equal(token, 'gitea-token', 'GITEA_TOKEN wins over FORGEJO_TOKEN');
  } finally {
    if (previous.gitea === undefined) delete process.env.GITEA_TOKEN;
    else process.env.GITEA_TOKEN = previous.gitea;
    if (previous.forgejo === undefined) delete process.env.FORGEJO_TOKEN;
    else process.env.FORGEJO_TOKEN = previous.forgejo;
  }
});

// ---------- evidence verification (two-pass review) ----------

/** Prompt text of one model request, however many content blocks it carries. */
function promptTextOf(options) {
  return (options?.messages ?? [])
    .flatMap((message) => message.content ?? [])
    .map((block) => String(block.text ?? ''))
    .join('\n');
}

/** One fake LLM answer: triage for the first call, verifier output for the second. */
function llmTriageThenVerify(triage, verify) {
  let call = 0;
  return () => {
    call += 1;
    const text = call === 1 ? JSON.stringify(triage) : (typeof verify === 'string' ? verify : JSON.stringify(verify));
    return (async function* () {
      yield { type: 'text-delta', text };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  };
}






























// ---------- agent engine (plugin level) ----------

/** A real git workspace whose HEAD is the PR head, so the runner can create a worktree. */
async function makeGitWorkspace(repo = 'acme/demo') {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-ws-'));
  await execFileAsync('git', ['init', '-q', dir]);
  await execFileAsync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  await execFileAsync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  await execFileAsync('git', ['-C', dir, 'remote', 'add', 'origin', `https://git.example/${repo}.git`]);
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'src', 'a.js'), 'const value = 1;\n', 'utf8');
  await execFileAsync('git', ['-C', dir, 'add', '.']);
  await execFileAsync('git', ['-C', dir, 'commit', '-qm', `head ${repo}`]);
  const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD']);
  return { dir, headSha: stdout.trim(), repo };
}

/** A bare repository at <root>/<repo>.git, addressable as file://<root>/ for git url.<base>.insteadOf. */
async function makeBareRemote(repo = 'acme/demo') {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-remote-'));
  const dir = path.join(root, `${repo}.git`);
  await mkdir(path.dirname(dir), { recursive: true });
  await execFileAsync('git', ['init', '-q', '--bare', dir]);
  return { root, dir, repo };
}

/** Route https://git.example/... fetches to a local bare remote without touching the network. */
async function mapRemoteToLocal(dir, remote) {
  await execFileAsync('git', ['-C', dir, 'config', `url.file://${remote.root}/.insteadOf`, 'https://git.example/']);
}

function agentFetch(headSha) {
  return async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
    if (target.endsWith('/pulls/1.diff')) return textResponse(200, BATCH_DIFF);
    if (target.includes('/pulls/1/files')) {
      return jsonResponse(200, [{ filename: 'src/a.js', status: 'modified', additions: 1, deletions: 0, changes: 1 }]);
    }
    if (target.includes('/contents/')) {
      return jsonResponse(200, {
        encoding: 'base64',
        content: Buffer.from('const value = 1;\n', 'utf8').toString('base64'),
        size: 17,
      });
    }
    if (/\/pulls\/1(?:\?.*)?$/.test(target)) {
      return jsonResponse(200, {
        number: 1,
        title: 'PR 标题',
        body: '',
        user: { login: 'dev' },
        state: 'open',
        merged: false,
        additions: 1,
        deletions: 0,
        changed_files: 1,
        head: { ref: 'feature', sha: headSha },
        base: { ref: 'main', sha: 'def456' },
        html_url: 'https://git.example/acme/demo/pulls/1',
      });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
}

function revisionOf(text) {
  const match = /revision：(\d+)/.exec(String(text));
  assert.ok(match !== null, `review_get returned a revision: ${String(text).slice(0, 200)}`);
  return Number(match[1]);
}

const DIAGRAM_DIFF = [
  'diff --git a/src/checkout.ts b/src/checkout.ts',
  '--- a/src/checkout.ts',
  '+++ b/src/checkout.ts',
  '@@ -10,4 +10,5 @@ export async function checkout(order) {',
  '   const total = sum(order);',
  '+  const entry = await ledger.append(order);',
  '+  order.ledgerRef = entry.id;',
  '   await orders.update(order);',
  '-  await audit.log(order);',
  '   return order;',
  'diff --git a/src/ledger.ts b/src/ledger.ts',
  '--- /dev/null',
  '+++ b/src/ledger.ts',
  '@@ -0,0 +1,5 @@',
  '+export const ledger = {',
  '+  async append(order) {',
  '+    return { id: 1 };',
  '+  },',
  '+};',
  'diff --git a/src/audit.ts b/src/audit.ts',
  '--- a/src/audit.ts',
  '+++ /dev/null',
  '@@ -1,3 +0,0 @@',
  '-export const audit = {',
  '-  log() {},',
  '-};',
].join('\n');

/** Fetch fake for a material PR: three code files with 17 changed lines between them. */
function diagramFetch(headSha) {
  return async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
    if (target.endsWith('/pulls/1.diff')) return textResponse(200, DIAGRAM_DIFF);
    if (target.includes('/pulls/1/files')) {
      return jsonResponse(200, [
        { filename: 'src/checkout.ts', status: 'modified', additions: 2, deletions: 1, changes: 3 },
        { filename: 'src/ledger.ts', status: 'added', additions: 5, deletions: 0, changes: 5 },
        { filename: 'src/audit.ts', status: 'removed', additions: 0, deletions: 3, changes: 3 },
      ]);
    }
    if (/\/pulls\/1(?:\?.*)?$/.test(target)) {
      return jsonResponse(200, {
        number: 1,
        title: 'PR 标题',
        body: '',
        user: { login: 'dev' },
        state: 'open',
        merged: false,
        additions: 7,
        deletions: 4,
        changed_files: 3,
        head: { ref: 'feature', sha: headSha },
        base: { ref: 'main', sha: 'def456' },
        html_url: 'https://git.example/acme/demo/pulls/1',
      });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
}

/** Write the report and conclusion a round needs when autoAnalyze is off. */
async function writeReportAndConclusion(executeTool, agent) {
  await executeTool('review_update_report', {
    revision: revisionOf(await executeTool('review_get', {}, agent)),
    summary: 'Agent 报告',
    order: [],
    findings: [],
  }, agent);
  await executeTool('review_update_conclusion', {
    revision: revisionOf(await executeTool('review_get', {}, agent)),
    summary: 'Agent 结论',
    entries: [],
    nextSteps: [],
    resolutions: [],
  }, agent);
}

/** A valid submission for the material PR above: one architecture view with three changed nodes. */
const DIAGRAM_VIEWS = [{
  id: 'flow',
  type: 'architecture',
  title: '结算链路',
  diagram: {
    type: 'architecture',
    title: '结算链路',
    nodes: [
      { id: 'checkout', label: 'Checkout API', change: 'modified', evidence: { path: 'src/checkout.ts', line: 11 } },
      { id: 'ledger', label: 'Ledger service', change: 'added', evidence: { path: 'src/ledger.ts', line: 2 } },
      { id: 'audit', label: 'Audit service', change: 'removed', evidence: { path: 'src/audit.ts', baseLine: 1 } },
    ],
    edges: [
      { from: 'checkout', to: 'ledger', label: 'append entry', change: 'added', evidence: { path: 'src/checkout.ts', line: 11 } },
      { from: 'checkout', to: 'audit', label: 'log event', change: 'removed', evidence: { path: 'src/checkout.ts', baseLine: 12 } },
    ],
    groups: [{ id: 'prod', label: 'Production' }],
  },
}];

/** The panel-side list derived from DIAGRAM_VIEWS. */
const DIAGRAM_CHANGES = [
  { subject: 'Checkout API', nodeId: 'checkout', change: 'modified', path: 'src/checkout.ts', line: 11, side: 'head' },
  { subject: 'Ledger service', nodeId: 'ledger', change: 'added', path: 'src/ledger.ts', line: 2, side: 'head' },
  { subject: 'Audit service', nodeId: 'audit', change: 'removed', path: 'src/audit.ts', line: 1, side: 'base' },
  { subject: 'Checkout API → Ledger service', nodeId: null, change: 'added', path: 'src/checkout.ts', line: 11, side: 'head' },
  { subject: 'Checkout API → Audit service', nodeId: null, change: 'removed', path: 'src/checkout.ts', line: 12, side: 'base' },
];

test('agent engine runs through the plugin, binds writes to its PR, and refuses publish', async () => {
  const workspace = await makeGitWorkspace();
  const base = legacyReview();
  const second = {
    ...base,
    number: 2,
    headSha: 'sha2',
    finishedAt: 9999,
    pull: { ...base.pull, number: 2, title: 'PR 2', headSha: 'sha2', url: 'https://git.example/acme/demo/pulls/2' },
  };
  let publishError = null;
  const plugin = await setup({
    reviews: { 1: base, 2: second },
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      // No `number`: the runner must resolve the bound PR, not the most recently finished one.
      const first = await executeTool('review_get', {}, agent);
      await executeTool('review_update_analysis', {
        path: 'src/a.js',
        revision: revisionOf(first),
        summary: '有一个建议',
        findings: [{ file: 'src/a.js', severity: 'suggest', problem: 'agent finding', fix: '', line: 1 }],
      }, agent);
      const secondGet = await executeTool('review_get', {}, agent);
      await executeTool('review_update_report', {
        revision: revisionOf(secondGet),
        summary: 'Agent 报告',
        order: [],
        findings: [],
      }, agent);
      const thirdGet = await executeTool('review_get', {}, agent);
      await executeTool('review_update_conclusion', {
        revision: revisionOf(thirdGet),
        summary: 'Agent 结论',
        entries: [],
        nextSteps: [],
        resolutions: [],
      }, agent);
      try {
        await executeTool('review_publish', {}, agent);
      } catch (error) {
        publishError = error;
      }
    },
  });
  try {
    const context = await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    assert.equal(context.status, 200);
    assert.equal(context.json.supported, true);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.status, 'done', JSON.stringify(done.run));
    assert.equal(done.report.summary, 'Agent 报告');
    assert.equal(done.conclusion.summary, 'Agent 结论');
    assert.equal(done.run.status, 'done');
    assert.equal(done.run.headIsolated, true);
    assert.deepEqual(done.run.missingFiles, []);
    assert.deepEqual(done.run.missingSections, []);
    // The later-finished PR 2 is untouched: the agent was bound to #1.
    const other = await plugin.review(2);
    assert.equal(other.report.summary, '初步报告');
    assert.equal(other.revision, 1);
    assert.ok(publishError !== null, 'publish from the runner session is rejected');
    assert.match(String(publishError.message), /不能发布/);
    assert.deepEqual(plugin.agentState.mounts, ['pr-review-readonly']);
    assert.deepEqual(plugin.agentState.restrictions, [{
      deny: ['bash', 'write', 'edit', 'apply_patch', 'create_worktree', 'working_directory', 'load_workspace_dependencies', 'arch_map', 'review_publish', 'review_run_agent'],
    }]);
    assert.equal(plugin.agentState.disposed.length, 1);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('agent engine fails closed when the PR head worktree cannot be created', async () => {
  const plugin = await setup({
    fetch: agentFetch('missing-sha'),
    onAgentFollowup: async () => {
      throw new Error('the agent must not start without an isolated head worktree');
    },
  });
  try {
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const failed = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(failed.status, 'error');
    assert.match(failed.error, /工作区/);
    assert.equal(failed.run.status, 'error');
    assert.deepEqual(failed.run.missingFiles, []);
    assert.equal(plugin.agentState.followups.length, 0);
  } finally {
    await plugin.dispose();
  }
});

test('review worktree stays on its own repository workspace when another workspace activates', async () => {
  const own = await makeGitWorkspace();
  const other = await makeGitWorkspace('other/proj');
  let pluginRef = null;
  let switched = false;
  const base = agentFetch(own.headSha);
  const plugin = await setup({
    fetch: async (url) => {
      // Another window's panel polling /context must not hijack this review's workspace.
      if (!switched && /\/pulls\/1(?:\?.*)?$/.test(String(url))) {
        switched = true;
        const context = await pluginRef.call(`/pr-review-api/context?cwd=${encodeURIComponent(other.dir)}`);
        assert.equal(context.json.supported, true);
      }
      return base(url);
    },
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  pluginRef = plugin;
  try {
    const context = await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(own.dir)}`);
    assert.equal(context.json.supported, true);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.status, 'done', JSON.stringify(done.run));
    assert.equal(done.run.headIsolated, true);
    assert.equal(switched, true);
  } finally {
    await plugin.dispose();
    await rm(own.dir, { recursive: true, force: true });
    await rm(other.dir, { recursive: true, force: true });
  }
});

test('panel polling the review worktree cwd leaves the repository workspace intact', async () => {
  const workspace = await makeGitWorkspace();
  let pluginRef = null;
  const plugin = await setup({
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      const worktreeCwd = pluginRef.agentState.createOptions.meta.cwd;
      assert.ok(worktreeCwd.includes('dsh-pr-review-head-'));
      // 审查会话被选中时前端会用它的临时 worktree cwd 调 /context；它不能覆盖主工作区。
      const context = await pluginRef.call(`/pr-review-api/context?cwd=${encodeURIComponent(worktreeCwd)}`);
      assert.equal(context.json.supported, true);
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  pluginRef = plugin;
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const first = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(first.status, 'done', JSON.stringify(first.run));
    // 下一轮仍须从主工作区创建工作树，而不是上一轮已删除的临时目录。
    const again = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(again.json.started, true);
    const second = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(second.status, 'done', JSON.stringify(second.run));
    assert.equal(second.run.headIsolated, true);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('an in-flight review keeps writing back after another repository activates', async () => {
  const own = await makeGitWorkspace();
  const other = await makeGitWorkspace('other/proj');
  let pluginRef = null;
  const plugin = await setup({
    fetch: agentFetch(own.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      const context = await pluginRef.call(`/pr-review-api/context?cwd=${encodeURIComponent(other.dir)}`);
      assert.equal(context.json.supported, true);
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  pluginRef = plugin;
  try {
    const context = await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(own.dir)}`);
    assert.equal(context.json.supported, true);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.status, 'done', JSON.stringify(done.run));
    assert.equal(done.report.summary, 'Agent 报告');
    assert.equal(done.conclusion.summary, 'Agent 结论');
  } finally {
    await plugin.dispose();
    await rm(own.dir, { recursive: true, force: true });
    await rm(other.dir, { recursive: true, force: true });
  }
});

test('one repository activating does not write another repository records into its cache', async () => {
  const own = await makeGitWorkspace();
  const other = await makeGitWorkspace('other/proj');
  const plugin = await setup({
    fetch: agentFetch(own.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await delay(250);
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(own.dir)}`);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    await plugin.call('/pr-review-api/prs?repo=other%2Fproj&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.status, 'done', JSON.stringify(done.run));
    await delay(1200);
    const otherPath = path.join(plugin.home, '.dsh', 'pr-review', 'forgejo-other__proj.json');
    let otherText = '';
    try {
      otherText = await readFile(otherPath, 'utf8');
    } catch {
      otherText = '';
    }
    assert.ok(!otherText.includes('Agent 报告'), 'other repository cache must not receive acme/demo reviews');
    const ownData = JSON.parse(await readFile(path.join(plugin.home, '.dsh', 'pr-review', CACHE_SLUG), 'utf8'));
    assert.equal(ownData.reviews?.['1']?.report?.summary, 'Agent 报告');
  } finally {
    await plugin.dispose();
    await rm(own.dir, { recursive: true, force: true });
    await rm(other.dir, { recursive: true, force: true });
  }
});

test('worktree creation failure reports the workspace path and the git reason', async () => {
  const workspace = await makeGitWorkspace();
  const remote = await makeBareRemote();
  const missing = '0123456789abcdef0123456789abcdef01234567';
  const plugin = await setup({
    fetch: agentFetch(missing),
    onAgentFollowup: async () => {
      throw new Error('the agent must not start without an isolated head worktree');
    },
  });
  try {
    const context = await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    assert.equal(context.json.supported, true);
    await mapRemoteToLocal(workspace.dir, remote);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const failed = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 15000);
    assert.equal(failed.status, 'error');
    assert.ok(failed.error.includes(workspace.dir), `error names the workspace: ${failed.error}`);
    assert.ok(failed.error.includes(missing.slice(0, 8)), `error names the head: ${failed.error}`);
    assert.match(failed.error, /worktree/i);
    assert.ok(!/请确认本地已拉取该 head 且 git 可用。$/.test(failed.error), 'error carries git detail');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
    await rm(remote.root, { recursive: true, force: true });
  }
});

test('a GitLab workspace and its panel requests share one repository bucket', async () => {
  const workspace = await makeGitWorkspace();
  await execFileAsync('git', ['-C', workspace.dir, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/demo.git']);
  const remote = await makeBareRemote();
  const missing = '0123456789abcdef0123456789abcdef01234567';
  const plugin = await setup({
    fetch: async (url) => {
      const target = String(url);
      if (/\/merge_requests\/1$/.test(target)) {
        return jsonResponse(200, {
          iid: 1,
          title: 'GL PR',
          description: '',
          author: { username: 'dev' },
          state: 'opened',
          source_branch: 'feature',
          target_branch: 'main',
          diff_refs: { head_sha: missing, base_sha: 'base' },
          web_url: '',
        });
      }
      if (target.includes('/merge_requests?state=opened')) return jsonResponse(200, []);
      if (target.includes('/diffs')) return jsonResponse(200, []);
      throw new Error(`unexpected fetch in test: ${target}`);
    },
    onAgentFollowup: async () => {
      throw new Error('the agent must not start without an isolated head worktree');
    },
  });
  try {
    const context = await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    assert.equal(context.json.supported, true);
    assert.equal(context.json.repo.platform, 'gitlab');
    await execFileAsync('git', ['-C', workspace.dir, 'config', `url.file://${remote.root}/.insteadOf`, 'https://gitlab.com/']);
    const query = 'repo=acme%2Fdemo&platform=gitlab&baseUrl=https%3A%2F%2Fgitlab.com';
    const prs = await plugin.call(`/pr-review-api/prs?${query}`);
    assert.equal(prs.status, 200);
    assert.equal(prs.json.platform, 'gitlab');
    const started = await plugin.call(`/pr-review-api/review?${query}`, 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    let failed = null;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const current = await plugin.call(`/pr-review-api/review?${query}&number=1`);
      if (current.json.review !== null && current.json.review.status !== 'reviewing') {
        failed = current.json.review;
        break;
      }
      await delay(20);
    }
    assert.ok(failed !== null, 'review reached a terminal state');
    assert.equal(failed.status, 'error');
    assert.ok(failed.error.includes(workspace.dir), `panel request uses the workspace recorded by /context: ${failed.error}`);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
    await rm(remote.root, { recursive: true, force: true });
  }
});

test('review fetches a PR head that is missing locally before creating the worktree', async () => {
  const remote = await makeBareRemote();
  const seed = await makeGitWorkspace();
  await execFileAsync('git', ['-C', seed.dir, 'remote', 'set-url', 'origin', `file://${remote.dir}`]);
  await execFileAsync('git', ['-C', seed.dir, 'checkout', '-qb', 'feature']);
  await writeFile(path.join(seed.dir, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
  await execFileAsync('git', ['-C', seed.dir, 'add', '.']);
  await execFileAsync('git', ['-C', seed.dir, 'commit', '-qm', 'feature head']);
  const headSha = (await execFileAsync('git', ['-C', seed.dir, 'rev-parse', 'HEAD'])).stdout.trim();
  await execFileAsync('git', ['-C', seed.dir, 'push', '-q', 'origin', 'feature']);

  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    fetch: agentFetch(headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    const context = await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    assert.equal(context.json.supported, true);
    await mapRemoteToLocal(workspace.dir, remote);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 15000);
    assert.equal(done.status, 'done', JSON.stringify(done.run));
    assert.equal(done.run.headIsolated, true);
    // The missing head object was fetched into the workspace repository.
    const objectType = (await execFileAsync('git', ['-C', workspace.dir, 'cat-file', '-t', headSha])).stdout.trim();
    assert.equal(objectType, 'commit');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
    await rm(seed.dir, { recursive: true, force: true });
    await rm(remote.root, { recursive: true, force: true });
  }
});

test('a reviewing agent run is persisted so a restart does not drop the PR', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async () => {
      await delay(1200);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    const started = await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    assert.equal(started.json.started, true);
    const cachePath = path.join(plugin.home, '.dsh', 'pr-review', CACHE_SLUG);
    let persisted = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const data = JSON.parse(await readFile(cachePath, 'utf8'));
        const entry = data.reviews?.['1'];
        if (entry?.status === 'reviewing') {
          persisted = entry;
          break;
        }
      } catch {
        // The cache file may not exist yet.
      }
      await delay(50);
    }
    assert.ok(persisted !== null, 'reviewing record is written to the cache');
    assert.equal(persisted.run.status, 'running');
    const finished = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(finished.status, 'incomplete');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});



test('a reviewing record saved before restart is restored as a retryable error', async () => {
  const plugin = await setup({
    reviews: { 1: legacyReview({ status: 'reviewing', run: { status: 'running', round: 1, headSha: 'abc123', startedAt: 1 } }) },
  });
  try {
    const review = await plugin.review();
    assert.equal(review.status, 'error');
    assert.match(review.error, /应用重启/);
    assert.equal(review.run.status, 'error');
    assert.match(review.run.error, /应用重启/);
  } finally {
    await plugin.dispose();
  }
});

test('review_update_conclusion persists resolutions for the conclusion delta', async () => {
  const baseline = [
    { id: 'f-aaaaaaaa', file: 'src/a.js', line: 1, severity: 'block', problem: '旧问题', fix: '' },
    { id: 'f-bbbbbbbb', file: 'src/a.js', line: 2, severity: 'suggest', problem: '旧建议', fix: '' },
    { id: 'f-dddddddd', file: 'src/a.js', line: 3, severity: 'suggest', problem: '旧待定', fix: '' },
  ];
  const record = newShapeRecord({
    round: 2,
    revision: 0,
    findings: [{ id: 'f-cccccccc', file: 'src/a.js', line: 1, severity: 'block', problem: '旧问题', fix: '' }],
    conclusion: { summary: '', nextSteps: [], entries: null },
    rounds: [{
      round: 2,
      headSha: 'newsha',
      startedAt: 400,
      finishedAt: 0,
      baseline: { round: 1, headSha: 'abc123', findings: baseline, dismissed: [] },
      snapshots: [],
      published: [],
      feedback: null,
    }],
  });
  const plugin = await setup({ reviews: { 1: record } });
  try {
    const before = await plugin.review();
    assert.equal(before.delta.baselineRound, 1);
    assert.deepEqual(before.delta.undetermined.map((item) => item.problem), ['旧问题', '旧建议', '旧待定']);

    await plugin.runTool('review_update_conclusion', {
      revision: before.revision,
      summary: '新结论',
      resolutions: [
        { previousFindingId: 'f-aaaaaaaa', status: 'still-open', currentFindingId: 'f-cccccccc', evidence: 'src/a.js:1 仍未判空' },
        { previousFindingId: 'f-bbbbbbbb', status: 'fixed', evidence: 'src/a.js:2 已补测试' },
      ],
    });
    const after = await plugin.review();
    assert.deepEqual(after.delta.resolved.map((item) => item.problem), ['旧建议']);
    assert.deepEqual(after.delta.stillOpen.map((item) => item.problem), ['旧问题']);
    assert.deepEqual(after.delta.undetermined.map((item) => item.problem), ['旧待定']);
    assert.deepEqual(after.delta.newFindings, []);
    assert.equal(after.rounds[0].snapshots[0].resolutions.length, 2);
    assert.equal(after.rounds[0].snapshots[0].resolutions[0].evidence, 'src/a.js:1 仍未判空');
    assert.equal(after.rounds[0].snapshots[0].resolutions[1].evidence, 'src/a.js:2 已补测试');
  } finally {
    await plugin.dispose();
  }
});

test('review_update_conclusion refuses a resolution that did not cite the finding location', async () => {
  const baseline = [{ id: 'f-aaaaaaaa', file: 'src/a.js', line: 1, severity: 'block', problem: '旧问题', fix: '' }];
  const record = newShapeRecord({
    round: 2,
    revision: 0,
    findings: [{ id: 'f-cccccccc', file: 'src/a.js', line: 1, severity: 'block', problem: '旧问题', fix: '' }],
    conclusion: { summary: '', nextSteps: [], entries: null },
    rounds: [{
      round: 2,
      headSha: 'newsha',
      startedAt: 400,
      finishedAt: 0,
      baseline: { round: 1, headSha: 'abc123', findings: baseline, dismissed: [] },
      snapshots: [],
      published: [],
      feedback: null,
    }],
  });
  const plugin = await setup({ reviews: { 1: record } });
  try {
    const before = await plugin.review();
    await assert.rejects(
      () => plugin.runTool('review_update_conclusion', {
        revision: before.revision,
        summary: '仍存在',
        resolutions: [{ previousFindingId: 'f-aaaaaaaa', status: 'still-open', currentFindingId: 'f-cccccccc', evidence: '已确认仍存在' }],
      }),
      /证据不足/,
    );
  } finally {
    await plugin.dispose();
  }
});

test('a decision question cannot be filed as a block', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    const result = await plugin.call('/pr-review-api/finding-ops', 'POST', {
      number: 1,
      ops: [{ op: 'addFinding', file: 'src/a.js', line: 3, severity: 'block', problem: '请作者明确口径：附件目录注册按哪种语义实现', fix: '' }],
    });
    assert.equal(result.status, 400);
    assert.match(result.json.error.message, /口径/);
  } finally {
    await plugin.dispose();
  }
});

function newShapeRecord(overrides = {}) {
  return {
    number: 1,
    round: 1,
    status: 'done',
    headSha: 'abc',
    startedAt: 1,
    finishedAt: 2,
    error: null,
    pull: { number: 1, title: 't', body: 'b', headSha: 'abc' },
    files: [{ path: 'src/a.js' }],
    filesTruncated: false,
    analyses: [{ file: 'src/a.js', status: 'done', error: null, summary: 's', logic: 'l', walkthrough: [], chat: [], updatedAt: 1 }],
    findings: [],
    report: { summary: '', order: [] },
    conclusion: { summary: '', nextSteps: [], entries: null },
    dismissed: [],
    rounds: [{
      round: 1,
      headSha: 'abc',
      startedAt: 1,
      finishedAt: 2,
      baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
      snapshots: [],
      published: [],
      feedback: null,
    }],
    revision: 1,
    findingsUpdatedAt: 0,
    analysesUpdatedAt: 0,
    reportUpdatedAt: 0,
    conclusionUpdatedAt: 0,
    pullChat: [],
    audit: [],
    ...overrides,
  };
}

test('round entry carries baseline, snapshots, published and feedback', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord() } });
  try {
    const view = await harness.review(1);
    assert.equal(view.rounds.length, 1);
    assert.deepEqual(view.rounds[0].baseline, { round: 0, headSha: '', findings: [], dismissed: [] });
    assert.deepEqual(view.rounds[0].snapshots, []);
    assert.deepEqual(view.rounds[0].published, []);
    assert.equal(view.rounds[0].feedback, null);
    assert.deepEqual(view.analyses.map((entry) => entry.file), ['src/a.js']);
    assert.deepEqual(view.findings, []);
  } finally {
    await harness.dispose();
  }
});

test('serializeReview sends derived verdict, fileVerdicts, coverage and conclusionView', async () => {
  const record = {
    number: 1,
    status: 'done',
    headSha: 'abc',
    startedAt: 1,
    finishedAt: 2,
    error: null,
    pull: { number: 1, title: 't', body: 'b', headSha: 'abc' },
    files: [{ path: 'src/a.js' }, { path: 'src/b.js' }],
    filesTruncated: false,
    analyses: [
      { file: 'src/a.js', status: 'done', error: null, summary: 's', logic: 'l', walkthrough: [], chat: [], updatedAt: 1 },
    ],
    findings: [
      { id: 'f-1', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
      { id: 'f-2', file: 'src/b.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
    ],
    report: { summary: 'digest', order: [{ file: 'src/a.js', reason: 'entry' }, { file: 'src/b.js', reason: '' }] },
    conclusion: { summary: 'final', nextSteps: ['next'], entries: null },
    dismissed: [],
    rounds: [{
      round: 1,
      headSha: 'abc',
      startedAt: 1,
      finishedAt: 2,
      baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
      snapshots: [{
        version: 1,
        createdAt: 500,
        source: 'model',
        findings: [
          { id: 'f-1', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
        ],
        report: { summary: 'frozen digest', order: [{ file: 'src/a.js', reason: 'entry' }] },
        conclusion: { summary: 'frozen', nextSteps: [], entries: [{ findingId: 'f-1', text: '冻结阻塞' }] },
        verdict: 'block',
        coverage: { analyzed: 1, total: 2, unanalyzed: ['src/b.js'] },
        resolutions: [],
      }],
      published: [],
      feedback: null,
    }],
    findingsUpdatedAt: 2,
    analysesUpdatedAt: 1,
    reportUpdatedAt: 1,
    conclusionUpdatedAt: 2,
    revision: 4,
    audit: [],
    pullChat: [],
    publishing: false,
  };
  const harness = await setup({ reviews: { 1: record } });
  try {
    const view = await harness.review(1);
    assert.equal(view.verdict, 'block');
    assert.deepEqual(view.fileVerdicts, { 'src/a.js': 'block', 'src/b.js': 'suggest' });
    assert.deepEqual(view.coverage, { analyzed: 1, total: 2, unanalyzed: ['src/b.js'] });
    assert.equal(view.conclusionView.verdict, 'block');
    assert.deepEqual(view.conclusionView.blockers.map((item) => item.finding.id), ['f-1']);
    assert.deepEqual(view.conclusionView.suggestions.map((item) => item.finding.id), ['f-2']);
    // Historical snapshots arrive with the same resolved view shape as the live conclusion.
    const frozen = view.rounds[0].snapshots[0].view;
    assert.equal(frozen.verdict, 'block');
    assert.equal(frozen.summary, 'frozen');
    assert.deepEqual(frozen.blockers.map((item) => item.finding.id), ['f-1']);
    assert.equal(frozen.blockers[0].text, '冻结阻塞');
    assert.equal(view.stale, false);
  } finally {
    await harness.dispose();
  }
});

test('serializeReview sends a null conclusionView until a snapshot is frozen', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    const view = await harness.review(1);
    assert.equal(view.conclusionView, null, 'pending must be observable by the client');
    assert.deepEqual(view.rounds[0].snapshots, []);
  } finally {
    await harness.dispose();
  }
});

test('a null round entry in the cache is cleaned on restore', async () => {
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ rounds: [null] }) },
  });
  try {
    // Restore turns the null into a sound entry before serialization ever sees it.
    const review = await plugin.review();
    assert.equal(review.rounds.length, 1);
    assert.deepEqual(review.rounds[0].snapshots, []);
    assert.equal(review.diagram, null);
  } finally {
    await plugin.dispose();
  }
});

test('the PR-list verdict follows live findings, not the frozen snapshot', async () => {
  const liveFinding = { id: 'f-live', severity: 'suggest', file: 'src/a.js', line: 3, problem: '只是建议' };
  const frozenFinding = { id: 'f-frozen', severity: 'block', file: 'src/a.js', line: 3, problem: '冻结的阻塞' };
  const conclusion = { summary: 's', nextSteps: [], entries: null };
  const harness = await setup({
    reviews: {
      1: legacyReview({
        findings: [liveFinding],
        conclusion,
        rounds: [roundWithSnapshot([frozenFinding], conclusion)],
      }),
    },
  });
  try {
    const list = await harness.call('/pr-review-api/prs');
    assert.equal(list.status, 200);
    assert.equal(list.json.reviews['1'].verdict, 'suggest', 'live findings win over the snapshot verdict');
  } finally {
    await harness.dispose();
  }
});

test('finding severity drives the overview verdict and the conclusion view together', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ revision: 0 }) } });
  try {
    let view = await harness.review(1);
    // conclusionView is only published after a snapshot exists; freeze an empty one so the
    // live view stays observable while findings change.
    await harness.runTool('review_update_conclusion', {
      number: 1,
      revision: view.revision,
      summary: '初始结论',
    });
    view = await harness.review(1);
    await harness.runTool('review_add_finding', {
      number: 1,
      revision: view.revision,
      file: 'src/a.js',
      line: 3,
      severity: 'block',
      problem: '会崩',
      fix: '判空',
    });
    view = await harness.review(1);
    assert.equal(view.verdict, 'block');
    assert.equal(view.conclusionView.verdict, 'block');
    assert.deepEqual(view.conclusionView.blockers.map((item) => item.finding.problem), ['会崩']);

    await harness.runTool('review_update_finding', {
      number: 1,
      revision: view.revision,
      id: view.findings[0].id,
      severity: 'suggest',
    });
    view = await harness.review(1);
    assert.equal(view.verdict, 'suggest');
    assert.equal(view.conclusionView.verdict, 'suggest');
    assert.deepEqual(view.conclusionView.suggestions.map((item) => item.finding.problem), ['会崩']);

    await harness.runTool('review_remove_finding', {
      number: 1,
      revision: view.revision,
      id: view.findings[0].id,
    });
    view = await harness.review(1);
    assert.equal(view.verdict, 'pass');
    assert.equal(view.conclusionView.verdict, 'pass');
    assert.deepEqual(view.conclusionView.blockers, []);
    assert.deepEqual(view.conclusionView.suggestions, []);
  } finally {
    await harness.dispose();
  }
});

test('hiding a block finding keeps the verdict and drops it from the published comment', async () => {
  const finding = { id: 'f-hidden', file: 'src/a.js', line: 3, severity: 'block', problem: '隐藏的阻塞内容', fix: '加判空' };
  const conclusion = { summary: '隐藏阻塞项', nextSteps: [], entries: [{ findingId: 'f-hidden', hidden: true }] };
  const harness = await setup({
    reviews: { 1: legacyReview({ findings: [finding], conclusion, rounds: [roundWithSnapshot([finding], conclusion)] }) },
  });
  try {
    const view = await harness.review(1);
    assert.equal(view.verdict, 'block');
    assert.equal(view.conclusionView.verdict, 'block');
    assert.equal(view.conclusionView.blockers[0].hidden, true);

    const preview = await harness.call('/pr-review-api/comment/preview', 'POST', { number: 1 });
    assert.equal(preview.status, 200);
    assert.match(preview.json.markdown, /PR 审查结论：阻塞/);
    assert.doesNotMatch(preview.json.markdown, /隐藏的阻塞内容/);
  } finally {
    await harness.dispose();
  }
});

test('a dismissed finding survives into the next round baseline', async () => {
  const workspace = await makeGitWorkspace();
  const finding = { id: 'f-dismiss', file: 'src/a.js', line: 3, severity: 'suggest', problem: '误报', fix: '' };
  const plugin = await setup({
    reviews: {
      1: newShapeRecord({
        revision: 0,
        headSha: workspace.headSha,
        findings: [finding],
        pull: { number: 1, title: 't', body: 'b', headSha: workspace.headSha },
      }),
    },
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async () => {},
  });
  try {
    let view = await plugin.review(1);
    await plugin.runTool('review_remove_finding', {
      number: 1,
      revision: view.revision,
      id: finding.id,
      dismiss: true,
    });
    view = await plugin.review(1);
    assert.deepEqual(view.dismissed.map((item) => item.id), [finding.id]);

    const context = await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    assert.equal(context.json.supported, true);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    const nextRound = done.rounds[done.rounds.length - 1];
    assert.equal(nextRound.round, 2);
    assert.deepEqual(nextRound.baseline.dismissed.map((item) => item.id), [finding.id]);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('an old-shape cache record is ignored instead of migrated', async () => {
  const legacy = {
    number: 1,
    status: 'done',
    headSha: 'abc',
    explanations: [{ file: 'src/a.js', status: 'done', explanation: { issues: [{ severity: 'block', point: '旧问题' }] } }],
    conclusion: { verdict: 'block', summary: '旧结论', blockers: [{ file: 'src/a.js', point: '旧问题' }], suggestions: [] },
    publishedItems: [],
    humanItemIds: [],
  };
  const harness = await setup({
    cacheText: JSON.stringify({ savedAt: 1, reviews: { 1: legacy } }),
    skipLoadedCheck: true,
  });
  try {
    assert.equal(await harness.review(1), null, 'an old-shape record is treated as not reviewed');
  } finally {
    await harness.dispose();
  }
});

test('review_get reports derived verdict, coverage and stale', async () => {
  const harness = await setup({
    reviews: {
      1: newShapeRecord({
        files: [{ path: 'src/a.js' }, { path: 'src/b.js' }],
        analyses: [{ file: 'src/a.js', status: 'done', error: null, summary: 's', logic: 'l', walkthrough: [], chat: [], updatedAt: 1 }],
        findings: [{ id: 'f-11112222', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
      }),
    },
  });
  try {
    const text = await harness.runTool('review_get', { number: 1 });
    assert.match(text, /block/);
    assert.match(text, /1\/2/);
    assert.match(text, /src\/b\.js/);
  } finally {
    await harness.dispose();
  }
});

test('review_get_findings returns stable ids and filters by severity', async () => {
  const harness = await setup({
    reviews: {
      1: newShapeRecord({
        files: [{ path: 'src/a.js' }],
        findings: [
          { id: 'f-11112222', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
          { id: 'f-33334444', file: 'src/a.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
        ],
      }),
    },
  });
  try {
    const text = await harness.runTool('review_get_findings', { number: 1, severity: 'block' });
    assert.match(text, /f-[0-9a-f]{8}/);
    assert.match(text, /会崩/);
    assert.doesNotMatch(text, /补测试/);
  } finally {
    await harness.dispose();
  }
});

test('review_get_round returns snapshot, resolutions and feedback', async () => {
  const harness = await setup({
    reviews: {
      1: newShapeRecord({
        files: [{ path: 'src/a.js' }],
        findings: [{ id: 'f-11112222', file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
        rounds: [{
          round: 1,
          headSha: 'abc12345',
          startedAt: 1,
          finishedAt: 2,
          baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
          snapshots: [{
            version: 1,
            createdAt: 5,
            source: 'model',
            findings: [],
            report: { summary: '', order: [] },
            conclusion: { summary: '', nextSteps: [], entries: null },
            verdict: 'block',
            coverage: { analyzed: 1, total: 1, unanalyzed: [] },
            resolutions: [{ previousFindingId: 'f-11112222', status: 'fixed', evidence: '已判空' }],
          }],
          published: [],
          feedback: { comments: [{ id: 7, author: 'dev', createdAt: 6, body: '已修复' }] },
        }],
      }),
    },
  });
  try {
    const text = await harness.runTool('review_get_round', { number: 1, round: 1 });
    assert.match(text, /第 1 轮/);
    assert.match(text, /v1/);
    assert.match(text, /resolutions：1 条/);
    assert.match(text, /f-11112222 fixed（已判空）/);
    assert.match(text, /反馈：1 条/);
  } finally {
    await harness.dispose();
  }
});

test('review_update_analysis writes narrative and findings atomically', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    const before = await harness.review(1);
    const result = await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: before.revision,
      summary: 'file summary',
      logic: 'logic',
      findings: [
        { file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
        { file: 'src/a.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
      ],
    });
    assert.match(result, /已更新分析：src\/a\.js/);
    const view = await harness.review(1);
    const analysis = view.analyses.find((entry) => entry.file === 'src/a.js');
    assert.equal(analysis.summary, 'file summary');
    assert.equal(analysis.explanation, undefined);
    assert.equal(view.findings.length, 2);
    assert.equal(view.findings[0].severity, 'block');
    assert.match(view.findings[0].id, /^f-[0-9a-f]{8}$/);

    // Omitting findings keeps the file's list; an explicit [] clears it.
    const kept = await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: view.revision,
      summary: 'only summary',
    });
    assert.match(kept, /findings 2 条/);
    const afterKeep = await harness.review(1);
    assert.equal(afterKeep.findings.length, 2);
    const cleared = await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: afterKeep.revision,
      findings: [],
    });
    assert.match(cleared, /findings 0 条/);
    assert.equal((await harness.review(1)).findings.length, 0);
  } finally {
    await harness.dispose();
  }
});

test('review_update_analysis rejects unknown severity and leaves the record unchanged', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    const before = JSON.stringify((await harness.review(1)).findings);
    await assert.rejects(
      async () => harness.runTool('review_update_analysis', {
        number: 1,
        path: 'src/a.js',
        revision: (await harness.review(1)).revision,
        findings: [{ file: 'src/a.js', line: 3, severity: 'blocker', problem: 'x', fix: '' }],
      }),
      /severity/,
    );
    assert.equal(JSON.stringify((await harness.review(1)).findings), before);
  } finally {
    await harness.dispose();
  }
});

test('review_update_report writes summary, order and whole-PR findings', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    await harness.runTool('review_update_report', {
      number: 1,
      revision: (await harness.review(1)).revision,
      summary: 'digest',
      order: [{ file: 'src/a.js', reason: 'entry' }],
      findings: [{ file: '', line: 0, severity: 'block', problem: '缺迁移', fix: '加迁移' }],
    });
    const view = await harness.review(1);
    assert.equal(view.report.summary, 'digest');
    assert.equal(view.findings.length, 1);
    assert.equal(view.findings[0].file, '');
  } finally {
    await harness.dispose();
  }
});

test('review_add_finding, review_update_finding and review_remove_finding(dismiss) work by id', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    const added = await harness.runTool('review_add_finding', {
      number: 1,
      revision: (await harness.review(1)).revision,
      file: 'src/a.js',
      line: 3,
      severity: 'suggest',
      problem: '补测试',
      fix: '',
    });
    assert.match(added, /f-[0-9a-f]{8}/);
    let view = await harness.review(1);
    const id = view.findings[0].id;
    await harness.runTool('review_update_finding', {
      number: 1,
      revision: view.revision,
      id,
      severity: 'block',
      problem: '会崩',
      fix: '判空',
    });
    view = await harness.review(1);
    assert.equal(view.findings[0].severity, 'block');
    await harness.runTool('review_remove_finding', {
      number: 1,
      revision: view.revision,
      id,
      dismiss: true,
    });
    view = await harness.review(1);
    assert.equal(view.findings.length, 0);
    assert.equal(view.dismissed[0].id, id);
    assert.equal(view.dismissed[0].severity, 'block');
  } finally {
    await harness.dispose();
  }
});

test('review_update_conclusion freezes a snapshot and blocks invalid entries', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: (await harness.review(1)).revision,
      findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
    });
    const withFinding = await harness.review(1);
    const findingIdValue = withFinding.findings[0].id;
    await harness.runTool('review_update_conclusion', {
      number: 1,
      revision: withFinding.revision,
      summary: 'final',
      nextSteps: ['next'],
      entries: [{ findingId: findingIdValue }],
    });
    const snapshot = (await harness.review(1)).rounds[0].snapshots[0];
    assert.equal(snapshot.verdict, 'block');
    assert.equal(snapshot.conclusion.summary, 'final');
    assert.equal(snapshot.findings[0].id, findingIdValue);
    assert.equal((await harness.review(1)).stale, false, 'the fresh snapshot is not instantly stale');

    await assert.rejects(
      async () => harness.runTool('review_update_conclusion', {
        number: 1,
        revision: (await harness.review(1)).revision,
        entries: [{ findingId: 'f-missing' }],
      }),
      /findingId/,
    );
  } finally {
    await harness.dispose();
  }
});

test('refreeze creates a human snapshot from live data and clears stale', async () => {
  const harness = await setup({
    reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) },
    fetch: async (url, init) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/issues/1/comments') && init?.method === 'POST') {
        return jsonResponse(201, { id: 903, html_url: 'https://git.example/comment/903' });
      }
      throw new Error(`unexpected fetch in refreeze test: ${target}`);
    },
  });
  try {
    await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: (await harness.review(1)).revision,
      findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
    });
    await harness.runTool('review_update_conclusion', {
      number: 1,
      revision: (await harness.review(1)).revision,
      summary: 's',
    });
    const before = await harness.review(1);
    await delay(2);
    await harness.runTool('review_update_finding', {
      number: 1,
      revision: before.revision,
      id: before.findings[0].id,
      severity: 'suggest',
    });
    assert.equal((await harness.review(1)).stale, true);
    await assert.rejects(() => harness.runTool('review_publish', { number: 1 }), /结论已过期/);
    await harness.call('/pr-review-api/refreeze', 'POST', { number: 1 });
    assert.equal((await harness.review(1)).stale, false);
    assert.equal((await harness.review(1)).rounds[0].snapshots.at(-1).source, 'human');
    const published = await harness.runTool('review_publish', { number: 1 });
    assert.match(published, /已发布审查评论/);
  } finally {
    await harness.dispose();
  }
});

test('removing a referenced finding prunes the conclusion entry', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: (await harness.review(1)).revision,
      findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
    });
    let view = await harness.review(1);
    await harness.runTool('review_update_conclusion', {
      number: 1,
      revision: view.revision,
      summary: 's',
      entries: [{ findingId: view.findings[0].id }],
    });
    view = await harness.review(1);
    assert.equal(view.conclusionView.all.length, 1);

    await harness.runTool('review_remove_finding', {
      number: 1,
      revision: view.revision,
      id: view.findings[0].id,
    });
    const after = await harness.review(1);
    assert.deepEqual(after.conclusion.entries, []);
    assert.deepEqual(after.conclusionView.all, []);
  } finally {
    await harness.dispose();
  }
});

test('an analysis replacement that drops a referenced finding prunes the entry', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: (await harness.review(1)).revision,
      findings: [{ file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' }],
    });
    let view = await harness.review(1);
    await harness.runTool('review_update_conclusion', {
      number: 1,
      revision: view.revision,
      summary: 's',
      entries: [{ findingId: view.findings[0].id }],
    });
    view = await harness.review(1);
    assert.equal(view.conclusionView.all.length, 1);

    await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: view.revision,
      findings: [],
    });
    const after = await harness.review(1);
    assert.deepEqual(after.conclusion.entries, []);
    assert.deepEqual(after.conclusionView.all, []);
  } finally {
    await harness.dispose();
  }
});

test('refreeze after pruning writes a snapshot whose entries all exist', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: (await harness.review(1)).revision,
      findings: [
        { file: 'src/a.js', line: 3, severity: 'block', problem: '会崩', fix: '判空' },
        { file: 'src/a.js', line: 9, severity: 'suggest', problem: '补测试', fix: '' },
      ],
    });
    let view = await harness.review(1);
    await harness.runTool('review_update_conclusion', {
      number: 1,
      revision: view.revision,
      summary: 's',
      entries: view.findings.map((item) => ({ findingId: item.id })),
    });
    view = await harness.review(1);
    await harness.runTool('review_remove_finding', {
      number: 1,
      revision: view.revision,
      id: view.findings[0].id,
    });

    await harness.call('/pr-review-api/refreeze', 'POST', { number: 1 });
    const after = await harness.review(1);
    const snapshot = after.rounds[0].snapshots.at(-1);
    const snapshotIds = new Set(snapshot.findings.map((item) => item.id));
    assert.equal(snapshot.conclusion.entries.length, 1);
    assert.ok(snapshot.conclusion.entries.every((entry) => snapshotIds.has(entry.findingId)));
    assert.equal(after.stale, false);
  } finally {
    await harness.dispose();
  }
});

test('review_update_finding rejects a duplicate problem', async () => {
  const harness = await setup({ reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) } });
  try {
    await harness.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: (await harness.review(1)).revision,
      findings: [
        { file: 'src/a.js', line: 3, severity: 'block', problem: '第一个问题', fix: '' },
        { file: 'src/a.js', line: 9, severity: 'suggest', problem: '第二个问题', fix: '' },
      ],
    });
    const view = await harness.review(1);
    await assert.rejects(
      () => harness.runTool('review_update_finding', {
        number: 1,
        revision: view.revision,
        id: view.findings[1].id,
        problem: ' 第一个问题 ',
      }),
      /同一条 finding 已存在/,
    );
    const after = await harness.review(1);
    assert.equal(after.findings[1].problem, '第二个问题');
    assert.equal(after.revision, view.revision, 'a rejected update writes nothing');
  } finally {
    await harness.dispose();
  }
});

// ---------- change diagram (plugin level) ----------

test('a material round plans a change diagram before the agent starts', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.diagram.gate.decision, 'material');
    assert.deepEqual(done.diagram.gate.reasons, ['material-change']);
    assert.equal(done.diagram.status, 'pending');
    assert.equal(done.diagram.headSha, workspace.headSha);
    const list = await plugin.call('/pr-review-api/prs');
    assert.equal(list.json.autoDiagram, true);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a small change is not planned', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.diagram.gate.decision, 'immaterial');
    assert.deepEqual(done.diagram.gate.reasons, ['small-change']);
    const task = plugin.agentState.followups[0].content[0].text;
    assert.match(task, /不满足出图门槛（small-change）/);
    assert.doesNotMatch(task, /出图规范/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('autoDiagram off leaves the round without a diagram and refuses a write', async () => {
  const workspace = await makeGitWorkspace();
  const refused = {};
  const plugin = await setup({
    autoDiagram: false,
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      try {
        await executeTool('review_update_diagram', { revision, applicable: true, title: 't', views: DIAGRAM_VIEWS }, agent);
      } catch (error) {
        refused.message = error.message;
      }
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.equal(done.diagram, null);
    assert.equal(done.status, 'done');
    assert.match(String(refused.message), /本轮未计划变更图/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

/** A fake child process with the surface runTestCommand uses. */
function fakeTestChild() {
  const child = new EventEmitter();
  child.pid = undefined;
  child.exitCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
    return true;
  };
  return child;
}

function fakeTestSpawn(onSpawn) {
  return (command, args, options) => {
    const child = fakeTestChild();
    queueMicrotask(() => onSpawn({ child, command, args, options }));
    return child;
  };
}

/** Start one review round on a git workspace and wait until it stops reviewing. */
async function runRound(plugin, workspace, number = 1, timeout = 8000) {
  await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
  await plugin.call('/pr-review-api/review', 'POST', { number, force: true });
  return plugin.waitFor(number, (review) => review.status !== 'reviewing', timeout);
}

test('the review agent writes the diagram into the round', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const got = await executeTool('review_get', {}, agent);
      await executeTool('review_update_diagram', {
        revision: revisionOf(got),
        applicable: true,
        title: '账本接入',
        summary: '结算改走账本',
        views: DIAGRAM_VIEWS,
      }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
    assert.equal(done.diagram.status, 'done');
    assert.equal(done.diagram.title, '账本接入');
    assert.equal(done.diagram.summary, '结算改走账本');
    assert.equal(done.diagram.views[0].spec.nodes.length, 3);
    assert.equal(done.diagram.views[0].id, 'flow');
    // The derived change list is asserted where the payload is read; this test only covers the write.
    assert.ok(done.audit.some((entry) => entry.tool === 'review_update_diagram'));
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a planned diagram that is never written leaves the round incomplete', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'incomplete');
    assert.deepEqual(done.run.missingSections, ['变更图（review_update_diagram）']);
    assert.equal(done.diagram.status, 'pending');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('the agent can close the diagram step as not applicable', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const got = await executeTool('review_get', {}, agent);
      await executeTool('review_update_diagram', {
        revision: revisionOf(got),
        applicable: false,
        reason: '只是把一处常量换了名字，没有结构性变化',
      }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
    assert.equal(done.diagram.status, 'not-applicable');
    assert.equal(done.diagram.reason, '只是把一处常量换了名字，没有结构性变化');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a stale revision and evidence outside the PR diff are both refused, then the retry lands', async () => {
  const workspace = await makeGitWorkspace();
  const stale = {};
  const outside = {};
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      const badView = JSON.parse(JSON.stringify(DIAGRAM_VIEWS));
      badView[0].diagram.nodes[1].evidence.line = 99;
      try {
        await executeTool('review_update_diagram', { revision: revision - 1, applicable: true, title: 't', views: DIAGRAM_VIEWS }, agent);
      } catch (error) {
        stale.message = error.message;
      }
      try {
        await executeTool('review_update_diagram', { revision, applicable: true, title: 't', views: badView }, agent);
      } catch (error) {
        outside.message = error.message;
      }
      await executeTool('review_update_diagram', { revision, applicable: true, title: '账本接入', views: DIAGRAM_VIEWS }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.match(String(stale.message), /审查数据已被更新/);
    assert.equal(
      outside.message,
      'views/flow/nodes[1]（ledger）：evidence.line 99 不在该文件 diff 的新侧 hunk 范围内（1–5）',
    );
    assert.equal(done.diagram.status, 'done');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('an oversized diagram submission is refused with a limit error, then a smaller one lands', async () => {
  const workspace = await makeGitWorkspace();
  const oversized = {};
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      try {
        await executeTool('review_update_diagram', {
          revision,
          applicable: true,
          title: 't',
          summary: 'x'.repeat(41000),
          views: DIAGRAM_VIEWS,
        }, agent);
      } catch (error) {
        oversized.message = error.message;
      }
      await executeTool('review_update_diagram', { revision, applicable: true, title: '账本接入', views: DIAGRAM_VIEWS }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.match(String(oversized.message), /变更图超过 40000 字符/);
    assert.equal(done.diagram.status, 'done');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('only the running review agent may write the diagram, and only when planned', async () => {
  const workspace = await makeGitWorkspace();
  const unplanned = {};
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      try {
        await executeTool('review_update_diagram', { revision, applicable: true, title: 't', views: DIAGRAM_VIEWS }, agent);
      } catch (error) {
        unplanned.message = error.message;
      }
    },
  });
  try {
    await runRound(plugin, workspace);
    assert.match(String(unplanned.message), /本轮未计划变更图/);
    await assert.rejects(
      () => plugin.runTool('review_update_diagram', { revision: 1, applicable: false, reason: '没有结构性变化' }, { session: { id: 'session-main' } }),
      /只能由审查 Agent 写入/,
    );
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

/** One round entry carrying a diagram, for restore tests. */
function diagramRound(diagram) {
  return {
    round: 1,
    headSha: 'abc',
    startedAt: 1,
    finishedAt: 2,
    baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
    snapshots: [],
    published: [],
    feedback: null,
    diagram,
  };
}

/** A planned diagram, as the tool leaves it on the round entry. */
function plannedDiagram(overrides = {}) {
  return {
    gate: { decision: 'material', reasons: ['material-change'], forced: false },
    status: 'pending',
    error: null,
    headSha: 'abc',
    title: '',
    summary: '',
    reason: '',
    views: [],
    updatedAt: 1,
    source: 'model',
    ...overrides,
  };
}

test('a persisted diagram is served with its derived change list', async () => {
  const diagram = plannedDiagram({
    status: 'done',
    title: '账本接入',
    views: [{
      id: 'flow',
      type: 'architecture',
      title: '结算链路',
      caption: '',
      spec: {
        type: 'architecture',
        title: '结算链路',
        nodes: [{ id: 'orders', label: 'orders', change: 'modified', evidence: { path: 'src/a.js', line: 1 } }],
        edges: [],
      },
    }],
  });
  const plugin = await setup({ reviews: { 1: newShapeRecord({ rounds: [diagramRound(diagram)] }) } });
  try {
    const review = await plugin.review(1);
    assert.equal(review.diagram.status, 'done');
    assert.equal(review.diagram.title, '账本接入');
    assert.deepEqual(review.diagram.views[0].changes, [
      { subject: 'orders', nodeId: 'orders', change: 'modified', path: 'src/a.js', line: 1, side: 'head' },
    ]);
    // The round list carries no diagram in v1; the current one is served at the top level with its changes.
    assert.equal(review.rounds[0].diagram, undefined, 'the round list carries no diagram; the top level does');
  } finally {
    await plugin.dispose();
  }
});

test('a persisted diagram with no displayable view is an explicit error', async () => {
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ rounds: [diagramRound(plannedDiagram({ status: 'done', views: [{ id: 'x', type: 'erd', title: 'x' }] }))], status: 'done' }) },
  });
  try {
    const review = await plugin.review(1);
    assert.equal(review.diagram.status, 'error');
    assert.match(review.diagram.error, /没有可显示的视图/);
  } finally {
    await plugin.dispose();
  }
});

test('a written diagram reaches the cache with its round', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const got = await executeTool('review_get', {}, agent);
      await executeTool('review_update_diagram', { revision: revisionOf(got), applicable: true, title: '账本接入', views: DIAGRAM_VIEWS }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.deepEqual(done.diagram.views[0].changes, DIAGRAM_CHANGES);
    const cachePath = path.join(plugin.home, '.dsh', 'pr-review', CACHE_SLUG);
    let persisted = null;
    for (let attempt = 0; attempt < 60 && persisted === null; attempt += 1) {
      try {
        const entry = JSON.parse(await readFile(cachePath, 'utf8')).reviews?.['1'];
        const round = entry?.rounds?.[entry.rounds.length - 1];
        if (round?.diagram?.status === 'done') persisted = round.diagram;
      } catch {
        // The cache file still holds the previous state; save is debounced.
      }
      if (persisted === null) await delay(50);
    }
    assert.ok(persisted !== null, 'the diagram is written to the cache');
    assert.equal(persisted.views[0].spec.nodes.length, 3);
    assert.equal('changes' in persisted.views[0], false, 'the derived list is not persisted');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a same-head retry keeps the diagram the earlier attempt planned', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const first = await plugin.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: false });
    const second = await plugin.waitFor(1, (review) => review.status !== 'reviewing' && review.startedAt !== first.startedAt, 8000);
    assert.equal(second.diagram.updatedAt, first.diagram.updatedAt, 'the planned diagram is reused, not re-evaluated');
    assert.equal(second.diagram.gate.forced, false);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('a record restored from an older cache has no diagram', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord() } });
  try {
    const review = await plugin.review(1);
    assert.equal(review.diagram, null);
  } finally {
    await plugin.dispose();
  }
});

test('a restored diagram with a malformed element still serves a change list', async () => {
  const diagram = plannedDiagram({
    status: 'done',
    views: [{
      id: 'flow',
      type: 'architecture',
      title: 'T',
      caption: '',
      spec: {
        type: 'architecture',
        title: 'T',
        nodes: [{ id: 'a', change: 'added', evidence: { path: 'src/a.js', line: 1 } }],
        edges: [],
      },
    }],
  });
  const plugin = await setup({ reviews: { 1: newShapeRecord({ rounds: [diagramRound(diagram)] }) } });
  try {
    const review = await plugin.review(1);
    assert.equal(review.diagram.status, 'done');
    assert.deepEqual(review.diagram.views[0].changes, [
      { subject: 'a', nodeId: 'a', change: 'added', path: 'src/a.js', line: 1, side: 'head' },
    ]);
  } finally {
    await plugin.dispose();
  }
});

test('diagram writes reject a verdict-worded reason, too many views, and a stale follow-up write', async () => {
  const workspace = await makeGitWorkspace();
  const verdict = {};
  const many = {};
  const stale = {};
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: diagramFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      try {
        await executeTool('review_update_diagram', { revision, applicable: false, reason: '可以合并' }, agent);
      } catch (error) {
        verdict.message = error.message;
      }
      try {
        await executeTool('review_update_diagram', { revision, applicable: true, title: 't', views: [DIAGRAM_VIEWS[0], DIAGRAM_VIEWS[0], DIAGRAM_VIEWS[0], DIAGRAM_VIEWS[0], DIAGRAM_VIEWS[0]] }, agent);
      } catch (error) {
        many.message = error.message;
      }
      await executeTool('review_update_diagram', { revision, applicable: true, title: '账本接入', views: DIAGRAM_VIEWS }, agent);
      try {
        await executeTool('review_update_conclusion', { revision, summary: '太旧了', entries: [], nextSteps: [], resolutions: [] }, agent);
      } catch (error) {
        stale.message = error.message;
      }
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.match(String(verdict.message), /含有判定字样/);
    assert.match(String(many.message), /须有 1–4 张视图/);
    assert.match(String(stale.message), /审查数据已被更新/);
    assert.equal(done.diagram.status, 'done');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('review_run_tests runs the configured command and audits without bumping revision', async () => {
  const workspace = await makeGitWorkspace();
  // 主工作区已装依赖：审查 Agent 的 PR head 临时 worktree 必须能复用，否则 pnpm test
  // 每次都在启动阶段失败（Gwork 的 test-preflight 报 better-sqlite3 缺失）。
  await mkdir(path.join(workspace.dir, 'node_modules'), { recursive: true });
  let spawned = null;
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testSpawn: fakeTestSpawn(({ child, command, args, options }) => {
      spawned = { command, args, options };
      // The head worktree is alive while the test runs：link 必须在这一刻可见。
      assert.equal(
        lstatSync(path.join(options.cwd, 'node_modules')).isSymbolicLink(),
        true,
        'the PR head worktree reuses the workspace dependencies',
      );
      child.stdout.write('# pass 1\n1 passed\n');
      child.exitCode = 0;
      child.emit('close', 0, null);
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const before = revisionOf(await executeTool('review_get', {}, agent));
      const text = await executeTool('review_run_tests', { filter: 'ime_' }, agent);
      const after = revisionOf(await executeTool('review_get', {}, agent));
      assert.match(text, /命令：fake test ime_/);
      assert.match(text, /退出码：0/);
      assert.match(text, /判定：已实际执行，测试通过/);
      assert.match(text, /1 passed/);
      assert.equal(after, before, 'a test run must not bump the revision');
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
    assert.deepEqual(spawned.command, 'fake');
    assert.deepEqual(spawned.args, ['test', 'ime_']);
    assert.equal(spawned.options.cwd.includes('dsh-pr-review-head-'), true);
    assert.ok(done.audit.some((entry) => entry.tool === 'review_run_tests'));
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('review_run_tests reports a startup failure as environment, not as a red test', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testSpawn: fakeTestSpawn(({ child }) => {
      child.stdout.write('[test-preflight] 重建 better-sqlite3 后仍无法加载\n');
      child.stderr.write("Error: Cannot find module 'better-sqlite3'\n");
      child.exitCode = 1;
      child.emit('close', 1, null);
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const text = await executeTool('review_run_tests', {}, agent);
      assert.match(text, /判定：测试没有真正执行/);
      assert.match(text, /不要据此推断测试通过或失败/);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});


test('the review agent cannot file a block without quoting the code it read', async () => {
  const workspace = await makeGitWorkspace();
  const messages = [];
  const plugin = await setup({
    reviewCoverageRetries: 0,
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      // 只报结论、不贴代码：拒写。
      try {
        await executeTool('review_update_analysis', {
          path: 'src/a.js',
          revision,
          summary: 's',
          logic: 'l',
          findings: [{ file: 'src/a.js', line: 1, severity: 'block', problem: '会崩', fix: '' }],
        }, agent);
      } catch (error) {
        messages.push(error.message);
      }
      // 引用真实代码后才接受（agentFetch 的 src/a.js 内容就是这一行）。
      await executeTool('review_update_analysis', {
        path: 'src/a.js',
        revision: revisionOf(await executeTool('review_get', {}, agent)),
        summary: 's',
        logic: 'l',
        findings: [{
          file: 'src/a.js',
          line: 1,
          severity: 'block',
          problem: 'src/a.js:1 的 `const value = 1;` 在并发下会漏更新',
          fix: '',
        }],
      }, agent);
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
    assert.match(String(messages[0]), /证据不足/);
    assert.ok(done.findings.some((item) => item.problem.includes('const value = 1;')));
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});


test('review_run_tests refuses a filter for go test', async () => {
  const workspace = await makeGitWorkspace();
  const messages = [];
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['go', 'test', './...'],
    testSpawn: fakeTestSpawn(({ child }) => {
      child.exitCode = 0;
      child.emit('close', 0, null);
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      try {
        await executeTool('review_run_tests', { filter: 'TestFoo' }, agent);
      } catch (error) {
        messages.push(error.message);
      }
    },
  });
  try {
    await runRound(plugin, workspace);
    assert.match(String(messages[0]), /go test 不支持把 filter 作为位置参数/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('review_run_tests refuses callers outside the running review session', async () => {
  const plugin = await setup();
  try {
    await assert.rejects(
      () => plugin.runTool('review_run_tests', {}, { session: { id: 'session-main' } }),
      /只能由审查 Agent 在本轮审查轮次内运行/,
    );
  } finally {
    await plugin.dispose();
  }
});

test('review_run_tests refuses a request for another PR from a bound runner', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviews: { 1: legacyReview(), 2: legacyReview({ number: 2 }) },
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testSpawn: fakeTestSpawn(({ child }) => {
      child.exitCode = 0;
      child.emit('close', 0, null);
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      await assert.rejects(
        () => executeTool('review_run_tests', { number: 2 }, agent),
        /绑定的是其他 PR/,
      );
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('review_run_tests refuses a session from a finished round', async () => {
  const workspace = await makeGitWorkspace();
  let agentId = '';
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testSpawn: fakeTestSpawn(({ child }) => {
      child.exitCode = 0;
      child.emit('close', 0, null);
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      agentId = agent.id;
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await runRound(plugin, workspace);
    await assert.rejects(
      () => plugin.runTool('review_run_tests', {}, { session: { id: agentId } }),
      /已被新一轮替换或已结束/,
    );
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('review_run_tests refuses when disabled, with an invalid filter, or without a command', async () => {
  const workspace = await makeGitWorkspace();
  const messages = [];
  const plugin = await setup({
    reviewCoverageRetries: 0,
    runTests: true,
    testSpawn: fakeTestSpawn(({ child }) => {
      child.exitCode = 0;
      child.emit('close', 0, null);
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      try {
        await executeTool('review_run_tests', { filter: 'bad; rm -rf /' }, agent);
      } catch (error) {
        messages.push(error.message);
      }
    },
  });
  try {
    await runRound(plugin, workspace);
    assert.match(String(messages[0]), /filter 只允许/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }

  const offWorkspace = await makeGitWorkspace();
  const offMessages = [];
  const offPlugin = await setup({
    reviewCoverageRetries: 0,
    runTests: false,
    testCommand: ['fake', 'test'],
    testSpawn: fakeTestSpawn(({ child }) => {
      child.exitCode = 0;
      child.emit('close', 0, null);
    }),
    fetch: agentFetch(offWorkspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      try {
        await executeTool('review_run_tests', {}, agent);
      } catch (error) {
        offMessages.push(error.message);
      }
    },
  });
  try {
    await runRound(offPlugin, offWorkspace);
    assert.match(String(offMessages[0]), /测试执行已关闭/);
  } finally {
    await offPlugin.dispose();
    await rm(offWorkspace.dir, { recursive: true, force: true });
  }

  const bareWorkspace = await makeGitWorkspace();
  const bareMessages = [];
  const barePlugin = await setup({
    reviewCoverageRetries: 0,
    testSpawn: fakeTestSpawn(({ child }) => {
      child.exitCode = 0;
      child.emit('close', 0, null);
    }),
    fetch: agentFetch(bareWorkspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      try {
        await executeTool('review_run_tests', {}, agent);
      } catch (error) {
        bareMessages.push(error.message);
      }
    },
  });
  try {
    await runRound(barePlugin, bareWorkspace);
    assert.match(String(bareMessages[0]), /未配置测试命令/);
  } finally {
    await barePlugin.dispose();
    await rm(bareWorkspace.dir, { recursive: true, force: true });
  }
});

test('review_run_tests refuses a second run while one is in flight', async () => {
  const workspace = await makeGitWorkspace();
  let pending = null;
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testSpawn: fakeTestSpawn(({ child }) => {
      pending = child;
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const first = executeTool('review_run_tests', {}, agent);
      await delay(20);
      let message = '';
      try {
        await executeTool('review_run_tests', {}, agent);
      } catch (error) {
        message = error.message;
      }
      assert.match(String(message), /已有测试在运行/);
      pending.exitCode = 0;
      pending.emit('close', 0, null);
      await first;
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('review_run_tests reports a timeout and kills the process', async () => {
  const workspace = await makeGitWorkspace();
  let timeoutChild = null;
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testTimeoutMs: 1000,
    testSpawn: fakeTestSpawn(({ child }) => {
      timeoutChild = child;
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
      const text = await executeTool('review_run_tests', {}, agent);
      assert.match(text, /已超时/);
    },
  });
  try {
    const done = await runRound(plugin, workspace, 1, 12000);
    assert.equal(done.status, 'done');
    assert.equal(timeoutChild.killed, true, 'the timeout killed the process');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('cancelling the review kills a running test process', async () => {
  const workspace = await makeGitWorkspace();
  let pendingChild = null;
  let firstRun = null;
  let calls = 0;
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testSpawn: fakeTestSpawn(({ child }) => {
      pendingChild = child;
    }),
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ agent, executeTool }) => {
      calls += 1;
      await writeReportAndConclusion(executeTool, agent);
      if (calls === 1) {
        firstRun = executeTool('review_run_tests', {}, agent);
        // Keep the first round alive until the host cancel aborts the test process.
        await firstRun;
      }
    },
  });
  let disposed = false;
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    for (let attempt = 0; attempt < 500 && pendingChild === null; attempt += 1) await delay(10);
    assert.ok(pendingChild !== null, 'the test process started');
    // Host disposal cancels the runner; its finally must stop the test before cleanup.
    await plugin.dispose();
    disposed = true;
    for (let attempt = 0; attempt < 200 && pendingChild.killed === false; attempt += 1) await delay(10);
    assert.equal(pendingChild.killed, true, 'the round cancel killed the test process');
    const text = await firstRun;
    assert.match(text, /已取消/);
  } finally {
    if (!disposed) await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('project settings are isolated per repository bucket and inherit global overrides', async () => {
  const plugin = await setup({
    settings: {
      global: { autoReview: false, autoDiagram: false },
      projects: {
        'forgejo:acme/demo': { autoDiagram: true, commentLanguage: 'en', baseUrl: 'https://override.example' },
      },
    },
  });
  try {
    const own = await plugin.call('/pr-review-api/prs?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(own.status, 200);
    assert.equal(own.json.autoDiagram, true);
    assert.equal(own.json.autoReview, false);
    assert.equal(own.json.commentLanguage, 'en');
    assert.equal(own.json.baseUrl, 'https://override.example');

    const other = await plugin.call('/pr-review-api/prs?repo=acme/other&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(other.status, 200);
    assert.equal(other.json.autoDiagram, false);
    assert.equal(other.json.autoReview, false);
    assert.equal(other.json.commentLanguage, 'zh');
    assert.equal(other.json.baseUrl, 'https://git.example');
  } finally {
    await plugin.dispose();
  }
});

test('each bucket schedules its own poll interval from its effective pollSeconds', async () => {
  const delays = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return original(fn, ms, ...args);
  };
  let plugin;
  try {
    plugin = await setup({
      settings: { projects: { 'forgejo:acme/other': { pollSeconds: 15 } } },
      config: { pollSeconds: 3600 },
    });
    await plugin.call('/pr-review-api/prs?repo=acme/other&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
  } finally {
    globalThis.setTimeout = original;
  }
  try {
    assert.ok(delays.includes(3600 * 1000), `initial bucket poll delay recorded: ${delays.join(',')}`);
    assert.ok(delays.includes(15 * 1000), `project bucket poll delay recorded: ${delays.join(',')}`);
  } finally {
    await plugin.dispose();
  }
});

test('settings route reads, validates and persists global and project overrides', async () => {
  const plugin = await setup();
  const query = '?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example';
  try {
    const initial = await plugin.call(`/pr-review-api/settings${query}`);
    assert.equal(initial.status, 200);
    assert.equal(initial.json.global.effective.autoPublish, false);
    assert.equal(initial.json.project.key, 'forgejo:acme/demo');
    assert.equal(initial.json.project.platform, 'forgejo');
    assert.equal(initial.json.project.effective.platform, 'forgejo');
    assert.equal(initial.json.project.effective.repo, 'acme/demo');

    const savedGlobal = await plugin.call('/pr-review-api/settings', 'POST', {
      scope: 'global',
      overrides: { commentLanguage: 'en', autoPublish: true },
    });
    assert.equal(savedGlobal.status, 200);
    assert.equal(savedGlobal.json.global.effective.commentLanguage, 'en');

    const afterGlobal = await plugin.call(`/pr-review-api/settings${query}`);
    assert.equal(afterGlobal.json.project.effective.commentLanguage, 'en', 'project inherits global');

    const savedProject = await plugin.call(`/pr-review-api/settings${query}`, 'POST', {
      scope: 'project',
      overrides: { commentLanguage: 'zh', pollSeconds: 30 },
    });
    assert.equal(savedProject.status, 200);
    assert.equal(savedProject.json.project.effective.commentLanguage, 'zh');
    assert.equal(savedProject.json.project.overrides.commentLanguage, 'zh');
    assert.equal(savedProject.json.global.effective.commentLanguage, 'en');

    const stored = JSON.parse(await readFile(
      path.join(plugin.home, '.dsh', 'pr-review', 'settings.json'),
      'utf8',
    ));
    assert.equal(stored.version, 1);
    assert.equal(stored.global.commentLanguage, 'en');
    assert.equal(stored.global.autoPublish, true);
    assert.equal(stored.projects['forgejo:acme/demo'].pollSeconds, 30);

    const prs = await plugin.call(`/pr-review-api/prs${query}`);
    assert.equal(prs.json.commentLanguage, 'zh');
    assert.equal(prs.json.autoPublish, true);
    assert.equal(prs.json.pollSeconds, 30);
  } finally {
    await plugin.dispose();
  }
});

test('settings route rejects unknown, forbidden and invalid values without touching disk', async () => {
  const plugin = await setup();
  const query = '?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example';
  try {
    const before = await plugin.call(`/pr-review-api/settings${query}`);
    const bad = [
      ['/pr-review-api/settings', { scope: 'global', overrides: { nope: 1 } }],
      ['/pr-review-api/settings', { scope: 'global', overrides: { token: 'x' } }],
      [`/pr-review-api/settings${query}`, { scope: 'project', overrides: { platform: 'github' } }],
      [`/pr-review-api/settings${query}`, { scope: 'project', overrides: { repo: 'x/y' } }],
      [`/pr-review-api/settings${query}`, { scope: 'global', overrides: { reasoningEffort: 'ultra' } }],
      [`/pr-review-api/settings${query}`, { scope: 'project', overrides: { pollSeconds: 5 } }],
      ['/pr-review-api/settings', { scope: 'global', overrides: { pollSeconds: null } }],
      ['/pr-review-api/settings', { scope: 'global', overrides: { testCommand: [null] } }],
      ['/pr-review-api/settings', { scope: 'global', overrides: { pollSeconds: Number.MAX_VALUE } }],
      ['/pr-review-api/settings', { scope: 'global', overrides: { testTimeoutMs: Number.POSITIVE_INFINITY } }],
      ['/pr-review-api/settings', { scope: 'global', overrides: { autoAnalyzeMaxFiles: 1.5 } }],
      [`/pr-review-api/settings${query}`, { scope: 'other', overrides: {} }],
      ['/pr-review-api/settings', { scope: 'project', overrides: { autoReview: false } }],
    ];
    for (const [pathname, body] of bad) {
      const response = await plugin.call(pathname, 'POST', body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(response.json.ok, false);
    }
    const after = await plugin.call(`/pr-review-api/settings${query}`);
    assert.deepEqual(after.json, before.json);
    const files = await readdir(path.join(plugin.home, '.dsh', 'pr-review'));
    assert.ok(!files.includes('settings.json'), 'rejected patches never write settings.json');
  } finally {
    await plugin.dispose();
  }
});

test('project baseUrl override builds the bucket provider and rejects bad files gracefully', async () => {
  const plugin = await setup({
    settings: {
      projects: {
        'forgejo:acme/demo': { baseUrl: 'https://override.example', organizationId: 'org-x' },
      },
    },
  });
  try {
    const prs = await plugin.call('/pr-review-api/prs?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(prs.json.baseUrl, 'https://override.example');
    const settings = await plugin.call('/pr-review-api/settings?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(settings.json.project.effective.organizationId, 'org-x');
  } finally {
    await plugin.dispose();
  }

  const corrupt = await setup({ settings: '{not json' });
  try {
    const response = await corrupt.call('/pr-review-api/settings');
    assert.equal(response.status, 200);
    assert.equal(response.json.project, null);
    assert.equal(response.json.global.effective.autoPublish, false);
  } finally {
    await corrupt.dispose();
  }
});

test('settings save failure rolls back the in-memory change', async () => {
  const plugin = await setup();
  try {
    // Make the settings path a directory so the atomic rename cannot replace it.
    await mkdir(path.join(plugin.home, '.dsh', 'pr-review', 'settings.json'), { recursive: true });
    const failed = await plugin.call('/pr-review-api/settings', 'POST', {
      scope: 'global',
      overrides: { autoReview: false },
    });
    assert.equal(failed.status, 500);
    const after = await plugin.call('/pr-review-api/settings');
    assert.equal(after.json.global.effective.autoReview, true, 'failed save must roll back');
    assert.equal(after.json.global.overrides.autoReview, undefined);
  } finally {
    await plugin.dispose();
  }
});

test('origin-less initial bucket ignores project overrides until a repository is activated', async () => {
  const plugin = await setup({
    settings: { projects: { 'forgejo:acme/demo': { commentLanguage: 'en' } } },
  });
  try {
    const initial = await plugin.call('/pr-review-api/prs');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.commentLanguage, 'zh');
    const activated = await plugin.call('/pr-review-api/prs?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(activated.json.commentLanguage, 'en');
  } finally {
    await plugin.dispose();
  }
});

test('project override applies to a non-initial repository bucket', async () => {
  const plugin = await setup({
    settings: {
      projects: { 'forgejo:acme/other': { baseUrl: 'https://other.example', commentLanguage: 'en' } },
    },
  });
  try {
    const other = await plugin.call('/pr-review-api/prs?repo=acme/other&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(other.status, 200);
    assert.equal(other.json.baseUrl, 'https://other.example');
    assert.equal(other.json.commentLanguage, 'en');
  } finally {
    await plugin.dispose();
  }
});

test('global platform and repo change retargets the origin-less initial bucket', async () => {
  const plugin = await setup({ config: { baseUrl: '' } });
  try {
    const saved = await plugin.call('/pr-review-api/settings', 'POST', {
      scope: 'global',
      overrides: { platform: 'github', repo: 'new/repo' },
    });
    assert.equal(saved.status, 200);
    const prs = await plugin.call('/pr-review-api/prs');
    assert.equal(prs.status, 200);
    assert.equal(prs.json.platform, 'github');
    assert.equal(prs.json.repo, 'new/repo');
    assert.equal(prs.json.baseUrl, 'https://api.github.com');
    assert.deepEqual(prs.json.reviews, {});
  } finally {
    await plugin.dispose();
  }
});

test('empty project organizationId falls back to the global override', async () => {
  const plugin = await setup({
    settings: {
      global: { organizationId: 'global-org' },
      projects: { 'codeup:acme/demo': { organizationId: '' } },
    },
  });
  try {
    const response = await plugin.call(
      '/pr-review-api/settings?repo=acme/demo&platform=codeup&baseUrl=https%3A%2F%2Fopenapi-rdc.aliyuncs.com',
    );
    assert.equal(response.status, 200);
    assert.equal(response.json.project.effective.organizationId, 'global-org');
  } finally {
    await plugin.dispose();
  }
});

test('retargeting global repo adopts an existing activated bucket', async () => {
  const pullsFetch = async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) {
      return jsonResponse(200, [{
        number: 1,
        title: 'PR other',
        user: { login: 'dev' },
        head: { ref: 'feature', sha: 'abc123' },
        base: { ref: 'main', sha: 'def456' },
        additions: 1,
        deletions: 0,
        changed_files: 1,
        html_url: 'https://git.example/acme/other/pulls/1',
      }]);
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
  const plugin = await setup({
    config: { autoReview: false },
    fetch: pullsFetch,
    settings: { projects: { 'forgejo:acme/other': { commentLanguage: 'en' } } },
  });
  const query = '?repo=acme/other&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example';
  try {
    await plugin.call(`/pr-review-api/refresh${query}`, 'POST');
    let list = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      list = (await plugin.call(`/pr-review-api/prs${query}`)).json;
      if (list.prs.length === 1) break;
      await delay(10);
    }
    assert.equal(list.prs.length, 1);
    assert.equal(list.commentLanguage, 'en');

    const saved = await plugin.call('/pr-review-api/settings', 'POST', {
      scope: 'global',
      overrides: { platform: 'forgejo', repo: 'acme/other' },
    });
    assert.equal(saved.status, 200);
    const adopted = await plugin.call('/pr-review-api/prs');
    assert.equal(adopted.status, 200);
    assert.equal(adopted.json.platform, 'forgejo');
    assert.equal(adopted.json.repo, 'acme/other');
    assert.equal(adopted.json.commentLanguage, 'en');
    assert.equal(adopted.json.prs.length, 1, 'adopted bucket keeps its fetched PR list');
  } finally {
    await plugin.dispose();
  }
});

test('project baseUrl change clears cached PRs after identity change', async () => {
  const pullsFetch = async (url) => {
    const target = String(url);
    if (target.includes('/pulls?state=open')) {
      return jsonResponse(200, [{
        number: 1,
        title: 'PR 标题',
        user: { login: 'dev' },
        head: { ref: 'feature', sha: 'abc123' },
        base: { ref: 'main', sha: 'def456' },
        additions: 1,
        deletions: 0,
        changed_files: 1,
        html_url: 'https://git.example/acme/demo/pulls/1',
      }]);
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
  const plugin = await setup({ config: { autoReview: false }, fetch: pullsFetch });
  const query = '?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example';
  try {
    await plugin.call(`/pr-review-api/refresh${query}`, 'POST');
    let list = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      list = (await plugin.call(`/pr-review-api/prs${query}`)).json;
      if (list.prs.length === 1) break;
      await delay(10);
    }
    assert.equal(list.prs.length, 1);

    const saved = await plugin.call(`/pr-review-api/settings${query}`, 'POST', {
      scope: 'project',
      overrides: { baseUrl: 'https://new.example' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.project.effective.baseUrl, 'https://new.example');
    const after = await plugin.call(`/pr-review-api/prs${query}`);
    assert.equal(after.status, 200);
    assert.equal(after.json.baseUrl, 'https://new.example');
    assert.deepEqual(after.json.prs, []);
  } finally {
    await plugin.dispose();
  }
});

test('project baseUrl identity change clears reviews and overwrites the cache', async () => {
  const plugin = await setup();
  const query = '?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example';
  try {
    const before = await plugin.call(`/pr-review-api/prs${query}`);
    assert.ok(before.json.reviews['1'], 'legacy review loaded before identity change');
    const saved = await plugin.call(`/pr-review-api/settings${query}`, 'POST', {
      scope: 'project',
      overrides: { baseUrl: 'https://other.example' },
    });
    assert.equal(saved.status, 200);
    const review = await plugin.call(`/pr-review-api/review?number=1&repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example`);
    assert.equal(review.status, 200);
    assert.equal(review.json.review, null);
    const after = await plugin.call(`/pr-review-api/prs${query}`);
    assert.equal(after.json.baseUrl, 'https://other.example');
    assert.deepEqual(after.json.reviews, {});

    let cached = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      cached = JSON.parse(await readFile(path.join(plugin.home, '.dsh', 'pr-review', CACHE_SLUG), 'utf8'));
      if (Object.keys(cached.reviews).length === 0) break;
      await delay(10);
    }
    assert.deepEqual(cached.reviews, {});
  } finally {
    await plugin.dispose();
  }
});

test('codeup effective organizationId reflects the provider-derived value and project override', async () => {
  const plugin = await setup({
    settings: {
      projects: { 'codeup:acme/demo': { organizationId: 'custom' } },
    },
  });
  try {
    const three = await plugin.call(
      '/pr-review-api/settings?repo=acme/group/demo&platform=codeup&baseUrl=https%3A%2F%2Fopenapi-rdc.aliyuncs.com',
    );
    assert.equal(three.status, 200);
    assert.equal(three.json.project.effective.organizationId, 'acme');
    const two = await plugin.call(
      '/pr-review-api/settings?repo=acme/demo&platform=codeup&baseUrl=https%3A%2F%2Fopenapi-rdc.aliyuncs.com',
    );
    assert.equal(two.status, 200);
    assert.equal(two.json.project.effective.organizationId, 'custom');
  } finally {
    await plugin.dispose();
  }
});
async function writeCompleteReview(executeTool, agent) {
  for (const file of ['src/a.js', 'src/b.js']) {
    await executeTool('review_update_analysis', {
      path: file,
      revision: revisionOf(await executeTool('review_get', {}, agent)),
      summary: '分析完成',
      findings: [],
    }, agent);
  }
  await writeReportAndConclusion(executeTool, agent);
}

test('autoPublish publishes the conclusion once a round finishes done', async () => {
  const workspace = await makeGitWorkspace();
  let commentPosts = 0;
  const fetchWithComments = (url, init) => {
    if (String(url).includes('/issues/1/comments') && init?.method === 'POST') {
      commentPosts += 1;
      return jsonResponse(201, { id: 901, html_url: 'https://git.example/comment/901' });
    }
    return agentFetch(workspace.headSha)(url, init);
  };
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    fetch: fetchWithComments,
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeCompleteReview(executeTool, agent);
    },
  });
  try {
    const context = await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    assert.equal(context.json.supported, true);
    const saved = await plugin.call('/pr-review-api/settings', 'POST', {
      scope: 'global',
      overrides: { autoPublish: true },
    });
    assert.equal(saved.status, 200);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(
      1,
      (review) => review.status === 'done' && review.published.some((entry) => entry.id === 901),
      8000,
    );
    assert.equal(done.status, 'done');
    assert.equal(done.autoPublishError, null);
    assert.equal(done.report.summary, 'Agent 报告');
    assert.equal(commentPosts, 1);
    assert.equal(done.published.filter((entry) => entry.id === 901).length, 1);
    await assert.rejects(() => plugin.runTool('review_publish'), /已经发布过/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('autoPublish stays off by default and does not publish incomplete rounds', async () => {
  const workspace = await makeGitWorkspace();
  const fetchWithComments = (url, init) => {
    if (String(url).includes('/issues/1/comments') && init?.method === 'POST') {
      return jsonResponse(201, { id: 901, html_url: 'https://git.example/comment/901' });
    }
    return agentFetch(workspace.headSha)(url, init);
  };
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    fetch: fetchWithComments,
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeCompleteReview(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status === 'done', 8000);
    assert.equal(done.published.length, 0, 'default autoPublish is false');
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }

  const incomplete = await setup({
    reviews: {},
    skipLoadedCheck: true,
    fetch: fetchWithComments,
    config: { autoPublish: true },
    onAgentFollowup: async () => {},
  });
  try {
    await incomplete.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await incomplete.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const finished = await incomplete.waitFor(1, (review) => review.status !== 'reviewing', 8000);
    assert.notEqual(finished.status, 'done');
    assert.equal(finished.published.length, 0);
  } finally {
    await incomplete.dispose();
  }
});

test('autoPublish is scoped per project override', async () => {
  const plugin = await setup({
    settings: {
      global: { autoPublish: true },
      projects: { 'forgejo:acme/other': { autoPublish: false } },
    },
  });
  try {
    const own = await plugin.call('/pr-review-api/prs?repo=acme/demo&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(own.status, 200);
    assert.equal(own.json.autoPublish, true);
    const other = await plugin.call('/pr-review-api/prs?repo=acme/other&platform=forgejo&baseUrl=https%3A%2F%2Fgit.example');
    assert.equal(other.status, 200);
    assert.equal(other.json.autoPublish, false);
  } finally {
    await plugin.dispose();
  }
});

test('autoPublish failure is recorded without changing round status and clears after publish', async () => {
  const workspace = await makeGitWorkspace();
  let failComments = true;
  const fetchWithComments = (url, init) => {
    if (String(url).includes('/issues/1/comments') && init?.method === 'POST') {
      if (failComments) return jsonResponse(500, { message: 'comment API down' });
      return jsonResponse(201, { id: 901, html_url: 'https://git.example/comment/901' });
    }
    return agentFetch(workspace.headSha)(url, init);
  };
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    fetch: fetchWithComments,
    config: { autoPublish: true },
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeCompleteReview(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const failed = await plugin.waitFor(1, (review) => review.status === 'done' && typeof review.autoPublishError === 'string', 8000);
    assert.equal(failed.status, 'done');
    assert.equal(failed.published.length, 0);
    assert.match(failed.autoPublishError, /comment API down|500/);

    failComments = false;
    const manual = await plugin.runTool('review_publish');
    assert.match(manual, /已发布审查评论/);
    const cleared = await plugin.review();
    assert.equal(cleared.autoPublishError, null);
    assert.ok(cleared.published.some((entry) => entry.id === 901));

    await plugin.call('/pr-review-api/settings', 'POST', {
      scope: 'global',
      overrides: { autoPublish: false },
    });
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const second = await plugin.waitFor(1, (review) => review.status === 'done' && review.round === 2, 8000);
    assert.equal(second.autoPublishError, null);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

// ---------- review token efficiency ----------

/** Git workspace with a base commit and a head commit that only changes src/a.js. */
async function makeIncrementalWorkspace(big = false) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-pr-review-ws-'));
  await execFileAsync('git', ['init', '-q', dir]);
  await execFileAsync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  await execFileAsync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  await execFileAsync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://git.example/acme/demo.git']);
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'src', 'a.js'), 'const a = 1;\n', 'utf8');
  await writeFile(path.join(dir, 'src', 'b.js'), 'const b = 1;\n', 'utf8');
  await execFileAsync('git', ['-C', dir, 'add', '.']);
  await execFileAsync('git', ['-C', dir, 'commit', '-qm', 'base']);
  const base = (await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  const next = big
    ? Array.from({ length: 600 }, (_, i) => `const value${i} = ${i};`).join('\n')
    : 'const a = 2;';
  await writeFile(path.join(dir, 'src', 'a.js'), `${next}\n`, 'utf8');
  await execFileAsync('git', ['-C', dir, 'add', '.']);
  await execFileAsync('git', ['-C', dir, 'commit', '-qm', 'head']);
  const head = (await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  return { dir, base, head };
}

test('re-review reuses unchanged file analyses and findings across rounds', async () => {
  const workspace = await makeIncrementalWorkspace();
  const seeded = newShapeRecord({
    headSha: workspace.base,
    files: [
      { path: 'src/a.js', previousPath: '', status: 'modified', additions: 1, deletions: 0, changes: 1 },
      { path: 'src/b.js', previousPath: '', status: 'modified', additions: 1, deletions: 0, changes: 1 },
    ],
    analyses: [
      { file: 'src/a.js', status: 'done', error: null, summary: '旧 a', logic: 'la', walkthrough: [], chat: [], updatedAt: 10 },
      { file: 'src/b.js', status: 'done', error: null, summary: '旧 b', logic: 'lb', walkthrough: [], chat: [], updatedAt: 10 },
    ],
    findings: [
      { id: 'f-aaaaaaaa', file: 'src/a.js', line: 1, severity: 'suggest', problem: 'a 问题', fix: '' },
      { id: 'f-bbbbbbbb', file: 'src/b.js', line: 1, severity: 'suggest', problem: 'b 问题', fix: '' },
    ],
    report: { summary: '旧报告', order: [] },
    conclusion: { summary: '旧结论', nextSteps: [], entries: null },
    rounds: [{
      round: 1,
      headSha: workspace.base,
      startedAt: 1,
      finishedAt: 2,
      baseline: { round: 0, headSha: '', findings: [], dismissed: [] },
      snapshots: [],
      published: [],
      feedback: null,
    }],
  });
  const prompts = [];
  const plugin = await setup({
    reviews: { 1: seeded },
    autoAnalyze: true,
    fetch: agentFetch(workspace.head),
    onAgentFollowup: async ({ message, agent, executeTool }) => {
      prompts.push(message.content[0].text);
      const revision = revisionOf(await executeTool('review_get', {}, agent));
      await executeTool('review_update_analysis', {
        path: 'src/a.js',
        revision,
        summary: '新 a',
        logic: '新逻辑',
        walkthrough: [],
        findings: [],
      }, agent);
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status === 'done' && review.round === 2, 8000);
    assert.deepEqual(done.run.reusedFiles, ['src/b.js']);
    assert.deepEqual(done.run.missingFiles, []);
    assert.equal(done.analyses.find((entry) => entry.file === 'src/b.js')?.summary, '旧 b');
    assert.equal(done.analyses.find((entry) => entry.file === 'src/a.js')?.summary, '新 a');
    assert.ok(done.findings.some((item) => item.id === 'f-bbbbbbbb'), 'unchanged file finding carried over');
    assert.ok(!done.findings.some((item) => item.id === 'f-aaaaaaaa'), 'changed file must be re-analyzed');
    assert.match(prompts[0], /其中 1 个需要重新分析，1 个自上轮以来未变更/);
    assert.match(prompts[0], /本轮需要重新分析的文件（1 个）：/);
    assert.match(prompts[0], /- src\/a\.js/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('autoAnalyze off rounds publish without per-file analyses', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    fetch: async (url, init) => {
      if (String(url).includes('/issues/1/comments') && init?.method === 'POST') {
        return jsonResponse(201, { id: 902, html_url: 'https://git.example/comment/902' });
      }
      return agentFetch(workspace.headSha)(url, init);
    },
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status === 'done', 8000);
    assert.equal(done.run.analyze, false);
    const text = await plugin.runTool('review_publish');
    assert.match(text, /已发布审查评论/);
    assert.match(text, /902/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('large PRs analyze per-file analysis in batches of autoAnalyzeMaxFiles', async () => {
  const workspace = await makeGitWorkspace();
  const prompts = [];
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    config: { autoAnalyze: true, autoAnalyzeMaxFiles: 1 },
    fetch: agentFetch(workspace.headSha),
    onAgentFollowup: async ({ message, agent, executeTool }) => {
      const text = message.content[0].text;
      prompts.push(text);
      if (text.includes('- src/a.js')) {
        await executeTool('review_update_analysis', {
          path: 'src/a.js',
          revision: revisionOf(await executeTool('review_get', {}, agent)),
          summary: '分析完成',
          findings: [],
        }, agent);
      }
      if (text.includes('- src/b.js')) {
        await executeTool('review_update_analysis', {
          path: 'src/b.js',
          revision: revisionOf(await executeTool('review_get', {}, agent)),
          summary: '分析完成',
          findings: [],
        }, agent);
      }
      if (text.includes('这是最后一批')) await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status === 'done', 8000);
    assert.equal(done.run.analyze, true);
    assert.equal(done.run.analysisSkipped, null);
    assert.equal(done.analyses.length, 2);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /本批文件（第 1\/2 批，共 1 个文件）/);
    assert.match(prompts[0], /- src\/a\.js/);
    assert.doesNotMatch(prompts[0], /- src\/b\.js/);
    assert.match(prompts[0], /全部批次完成前不要调用 `review_update_report`/);
    assert.match(prompts[1], /继续逐文件分析：第 2\/2 批（共 1 个文件）/);
    assert.match(prompts[1], /- src\/b\.js/);
    assert.match(prompts[1], /这是最后一批/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('autoAnalyzeMaxFiles=0 skips per-file analysis and publishes without analyses', async () => {
  const workspace = await makeGitWorkspace();
  const prompts = [];
  let publishedBody = '';
  const plugin = await setup({
    reviews: {},
    skipLoadedCheck: true,
    config: { autoAnalyze: true, autoAnalyzeMaxFiles: 0 },
    fetch: async (url, init) => {
      if (String(url).includes('/issues/1/comments') && init?.method === 'POST') {
        publishedBody = String(init.body ?? '');
        return jsonResponse(201, { id: 904, html_url: 'https://git.example/comment/904' });
      }
      return agentFetch(workspace.headSha)(url, init);
    },
    onAgentFollowup: async ({ message, agent, executeTool }) => {
      prompts.push(message.content[0].text);
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status === 'done', 8000);
    assert.equal(done.run.analyze, false);
    assert.equal(done.run.analysisSkipped, 'autoAnalyzeMaxFiles');
    assert.equal(done.analyses.length, 0);
    assert.match(prompts[0], /autoAnalyzeMaxFiles=0 已关闭逐文件分析/);
    const summary = await plugin.runTool('review_get', { number: 1 });
    assert.match(summary, /已跳过逐文件分析/);
    const published = await plugin.runTool('review_publish');
    assert.match(published, /已发布审查评论/);
    const comment = JSON.parse(publishedBody).body;
    assert.match(comment, /本轮自动跳过逐文件分析/);
    assert.doesNotMatch(comment, /个未分析/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('review_get caps the unanalyzed list and points to paged review_list_files', async () => {
  const files = Array.from({ length: 25 }, (_, i) => ({ path: `src/f${String(i + 1).padStart(2, '0')}.js` }));
  const plugin = await setup({ reviews: { 1: newShapeRecord({ files, analyses: [] }) } });
  try {
    const text = await plugin.runTool('review_get', { number: 1 });
    assert.match(text, /未分析 25 个/);
    assert.match(text, /src\/f01\.js/);
    assert.doesNotMatch(text, /src\/f25\.js/);
    assert.match(text, /review_list_files/);
  } finally {
    await plugin.dispose();
  }
});

test('review_list_files paginates the changed-file list', async () => {
  const files = Array.from({ length: 60 }, (_, i) => ({
    path: `src/f${String(i + 1).padStart(2, '0')}.js`,
    status: 'modified',
    additions: 1,
    deletions: 0,
  }));
  const plugin = await setup({ reviews: { 1: newShapeRecord({ files, analyses: [] }) } });
  try {
    const first = await plugin.runTool('review_list_files', { number: 1 });
    assert.match(first, /显示第 1-50 个/);
    assert.match(first, /src\/f01\.js/);
    assert.doesNotMatch(first, /src\/f60\.js/);
    assert.match(first, /还有 10 个文件/);
    assert.match(first, /offset=50/);
    const second = await plugin.runTool('review_list_files', { number: 1, offset: 50 });
    assert.match(second, /显示第 51-60 个/);
    assert.match(second, /src\/f60\.js/);
    assert.doesNotMatch(second, /src\/f01\.js/);
    const beyond = await plugin.runTool('review_list_files', { number: 1, offset: 999 });
    assert.match(beyond, /offset 999 超出文件数（共 60）/);
  } finally {
    await plugin.dispose();
  }
});

test('review_list_files keeps every page under the character budget', async () => {
  const files = Array.from({ length: 200 }, (_, i) => ({
    path: `src/${'segment'.repeat(12)}-${String(i + 1).padStart(3, '0')}.js`,
    status: 'modified',
    additions: 1,
    deletions: 0,
  }));
  const plugin = await setup({ reviews: { 1: newShapeRecord({ files, analyses: [] }) } });
  try {
    const first = await plugin.runTool('review_list_files', { number: 1, limit: 200 });
    assert.ok(first.length < 7600, `page stays bounded: ${first.length}`);
    assert.match(first, /还有 \d+ 个文件/);
    const nextOffset = Number(/offset=(\d+)/.exec(first)?.[1]);
    assert.ok(Number.isInteger(nextOffset) && nextOffset > 0, 'footer names the next offset');
    const next = await plugin.runTool('review_list_files', { number: 1, offset: nextOffset, limit: 200 });
    assert.match(next, new RegExp(`显示第 ${nextOffset + 1}-`));
    assert.ok(next.length < 7600);
  } finally {
    await plugin.dispose();
  }
});

test('review_get_diff pages large diffs with offset', async () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1 +1 @@',
    '-old',
    `+${'x'.repeat(9000)}`,
  ].join('\n');
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) },
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/pulls/1.diff')) return textResponse(200, diff);
      throw new Error(`unexpected fetch in diff test: ${target}`);
    },
  });
  try {
    const first = await plugin.runTool('review_get_diff', { number: 1, path: 'src/a.js' });
    assert.match(first, /offset=7000/);
    assert.ok(first.length < 7200, `chunk stays small: ${first.length}`);
    const second = await plugin.runTool('review_get_diff', { number: 1, path: 'src/a.js', offset: 7000 });
    assert.match(second, /从第 7000 字符开始/);
    assert.doesNotMatch(second, /继续读请带 offset=/);
  } finally {
    await plugin.dispose();
  }
});

test('review_get_file defaults to 200 lines and pages by start/end', async () => {
  const content = Array.from({ length: 300 }, (_, i) => `line-${i + 1}`).join('\n');
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) },
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/contents/')) {
        return jsonResponse(200, {
          encoding: 'base64',
          content: Buffer.from(content, 'utf8').toString('base64'),
          size: content.length,
        });
      }
      throw new Error(`unexpected fetch in file test: ${target}`);
    },
  });
  try {
    const first = await plugin.runTool('review_get_file', { number: 1, path: 'src/a.js' });
    assert.match(first, /line-1\b/);
    assert.match(first, /line-200\b/);
    assert.doesNotMatch(first, /line-201\b/);
    assert.match(first, /显示第 1-200 行，共 300 行；继续读用 start=201/);
    const next = await plugin.runTool('review_get_file', { number: 1, path: 'src/a.js', start: 201 });
    assert.match(next, /line-300/);
    assert.match(next, /显示第 201-300 行，共 300 行/);
  } finally {
    await plugin.dispose();
  }
});

test('review_get_file reports the real line range when clipping by characters', async () => {
  const content = Array.from({ length: 300 }, (_, i) => `line-${i + 1}-${'x'.repeat(100)}`).join('\n');
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ files: [{ path: 'src/a.js' }] }) },
    fetch: async (url) => {
      const target = String(url);
      if (target.includes('/pulls?state=open')) return jsonResponse(200, []);
      if (target.includes('/contents/')) {
        return jsonResponse(200, {
          encoding: 'base64',
          content: Buffer.from(content, 'utf8').toString('base64'),
          size: content.length,
        });
      }
      throw new Error(`unexpected fetch in file test: ${target}`);
    },
  });
  try {
    const first = await plugin.runTool('review_get_file', { number: 1, path: 'src/a.js' });
    const range = /显示第 1-(\d+) 行，共 300 行/.exec(first);
    assert.ok(range !== null, first.slice(-200));
    const end = Number(range[1]);
    assert.ok(end < 200, 'clipped page reports fewer than the requested 200 lines');
    assert.match(first, new RegExp(`line-${end}-`));
    assert.doesNotMatch(first, new RegExp(`line-${end + 1}-`));
    assert.match(first, new RegExp(`继续读用 start=${end + 1}`));
    const next = await plugin.runTool('review_get_file', { number: 1, path: 'src/a.js', start: end + 1 });
    assert.match(next, new RegExp(`line-${end + 1}-`));
    assert.match(next, new RegExp(`显示第 ${end + 1}-`));
  } finally {
    await plugin.dispose();
  }
});

test('review_get_incremental_diff lists changed files for large diffs and pages by path/offset', async () => {
  const workspace = await makeIncrementalWorkspace(true);
  const record = newShapeRecord({
    round: 2,
    headSha: workspace.head,
    rounds: [{
      round: 2,
      headSha: workspace.head,
      startedAt: 1,
      finishedAt: 2,
      baseline: { round: 1, headSha: workspace.base, findings: [], dismissed: [] },
      snapshots: [],
      published: [],
      feedback: null,
    }],
  });
  const plugin = await setup({ reviews: { 1: record } });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    const summary = await plugin.runTool('review_get_incremental_diff', { number: 1 });
    assert.match(summary, /完整增量 diff 共 \d+ 字符/);
    assert.match(summary, /- src\/a\.js/);
    assert.match(summary, /review_get_incremental_diff 并带 path/);
    const fileDiff = await plugin.runTool('review_get_incremental_diff', { number: 1, path: 'src/a.js' });
    assert.match(fileDiff, /增量 diff（src\/a\.js）/);
    assert.match(fileDiff, /offset=7000/);
    const next = await plugin.runTool('review_get_incremental_diff', { number: 1, path: 'src/a.js', offset: 7000 });
    assert.match(next, /从第 7000 字符开始/);
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});

test('write tools return the latest revision for chained writes', async () => {
  const plugin = await setup({ reviews: { 1: newShapeRecord({ analyses: [], files: [{ path: 'src/a.js' }] }) } });
  try {
    const report = await plugin.runTool('review_update_report', { number: 1, revision: 1, summary: '报告' });
    assert.match(report, /已更新总体报告（revision 2）/);
    const conclusion = await plugin.runTool('review_update_conclusion', {
      number: 1,
      revision: 2,
      summary: '结论',
      entries: [],
      nextSteps: [],
    });
    assert.match(conclusion, /已写入结论（revision 3）/);
    const analysis = await plugin.runTool('review_update_analysis', {
      number: 1,
      path: 'src/a.js',
      revision: 3,
      summary: 's',
      logic: 'l',
      walkthrough: [],
      findings: [],
    });
    assert.match(analysis, /revision 4/);
  } finally {
    await plugin.dispose();
  }
});

// ---------- conclusion-time verification and anchor re-check ----------

test('review_update_conclusion re-anchors a drifted finding line before freezing', async () => {
  const content = ['const a = 1;', 'const b = 2;', 'const c = 3;', 'const moved = 2;'].join('\n');
  const finding = { id: 'f-moved', file: 'src/a.js', line: 2, severity: 'block', problem: 'src/a.js:2 的 `const moved = 2;` 有问题', fix: '' };
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0, findings: [finding] }) },
    fetch: async (url) => {
      if (String(url).includes('/contents/src/a.js')) {
        return jsonResponse(200, { encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64'), size: content.length });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const before = await plugin.review();
    const text = await plugin.runTool('review_update_conclusion', { number: 1, revision: before.revision, summary: '结论' });
    assert.match(text, /已写入结论/);
    const after = await plugin.review();
    assert.equal(after.findings[0].line, 4);
    assert.match(after.findings[0].problem, /src\/a\.js:4/);
    assert.equal(after.rounds[0].snapshots[0].findings[0].line, 4);
  } finally {
    await plugin.dispose();
  }
});

test('review_update_conclusion rejects a finding whose quoted snippet is gone and freezes no blockers', async () => {
  const content = 'const other = 1;\n';
  const finding = { id: 'f-gone', file: 'src/a.js', line: 1, severity: 'block', problem: 'src/a.js:1 的 `const gone = 9;` 会抛错', fix: '' };
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0, findings: [finding] }) },
    fetch: async (url) => {
      if (String(url).includes('/contents/src/a.js')) {
        return jsonResponse(200, { encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64'), size: content.length });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const before = await plugin.review();
    await assert.rejects(
      () => plugin.runTool('review_update_conclusion', { number: 1, revision: before.revision, summary: '有阻塞' }),
      /结论前复核未通过[\s\S]*找不到/,
    );
    const after = await plugin.review();
    assert.equal(after.rounds[0].snapshots.length, 0);
    assert.equal(after.conclusion.summary, '');
  } finally {
    await plugin.dispose();
  }
});

test('review_update_conclusion rejects a block that collides with a dismissed tombstone', async () => {
  const finding = { id: 'f-dup', file: 'src/a.js', line: 1, severity: 'block', problem: '旧问题', fix: '' };
  const record = newShapeRecord({
    revision: 0,
    findings: [finding],
    dismissed: [{ id: 'f-dup', file: 'src/a.js', line: 1, severity: 'block', problem: '旧问题', dismissedAt: 1, reason: '' }],
  });
  const plugin = await setup({ reviews: { 1: record } });
  try {
    const before = await plugin.review();
    await assert.rejects(
      () => plugin.runTool('review_update_conclusion', { number: 1, revision: before.revision, summary: '有阻塞' }),
      /结论前复核未通过[\s\S]*已否决/,
    );
    const after = await plugin.review();
    assert.equal(after.rounds[0].snapshots.length, 0);
  } finally {
    await plugin.dispose();
  }
});

test('a runner block without evidence is refused before the conclusion freezes', async () => {
  const finding = { id: 'f-naked', file: 'src/a.js', line: 1, severity: 'block', problem: '会崩', fix: '' };
  const record = newShapeRecord({
    revision: 0,
    findings: [finding],
    run: {
      round: 1,
      headSha: 'abc',
      agentSessionId: 'runner-1',
      status: 'running',
      startedAt: 1,
      finishedAt: 0,
      missingFiles: [],
      missingSections: [],
      reusedFiles: [],
    },
  });
  const plugin = await setup({ reviews: { 1: record } });
  try {
    const before = await plugin.review();
    await assert.rejects(
      () => plugin.runTool('review_update_conclusion', {
        number: 1,
        revision: before.revision,
        summary: '有阻塞',
      }, { session: { id: 'runner-1' } }),
      /结论前复核未通过[\s\S]*证据不足/,
    );
    const after = await plugin.review();
    assert.equal(after.rounds[0].snapshots.length, 0);
  } finally {
    await plugin.dispose();
  }
});

test('review_publish refuses a snapshot whose quoted snippet is gone from the head', async () => {
  const content = 'const other = 1;\n';
  const finding = { id: 'f-gone', file: 'src/a.js', line: 1, severity: 'block', problem: 'src/a.js:1 的 `const gone = 9;` 会抛错', fix: '' };
  const conclusion = { summary: '有阻塞', nextSteps: [], entries: null };
  const record = legacyReview({
    findings: [finding],
    conclusion,
    rounds: [roundWithSnapshot([finding], conclusion)],
  });
  const plugin = await setup({
    reviews: { 1: record },
    fetch: async (url) => {
      if (String(url).includes('/contents/src/a.js')) {
        return jsonResponse(200, { encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64'), size: content.length });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    await assert.rejects(() => plugin.runTool('review_publish', { number: 1 }), /发布前复核未通过[\s\S]*找不到/);
  } finally {
    await plugin.dispose();
  }
});

test('prose backticks in findings are not re-anchored or rejected', async () => {
  const content = 'const a = 1;\nPromise.resolve();\n';
  const findings = [
    { id: 'f-s', file: 'src/a.js', line: 10, severity: 'suggest', problem: 'src/a.js:10 建议用 `fetchJson` 包装，避免 `Promise` 泄漏', fix: '' },
    { id: 'f-b', file: 'src/a.js', line: 10, severity: 'block', problem: 'src/a.js:10 这里用 `fetchJson` 替代裸 fetch', fix: '' },
  ];
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0, findings }) },
    fetch: async (url) => {
      if (String(url).includes('/contents/src/a.js')) {
        return jsonResponse(200, { encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64'), size: content.length });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const before = await plugin.review();
    const text = await plugin.runTool('review_update_conclusion', { number: 1, revision: before.revision, summary: '结论' });
    assert.match(text, /已写入结论/);
    const after = await plugin.review();
    assert.equal(after.findings[0].line, 10);
    assert.equal(after.findings[0].problem, findings[0].problem);
    assert.equal(after.findings[1].line, 10);
    assert.equal(after.findings[1].problem, findings[1].problem);
  } finally {
    await plugin.dispose();
  }
});

test('/refreeze rejects stale evidence without mutating drifted findings', async () => {
  const content = ['const a = 1;', 'const b = 2;', 'const c = 3;', 'const moved = 2;'].join('\n');
  const findings = [
    { id: 'f-moved', file: 'src/a.js', line: 2, severity: 'block', problem: 'src/a.js:2 的 `const moved = 2;` 有问题', fix: '' },
    { id: 'f-gone', file: 'src/a.js', line: 1, severity: 'block', problem: 'src/a.js:1 的 `const gone = 9;` 会抛错', fix: '' },
  ];
  const plugin = await setup({
    reviews: { 1: newShapeRecord({ revision: 0, findings }) },
    fetch: async (url) => {
      if (String(url).includes('/contents/src/a.js')) {
        return jsonResponse(200, { encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64'), size: content.length });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const result = await plugin.call('/pr-review-api/refreeze', 'POST', { number: 1 });
    assert.equal(result.status, 400);
    assert.equal(result.json.error.code, 'stale-evidence');
    const after = await plugin.review();
    assert.equal(after.findings[0].line, 2);
    assert.equal(after.findings[0].problem, findings[0].problem);
    assert.equal(after.findings[1].line, 1);
    assert.equal(after.rounds[0].snapshots.length, 0);
  } finally {
    await plugin.dispose();
  }
});
