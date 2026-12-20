# 可视化设置弹窗（全局 + 项目级）与自动发布实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在面板里增加设置弹窗（全局 + 当前项目两层）覆盖除 token 外的全部配置，并新增 `autoPublish` 开关在审查完成且写回结论后自动发布 PR 评论。

**Architecture:** 插件配置分层为 `DEFAULTS < cordis config < settings.json global < settings.json projects[repoKey]`。每个仓库 bucket 持有自己的有效设置 `bucket.settings` 与独立轮询定时器；新增 `GET/POST /pr-review-api/settings` 路由用 `Config` schema 校验并原子落盘。`autoPublish` 在 `runAgentReview` 写完 `done` 状态后调用 `maybeAutoPublish(record)`，复用 `publishReviewComment`，失败只记 `record.autoPublishError`。前端在 TopBar 加齿轮按钮打开 `SettingsModal`（作用域页签 + 表单）。

**Tech Stack:** Node.js ESM、`node:test`、Schemastery、现有 DSH 插件路由与浏览器 chunk（React via `window.__ModuleLoader__`）。

**Spec:** `docs/superpowers/specs/2026-12-20-visual-settings-and-auto-publish-design.md`

---

## 文件结构

| 文件 | 职责 |
|---|---|
| `index.js` | `autoPublish` 配置；设置覆盖文件读写；`baseSettings`/`projectOverrides`/`bucket.settings`；设置路由与校验；按 bucket 轮询定时器；`maybeAutoPublish` 与 `autoPublishError`；`serializeReview` 字段 |
| `client.components.js` | TopBar 齿轮按钮、`SettingsModal`、设置表单元数据与 `settingsDraftFromValues` / `buildSettingsPatch` 纯函数 |
| `client.workspace.js` | 设置弹窗状态、GET/POST 请求、保存后刷新列表、接线 |
| `client.views.js` | `ConclusionPage` 显示 `autoPublishError` |
| `client.core.js` | 设置弹窗 CSS |
| `client.i18n.js` | 中英文设置/自动发布文案 |
| `client.js` | `node scripts/stamp.js` 重写 chunk stamp |
| `cordis.patch.yml`、`README.md`、`README.zh-CN.md` | `autoPublish` 配置与可视化设置说明 |
| `tests/index.test.js` | 配置、设置覆盖/路由/校验/项目隔离、自动发布、轮询 |
| `tests/client.test.js` | 齿轮、设置弹窗、helper、结论页错误提示 |

测试命令：`node --test tests/index.test.js`、`node --test tests/client.test.js`；全部测试：`node scripts/stamp.js --check && node --test tests/*.test.js`。

---

## Task 1: `autoPublish` 配置项与设置文件基础

**Files:**
- Modify: `index.js:15`（`node:fs` import）、`index.js:100-165`（`DEFAULTS` / `Config`）、`index.js:500-510`（cacheDir 之后）、`index.js:589-645`（`apply` 顶层）
- Test: `tests/index.test.js:1995-2016`（Config 测试）、`tests/index.test.js:248-340`（setup harness）

- [ ] **Step 1: 写失败测试**

在 `tests/index.test.js` 的 `Config schema fills defaults and rejects invalid values` 测试里追加：

```js
  assert.equal(Config({}).autoPublish, false);
  assert.throws(() => Config({ autoPublish: 'yes' }), /autoPublish/);
```

在 `setup()` 的缓存文件写入之后、`apply` 之前增加设置文件注入与配置透传：

```js
  if (options.settings !== undefined) {
    await writeFile(
      path.join(home, '.dsh', 'pr-review', 'settings.json'),
      typeof options.settings === 'string' ? options.settings : JSON.stringify(options.settings),
      'utf8',
    );
  }
```

并在 `apply(ctx, { ... })` 的配置对象末尾加：

```js
    ...(options.config ?? {}),
```

在文件末尾（`test('Config schema ...')` 附近）加一个基础测试：

```js
test('settings overrides file is read at startup and layered over config', async () => {
  const plugin = await setup({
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
```

- [ ] **Step 2: 运行测试确认失败**

运行：`node --test tests/index.test.js --test-name-pattern "Config schema|settings overrides file"`
预期：Config 断言失败（`autoPublish` undefined），`/prs` 返回 `autoReview: true`、`commentLanguage: 'zh'`（未读覆盖文件）。

- [ ] **Step 3: 实现**

`index.js` import 改为：

```js
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
```

`DEFAULTS` 增加（放在 `autoDiagram: true,` 后）：

```js
  autoPublish: false,
```

`Config` 增加（放在 `autoDiagram` 字段后）：

```js
  autoPublish: Schema.boolean().default(DEFAULTS.autoPublish),
```

`Config` 定义之后增加白名单常量：

```js
/** Fields the settings UI may edit: every config key except token. */
const EDITABLE_GLOBAL_FIELDS = Object.keys(DEFAULTS).filter((key) => key !== 'token');
/** Platform and repository come from the workspace origin; project overrides may not rewrite them. */
const PROJECT_READONLY_FIELDS = new Set(['platform', 'repo']);
const EDITABLE_PROJECT_FIELDS = EDITABLE_GLOBAL_FIELDS.filter((key) => !PROJECT_READONLY_FIELDS.has(key));
```

`cacheFile` 之后增加模块级 helper：

```js
/** Per-install saved overrides: global defaults and per-repository ("platform:repo") overrides. */
function settingsFilePath() {
  return path.join(cacheDir(), 'settings.json');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptySettingsFile() {
  return { global: {}, projects: {} };
}

/** Read saved overrides; a missing or unreadable file degrades to no overrides. */
function readSettingsFile() {
  let text;
  try {
    text = readFileSync(settingsFilePath(), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('[pr-review] 读取设置覆盖文件失败，已忽略', error);
    return emptySettingsFile();
  }
  try {
    const parsed = JSON.parse(text);
    const global = isPlainObject(parsed?.global) ? parsed.global : {};
    const projects = {};
    if (isPlainObject(parsed?.projects)) {
      for (const [key, value] of Object.entries(parsed.projects)) {
        if (isPlainObject(value)) projects[key] = value;
      }
    }
    return { global, projects };
  } catch (error) {
    console.warn('[pr-review] 设置覆盖文件解析失败，已忽略', error);
    return emptySettingsFile();
  }
}

/** Atomic write of the overrides file (temp file + rename in the same directory). */
async function writeSettingsFile(data) {
  const target = settingsFilePath();
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await mkdir(cacheDir(), { recursive: true });
  try {
    await writeFile(temp, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      global: data.global,
      projects: data.projects,
    }), 'utf8');
    await rename(temp, target);
  } catch (error) {
    try {
      await unlink(temp);
    } catch {
      // Temp file already gone.
    }
    throw error;
  }
}
```

`apply()` 开头把：

```js
  const settings = { ...DEFAULTS, ...(typeof config === 'object' && config !== null ? config : {}) };
  const initialProvider = resolveProviderConfig(settings);
```

替换为：

```js
  const configObject = typeof config === 'object' && config !== null ? config : {};

  /** Keep only allowed keys and validate them against the Config schema; bad values are dropped. */
  function sanitizedOverrides(source, allowed) {
    const candidate = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(source, key)) candidate[key] = source[key];
    }
    if (Object.keys(candidate).length === 0) return {};
    try {
      const validated = Config(candidate);
      const clean = {};
      for (const key of Object.keys(candidate)) clean[key] = validated[key];
      return clean;
    } catch (error) {
      console.warn('[pr-review] 设置覆盖含非法值，已忽略', error);
      return {};
    }
  }

  const savedOverrides = readSettingsFile();
  const globalOverrides = sanitizedOverrides(savedOverrides.global, EDITABLE_GLOBAL_FIELDS);
  const projectOverrides = new Map();
  for (const [key, value] of Object.entries(savedOverrides.projects)) {
    const clean = sanitizedOverrides(value, EDITABLE_PROJECT_FIELDS);
    if (Object.keys(clean).length > 0) projectOverrides.set(key, clean);
  }
  const baseSettings = { ...DEFAULTS, ...configObject, ...globalOverrides };
  const initialProvider = resolveProviderConfig(baseSettings);
```

