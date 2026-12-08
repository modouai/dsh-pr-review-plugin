# 审查 Agent 跑测试实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增 `review_run_tests` 工具，让只读审查 Agent 在 PR head 的临时 worktree 里运行配置或自动探测的测试命令，拿到退出码、耗时和输出尾部，作为 finding 的复现证据。

**Architecture:** 新增纯函数模块 `test-runner.js`（过滤串校验、环境清洗、命令探测、进程执行与结果格式化）；`index.js` 增加四个配置字段、一个受限工具、活动进程登记与轮次取消钩子；`review-runner.js` 与 `review-framework.md` 的「先复现」规则改为先跑测试。工具只允许当前 runner 会话调用，命令来自配置或固定探测表，Agent 只能传一个安全字符集的过滤串。

**Tech Stack:** Node.js ESM、`node:child_process`、`node:test`、Schemastery、现有 DSH 插件工具注册与只读 Agent 预设。

**Spec:** `docs/superpowers/specs/2026-12-06-review-run-tests-design.md`

---

## 文件结构

| 文件 | 职责 |
|---|---|
| `test-runner.js`（新） | 纯函数：`validateTestFilter`、`sanitizeTestEnv`、`detectTestCommand`、`resolveTestCommand`、`killTestProcess`、`formatTestResult`、`runTestCommand` |
| `index.js` | 配置字段、`review_run_tests`、`activeTestRuns`、`stopTestRun`、审计不 bump revision、轮次清理钩子 |
| `review-runner.js` | 逐文件规则与只读 Agent 提示提及测试工具 |
| `prompts/fragments/review-framework.md` | 「先复现」规则更新 |
| `tests/test-runner.test.js`（新） | 纯函数与 fake spawn 的执行测试 |
| `tests/index.test.js` | 工具权限、成功、关闭、非法 filter、未配置、并发、审计不 bump revision |
| `tests/review-runner.test.js`、`tests/prompts.test.js` | 提示断言 |
| `README.md`、`README.zh-CN.md`、`cordis.patch.yml`、`package.json` | 配置、工具清单、安全说明、文件清单 |

---

## Task 1: `test-runner.js` 与纯函数测试

**Files:**
- Create: `test-runner.js`
- Create: `tests/test-runner.test.js`

- [ ] **Step 1: 写失败测试**

`tests/test-runner.test.js`：

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  TEST_LIMITS,
  detectTestCommand,
  formatTestResult,
  resolveTestCommand,
  runTestCommand,
  sanitizeTestEnv,
  validateTestFilter,
} from '../test-runner.js';

test('validateTestFilter accepts a safe filter and rejects the rest', () => {
  assert.equal(validateTestFilter(undefined), '');
  assert.equal(validateTestFilter(null), '');
  assert.equal(validateTestFilter('  '), '');
  assert.equal(validateTestFilter(' ime_preedit '), 'ime_preedit');
  assert.equal(validateTestFilter('ui::palette::test'), 'ui::palette::test');
  assert.throws(() => validateTestFilter('a b'), /filter 只允许/);
  assert.throws(() => validateTestFilter('a;rm -rf /'), /filter 只允许/);
  assert.throws(() => validateTestFilter('x'.repeat(TEST_LIMITS.maxFilterChars + 1)), /filter 只允许/);
  assert.throws(() => validateTestFilter(42), /filter 必须是字符串/);
});

test('sanitizeTestEnv drops secrets and keeps the toolchain variables', () => {
  const clean = sanitizeTestEnv({
    PATH: '/usr/bin',
    HOME: '/home/dev',
    CARGO_HOME: '/home/dev/.cargo',
    GITHUB_TOKEN: 'ghp_x',
    AWS_SECRET_ACCESS_KEY: 'aws',
    GITLAB_TOKEN: 'gl',
    GH_TOKEN: 'gh',
    npm_config_session: 'cookie',
    MY_API_KEY: 'k',
    MY_AUTH_HEADER: 'bearer',
  });
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.HOME, '/home/dev');
  assert.equal(clean.CARGO_HOME, '/home/dev/.cargo');
  assert.equal('GITHUB_TOKEN' in clean, false);
  assert.equal('AWS_SECRET_ACCESS_KEY' in clean, false);
  assert.equal('GITLAB_TOKEN' in clean, false);
  assert.equal('GH_TOKEN' in clean, false);
  assert.equal('npm_config_session' in clean, false);
  assert.equal('MY_API_KEY' in clean, false);
  assert.equal('MY_AUTH_HEADER' in clean, false);
});

