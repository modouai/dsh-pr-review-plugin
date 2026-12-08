import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const TEST_LIMITS = Object.freeze({
  maxFilterChars: 120,
  minTimeoutMs: 1000,
  defaultTimeoutMs: 300000,
  defaultOutputChars: 20000,
  minOutputChars: 1000,
});

const FILTER_PATTERN = /^[A-Za-z0-9_./:-]+$/;
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH|SESSION|COOKIE)/i;
const SECRET_PREFIX = /^(AWS_|GITHUB_|GITLAB_|GH_)/i;

/** A test filter is one argv element: safe characters only, no shell, bounded length. */
export function validateTestFilter(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('filter 必须是字符串');
  const filter = value.trim();
  if (filter === '') return '';
  if (filter.startsWith('-')) {
    throw new Error(`filter 只允许字母、数字、_ . / : -，且不超过 ${TEST_LIMITS.maxFilterChars} 字符`);
  }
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
        if (existsSync(path.join(cwd, 'bun.lockb')) || existsSync(path.join(cwd, 'bun.lock'))) return ['bun', 'run', 'test'];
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
  const raw = Array.isArray(settings?.testCommand) ? settings.testCommand : [];
  const configured = raw.filter((part) => typeof part === 'string' && part.trim() !== '');
  if (configured.length > 0) return { command: configured, source: 'config' };
  // An explicitly configured but unusable command is a configuration error, not a reason to guess.
  if (raw.length > 0) return null;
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
  const exit = result.exitCode === null ? '无（未启动或被信号终止）' : String(result.exitCode);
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
  const limit = Math.max(TEST_LIMITS.minOutputChars, Number(outputChars) || TEST_LIMITS.defaultOutputChars);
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
    let timer = null;
    let forceTimer = null;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const appendText = (which, text) => {
      const next = (which === 'out' ? stdout : stderr) + text;
      if (next.length > limit) truncated = true;
      if (which === 'out') stdout = next.slice(-limit);
      else stderr = next.slice(-limit);
    };
    function finish(exitCode, sig) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      appendText('out', stdoutDecoder.end());
      appendText('err', stderrDecoder.end());
      signal?.removeEventListener('abort', onAbort);
      resolve({
        command, filter, cwd, exitCode, signal: sig ?? null, timedOut, aborted,
        durationMs: Date.now() - startedAt, stdout, stderr, truncated,
      });
    }
    // A descendant may keep the stdio pipes open long after the group is killed; force-settle.
    function forceClose() {
      if (settled) return;
      child.stdout?.destroy();
      child.stderr?.destroy();
      forceTimer = setTimeout(() => finish(null, 'SIGKILL'), 1000);
    }
    function onAbort() {
      aborted = true;
      killTestProcess(child);
      forceClose();
    }
    // 配置层（Task 2 的 schema）把 timeoutMs 限制到最小 minTimeoutMs；这里允许更小值仅供测试。
    timer = setTimeout(() => {
      timedOut = true;
      killTestProcess(child);
      forceClose();
    }, Math.max(1, Number(timeoutMs) || TEST_LIMITS.defaultTimeoutMs));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) onAbort();
    child.stdout?.on('data', (chunk) => appendText('out', stdoutDecoder.write(chunk)));
    child.stderr?.on('data', (chunk) => appendText('err', stderrDecoder.write(chunk)));
    child.on('error', (error) => {
      appendText('err', `${error.message}\n`);
      finish(null, null);
    });
    child.on('close', (code, sig) => finish(code, sig));
  });
}