注意：本任务先让 `baseSettings` 顶替原 `settings` 的启动用途（`initialProvider`），后续 Task 2 再把所有 bucket 内读取切到 `bucket.settings`，本步骤先把文件里剩余的 `settings` 引用临时改为 `baseSettings`，保证测试通过：

- `commentLanguage()`：`return baseSettings.commentLanguage === 'en' ? 'en' : 'zh';`
- `requestRepoConfig`：`...baseSettings`、`settings.baseUrl` → `baseSettings.baseUrl`
- `ensureClient`：`resolveToken(baseSettings, ...)`、`createClient(baseSettings, ...)`
- 其余 `settings.*`（`autoReview` / `autoDiagram` / `resolveSelection` / `createReviewRunner` / `callModel` / `/context` / `/prs` / `maxDiffCharsPerFile` / test tool / pollSeconds）全部替换为 `baseSettings`（Task 2 会再改为按 bucket 的有效设置）。

在 `apply()` 里增加临时读取 helper（Task 2 扩展）：

```js
  function ensureBucketSettings(bucket) {
    const project = projectOverrides.get(bucket.repoKey) ?? {};
    bucket.settings = {
      ...baseSettings,
      ...project,
      platform: bucket.provider.platform,
      repo: bucket.provider.repo,
      baseUrl: bucket.provider.baseUrl,
    };
    return bucket.settings;
  }

  function currentSettings() {
    return currentBucket().settings ?? baseSettings;
  }
```

`newBucket(p)` 返回对象加 `origin: null, settings: null,`。在 `repoBuckets.set(initialBucket.repoKey, initialBucket);` 后加：

```js
  ensureBucketSettings(initialBucket);
```

`ensureBucket` 在每次返回前调用 `ensureBucketSettings(bucket)`；`/context` 在 `ensureBucket` 后对 `bucket.provider` 取自 origin 时也调用 `ensureBucketSettings(bucket)`：

```js
  async function ensureBucket(nextProvider, origin = null) {
    const key = bucketKeyOf(nextProvider);
    let bucket = repoBuckets.get(key);
    if (bucket === undefined) {
      bucket = newBucket(nextProvider);
      bucket.origin = origin;
      repoBuckets.set(key, bucket);
      bucket.loaded = loadCache(bucket);
    } else {
      if (origin !== null) bucket.origin = origin;
      const baseUrlChanged = bucket.provider.baseUrl !== nextProvider.baseUrl;
      bucket.provider = { ...nextProvider };
      if (baseUrlChanged) {
        bucket.cachePath = cacheFile(nextProvider);
        bucket.client = null;
      }
    }
    ensureBucketSettings(bucket);
    await bucket.loaded;
    return bucket;
  }
```

`/context` 路由的 provider 解析改为应用项目覆盖：

```js
      const originProvider = resolveProviderConfig({
        ...baseSettings,
        platform: info.platform,
        repo: info.repo,
        baseUrl: info.baseUrl,
      });
      const project = projectOverrides.get(bucketKeyOf(originProvider)) ?? {};
      const overrideBase = typeof project.baseUrl === 'string' ? project.baseUrl.trim() : '';
      const nextProvider = resolveProviderConfig({
        ...baseSettings,
        ...project,
        platform: originProvider.platform,
        repo: originProvider.repo,
        baseUrl: overrideBase !== '' ? overrideBase : originProvider.baseUrl,
      });
      const known = repoBuckets.has(bucketKeyOf(nextProvider));
      const bucket = await ensureBucket(nextProvider, {
        platform: originProvider.platform,
        repo: originProvider.repo,
        baseUrl: originProvider.baseUrl,
      });
```

`requestRepoConfig` 改为应用当前请求仓库的项目覆盖：

```js
  function requestRepoConfig(req) {
    const url = pathOf(req);
    const repo = url.searchParams.get('repo') ?? '';
    const platform = url.searchParams.get('platform') ?? '';
    if (repo === '' || platform === '') return null;
    const queryBase = platform === 'github'
      ? 'https://api.github.com'
      : (url.searchParams.get('baseUrl') ?? baseSettings.baseUrl);
    const originProvider = resolveProviderConfig({ ...baseSettings, platform, repo, baseUrl: queryBase });
    const project = projectOverrides.get(bucketKeyOf(originProvider)) ?? {};
    const overrideBase = typeof project.baseUrl === 'string' ? project.baseUrl.trim() : '';
    return resolveProviderConfig({
      ...baseSettings,
      ...project,
      platform: originProvider.platform,
      repo: originProvider.repo,
      baseUrl: overrideBase !== '' ? overrideBase : queryBase,
    });
  }
```

- [ ] **Step 4: 运行测试确认通过**

运行：`node --test tests/index.test.js --test-name-pattern "Config schema|settings overrides file"`
预期：PASS。

- [ ] **Step 5: 运行全套 host 测试确认无回归**

运行：`node --test tests/index.test.js`
预期：全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add index.js tests/index.test.js
git -c user.name=modouai -c user.email=modou@modouai.dev commit -m "feat(settings): add autoPublish config and layered settings overrides"
```

---

## Task 1 审查修正（Task 1 代码质量审查带出，在 Task 2 / Task 3 中一并完成）

1. **Query 创建的 bucket 也要记录 origin**：新增 `requestRepoInfo(req)` 返回 `{ origin, provider }`（`origin` 是不含项目覆盖的 origin 推导三元组 `{ platform, repo, baseUrl }`，`provider` 是应用项目覆盖后的结果）；`requestRepoConfig(req)` 返回 `requestRepoInfo(req)?.provider ?? null`。`ensureRepoFor` 与 `withRequestBucket` 改用 `ensureBucket(info.provider, info.origin)`。`/context` 使用同一个 `providerWithProjectOverrides(originProvider)` helper。代码：

```js
  /** Apply the repository's project overrides (including a non-empty baseUrl override) to an origin provider. */
  function providerWithProjectOverrides(originProvider) {
    const project = projectOverrides.get(bucketKeyOf(originProvider)) ?? {};
    const overrideBase = typeof project.baseUrl === 'string' ? project.baseUrl.trim() : '';
    return resolveProviderConfig({
      ...baseSettings,
      ...project,
      platform: originProvider.platform,
      repo: originProvider.repo,
      baseUrl: overrideBase !== '' ? overrideBase : originProvider.baseUrl,
    });
  }

  /** Origin-derived provider and identity for a request's ?repo=&platform=&baseUrl=, or null. */
  function requestRepoInfo(req) {
    const url = pathOf(req);
    const repo = url.searchParams.get('repo') ?? '';
    const platform = url.searchParams.get('platform') ?? '';
    if (repo === '' || platform === '') return null;
    const queryBase = platform === 'github'
      ? 'https://api.github.com'
      : (url.searchParams.get('baseUrl') ?? baseSettings.baseUrl);
    const originProvider = resolveProviderConfig({ ...baseSettings, platform, repo, baseUrl: queryBase });
    return {
      origin: { platform: originProvider.platform, repo: originProvider.repo, baseUrl: originProvider.baseUrl },
      provider: providerWithProjectOverrides(originProvider),
    };
  }

  function requestRepoConfig(req) {
    return requestRepoInfo(req)?.provider ?? null;
  }
```

```js
  async function ensureRepoFor(req) {
    const info = requestRepoInfo(req);
    return info === null ? currentBucket() : ensureBucket(info.provider, info.origin);
  }

  async function withRequestBucket(req, task) {
    const info = requestRepoInfo(req);
    if (info === null) return bucketScope.run(currentBucket(), task);
    const known = repoBuckets.has(bucketKeyOf(info.provider));
    const bucket = await ensureBucket(info.provider, info.origin);
    if (!known) void refreshPullsIn(bucket);
    return bucketScope.run(bucket, task);
  }