test('detectTestCommand reads the repository manifests in order', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'prr-test-detect-'));
  try {
    assert.equal(detectTestCommand(dir), null, 'no manifest');
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    assert.deepEqual(detectTestCommand(dir), ['npm', 'test']);
    await writeFile(path.join(dir, 'pnpm-lock.yaml'), '');
    assert.deepEqual(detectTestCommand(dir), ['pnpm', 'test']);
    await writeFile(path.join(dir, 'Cargo.toml'), '[package]\nname = "x"');
    assert.deepEqual(detectTestCommand(dir), ['cargo', 'test'], 'Cargo wins over package.json');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detectTestCommand skips a package.json without a test script and reads the python fallbacks', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'prr-test-detect-'));
  try {
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: {} }));
    assert.equal(detectTestCommand(dir), null, 'no test script');
    await writeFile(path.join(dir, 'pytest.ini'), '');
    assert.deepEqual(detectTestCommand(dir), ['python3', '-m', 'pytest']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveTestCommand prefers the configured command over detection', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'prr-test-resolve-'));
  try {
    await writeFile(path.join(dir, 'Cargo.toml'), '');
    assert.deepEqual(resolveTestCommand({ testCommand: ['node', '--test'] }, dir), {
      command: ['node', '--test'],
      source: 'config',
    });
    assert.deepEqual(resolveTestCommand({ testCommand: [] }, dir), {
      command: ['cargo', 'test'],
      source: 'detect',
    });
    assert.equal(resolveTestCommand({ testCommand: [] }, path.join(dir, 'nope')), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** A fake child process with the surface runTestCommand uses. */
function fakeChild() {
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

test('runTestCommand returns the exit code, duration and output tails', async () => {
  const child = fakeChild();
  const spawn = (command, args, options) => {
    assert.deepEqual(command, 'fake');
    assert.deepEqual(args, ['test', 'ime_']);
    assert.equal(options.cwd, '/repo');
    queueMicrotask(() => {
      child.stdout.write('1 passed\n');
      child.stderr.write('');
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runTestCommand({
    command: ['fake', 'test'],
    filter: 'ime_',
    cwd: '/repo',
    env: { PATH: '/usr/bin' },
    spawn,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.aborted, false);
  assert.equal(result.stdout, '1 passed\n');
  assert.equal(typeof result.durationMs, 'number');
});

test('runTestCommand truncates output and reports it', async () => {
  const child = fakeChild();
  const spawn = () => {
    queueMicrotask(() => {
      child.stdout.write('x'.repeat(1500));
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runTestCommand({
    command: ['fake', 'test'],
    cwd: '/repo',
    env: {},
    outputChars: 1000,
    spawn,
  });
  assert.equal(result.truncated, true);
  assert.equal(result.stdout.length, 1000);
});

test('runTestCommand kills the process group on timeout', async () => {
  const child = fakeChild();
  const spawn = () => {
    queueMicrotask(() => {
      // The fake child stays open until the timeout kills it.
    });
    return child;
  };
  const result = await runTestCommand({
    command: ['fake', 'test'],
    cwd: '/repo',
    env: {},
    timeoutMs: 20,
    spawn,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, null);
  assert.equal(child.killed, true);
});

test('runTestCommand aborts when the signal fires', async () => {
  const child = fakeChild();
  const spawn = () => child;
  const controller = new AbortController();
  const run = runTestCommand({
    command: ['fake', 'test'],
    cwd: '/repo',
    env: {},
    signal: controller.signal,
    spawn,
  });
  controller.abort();
  const result = await run;
  assert.equal(result.aborted, true);
  assert.equal(child.killed, true);
});

test('runTestCommand reports a spawn failure instead of throwing', async () => {
  const spawn = () => {
    throw new Error('spawn fake ENOENT');
  };
  const result = await runTestCommand({
    command: ['fake', 'test'],
    cwd: '/repo',
    env: {},
    spawn,
  });
  assert.equal(result.exitCode, null);
  assert.match(result.stderr, /ENOENT/);
});

test('formatTestResult names the command, cwd, exit and tails', () => {
  const text = formatTestResult({
    command: ['cargo', 'test'],
    filter: 'ime_',
    cwd: '/repo',
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 12,
    stdout: 'ok',
    stderr: '',
    truncated: false,
  });
  assert.match(text, /命令：cargo test ime_/);
  assert.match(text, /目录：\/repo/);
  assert.match(text, /退出码：0/);
  assert.match(text, /耗时：12ms/);
  assert.match(text, /--- stdout 尾部 ---\nok/);
  assert.match(text, /--- stderr 尾部 ---\n（空）/);
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `node --test tests/test-runner.test.js`
Expected: FAIL，`Cannot find module '../test-runner.js'`。

- [ ] **Step 3: 实现 `test-runner.js`**

```js
import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const TEST_LIMITS = Object.freeze({
  maxFilterChars: 120,
  minTimeoutMs: 1000,
  defaultTimeoutMs: 300000,
  defaultOutputChars: 20000,
});

const FILTER_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH|SESSION|COOKIE)/i;
const SECRET_PREFIX = /^(AWS_|GITHUB_|GITLAB_|GH_)/i;

/** A test filter is one argv element: safe characters only, no shell, bounded length. */
export function validateTestFilter(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('filter 必须是字符串');
  const filter = value.trim();
  if (filter === '') return '';
  if (filter.length > TEST_LIMITS.maxFilterChars || !FILTER_PATTERN.test(filter)) {
    throw new Error(`filter 只允许字母、数字、_ . / : -，且不超过 ${TEST_LIMITS.maxFilterChars} 字符`);
  }
  return filter;
}

/** Copy the environment without obvious credentials. This narrows the leak surface, not a sandbox. */
export function sanitizeTestEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (SECRET_NAME.test(key) || SECRET_PREFIX.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/** The test command a repository declares, read from files only; no install scripts are run. */
export function detectTestCommand(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  if (existsSync(path.join(cwd, 'Cargo.toml'))) return ['cargo', 'test'];
  if (existsSync(path.join(cwd, 'go.mod'))) return ['go', 'test', './...'];
  const packagePath = path.join(cwd, 'package.json');
  if (existsSync(packagePath)) {
    try {
      const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
      const test = pkg?.scripts?.test;
      if (typeof test === 'string' && test.trim() !== '') {
        if (existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return ['pnpm', 'test'];
        if (existsSync(path.join(cwd, 'yarn.lock'))) return ['yarn', 'test'];
        if (existsSync(path.join(cwd, 'bun.lockb')) || existsSync(path.join(cwd, 'bun.lock'))) return ['bun', 'test'];
        return ['npm', 'test'];
      }
    } catch {
      // A broken package.json is not a test command; keep detecting.
    }
  }
  if (['pyproject.toml', 'pytest.ini', 'setup.cfg'].some((name) => existsSync(path.join(cwd, name)))) {
    return ['python3', '-m', 'pytest'];
  }
  return null;
}

/** The configured argv wins; otherwise the detected command; otherwise nothing. */
export function resolveTestCommand(settings, cwd) {
  const configured = Array.isArray(settings?.testCommand)
    ? settings.testCommand.filter((part) => typeof part === 'string' && part.trim() !== '')
    : [];
  if (configured.length > 0) return { command: configured, source: 'config' };
  const detected = detectTestCommand(cwd);
  return detected === null ? null : { command: detected, source: 'detect' };
}

/** Kill the whole process group; a fake or already-exited child is tolerated. */
export function killTestProcess(child) {
  if (child === null || child === undefined) return;
  try {
    if (process.platform === 'win32') {
      if (Number.isInteger(child.pid)) {
        defaultSpawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      }
      return;
    }
    if (Number.isInteger(child.pid)) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/** The tool result text: command, cwd, exit, duration, then the output tails. */
export function formatTestResult(result) {
  const command = [...result.command, ...(result.filter === '' ? [] : [result.filter])].join(' ');
  const exit = result.exitCode === null ? '无（未启动或被中止）' : String(result.exitCode);
  const signal = result.signal ? `（signal ${result.signal}）` : '';
  const flags = `${result.timedOut ? '（已超时）' : ''}${result.aborted ? '（已取消）' : ''}${result.truncated ? '（输出已截断）' : ''}`;
  return [
    `命令：${command}`,
    `目录：${result.cwd}`,
    `退出码：${exit}${signal}`,
    `耗时：${result.durationMs}ms${flags}`,
    '',
    '--- stdout 尾部 ---',
    result.stdout === '' ? '（空）' : result.stdout,
    '',
    '--- stderr 尾部 ---',
    result.stderr === '' ? '（空）' : result.stderr,
  ].join('\n');
}

/**
 * Run one test command without a shell. The result always resolves: a spawn failure, a timeout
 * and an abort are reported in the result, never thrown.
 */
export function runTestCommand({
  command,
  filter = '',
  cwd,
  env,
  timeoutMs = TEST_LIMITS.defaultTimeoutMs,
  outputChars = TEST_LIMITS.defaultOutputChars,
  signal = null,
  spawn = defaultSpawn,
}) {
  const args = [...command.slice(1), ...(filter === '' ? [] : [filter])];
  const startedAt = Date.now();
  const limit = Math.max(1000, Number(outputChars) || TEST_LIMITS.defaultOutputChars);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command[0], args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        command, filter, cwd, exitCode: null, signal: null, timedOut: false, aborted: false,
        durationMs: Date.now() - startedAt, stdout: '',
        stderr: error instanceof Error ? error.message : String(error), truncated: false,
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const append = (which, chunk) => {
      const text = chunk.toString();
      const next = (which === 'out' ? stdout : stderr) + text;
      if (next.length > limit) truncated = true;
      if (which === 'out') stdout = next.slice(-limit);
      else stderr = next.slice(-limit);
    };
    const finish = (exitCode, sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        command, filter, cwd, exitCode, signal: sig ?? null, timedOut, aborted,
        durationMs: Date.now() - startedAt, stdout, stderr, truncated,
      });
    };
    const onAbort = () => {
      aborted = true;
      killTestProcess(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTestProcess(child);
    }, Math.max(1, Number(timeoutMs) || TEST_LIMITS.defaultTimeoutMs));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) onAbort();
    child.stdout?.on('data', (chunk) => append('out', chunk));
    child.stderr?.on('data', (chunk) => append('err', chunk));
    child.on('error', (error) => {
      append('err', Buffer.from(`${error.message}\n`));
      finish(null, null);
    });
    child.on('close', (code, sig) => finish(code, sig));
  });
}
```

- [ ] **Step 4: 运行测试**

Run: `node --test tests/test-runner.test.js`
Expected: 11 pass / 0 fail。

- [ ] **Step 5: 提交**

```sh
git add test-runner.js tests/test-runner.test.js
git commit -m "feat(test): add the bounded test command runner" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 2: 配置与 `review_run_tests` 工具

**Files:**
- Modify: `index.js`（DEFAULTS、Config、工具定义、注册列表）
- Modify: `tests/index.test.js`（setup 透传、工具用例）

- [ ] **Step 1: 加配置字段**

`index.js` 的 `DEFAULTS` 在 `autoDiagram: true,` 后加：

```js
  runTests: true,
  testCommand: [],
  testTimeoutMs: 300000,
  testOutputChars: 20000,
```

`Config` 在 `autoDiagram` 后加：

```js
  runTests: Schema.boolean().default(DEFAULTS.runTests),
  testCommand: Schema.array(Schema.string()).default(DEFAULTS.testCommand),
  testTimeoutMs: Schema.number().min(TEST_LIMITS.minTimeoutMs).default(DEFAULTS.testTimeoutMs),
  testOutputChars: Schema.number().min(1000).default(DEFAULTS.testOutputChars),
```

并在 `index.js` 顶部导入：

```js
import {
  TEST_LIMITS,
  formatTestResult,
  resolveTestCommand,
  runTestCommand,
  sanitizeTestEnv,
  validateTestFilter,
} from './test-runner.js';
```

- [ ] **Step 2: 活动进程登记与审计不 bump**

在 `const agentReviewBinding = new Map();` 后加：

```js
  /** PR number → the test process currently running for it; one at a time per PR. */
  const activeTestRuns = new Map();

  /** Stop the PR's running test process and wait briefly for it to release the worktree. */
  async function stopTestRun(number) {
    const entry = activeTestRuns.get(number);
    if (entry === undefined) return;
    activeTestRuns.delete(number);
    try {
      entry.abort();
    } catch {
      // Already aborted.
    }
    await Promise.race([
      entry.done.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  }
```

把 `recordToolAudit` 改成可选拨 revision：

```js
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
```

在 `assertDiagramRunner` 后加：

```js
  /** Only the session running this record's review may execute tests for it. */
  function assertTestRunner(record, agent) {
    const sessionId = agentSessionId(agent);
    if (sessionId !== '' && record.run?.status === 'running' && record.run.agentSessionId === sessionId) return;
    if (sessionId !== '' && agentReviewBinding.has(sessionId)) {
      throw toolError(TOOL_ERROR.conflict, '该审查会话已被新一轮替换或已结束，不能再运行测试；请使用当前审查会话。');
    }
    throw toolError(TOOL_ERROR.conflict, '测试只能由审查 Agent 在本轮审查轮次内运行。');
  }
```

- [ ] **Step 3: 工具定义**

在 `writeToolDefinitions` 之前加：

```js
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
          if (settings.runTests === false) {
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
          const resolved = resolveTestCommand(settings, cwd);
          if (resolved === null) {
            throw toolError(TOOL_ERROR.invalidArgs, '未配置测试命令，且无法从仓库 manifest 探测；请在 cordis.patch.yml 配置 testCommand。');
          }
          if (activeTestRuns.has(record.number)) {
            throw toolError(TOOL_ERROR.conflict, '已有测试在运行，等它结束再试。');
          }
          const controller = new AbortController();
          const run = runTestCommand({
            command: resolved.command,
            filter,
            cwd,
            env: sanitizeTestEnv(),
            timeoutMs: settings.testTimeoutMs,
            outputChars: settings.testOutputChars,
            signal: controller.signal,
            spawn: typeof settings.testSpawn === 'function' ? settings.testSpawn : undefined,
          });
          activeTestRuns.set(record.number, { abort: () => controller.abort(), done: run });
          let result;
          try {
            result = await run;
          } finally {
            activeTestRuns.delete(record.number);
          }
          const label = `${resolved.source === 'config' ? '配置' : '探测'}：${resolved.command.join(' ')}${filter === '' ? '' : ` ${filter}`} → ${result.timedOut ? '超时' : `exit ${result.exitCode ?? result.signal ?? '?'}`}`;
          recordToolAudit(record, exec, 'review_run_tests', label, { bumpRevision: false });
          return toolText([formatTestResult(result)]);
        },
      },
    ];
  }
```

在 `registerReviewTools` 的 `definitions` 里加：

```js
      ...testToolDefinitions(numberProperty, textOutput),
```

放在 `...agentReviewToolDefinitions(...)` 之后、`...writeToolDefinitions(...)` 之前。

- [ ] **Step 4: 轮次结束先停测试**

`runAgentReview` 的 `finally` 现在：

```js
        } finally {
          if (runner !== undefined && agentRuns.get(record.number) === runner) agentRuns.delete(record.number);
          record.reviewCwd = null;
          await worktree.cleanup();
        }
```

改成：

```js
        } finally {
          if (runner !== undefined && agentRuns.get(record.number) === runner) agentRuns.delete(record.number);
          await stopTestRun(record.number);
          record.reviewCwd = null;
          await worktree.cleanup();
        }
```

- [ ] **Step 5: 测试夹具透传与 fake spawn**

`tests/index.test.js` 顶部导入：

```js
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
```

在 `setup` 的 `apply(ctx, {...})` 配置对象里，`...(options.autoDiagram === undefined ? {} : { autoDiagram: options.autoDiagram }),` 后加：

```js
    ...(options.runTests === undefined ? {} : { runTests: options.runTests }),
    ...(options.testCommand === undefined ? {} : { testCommand: options.testCommand }),
    ...(options.testTimeoutMs === undefined ? {} : { testTimeoutMs: options.testTimeoutMs }),
    ...(options.testOutputChars === undefined ? {} : { testOutputChars: options.testOutputChars }),
    ...(options.testSpawn === undefined ? {} : { testSpawn: options.testSpawn }),
```

在 `tests/index.test.js` 的 `runRound` 附近加：

```js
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
```

- [ ] **Step 6: 写失败测试**

在 `tests/index.test.js` 的 diagram 工具测试之后加：

```js
test('review_run_tests runs the configured command and audits without bumping revision', async () => {
  const workspace = await makeGitWorkspace();
  let spawned = null;
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testSpawn: fakeTestSpawn(({ child, command, args, options }) => {
      spawned = { command, args, options };
      child.stdout.write('1 passed\n');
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
      assert.match(text, /1 passed/);
      assert.equal(after, before, 'a test run must not bump the revision');
    },
  });
  try {
    const done = await runRound(plugin, workspace);
    assert.equal(done.status, 'done');
    assert.deepEqual(spawned.command, 'fake');
    assert.deepEqual(spawned.args, ['test', 'ime_']);
    assert.equal(spawned.options.cwd.includes('pr-review'), true);
    assert.ok(done.audit.some((entry) => entry.tool === 'review_run_tests'));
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
```

- [ ] **Step 7: 运行测试**

Run: `node --test tests/index.test.js`
Expected: 新增 3 个用例通过，其余不变。

- [ ] **Step 8: 提交**

```sh
git add index.js tests/index.test.js
git commit -m "feat(tools): run tests from the review agent" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 3: 并发、超时与取消

**Files:**
- Modify: `tests/index.test.js`

- [ ] **Step 1: 写并发测试**

```js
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
```

- [ ] **Step 2: 写超时测试**

```js
test('review_run_tests reports a timeout and keeps the round running', async () => {
  const workspace = await makeGitWorkspace();
  const plugin = await setup({
    reviewCoverageRetries: 0,
    testCommand: ['fake', 'test'],
    testTimeoutMs: 1000,
    testSpawn: fakeTestSpawn(() => {}),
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
  } finally {
    await plugin.dispose();
    await rm(workspace.dir, { recursive: true, force: true });
  }
});
```

`runRound` 的第四个参数不存在；把 `runRound` 改成接受 `timeout = 8000`：

```js
async function runRound(plugin, workspace, number = 1, timeout = 8000) {
  await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
  await plugin.call('/pr-review-api/review', 'POST', { number, force: true });
  return plugin.waitFor(number, (review) => review.status !== 'reviewing', timeout);
}
```

- [ ] **Step 3: 运行测试**

Run: `node --test tests/index.test.js`
Expected: 新增 2 个用例通过；超时用例约 1 秒完成。

- [ ] **Step 4: 提交**

```sh
git add tests/index.test.js
git commit -m "test(tools): cover test-run concurrency and timeout" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 4: 提示与只读 Agent 说明

**Files:**
- Modify: `review-runner.js`（逐文件规则、`READONLY_AGENT_PROMPT`）
- Modify: `prompts/fragments/review-framework.md`
- Modify: `tests/review-runner.test.js`、`tests/prompts.test.js`

- [ ] **Step 1: 改逐文件规则**

`review-runner.js` 里 `fileAnalysisRules` 的这一行：

```js
          '   - 报 block 前先复现：先读相关测试确认是否已覆盖这条路径；没有覆盖就沿真实调用链把触发条件走通（什么输入/状态、经过哪些变更行、得到什么错误结果），并把这条路径写进 problem。只凭代码形态推断、走不通触发路径的怀疑不写 block，最多写 suggest；没读测试前不要断言「测试覆盖不到」。',
```

改成：

```js
          '   - 报 block 前先复现：先调用 review_run_tests 跑相关测试（可带 filter），并读相关测试确认覆盖面；把触发路径（什么输入/状态、经过哪些变更行、得到什么错误结果）写进 problem。工具返回失败、超时、未配置或已关闭时，不要声称「测试覆盖不到」或「测试会红」；只凭代码形态推断、走不通触发路径的怀疑不写 block，最多写 suggest。',
```

- [ ] **Step 2: 只读 Agent 提示提及工具**

`READONLY_AGENT_PROMPT` 数组末尾加一行：

```js
  '可以用 review_run_tests 运行项目测试（只读执行，不改审查数据）；测试失败不等于 finding 成立，先看输出。',
```

- [ ] **Step 3: 更新框架片段**

`prompts/fragments/review-framework.md` 的「先复现再下结论」一节替换为：

```
## 先复现再下结论

报 block 前先复现：有测试执行能力时先跑相关测试，并读相关测试确认是否已经覆盖这条路径；没有覆盖就沿真实调用链把触发条件走通（什么输入/状态、经过哪些变更行、得到什么错误结果），并把这条路径写进 `problem`。只凭代码形态推断、走不通触发路径的怀疑不写 block，最多写 suggest；没读测试、也没跑测试前不要断言「测试覆盖不到」或「测试会红」。
```

- [ ] **Step 4: 更新测试断言**

`tests/review-runner.test.js` 的「the task prompt asks the reviewer to reproduce before reporting a block」改为：

```js
  assert.match(prompts[0], /报 block 前先复现/);
  assert.match(prompts[0], /review_run_tests/);
  assert.match(prompts[0], /不要声称「测试覆盖不到」/);
```

`tests/prompts.test.js` 的框架断言改为：

```js
  assert.match(framework, /先复现再下结论/);
  assert.match(framework, /有测试执行能力时先跑相关测试/);
  assert.match(framework, /没读测试、也没跑测试前不要断言/);
```

- [ ] **Step 5: 运行测试**

Run: `node --test tests/prompts.test.js tests/review-runner.test.js`
Expected: 42 pass / 0 fail。

- [ ] **Step 6: 提交**

```sh
git add review-runner.js prompts/fragments/review-framework.md tests/review-runner.test.js tests/prompts.test.js
git commit -m "fix(prompts): reproduce with review_run_tests before a block" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 5: 文档、配置与收尾

**Files:**
- Modify: `README.md`、`README.zh-CN.md`
- Modify: `cordis.patch.yml`
- Modify: `package.json`
- Modify: `docs/superpowers/specs/2026-12-06-review-run-tests-design.md`（状态行）

- [ ] **Step 1: 配置默认值**

`cordis.patch.yml` 在 `autoDiagram: true` 后加：

```yaml
    runTests: true
    testCommand: []
    testTimeoutMs: 300000
    testOutputChars: 20000
```

- [ ] **Step 2: README 双语**

在工具清单（`review_update_diagram` 之后）加：

中文：

```markdown
| `review_run_tests` | 审查 Agent | 在 PR head 的临时 worktree 里运行项目测试，返回退出码、耗时和输出尾部；用于报 block 前复现。 |
```

英文：

```markdown
| `review_run_tests` | review agent | Runs the project's tests in the PR head worktree and returns the exit code, duration and output tails; used to reproduce before a block. |
```

在配置表 `autoDiagram` 行后加四行：

中文：

```markdown
| `runTests` | `true` | 是否允许审查 Agent 跑测试；关闭后 `review_run_tests` 直接拒绝。 |
| `testCommand` | `[]` | 显式测试命令（argv 数组，不经 shell），如 `["cargo", "test"]`。为空时按仓库 manifest 探测。 |
| `testTimeoutMs` | `300000` | 单次测试超时毫秒数；超时杀整个进程组。 |
| `testOutputChars` | `20000` | stdout、stderr 各保留尾部这么多字符。 |
```

英文对应：

```markdown
| `runTests` | `true` | Whether the review agent may run tests. When off, `review_run_tests` refuses immediately. |
| `testCommand` | `[]` | Explicit test command as an argv array (no shell), e.g. `["cargo", "test"]`. Empty means detect from the repository manifest. |
| `testTimeoutMs` | `300000` | Timeout for one test run in milliseconds; the whole process group is killed. |
| `testOutputChars` | `20000` | Characters kept from the tail of stdout and stderr. |
```

在配置表后加安全说明：

中文：

```markdown
测试执行会以当前用户权限运行 PR 的测试代码。v1 的边界只有临时 worktree、无 shell、环境变量清洗、超时和单并发，没有网络/文件系统沙箱；不想跑测试的仓库设 `runTests: false`。Node/Python 仓库的临时 worktree 没有安装依赖，需要时把 `testCommand` 指向仓库内的 wrapper 脚本。
```

英文：

```markdown
Running tests executes the PR's test code with your user privileges. v1 isolates it only by the disposable worktree, no shell, sanitized environment variables, a timeout and one run per PR; there is no network or filesystem sandbox. Set `runTests: false` for repositories that must not run tests. Node and Python worktrees do not have dependencies installed; point `testCommand` at a wrapper script inside the repository when installation is needed.
```

- [ ] **Step 3: package.json**

`files` 数组加 `"test-runner.js"`（按字母序放在 `review-runner.js` 之后、`test-runner.js` 的位置以现有顺序为准）。

- [ ] **Step 4: 设计文档状态**

`docs/superpowers/specs/2026-12-06-review-run-tests-design.md` 的状态行改为：

```markdown
状态：阶段 1 已实现，待实机探针
```

并在 §15 模块边界后补一节「已知局限」：

```markdown
## 16. 已知局限

- 没有 OS 级沙箱：PR 测试代码可以访问当前用户可访问的文件和网络；`runTests: false` 是唯一的不执行保证。
- Node/Python 临时 worktree 不安装依赖，自动探测的 `npm test` / `pytest` 可能因缺依赖失败；工具原样返回失败，Agent 不得据此下结论。
- 测试结果不缓存，也不进入发布评论；同一轮重复调用会重新运行。
```

- [ ] **Step 5: 全量测试与提交**

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部通过（新增约 16 个用例）。

```sh
git add README.md README.zh-CN.md cordis.patch.yml package.json docs/superpowers/specs/2026-12-06-review-run-tests-design.md
git commit -m "docs: document the review test runner and its boundary" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## 实现记录（审查后）

- Task 1：补强制收尾（逃逸后代持管道也能 resolve）、UTF-8 分块解码、拒绝前导 `-`、真实 ENOENT/超时测试。
- Task 2：接入 `exec.signal`、`reviewCwd` 只清自己的 worktree、审计后 `scheduleSave`、`stopTestRun` 定时器清理、跨 PR 文案。
- Task 3：取消用例改用宿主 dispose 触发真实 `runner.cancel → finally → stopTestRun`；超时用例断言进程被杀；轮询上限放宽。
- Task 4：任务提示与只读 Agent 说明精确化（反引号、「走通」、「没跑成」、不写审查数据）；补系统段断言。
- Task 5：`package.json` 的 `files` 补上运行时必需的 `review-runner.js`（此前遗漏）与 `test-runner.js`；README 写明 `≥ 1000` 下限与单并发措辞。
- 最终审查后：补跨 PR / 陈旧会话两个权限测试；过滤串去掉反斜杠；bun 改 `bun run test`；显式全空命令不回退探测；审计标签标「超时/取消」；`runTests:false` 时任务提示不要求调用工具；设计文档 §6/§8/§12 措辞同步。

---

## 自检清单

- [ ] `testCommand` 配置优先，空时探测；探测不到明确拒绝。
- [ ] 非当前 runner 会话、`runTests: false`、非法 filter、轮次外都拒绝，记录不变。
- [ ] 超时杀进程组、输出截断、并发拒绝、轮次结束杀掉在跑的测试。
- [ ] 审计记录测试运行但 revision 不变。
- [ ] 提示要求先跑测试，且测试不可用时不断言测试结论。
- [ ] 全量测试通过；README、`cordis.patch.yml`、`package.json`、设计文档同步。
