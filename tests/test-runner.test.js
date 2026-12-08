import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  TEST_LIMITS,
  classifyTestResult,
  dependencyTreesOf,
  detectTestCommand,
  formatTestResult,
  linkDependencyTrees,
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
  assert.throws(() => validateTestFilter('a\\b'), /filter 只允许/);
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

test('detectTestCommand runs the package script through bun when bun.lock exists', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'prr-test-detect-'));
  try {
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
    await writeFile(path.join(dir, 'bun.lock'), '');
    assert.deepEqual(detectTestCommand(dir), ['bun', 'run', 'test']);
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
    assert.equal(resolveTestCommand({ testCommand: ['', '  '] }, dir), null, 'an explicit but empty command is an error');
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

test('runTestCommand kills the fake child on timeout', async () => {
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

test('validateTestFilter rejects a leading dash', () => {
  assert.throws(() => validateTestFilter('--help'), /filter 只允许/);
  assert.throws(() => validateTestFilter('-v'), /filter 只允许/);
});

test('runTestCommand reports an async spawn error once', async () => {
  const child = fakeChild();
  const spawn = () => {
    queueMicrotask(() => {
      child.emit('error', new Error('spawn fake ENOENT'));
      child.emit('close', null, null);
    });
    return child;
  };
  const result = await runTestCommand({ command: ['fake', 'test'], cwd: '/repo', env: {}, spawn });
  assert.equal(result.exitCode, null);
  assert.match(result.stderr, /ENOENT/);
});

test('runTestCommand reports a real ENOENT without throwing', async () => {
  const result = await runTestCommand({
    command: ['definitely-not-a-real-binary-xyz'],
    cwd: process.cwd(),
    env: {},
  });
  assert.equal(result.exitCode, null);
  assert.match(result.stderr, /ENOENT/);
});

test('runTestCommand kills a real child on timeout', async () => {
  const result = await runTestCommand({
    command: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
    cwd: process.cwd(),
    env: {},
    timeoutMs: 100,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, null);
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
    stdout: 'ok  pkg  0.1s\n',
    stderr: '',
    truncated: false,
  });
  assert.match(text, /命令：cargo test ime_/);
  assert.match(text, /目录：\/repo/);
  assert.match(text, /退出码：0/);
  assert.match(text, /耗时：12ms/);
  assert.match(text, /判定：已实际执行，测试通过/);
  assert.match(text, /--- stdout 尾部 ---\nok/);
  assert.match(text, /--- stderr 尾部 ---\n（空）/);
});

test('classifyTestResult separates a real test run from a startup failure', () => {
  const base = {
    command: ['fake'],
    cwd: '/repo',
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 1,
    truncated: false,
  };
  assert.equal(classifyTestResult({ ...base, exitCode: 0, stdout: '', stderr: '' }), 'unknown', 'a no-op command did not run a test');
  assert.equal(classifyTestResult({ ...base, exitCode: 0, stdout: '# pass 1\n', stderr: '' }), 'passed');
  assert.equal(
    classifyTestResult({ ...base, exitCode: 1, stdout: 'RUN v3.2.7\nTest Files  1 failed (1)\n', stderr: '' }),
    'failed',
  );
  assert.equal(
    classifyTestResult({
      ...base,
      exitCode: 1,
      stdout: '[test-preflight] 重建 better-sqlite3 后仍无法加载\n',
      stderr: "Error: Cannot find module 'better-sqlite3'\n",
    }),
    'environment',
    'a missing dependency never ran a test',
  );
  assert.equal(classifyTestResult({ ...base, exitCode: null, stdout: '', stderr: 'spawn fake ENOENT' }), 'environment');
  assert.equal(
    classifyTestResult({ ...base, exitCode: 1, stdout: 'src/a.ts(1,1): error TS2322\n', stderr: '' }),
    'unknown',
    'a compile failure is not a red test',
  );
  assert.equal(classifyTestResult({ ...base, exitCode: null, timedOut: true, stdout: '', stderr: '' }), 'timeout');
  assert.equal(classifyTestResult({ ...base, exitCode: null, aborted: true, stdout: '', stderr: '' }), 'aborted');
});

test('formatTestResult spells out an environment failure instead of leaving a bare exit code', () => {
  const env = {
    command: ['pnpm', 'test'],
    filter: '',
    cwd: '/tmp/dsh-pr-review-head-x',
    exitCode: 1,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 8,
    stdout: '',
    stderr: "Error: Cannot find module 'better-sqlite3'",
    truncated: false,
  };
  assert.match(formatTestResult(env), /判定：测试没有真正执行/);
  assert.match(formatTestResult({ ...env, exitCode: 1, stdout: 'RUN v3.2.7\nTest Files  1 failed (1)\n' }), /判定：已实际执行，存在失败用例/);
});

test('linkDependencyTrees links the workspace dependency trees into the head worktree', async () => {
  const source = await mkdtemp(path.join(tmpdir(), 'prr-deps-src-'));
  const target = await mkdtemp(path.join(tmpdir(), 'prr-deps-head-'));
  try {
    await mkdir(path.join(source, 'node_modules', 'vitest'), { recursive: true });
    await writeFile(path.join(source, 'node_modules', 'vitest', 'index.js'), 'x');
    await mkdir(path.join(source, 'packages', 'app', 'node_modules'), { recursive: true });
    await writeFile(path.join(source, 'packages', 'app', 'package.json'), '{}');
    assert.deepEqual(dependencyTreesOf(source).sort(), ['node_modules', 'packages/app/node_modules'].sort());
    assert.deepEqual(dependencyTreesOf(path.join(source, 'missing')), []);

    const linked = await linkDependencyTrees(source, target);
    assert.deepEqual(linked.sort(), ['node_modules', 'packages/app/node_modules'].sort());
    const rootLink = path.join(target, 'node_modules');
    assert.equal(lstatSync(rootLink).isSymbolicLink(), true, 'the head worktree gets a link, not a copy');
    assert.equal(realpathSync(rootLink), realpathSync(path.join(source, 'node_modules')));
    assert.equal(lstatSync(path.join(target, 'packages', 'app', 'node_modules')).isSymbolicLink(), true);

    // A retry over the same worktree keeps the existing links instead of failing.
    assert.deepEqual(await linkDependencyTrees(source, target), []);

    // Removing the worktree must not delete the workspace dependencies behind the links.
    await rm(target, { recursive: true, force: true });
    assert.equal(existsSync(path.join(source, 'node_modules', 'vitest', 'index.js')), true);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});

test('linkDependencyTrees refuses a mismatched lockfile', async () => {
  const source = await mkdtemp(path.join(tmpdir(), 'prr-deps-src-'));
  const target = await mkdtemp(path.join(tmpdir(), 'prr-deps-head-'));
  try {
    await mkdir(path.join(source, 'node_modules'), { recursive: true });
    await writeFile(path.join(source, 'pnpm-lock.yaml'), 'source');
    await writeFile(path.join(target, 'pnpm-lock.yaml'), 'target');
    assert.deepEqual(await linkDependencyTrees(source, target), []);
    assert.equal(existsSync(path.join(target, 'node_modules')), false);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});