```

2. **`ensureBucketSettings` 不把项目覆盖套到无 origin 的 initialBucket 上**（spec §5.1：无工作区时用 baseSettings）：`const project = bucket.origin === null && bucket === initialBucket ? {} : (projectOverrides.get(bucket.repoKey) ?? {});`。

3. **provider 身份变化时重建 client**：新增 `providerIdentity(provider)` 返回 `[platform, baseUrl, organizationId ?? '', projectId ?? ''].join('|')`；`ensureBucket` 在 `providerIdentity(bucket.provider) !== providerIdentity(nextProvider)` 时 `bucket.client = null`（`cachePath` 仅在 baseUrl 变化时重算，保持现状）。`applySettingsChange` 同样按 identity 比较重置 client，且 origin 为 null 的 `initialBucket` 用 `resolveProviderConfig(baseSettings)` 重算 provider。

4. **`writeSettingsFile` 复用 `renameWithRetry`**：把 `renameWithRetry` 从 `apply()` 内移到模块级（`writeSettingsFile` 附近），`writeSettingsFile` 与 `saveNow` 共用它（Windows 锁重试）。

5. **修正 Task 1 启动测试的优先级断言**：在 `settings overrides file is read at startup and layered over config` 的 `setup()` 里加 `config: { autoReview: true }`，确认覆盖值 `false` 优先于 cordis config。

---

## Task 2: 每个 bucket 的有效设置与独立轮询定时器

**Files:**
- Modify: `index.js`（`commentLanguage`、`refreshPulls`、`evaluateDiagramGate`、`runAgentReview`、`/chat`、`/prs`、`diffText`、test tool、poll 生命周期）
- Test: `tests/index.test.js`（新增项目隔离测试）

- [ ] **Step 1: 写失败测试**

在 `tests/index.test.js` 增加：

```js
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
```

- [ ] **Step 2: 运行测试确认失败**

运行：`node --test tests/index.test.js --test-name-pattern "project settings are isolated"`
预期：失败（`/prs` 仍返回全局值，`own.json.autoDiagram` 为 false、`baseUrl` 不是覆盖值）。

- [ ] **Step 3: 实现**

把 `index.js` 里剩余的 `baseSettings` 读取（Task 1 临时替换的那些）按以下规则改为 `currentSettings()` / 运行开始时的快照：

1. `commentLanguage()`：
```js
  function commentLanguage() {
    return currentSettings().commentLanguage === 'en' ? 'en' : 'zh';
  }
```

2. `refreshPulls()`：
```js
      if (currentSettings().autoReview !== false) {
```

3. `evaluateDiagramGate(record)`：
```js
    if (currentSettings().autoDiagram === false) return null;
```

4. `runAgentReview(record, generation)` 开头（`const priorRun = record.run;` 之前）捕获一次本轮的设置快照：
```js
    const runSettings = currentSettings();
```
后续该函数内使用 `runSettings`：

```js
    evaluateDiagramGate(record);
    const selection = resolveSelection(ctx, runSettings);
```
```js
            settings: runSettings,
```
```js
            analyze: runSettings.autoAnalyze !== false,
```

5. `/chat` 路由（原 1722 行附近）：`callModel(ctx, currentSettings(), prompt)`。

6. `/prs` 路由：
```js
      const effective = currentSettings();
      let modelLabel = '';
      try {
        const { resolveSelection } = await import('./llm.js');
        const selection = resolveSelection(ctx, effective);
        modelLabel = `${selection.provider}/${selection.model}`;
      } catch {
        modelLabel = '';
      }
      sendJson(res, 200, {
        ok: true,
        platform: current.platform,
        repo: current.repo,
        baseUrl: current.baseUrl,
        autoReview: effective.autoReview !== false,
        autoAnalyze: effective.autoAnalyze === true,
        autoDiagram: effective.autoDiagram !== false,
        autoPublish: effective.autoPublish === true,
        runTests: effective.runTests !== false,
        pollSeconds: effective.pollSeconds,
        commentLanguage: commentLanguage(),
        lastPollAt: state.lastPollAt,
        lastPollError: state.lastPollError,
        tokenMissing: state.tokenMissing,
        model: modelLabel,
        prs: state.prs,
        truncatedList: state.prsTruncated,
        cacheError: state.cacheError,
        saveError: state.saveError,
        reviews,
      });
```

7. `diffText`（原 2354 行附近）：`const limit = Math.max(4000, Number(currentSettings().maxDiffCharsPerFile) || 14000);`

8. `testToolDefinitions` 的 `review_run_tests` execute 内：
```js
          const testSettings = currentSettings();
          if (testSettings.runTests === false) {
```
```js
          const resolved = resolveTestCommand(testSettings, cwd);
```
```js
            timeoutMs: testSettings.testTimeoutMs,
            outputChars: testSettings.testOutputChars,
            signal: controller.signal,
            spawn: typeof testSettings.testSpawn === 'function' ? testSettings.testSpawn : undefined,
```

9. 轮询定时器：把文件末尾的
```js
  const pollSeconds = Math.max(15, Number(settings.pollSeconds) || DEFAULTS.pollSeconds);
  ctx.effect(() => {
    const timer = setInterval(() => {
      for (const bucket of repoBuckets.values()) void refreshPullsIn(bucket);
    }, pollSeconds * 1000);
    return () => clearInterval(timer);
  }, `pr-review: poll every ${pollSeconds}s`);
```
替换为两段。第一段（`pollTimers` / `pollActive` / `clearPollTimer` / `scheduleBucketPoll`）放在 `apply()` 内 `// ---------- provider client ----------` 注释上方，使路由处理函数运行时已初始化：

```js
  /** Per-bucket poll timers: each project polls at its own effective pollSeconds. */
  const pollTimers = new Map();
  let pollActive = false;

  function clearPollTimer(bucket) {
    const timer = pollTimers.get(bucket);
    if (timer !== undefined) {
      clearTimeout(timer);
      pollTimers.delete(bucket);
    }
  }

  function scheduleBucketPoll(bucket) {
    clearPollTimer(bucket);
    const seconds = Math.max(15, Number(bucket.settings?.pollSeconds) || DEFAULTS.pollSeconds);
    const timer = setTimeout(() => {
      if (pollTimers.get(bucket) !== timer) return;
      pollTimers.delete(bucket);
      void refreshPullsIn(bucket);
      if (pollActive) scheduleBucketPoll(bucket);
    }, seconds * 1000);
    pollTimers.set(bucket, timer);
  }
```

第二段留在文件末尾原 `pollSeconds` 位置：

```js
  ctx.effect(() => {
    pollActive = true;
    for (const bucket of repoBuckets.values()) scheduleBucketPoll(bucket);
    return () => {
      pollActive = false;
      for (const bucket of [...pollTimers.keys()]) clearPollTimer(bucket);
    };
  }, 'pr-review: poll open pull requests');
```

`ensureBucket` 在新建 bucket 后若 `pollActive` 为真则启动排期（在函数末尾 `return bucket;` 前）：

```js
    if (bucket.created === true) {
      bucket.created = false;
      if (pollActive) scheduleBucketPoll(bucket);
    }
```
实现上在 `newBucket(p)` 里加 `created: true,`；`ensureBucket` 新建分支或已有分支统一在末尾处理。

- [ ] **Step 4: 运行测试**

运行：`node --test tests/index.test.js`
预期：全部 PASS，包括新加的隔离测试。

- [ ] **Step 5: 提交**

```bash
git add index.js tests/index.test.js
git -c user.name=modouai -c user.email=modou@modouai.dev commit -m "feat(settings): scope effective settings and polling per repository bucket"
```

---

## Task 3: 设置路由 `GET/POST /pr-review-api/settings`

**Files:**
- Modify: `index.js`（校验 helper、`settingsResponseFor`、`applySettingsChange`、路由）
- Test: `tests/index.test.js`

- [ ] **Step 1: 写失败测试**

在 `tests/index.test.js` 增加：

```js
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
```

- [ ] **Step 2: 运行测试确认失败**

运行：`node --test tests/index.test.js --test-name-pattern "settings route|project baseUrl override"`
预期：失败（`/pr-review-api/settings` 路由不存在，返回 500 或断言失败）。

- [ ] **Step 3: 实现**

在 `apply()` 内 `route(`${PREFIX}/prs`, ...)` 附近加入 helper 和路由：

```js
  /** Validate one settings patch against the Config schema; returns normalized values for patched keys. */
  function validateSettingsPatch(scope, overrides) {
    const allowed = scope === 'global' ? EDITABLE_GLOBAL_FIELDS : EDITABLE_PROJECT_FIELDS;
    if (!isPlainObject(overrides)) throw new Error('overrides 必须是对象');
    for (const key of Object.keys(overrides)) {
      if (!allowed.includes(key)) throw new Error(`不支持的设置字段：${key}`);
    }
    const validated = Config(overrides);
    const normalized = {};
    for (const key of Object.keys(overrides)) normalized[key] = validated[key];
    return normalized;
  }

  function editableView(values, fields) {
    const out = {};
    for (const key of fields) out[key] = values[key];
    return out;
  }

  function settingsResponseFor(req) {
    const bucket = currentBucket();
    const hasProject = requestRepoConfig(req) !== null;
    const effective = bucket.settings ?? baseSettings;
    return {
      ok: true,
      project: hasProject
        ? {
            key: bucket.repoKey,
            platform: bucket.provider.platform,
            repo: bucket.provider.repo,
            originBaseUrl: bucket.origin?.baseUrl ?? '',
            overrides: { ...(projectOverrides.get(bucket.repoKey) ?? {}) },
            effective: {
              platform: bucket.provider.platform,
              repo: bucket.provider.repo,
              ...editableView(effective, EDITABLE_PROJECT_FIELDS),
            },
          }
        : null,
      global: {
        overrides: { ...globalOverrides },
        effective: editableView(baseSettings, EDITABLE_GLOBAL_FIELDS),
      },
    };
  }

  /** Recompute providers, effective settings and timers after saved overrides change. */
  function applySettingsChange(scope, changedBucket) {
    if (scope === 'global') Object.assign(baseSettings, DEFAULTS, configObject, globalOverrides);
    const affected = scope === 'global' ? [...repoBuckets.values()] : [changedBucket];
    for (const bucket of affected) {
      const origin = bucket.origin;
      const project = projectOverrides.get(bucket.repoKey) ?? {};
      const overrideBase = typeof project.baseUrl === 'string' ? project.baseUrl.trim() : '';
      const nextProvider = resolveProviderConfig({
        ...baseSettings,
        ...project,
        platform: origin?.platform ?? bucket.provider.platform,
        repo: origin?.repo ?? bucket.provider.repo,
        baseUrl: overrideBase !== '' ? overrideBase : (origin?.baseUrl ?? baseSettings.baseUrl),
      });
      if (bucket.provider.baseUrl !== nextProvider.baseUrl) bucket.client = null;
      bucket.provider = nextProvider;
      ensureBucketSettings(bucket);
      if (typeof scheduleBucketPoll === 'function' && pollActive) scheduleBucketPoll(bucket);
    }
  }

  route(`${PREFIX}/settings`, {
    GET: async (req, res) => {
      sendJson(res, 200, settingsResponseFor(req));
    },
    POST: async (req, res) => {
      const text = await readBoundedBody(req);
      const body = text === null ? null : parseBody(text);
      if (!isPlainObject(body)) {
        sendError(res, 400, 'bad-request', '请求体必须是 JSON 对象');
        return;
      }
      const scope = body.scope === undefined ? 'project' : body.scope;
      if (scope !== 'project' && scope !== 'global') {
        sendError(res, 400, 'bad-request', 'scope 必须是 project 或 global');
        return;
      }
      if (scope === 'project' && requestRepoConfig(req) === null) {
        sendError(res, 400, 'bad-request', '没有当前项目，请先打开一个 git 工作区');
        return;
      }
      let normalized;
      try {
        normalized = validateSettingsPatch(scope, body.overrides);
      } catch (error) {
        sendError(res, 400, 'bad-request', error instanceof Error ? error.message : String(error));
        return;
      }
      const bucket = currentBucket();
      const previousGlobal = { ...globalOverrides };
      const previousProject = scope === 'project'
        ? { ...(projectOverrides.get(bucket.repoKey) ?? {}) }
        : null;
      if (scope === 'global') Object.assign(globalOverrides, normalized);
      else projectOverrides.set(bucket.repoKey, { ...previousProject, ...normalized });
      try {
        await writeSettingsFile({
          global: globalOverrides,
          projects: Object.fromEntries(projectOverrides),
        });
      } catch (error) {
        for (const key of Object.keys(globalOverrides)) delete globalOverrides[key];
        Object.assign(globalOverrides, previousGlobal);
        if (scope === 'project' && previousProject !== null) {
          projectOverrides.set(bucket.repoKey, previousProject);
        }
        sendError(res, 500, 'save-failed', `保存设置失败：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      applySettingsChange(scope, bucket);
      sendJson(res, 200, settingsResponseFor(req));
    },
  });
