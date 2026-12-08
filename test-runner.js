import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, symlink } from 'node:fs/promises';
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

/** Upper bound for the dependency scan; a runaway tree is a bug, not a workspace. */
const DEPENDENCY_SCAN_LIMIT = 200;
const DEPENDENCY_SCAN_SKIP = new Set(['node_modules', 'dist', 'build', 'release', 'coverage']);

function pathExists(target) {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 主工作区里可以直接复用的依赖目录（相对路径）：根 `node_modules`，以及子包里的
 * `node_modules`（最多向下两层，覆盖 pnpm workspace 的 `packages/<name>` 布局）。
 * 只读目录树、不执行任何安装脚本。
 */
export function dependencyTreesOf(root) {
  if (typeof root !== 'string' || root === '') return [];
  const rels = [];
  if (existsSync(path.join(root, 'node_modules'))) rels.push('node_modules');
  const walk = (dir, depth) => {
    if (depth >= 2 || rels.length >= DEPENDENCY_SCAN_LIMIT) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (rels.length >= DEPENDENCY_SCAN_LIMIT) return;
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || DEPENDENCY_SCAN_SKIP.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      const isPackage = existsSync(path.join(child, 'package.json'));
      if (isPackage && existsSync(path.join(child, 'node_modules'))) {
        rels.push(path.relative(root, path.join(child, 'node_modules')));
      }
      // 只继续进入包目录或第一层容器目录（如 packages/、apps/），避免遍历整棵源码树。
      if (isPackage || depth === 0) walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return rels;
}

/** The lockfile that describes an installed dependency tree, when one exists. */
const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb', 'bun.lock'];

function lockfileOf(root) {
  for (const name of LOCKFILES) {
    const file = path.join(root, name);
    if (existsSync(file)) return { name, text: readFileSync(file, 'utf8') };
  }
  return null;
}

/** Only reuse dependencies when both trees describe the same dependency set. */
function lockfilesMatch(sourceRoot, targetRoot) {
  const source = lockfileOf(sourceRoot);
  const target = lockfileOf(targetRoot);
  if (source === null || target === null) return source === target;
  return source.name === target.name && source.text === target.text;
}

/**
 * 把主工作区的依赖目录软链进 PR head 的临时 worktree。
 *
 * `git worktree add` 只检出源码，不生成 node_modules；任何 `pnpm test` / `npm test`
 * 都会在启动阶段直接失败（Gwork 的 test-preflight 会报 better-sqlite3 缺失），审查
 * Agent 拿不到任何可用的复现手段，只能靠推演报 finding——这正是 #858 误报的起点。
 * 软链是 best-effort：失败只告警，测试工具会如实报告环境不可用。只有两边的
 * lockfile 一致时才复用，避免拿主工作区的旧依赖去跑改了依赖的 PR。
 */
export async function linkDependencyTrees(sourceRoot, targetRoot) {
  if (typeof sourceRoot !== 'string' || typeof targetRoot !== 'string') return [];
  if (sourceRoot === '' || targetRoot === '') return [];
  if (!existsSync(sourceRoot) || !existsSync(targetRoot)) return [];
  if (!lockfilesMatch(sourceRoot, targetRoot)) {
    console.warn('[pr-review] 主工作区与 PR head 的依赖清单不一致，跳过依赖软链；review_run_tests 会报环境不可用');
    return [];
  }
  const linked = [];
  for (const rel of dependencyTreesOf(sourceRoot)) {
    const linkPath = path.join(targetRoot, rel);
    if (pathExists(linkPath)) continue; // 同一 worktree 重试或仓库自带：不动已有目录
    try {
      await mkdir(path.dirname(linkPath), { recursive: true });
      await symlink(path.join(sourceRoot, rel), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      linked.push(rel);
    } catch (error) {
      console.warn(`[pr-review] 依赖目录软链失败：${rel}`, error);
    }
  }
  return linked;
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

/** 测试框架真正跑起来后才会打印的标记（vitest / jest / pytest / cargo / go / node --test）。 */
const TEST_FRAMEWORK_OUTPUT = /(\bRUN\s+v\d|^Test Files\s|^Tests\s+\d|test session starts|^running \d+ tests?$|^test result: |^ok\s+\S|^FAIL\s+\S|^PASS\s+\S|^\s*[✔✖]\s|^# (?:pass|fail) \d)/m;

/** 进程没真正起来的典型报错：缺依赖、缺命令、权限、包管理器失败。 */
const STARTUP_FAILURE = /(Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find package|ERR_DLOPEN_FAILED|ERR_PNPM_[A-Z_]+|command not found|is not recognized as an internal or external command|node_modules.{0,24}(missing|not found)|Local package\.json exists, but node_modules missing)/;

/**
 * 一次测试运行的判定。关键区别在 environment 与 unknown：
 * - environment：进程在启动阶段就失败（依赖或命令缺失），输出里没有任何测试框架标记。
 *   PR head worktree 没有 node_modules、或仓库测试脚本的前置检查（Gwork 的
 *   test-preflight）失败时都是这种。它不是测试结果，不能当「测试红」用。
 * - unknown：退出码非 0，但既没有测试框架输出，也没有已知启动错误（多为编译或脚本
 *   前置失败），同样不能当断言失败。
 */
export function classifyTestResult(result) {
  if (result?.aborted) return 'aborted';
  if (result?.timedOut) return 'timeout';
  const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  // Exit 0 alone is not proof a test ran: an empty or no-op test script also exits 0.
  if (result?.exitCode === 0) return TEST_FRAMEWORK_OUTPUT.test(output) ? 'passed' : 'unknown';
  if (TEST_FRAMEWORK_OUTPUT.test(output)) return 'failed';
  if (result?.exitCode === null || STARTUP_FAILURE.test(output)) return 'environment';
  return 'unknown';
}

/** 判定行给审查 Agent 看的结论：只有 passed / failed 才是真实测试结果。 */
const TEST_OUTCOME_NOTE = Object.freeze({
  passed: '已实际执行，测试通过',
  failed: '已实际执行，存在失败用例（这是真实测试结果）',
  timeout: '超时未跑完，不能据此判断通过或失败',
  aborted: '已取消、未跑完，不能据此判断通过或失败',
  environment: '测试没有真正执行（环境或依赖不可用）。不要据此推断测试通过或失败，也不要据此报 block；先解决环境再复现',
  unknown: '未看到测试框架输出，更可能是启动、编译或脚本前置失败；不能当成测试断言失败',
});

/** The tool result text: command, cwd, exit, duration, verdict, then the output tails. */
export function formatTestResult(result) {
  const command = [...result.command, ...(result.filter === '' ? [] : [result.filter])].join(' ');
  const exit = result.exitCode === null ? '无（未启动或被信号终止）' : String(result.exitCode);
  const signal = result.signal ? `（signal ${result.signal}）` : '';
  const flags = `${result.timedOut ? '（已超时）' : ''}${result.aborted ? '（已取消）' : ''}${result.truncated ? '（输出已截断）' : ''}`;
  const outcome = classifyTestResult(result);
  return [
    `命令：${command}`,
    `目录：${result.cwd}`,
    `退出码：${exit}${signal}`,
    `耗时：${result.durationMs}ms${flags}`,
    `判定：${TEST_OUTCOME_NOTE[outcome] ?? TEST_OUTCOME_NOTE.unknown}`,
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