```

（`scheduleBucketPoll` / `pollActive` 已在 Task 2 移到路由之前声明，这里可直接使用。）

- [ ] **Step 4: 运行测试**

运行：`node --test tests/index.test.js --test-name-pattern "settings route|project baseUrl override|project settings are isolated|settings overrides"`
预期：全部 PASS。

- [ ] **Step 5: 全量 host 测试**

运行：`node --test tests/index.test.js`
预期：全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add index.js tests/index.test.js
git -c user.name=modouai -c user.email=modou@modouai.dev commit -m "feat(settings): add settings API with validation and persistence"
```

---

## Task 4: 自动发布与 `autoPublishError`

**Files:**
- Modify: `index.js`（`newReviewRecord`、`restoreReviewRecord`、`rollNewRound`、`publishReviewComment`、`maybeAutoPublish`、`runAgentReview`、`serializeReview`）
- Test: `tests/index.test.js`

- [ ] **Step 1: 写失败测试**

在 `tests/index.test.js` 增加：

```js
test('autoPublish publishes the conclusion once a round finishes done', async () => {
  const workspace = await makeGitWorkspace();
  const fetchWithComments = (url, init) => {
    if (String(url).includes('/issues/1/comments') && init?.method === 'POST') {
      return jsonResponse(201, { id: 901, html_url: 'https://git.example/comment/901' });
    }
    return agentFetch(workspace.headSha)(url, init);
  };
  const plugin = await setup({
    fetch: fetchWithComments,
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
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
  } finally {
    await plugin.dispose();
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
    fetch: fetchWithComments,
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
    },
  });
  try {
    await plugin.call(`/pr-review-api/context?cwd=${encodeURIComponent(workspace.dir)}`);
    await plugin.call('/pr-review-api/review', 'POST', { number: 1, force: true });
    const done = await plugin.waitFor(1, (review) => review.status === 'done', 8000);
    assert.equal(done.published.length, 0, 'default autoPublish is false');
  } finally {
    await plugin.dispose();
  }

  const incomplete = await setup({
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
    fetch: fetchWithComments,
    config: { autoPublish: true },
    onAgentFollowup: async ({ agent, executeTool }) => {
      await writeReportAndConclusion(executeTool, agent);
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
  } finally {
    await plugin.dispose();
  }
});
```

- [ ] **Step 2: 运行测试确认失败**

运行：`node --test tests/index.test.js --test-name-pattern "autoPublish"`
预期：失败（评论未自动发布 / `autoPublishError` undefined）。

- [ ] **Step 3: 实现**

`newReviewRecord` 与 `restoreReviewRecord` 返回对象加：

```js
      autoPublishError: null,
```
（`restoreReviewRecord` 用 `autoPublishError: typeof saved.autoPublishError === 'string' && saved.autoPublishError !== '' ? saved.autoPublishError : null,`）

`rollNewRound(record, now)` 在清空 `record.comment = null;` 附近加：

```js
    record.autoPublishError = null;
```

`publishReviewComment` 成功分支（`setCurrentRoundFeedback(record, null);` 之后）加：

```js
      record.autoPublishError = null;
```

在 `publishReviewComment` 之后定义：

```js
  /** After a complete round, publish the fresh conclusion when the project enables autoPublish. */
  async function maybeAutoPublish(record) {
    const bucket = bucketOfRecord(record);
    await bucketScope.run(bucket, async () => {
      if (currentSettings().autoPublish !== true) return;
      if (record.status !== 'done') return;
      const snapshot = latestSnapshotOf(record);
      if (snapshot === null) return;
      const round = record.round ?? 1;
      const versionNumber = Number(snapshot.version) || 0;
      const already = allPublished(record)
        .some((entry) => (entry.round ?? 1) === round && (Number(entry.snapshotVersion) || 0) === versionNumber);
      if (already) return;
      if (record.publishing === true) return;
      try {
        await publishReviewComment(record, { includeIds: null, force: false });
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : '';
        if (code === 'already-published' || code === 'publishing') return;
        record.autoPublishError = error instanceof Error ? error.message : String(error);
        scheduleSave();
        console.warn(`[pr-review] PR #${record.number} 自动发布评论失败`, error);
      }
    });
  }
```

`runAgentReview` 收尾把：

```js
    const status = run.status ?? 'error';
    record.status = status === 'done' ? 'done'
      : status === 'incomplete' || status === 'cancelled' ? 'incomplete'
        : 'error';
    record.error = run.error ?? null;
    record.finishedAt = Date.now();
    currentRoundEntry(record).finishedAt = record.finishedAt;
    scheduleSave();
```

替换为：

```js
    const status = run.status ?? 'error';
    record.status = status === 'done' ? 'done'
      : status === 'incomplete' || status === 'cancelled' ? 'incomplete'
        : 'error';
    record.error = run.error ?? null;
    record.finishedAt = Date.now();
    currentRoundEntry(record).finishedAt = record.finishedAt;
    scheduleSave();
    if (record.status === 'done') await maybeAutoPublish(record);
```

`serializeReview` 返回对象加（放在 `error: record.error,` 后）：

```js
    autoPublishError: typeof record.autoPublishError === 'string' && record.autoPublishError !== ''
      ? record.autoPublishError
      : null,
```

- [ ] **Step 4: 运行测试**

运行：`node --test tests/index.test.js --test-name-pattern "autoPublish"`
预期：PASS（三个测试都通过）。

- [ ] **Step 5: 全量 host 测试**

运行：`node --test tests/index.test.js`
预期：全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add index.js tests/index.test.js
git -c user.name=modouai -c user.email=modou@modouai.dev commit -m "feat(review): auto-publish the conclusion after a complete round"
```

---

## Task 5: 前端设置弹窗与 TopBar 齿轮

**Files:**
- Modify: `client.components.js`（TopBar、SettingsModal、helper、icon）
- Modify: `client.workspace.js`（状态、请求、接线）
- Modify: `client.core.js`（CSS）
- Modify: `client.i18n.js`（zh/en 文案）
- Modify: `client.js`（stamp，由脚本改写）
- Test: `tests/client.test.js`（EXPOSED + 测试）

- [ ] **Step 1: 写失败测试**

在 `tests/client.test.js` 的 `EXPOSED` 数组加：

```js
  'SettingsModal',
  'settingsDraftFromValues',
  'buildSettingsPatch',
```

在文件末尾追加：

```js
test('top bar renders a settings gear that opens the settings dialog', () => {
  const { parts, fake } = loadClient();
  const t = translator(parts);
  let opened = 0;
  const view = fake.render(fake.React.createElement(parts.TopBar, {
    t,
    prNumber: 1,
    pullOptions: [],
    onSelectPr: () => {},
    prSelectDisabled: false,
    showRounds: false,
    rounds: [],
    selectedRoundNumber: 1,
    latestRoundNumber: 1,
    latestRoundText: '',
    latestRoundTone: 'idle',
    onSelectRound: () => {},
    published: [],
    listBusy: false,
    lastPoll: '',
    onRefresh: () => {},
    showReview: false,
    onSettings: () => { opened += 1; },
    onClose: null,
  }));
  const gear = view.elements.find(
    (node) => node.type === 'button' && node.props['aria-label'] === '设置',
  );
  assert.ok(gear, 'settings gear missing');
  gear.props.onClick();
  assert.equal(opened, 1);
});

test('buildSettingsPatch only submits fields changed from the effective values', () => {
  const { parts } = loadClient();
  const effective = {
    platform: 'github', repo: 'acme/demo', baseUrl: 'https://api.github.com',
    organizationId: '', projectId: '', pollSeconds: 60,
    autoReview: true, autoAnalyze: true, autoDiagram: true, autoPublish: false, runTests: true,
    testCommand: ['npm', 'test'], testTimeoutMs: 300000, testOutputChars: 20000,
    commentLanguage: 'zh', provider: '', model: '', reasoningEffort: 'off',
    maxDiffCharsPerFile: 14000, reviewCoverageRetries: 2, reviewAgentMaxTokens: 8000,
    reviewAgentPreset: 'pr-review-readonly',
  };
  const draft = parts.settingsDraftFromValues('project', effective);
  assert.equal(draft.testCommand, 'npm\ntest');
  assert.equal(draft.autoPublish, false);
  assert.deepEqual(plain(parts.buildSettingsPatch('project', draft, effective)), {});

  const changed = { ...draft, autoPublish: true, pollSeconds: '30', testCommand: 'cargo\ntest\n' };
  assert.deepEqual(plain(parts.buildSettingsPatch('project', changed, effective)), {
    autoPublish: true,
    pollSeconds: 30,
    testCommand: ['cargo', 'test'],
  });
});

test('SettingsModal renders scope tabs, read-only project identity and field controls', () => {
  const { parts, fake } = loadClient();
  const t = translator(parts);
  const effective = {
    platform: 'github', repo: 'acme/demo', baseUrl: 'https://api.github.com',
    organizationId: '', projectId: '', pollSeconds: 60,
    autoReview: true, autoAnalyze: true, autoDiagram: true, autoPublish: false, runTests: true,
    testCommand: [], testTimeoutMs: 300000, testOutputChars: 20000,
    commentLanguage: 'zh', provider: '', model: '', reasoningEffort: 'off',
    maxDiffCharsPerFile: 14000, reviewCoverageRetries: 2, reviewAgentMaxTokens: 8000,
    reviewAgentPreset: 'pr-review-readonly',
  };
  const data = {
    ok: true,
    project: {
      key: 'github:acme/demo',
      platform: 'github',
      repo: 'acme/demo',
      originBaseUrl: 'https://api.github.com',
      overrides: {},
      effective,
    },
    global: { overrides: {}, effective: { ...effective, platform: 'forgejo', repo: '' } },
  };
  const saved = [];
  const view = fake.render(fake.React.createElement(parts.SettingsModal, {
    t,
    data,
    busy: false,
    error: '',
    onSave: (scope, overrides) => saved.push({ scope, overrides }),
    onCancel: () => {},
  }));
  assert.match(view.textOnly, /当前项目/);
  assert.match(view.textOnly, /全局默认/);
  assert.match(view.textOnly, /自动发布审查评论/);
  assert.match(view.textOnly, /acme\/demo/);
  const saveButton = view.elements.find(
    (node) => node.type === 'button' && fake.textOf(node) === '保存',
  );
  assert.ok(saveButton, 'save button missing');
  saveButton.props.onClick();
  assert.deepEqual(plain(saved), [{ scope: 'project', overrides: {} }]);

  const checks = view.elements.filter(
    (node) => node.type === 'input' && node.props.type === 'checkbox',
  );
  assert.ok(checks.some((node) => node.props['data-field'] === 'autoPublish'));
  assert.ok(parts.DICT.en.setAutoPublish, 'English label missing');
});
```

- [ ] **Step 2: 运行测试确认失败**

运行：`node --test tests/client.test.js --test-name-pattern "settings gear|buildSettingsPatch|SettingsModal"`
预期：失败（`SettingsModal` 未导出、TopBar 无设置按钮）。

- [ ] **Step 3: 实现 i18n 文案**

`client.i18n.js` 的 `zh` 与 `en` 表分别加入以下键（`zh` 值如下，`en` 用斜杠后英文）：

```js
        settings: '设置',
        settingsProjectTab: '当前项目',
        settingsGlobalTab: '全局默认',
        settingsSave: '保存',
        settingsCancel: '取消',
        settingsLoading: '加载设置中…',
        settingsLoadFailed: '加载设置失败',
        settingsSaveFailed: '保存设置失败',
        settingsRepoReadonly: '平台与仓库由当前工作区的 git origin 决定',
        settingsGlobalHint: '作为所有项目的默认值；项目覆盖优先于全局默认',
        settingsBaseUrlPlaceholder: '留空则跟随工作区 origin',
        settingsGroupConnection: '连接',
        settingsGroupReview: '审查行为',
        settingsGroupModel: '模型',
        settingsGroupLimits: '上限与高级',
        setPlatform: '平台',
        setBaseUrl: 'API 地址（baseUrl）',
        setRepo: '仓库',
        setOrganizationId: '组织 ID',
        setProjectId: '项目 ID',
        setPollSeconds: '轮询间隔（秒）',
        setAutoReview: '自动发起审核',
        setAutoAnalyze: '逐文件分析',
        setAutoDiagram: '变更图',
        setAutoPublish: '自动发布审查评论',
        setRunTests: '允许运行测试',
        setTestCommand: '测试命令（每行一个参数）',
        setTestTimeoutMs: '测试超时（毫秒）',
        setTestOutputChars: '测试输出上限（字符）',
        setCommentLanguage: '评论语言',
        setProvider: '模型提供商',
        setModel: '模型',
        setReasoningEffort: '思考档位',
        setMaxDiffCharsPerFile: '单文件 diff 上限（字符）',
        setReviewCoverageRetries: '覆盖率补齐重试次数',
        setReviewAgentMaxTokens: '审查 Agent 最大输出',
        setReviewAgentPreset: '审查 Agent 预设',
        autoPublishFailed: '自动发布评论失败：{message}（可在结论页点击「发布」手动重试）',
```

英文对应：

```js
        settings: 'Settings',
        settingsProjectTab: 'Current project',
        settingsGlobalTab: 'Global defaults',
        settingsSave: 'Save',
        settingsCancel: 'Cancel',
        settingsLoading: 'Loading settings…',
        settingsLoadFailed: 'Failed to load settings',
        settingsSaveFailed: 'Failed to save settings',
        settingsRepoReadonly: "Platform and repository come from this workspace's git origin",
        settingsGlobalHint: 'Defaults for every project; project overrides take precedence',
        settingsBaseUrlPlaceholder: 'Empty follows the workspace origin',
        settingsGroupConnection: 'Connection',
        settingsGroupReview: 'Review behavior',
        settingsGroupModel: 'Model',
        settingsGroupLimits: 'Limits & advanced',
        setPlatform: 'Platform',
        setBaseUrl: 'API base URL',
        setRepo: 'Repository',
        setOrganizationId: 'Organization ID',
        setProjectId: 'Project ID',
        setPollSeconds: 'Poll interval (seconds)',
        setAutoReview: 'Auto-start reviews',
        setAutoAnalyze: 'Per-file analysis',
        setAutoDiagram: 'Change diagram',
        setAutoPublish: 'Auto-publish review comment',
        setRunTests: 'Allow running tests',
        setTestCommand: 'Test command (one argument per line)',
        setTestTimeoutMs: 'Test timeout (ms)',
        setTestOutputChars: 'Test output limit (chars)',
        setCommentLanguage: 'Comment language',
        setProvider: 'Model provider',
        setModel: 'Model',
        setReasoningEffort: 'Reasoning effort',
        setMaxDiffCharsPerFile: 'Max diff chars per file',
        setReviewCoverageRetries: 'Coverage retry count',
        setReviewAgentMaxTokens: 'Review agent max tokens',
        setReviewAgentPreset: 'Review agent preset',
        autoPublishFailed: 'Auto-publish failed: {message} (click Publish on the conclusion page to retry)',
```

- [ ] **Step 4: 实现 `client.components.js`**

顶部增加设置表单元数据与纯函数（放在 `createComponents` 的 factory 内、`RoundPills` 之前）：

```js
      /** Field catalog for the settings dialog: order, type, options and i18n key. */
      const SETTINGS_FIELDS = {
        platform: { type: 'select', options: ['github', 'gitea', 'forgejo', 'gitlab', 'gitee', 'gitcode', 'atomgit', 'codeup'], label: 'setPlatform' },
        baseUrl: { type: 'text', label: 'setBaseUrl' },
        repo: { type: 'text', label: 'setRepo' },
        organizationId: { type: 'text', label: 'setOrganizationId' },
        projectId: { type: 'text', label: 'setProjectId' },
        pollSeconds: { type: 'number', label: 'setPollSeconds' },
        autoReview: { type: 'boolean', label: 'setAutoReview' },
        autoAnalyze: { type: 'boolean', label: 'setAutoAnalyze' },
        autoDiagram: { type: 'boolean', label: 'setAutoDiagram' },
        autoPublish: { type: 'boolean', label: 'setAutoPublish' },
        runTests: { type: 'boolean', label: 'setRunTests' },
        testCommand: { type: 'command', label: 'setTestCommand' },
        testTimeoutMs: { type: 'number', label: 'setTestTimeoutMs' },
        testOutputChars: { type: 'number', label: 'setTestOutputChars' },
        commentLanguage: { type: 'select', options: ['zh', 'en'], label: 'setCommentLanguage' },
        provider: { type: 'text', label: 'setProvider' },
        model: { type: 'text', label: 'setModel' },
        reasoningEffort: { type: 'select', options: ['off', 'low', 'high', 'max'], label: 'setReasoningEffort' },
        maxDiffCharsPerFile: { type: 'number', label: 'setMaxDiffCharsPerFile' },
        reviewCoverageRetries: { type: 'number', label: 'setReviewCoverageRetries' },
        reviewAgentMaxTokens: { type: 'number', label: 'setReviewAgentMaxTokens' },
        reviewAgentPreset: { type: 'text', label: 'setReviewAgentPreset' },
      };

      const SETTINGS_GROUPS = [
        { title: 'settingsGroupConnection', fields: ['platform', 'baseUrl', 'repo', 'organizationId', 'projectId'] },
        { title: 'settingsGroupReview', fields: ['pollSeconds', 'autoReview', 'autoAnalyze', 'autoDiagram', 'autoPublish', 'runTests', 'testCommand', 'testTimeoutMs', 'testOutputChars', 'commentLanguage'] },
        { title: 'settingsGroupModel', fields: ['provider', 'model', 'reasoningEffort'] },
        { title: 'settingsGroupLimits', fields: ['maxDiffCharsPerFile', 'reviewCoverageRetries', 'reviewAgentMaxTokens', 'reviewAgentPreset'] },
      ];

      /** Fields editable in one scope; project scope keeps platform/repo read-only. */
      function settingsScopeFields(scope) {
        return SETTINGS_GROUPS.flatMap((group) => group.fields)
          .filter((field) => scope !== 'project' || (field !== 'platform' && field !== 'repo'));
      }

      /** Convert one scope's effective values into editable form state. */
      function settingsDraftFromValues(scope, values) {
        const source = values ?? {};
        const draft = {};
        for (const field of settingsScopeFields(scope)) {
          const meta = SETTINGS_FIELDS[field];
          const value = source[field];
          if (meta.type === 'boolean') draft[field] = value === true;
          else if (meta.type === 'command') draft[field] = Array.isArray(value) ? value.join('\n') : '';
          else draft[field] = value === undefined || value === null ? '' : String(value);
        }
        return draft;
      }

      /** Normalize one draft field to its wire value. */
      function parseSettingsDraftValue(field, raw) {
        const meta = SETTINGS_FIELDS[field];
        if (meta.type === 'boolean') return raw === true;
        if (meta.type === 'number') {
          const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
          return Number.isFinite(value) ? value : String(raw ?? '');
        }
        if (meta.type === 'command') {
          return String(raw ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '');
        }
        return String(raw ?? '');
      }

      /** Diff a scope's draft against its effective values; only changed fields are sent. */
      function buildSettingsPatch(scope, draft, effective) {
        const patch = {};
        for (const field of settingsScopeFields(scope)) {
          const next = parseSettingsDraftValue(field, draft[field]);
          const current = parseSettingsDraftValue(
            field,
            SETTINGS_FIELDS[field].type === 'command'
              ? (Array.isArray(effective?.[field]) ? effective[field].join('\n') : '')
              : effective?.[field],
          );
          if (JSON.stringify(next) !== JSON.stringify(current)) patch[field] = next;
        }
        return patch;
      }

      function SettingsIcon() {
        return h(
          'svg',
          { className: 'prr-icon', width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
          h('circle', { cx: 8, cy: 8, r: 2.2, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5 }),
          h('path', {
            d: 'M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': 1.4,
            'stroke-linecap': 'round',
          }),
        );
      }
```

`TopBar` 的 props 解构增加 `onSettings`，在刷新按钮后加齿轮按钮：

```js
          typeof onSettings === 'function'
            ? h(Btn, {
                icon: h(SettingsIcon),
                iconOnly: true,
                ariaLabel: t('settings'),
                title: t('settings'),
                small: true,
                onClick: onSettings,
              })
            : null,
```

在 `TopBar` 之后加 `SettingsModal` 组件：

```js
      function SettingsModal(props) {
        const { t, data, busy, error, onSave, onCancel } = props;
        const [scope, setScope] = React.useState(data?.project ? 'project' : 'global');
        const [drafts, setDrafts] = React.useState(() => ({
          project: data?.project ? settingsDraftFromValues('project', data.project.effective) : {},
          global: settingsDraftFromValues('global', data?.global?.effective ?? {}),
        }));
        if (data === null || data === undefined) {
          return h(
            'div',
            { className: 'prr-modal-backdrop', onClick: onCancel },
            h(
              'div',
              { className: 'prr-modal', role: 'dialog', 'aria-label': t('settings'), onClick: (event) => event.stopPropagation() },
              h(
                'div',
                { className: 'prr-modal-head' },
                h('span', { className: 'prr-modal-title' }, t('settings')),
                h('button', { type: 'button', className: 'prr-float-close', title: t('close'), onClick: onCancel }, '✕'),
              ),
              h(
                'div',
                { className: 'prr-modal-body' },
                error !== '' && error !== undefined && error !== null
                  ? h('div', { className: 'prr-modal-error' }, error)
                  : h('div', { className: 'prr-modal-note' }, t('settingsLoading')),
              ),
            ),
          );
        }
        const effective = scope === 'project'
          ? (data.project?.effective ?? {})
          : (data.global?.effective ?? {});
        const draft = drafts[scope] ?? {};
        const fields = settingsScopeFields(scope);
        const visibleGroups = SETTINGS_GROUPS.map((group) => ({
          title: group.title,
          fields: group.fields.filter((field) => fields.includes(field)),
        })).filter((group) => group.fields.length > 0);
        const updateField = (field, value) => {
          setDrafts((current) => ({
            ...current,
            [scope]: { ...(current[scope] ?? {}), [field]: value },
          }));
        };
        const renderField = (field) => {
          const meta = SETTINGS_FIELDS[field];
          const label = t(meta.label);
          const value = draft[field];
          if (meta.type === 'boolean') {
            return h(
              'label',
              { key: field, className: 'prr-settings-check' },
              h('input', {
                type: 'checkbox',
                'data-field': field,
                checked: value === true,
                disabled: busy === true,
                onChange: (event) => updateField(field, event.target.checked === true),
              }),
              h('span', null, label),
            );
          }
          if (meta.type === 'select') {
            return h(
              'label',
              { key: field, className: 'prr-settings-row' },
              h('span', { className: 'prr-settings-label' }, label),
              h(
                'select',
                {
                  className: 'prr-settings-input',
                  'data-field': field,
                  value: value ?? '',
                  disabled: busy === true,
                  onChange: (event) => updateField(field, event.target.value),
                },
                meta.options.map((option) => h('option', { key: option, value: option }, option)),
              ),
            );
          }
          if (meta.type === 'command') {
            return h(
              'label',
              { key: field, className: 'prr-settings-row' },
              h('span', { className: 'prr-settings-label' }, label),
              h('textarea', {
                className: 'prr-settings-input prr-settings-textarea',
                'data-field': field,
                rows: 2,
                value: value ?? '',
                disabled: busy === true,
                onChange: (event) => updateField(field, event.target.value),
              }),
            );
          }
          return h(
            'label',
            { key: field, className: 'prr-settings-row' },
            h('span', { className: 'prr-settings-label' }, label),
            h('input', {
              className: 'prr-settings-input',
              'data-field': field,
              type: meta.type === 'number' ? 'number' : 'text',
              value: value ?? '',
              placeholder: field === 'baseUrl' && scope === 'project' ? t('settingsBaseUrlPlaceholder') : undefined,
              disabled: busy === true,
              onChange: (event) => updateField(field, event.target.value),
            }),
          );
        };
        const projectReadonly = scope === 'project' && data.project !== null && data.project !== undefined
          ? h(
              'div',
              { className: 'prr-settings-readonly' },
              h('div', { className: 'prr-settings-label' }, t('setPlatform')),
              h('div', null, data.project.platform),
              h('div', { className: 'prr-settings-label' }, t('setRepo')),
              h('div', null, data.project.repo),
              h('div', { className: 'prr-settings-hint' }, t('settingsRepoReadonly')),
            )
          : null;
        const canSave = busy !== true;
        return h(
          'div',
          { className: 'prr-modal-backdrop', onClick: onCancel },
          h(
            'div',
            { className: 'prr-modal prr-settings-modal', role: 'dialog', 'aria-label': t('settings'), onClick: (event) => event.stopPropagation() },
            h(
              'div',
              { className: 'prr-modal-head' },
              h('span', { className: 'prr-modal-title' }, t('settings')),
              h('button', { type: 'button', className: 'prr-float-close', title: t('close'), onClick: onCancel }, '✕'),
            ),
            h(
              'div',
              { className: 'prr-settings-tabs', role: 'tablist' },
              data.project !== null && data.project !== undefined
                ? h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'prr-settings-tab',
                    'data-active': scope === 'project' ? 'true' : 'false',
                    onClick: () => setScope('project'),
                  }, `${t('settingsProjectTab')}（${data.project.repo}）`)
                : null,
              h('button', {
                type: 'button',
                role: 'tab',
                className: 'prr-settings-tab',
                'data-active': scope === 'global' ? 'true' : 'false',
                onClick: () => setScope('global'),
              }, t('settingsGlobalTab')),
            ),
            h(
              'div',
              { className: 'prr-modal-body' },
              h('div', { className: 'prr-modal-note' }, scope === 'project' ? '' : t('settingsGlobalHint')),
              projectReadonly,
              visibleGroups.map((group) => h(
                'div',
                { key: group.title, className: 'prr-settings-section' },
                h('div', { className: 'prr-settings-section-title' }, t(group.title)),
                ...group.fields
                  .filter((field) => !(field === 'platform' && scope === 'project') && !(field === 'repo' && scope === 'project'))
                  .map(renderField),
              )),
              error !== '' && error !== undefined && error !== null
                ? h('div', { className: 'prr-modal-error' }, error)
                : null,
            ),
            h(
              'div',
              { className: 'prr-modal-foot' },
              h(Btn, { label: t('settingsCancel'), small: true, onClick: onCancel }),
              h(Btn, {
                label: t('settingsSave'),
                primary: true,
                small: true,
                busy: busy === true,
                disabled: !canSave,
                onClick: () => onSave(scope, buildSettingsPatch(scope, draft, effective)),
              }),
            ),
          ),
        );
      }
```

`createComponents` 的 return 增加：

```js
        SettingsModal, SettingsIcon, SETTINGS_FIELDS, SETTINGS_GROUPS,
        settingsDraftFromValues, buildSettingsPatch,
```

- [ ] **Step 5: 实现 `client.workspace.js` 接线**

从 `components` 解构 `SettingsModal`（已有 `DetailHeader, TopBar` 处）。

在 `ReviewWorkspace` 内状态区（`preview` 相关 hooks 附近）加：

```js
        const [settingsOpen, setSettingsOpen] = React.useState(false);
        const [settingsData, setSettingsData] = React.useState(null);
        const [settingsBusy, setSettingsBusy] = React.useState(false);
        const [settingsError, setSettingsError] = React.useState('');

        const openSettings = React.useCallback(async () => {
          setSettingsOpen(true);
          setSettingsData(null);
          setSettingsError('');
          setSettingsBusy(true);
          try {
            const data = await api(withRepo('/pr-review-api/settings'));
            setSettingsData(data);
          } catch (error) {
            setSettingsError(error instanceof Error ? error.message : String(error));
          } finally {
            setSettingsBusy(false);
          }
        }, []);

        const closeSettings = React.useCallback(() => {
          setSettingsOpen(false);
          setSettingsData(null);
          setSettingsError('');
        }, []);

        const saveSettings = React.useCallback(async (scope, overrides) => {
          setSettingsBusy(true);
          setSettingsError('');
          try {
            const data = await postJson(withRepo('/pr-review-api/settings'), { scope, overrides });
            setSettingsData(data);
            setSettingsOpen(false);
            setSettingsBusy(false);
            await loadList(false);
          } catch (error) {
            setSettingsError(error instanceof Error ? error.message : String(error));
            setSettingsBusy(false);
          }
        }, []);
```

`withRepo` 在 `openSettings` 定义处需要是稳定闭包：现有 `withRepo` 是普通函数每次 render 重建；`useCallback` 空依赖捕获首次 `withRepo`，其内部读 `repoRef.current`（稳定 ref），与现有 `loadReview` 等写法一致。

`model` 返回对象加：

```js
          settingsOpen, settingsData, settingsBusy, settingsError,
          onOpenSettings: () => void openSettings(),
          onCloseSettings: closeSettings,
          onSaveSettings: (scope, overrides) => void saveSettings(scope, overrides),
```

在 `WorkspaceView` 的 model 解构加：

```js
          settingsOpen, settingsData, settingsBusy, settingsError,
          onOpenSettings, onCloseSettings, onSaveSettings,
```

`topBar` 的 props 加：

```js
          onSettings: onOpenSettings,
```

在 `preview === null || previewModalOpen !== true` 的 modal 渲染后加：

```js
            settingsOpen
              ? h(SettingsModal, {
                  key: settingsData === null ? 'settings-loading' : 'settings-form',
                  t,
                  data: settingsData,
                  busy: settingsBusy,
                  error: settingsError,
                  onSave: onSaveSettings,
                  onCancel: onCloseSettings,
                })
              : null,
```

`key` 在数据到达后切换，使 `SettingsModal` 重新挂载并用已加载的有效值初始化草稿（`useState` 初始化器只在挂载时执行）。

- [ ] **Step 6: 实现 CSS（`client.core.js` CSS 字符串末尾）**

```css
.prr-settings-modal{width:min(680px,100%)}
.prr-settings-tabs{flex:0 0 auto;display:flex;gap:6px;padding:8px 14px 0;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}
.prr-settings-tab{flex:0 0 auto;padding:6px 10px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:12.5px/1.4 inherit;cursor:pointer}
.prr-settings-tab[data-active="true"]{border-bottom-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary);font-weight:600}
.prr-settings-readonly{display:grid;grid-template-columns:150px 1fr;gap:4px 10px;margin-bottom:10px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-size:12px}
.prr-settings-section{margin-bottom:14px}
.prr-settings-section-title{margin:0 0 6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.prr-settings-row{display:grid;grid-template-columns:150px minmax(0,1fr);align-items:center;gap:8px;margin-bottom:6px;font-size:12px}
.prr-settings-label{color:var(--dsw-alias-label-secondary);font-size:12px}
.prr-settings-input{width:100%;min-width:0;height:26px;padding:2px 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:12px/1.4 inherit}
.prr-settings-textarea{height:auto;min-height:48px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.prr-settings-check{display:inline-flex;align-items:center;gap:6px;margin:0 0 6px 0;font-size:12px;cursor:pointer}
.prr-settings-check input{margin:0}
.prr-settings-hint{grid-column:1 / -1;color:var(--dsw-alias-label-secondary);font-size:11px}
```

- [ ] **Step 7: 更新 stamp 并运行前端测试**

运行：

```bash
node scripts/stamp.js
node --test tests/client.test.js
```

预期：`stamp.js` 输出 `stamped client.js with ...`；client 测试全部 PASS。

- [ ] **Step 8: 提交**

```bash
git add client.components.js client.workspace.js client.core.js client.i18n.js client.js tests/client.test.js
git -c user.name=modouai -c user.email=modou@modouai.dev commit -m "feat(settings): add visual settings dialog with project and global scopes"
```

---

## Task 6: 结论页显示自动发布失败提示

**Files:**
- Modify: `client.views.js`（`ConclusionPage`）
- Modify: `client.core.js`（CSS）
- Test: `tests/client.test.js`

- [ ] **Step 1: 写失败测试**

在 `tests/client.test.js` 追加：

```js
test('ConclusionPage shows the auto-publish failure notice', () => {
  const client = loadClient();
  const version = makeVersion(1, '结论', { verdict: 'pass' });
  const review = makeReview({
    round: 1,
    roundHistory: [makeRound(1, { conclusions: [version] })],
    conclusionView: { verdict: 'pass', summary: '结论', nextSteps: [], blockers: [], suggestions: [], all: [] },
    autoPublishError: 'comment API down',
  });
  const rendered = renderConclusionPage(client, review);
  assert.match(rendered.textOnly, /自动发布评论失败：comment API down/);
  assert.match(rendered.html, /prr-auto-publish-warn/);
});
```

（`makeReview` / `renderConclusionPage` 已存在于 `tests/client.test.js`；先在 `makeReview` 的返回对象里补上 `autoPublishError: options.autoPublishError ?? null,`。）

- [ ] **Step 2: 运行测试确认失败**

运行：`node --test tests/client.test.js --test-name-pattern "auto-publish failure notice"`
预期：失败（文本中没有提示）。

- [ ] **Step 3: 实现**

`client.views.js` 的 `ConclusionPage` 在 `isCurrent` 且 `view !== null` 的返回里，`ConclusionBlock` 之前加入：

```js
          typeof review.autoPublishError === 'string' && review.autoPublishError !== ''
            ? h(
                'div',
                { className: 'prr-auto-publish-warn', role: 'status' },
                fill(t('autoPublishFailed'), { message: review.autoPublishError }),
              )
            : null,
```

`client.core.js` CSS 末尾加：

```css
.prr-auto-publish-warn{margin:0 0 8px;padding:6px 9px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 13%,transparent);color:var(--dsw-alias-state-warn-primary);font-size:12px;word-break:break-word}
```

- [ ] **Step 4: 运行测试并更新 stamp**

```bash
node scripts/stamp.js
node --test tests/client.test.js
```

预期：PASS。

- [ ] **Step 5: 提交**

```bash
git add client.views.js client.core.js client.js tests/client.test.js
git -c user.name=modouai -c user.email=modou@modouai.dev commit -m "feat(review): surface auto-publish failure on the conclusion page"
```

---

## Task 7: 配置示例、README 与最终验证

**Files:**
- Modify: `cordis.patch.yml`
- Modify: `README.md`、`README.zh-CN.md`

- [ ] **Step 1: 更新 `cordis.patch.yml`**

在 `autoDiagram: true` 后加：

```yaml
        # 审查轮次完成且写回结论后是否自动发布 PR 评论；失败会在结论页提示，不会改变轮次状态。
        autoPublish: false
```

- [ ] **Step 2: 更新 README（中英文）**

`README.zh-CN.md` 的「审查行为」表在 `autoDiagram` 行后加：

```md
| `autoPublish` | 布尔 | `false` | 审查轮次 `done` 且写回新结论后自动发布一条 PR 评论（全部非隐藏条目）；同轮同版本不重复发布，失败记录在结论页错误提示中。 |
```

`README.md` 对应行在 `autoDiagram` 后加：

```md
| `autoPublish` | boolean | `false` | Publish one PR comment automatically when a review round finishes `done` with a fresh conclusion (all non-hidden items). The same round/version is never published twice; failures appear as a notice on the conclusion page. |
```

并在两份 README 的配置说明中补一段说明（放在「审查行为」表之后）：

中文：

```md
插件配置是全局默认；面板顶部的齿轮按钮可以打开设置弹窗，按「当前项目（仓库）」或「全局默认」修改除 `token` 外的全部配置。可视化设置保存在 `~/.dsh/pr-review/settings.json`，优先级为：项目覆盖 > 全局覆盖 > `cordis.patch.yml` > 默认值；项目覆盖可覆盖该仓库的 `baseUrl`、`organizationId`、`projectId` 等参数。`token` 仍只从插件配置、环境变量或 CLI 登录读取，不写入设置文件。
```

英文：

```md
Plugin config is the global default. The gear button in the panel top bar opens a settings dialog that edits every option except `token` for either the current project (repository) or global defaults. Visual settings are stored in `~/.dsh/pr-review/settings.json` with precedence: project override > global override > `cordis.patch.yml` > defaults; project overrides may override that repository's `baseUrl`, `organizationId`, `projectId`, and other options. `token` is still read only from plugin config, environment variables, or CLI login and is never written to the settings file.
```

- [ ] **Step 3: 最终验证**

运行：

```bash
node scripts/stamp.js --check && node --test tests/*.test.js
```

预期：`chunk stamp matches`，全部测试 PASS。

- [ ] **Step 4: 提交**

```bash
git add cordis.patch.yml README.md README.zh-CN.md
git -c user.name=modouai -c user.email=modou@modouai.dev commit -m "docs: document autoPublish and visual per-project settings"
```
