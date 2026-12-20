# 可视化设置弹窗与自动发布审查评论

日期：2026-12-20
状态：待实现
关联：`2026-11-22-agent-driven-review-design.md`（Agent 驱动审查与轮次状态）；`2026-12-06-review-run-tests-design.md`（`runTests` 等测试配置）

## 1. 背景与问题

插件目前所有配置都只能写在 `cordis.patch.yml`（或 profile 配置）里：`autoReview`、`autoAnalyze`、`autoDiagram`、`runTests`、`pollSeconds`、`commentLanguage`、模型、连接等。面板里没有任何设置入口，想临时关掉自动发起审核或换评论语言都要改配置文件并重启。

同时，审查评论目前只能手动发布（结论页「发布」按钮或 `review_publish` 工具），没有「结论生成后自动发布」的开关。

目标：在面板里提供可视化设置弹窗覆盖除 token 外的全部配置项，并新增 `autoPublish` 自动发布开关。

## 2. 目标

1. 新增配置项 `autoPublish`（默认 `false`）：一轮审查 `done` 且写回了新结论后，自动发布一条 PR 评论。
2. 面板 TopBar 增加齿轮按钮，打开设置弹窗，覆盖除 `token` 外的全部插件配置。
3. 设置改动持久化到插件自己的覆盖文件，重启后保留；优先级高于 `cordis.patch.yml`，即时生效。
4. 设置弹窗的服务端接口：`GET /pr-review-api/settings`、`POST /pr-review-api/settings`，复用 `Config` schema 校验。
5. 自动发布失败不影响轮次状态，错误在结论页可见，可手动重试。

## 3. 非目标

- 在 UI 中编辑或展示 `token`；token 仍按原顺序从配置、环境变量、CLI 登录读取。设置文件里永远不写 token。
- 修改 `cordis.patch.yml` 或调用宿主配置写接口。
- 自动发布历史轮次、重新发布已发布过的同版本、或对同版本追加多条评论。
- 手动改结论 / refreeze 时自动发布。
- 设置的「恢复默认」按钮（需要时在 UI 里填回默认值即可）。
- 设置按仓库/工作区区分：覆盖文件是全局的，与 `cordis.patch.yml` 的作用域一致。

## 4. 配置项 `autoPublish`

- `DEFAULTS.autoPublish = false`；`Config` 增加 `autoPublish: Schema.boolean().default(DEFAULTS.autoPublish)`。
- `cordis.patch.yml` 加注释与 `autoPublish: false`；`README.md` / `README.zh-CN.md` 配置表补一行。
- 默认关闭：升级后不会未经确认就往 PR 发评论。

## 5. 可视化设置

### 5.1 覆盖字段（除 `token` 外的全部配置）

| 分组 | 字段 | 控件 | 约束（与 `Config` 一致） |
|---|---|---|---|
| 连接 | `platform` | 下拉：`github` / `gitea` / `forgejo` / `gitlab` / `gitee` / `gitcode` / `atomgit` / `codeup` | 枚举 |
| 连接 | `baseUrl`、`repo`、`organizationId`、`projectId` | 文本 | 字符串，默认空 |
| 审查行为 | `pollSeconds` | 数字 | ≥ 15 |
| 审查行为 | `autoReview`、`autoAnalyze`、`autoDiagram`、`autoPublish`、`runTests` | 开关（复选框） | 布尔 |
| 审查行为 | `testCommand` | 多行文本，每行一个参数 | 字符串数组，默认为空 |
| 审查行为 | `testTimeoutMs` | 数字 | ≥ 1000 |
| 审查行为 | `testOutputChars` | 数字 | ≥ 1000 |
| 审查行为 | `commentLanguage` | 下拉：`zh` / `en` | 枚举 |
| 模型 | `provider`、`model` | 文本 | 字符串，默认空 |
| 模型 | `reasoningEffort` | 下拉：`off` / `low` / `high` / `max` | 枚举 |
| 上限/高级 | `maxDiffCharsPerFile` | 数字 | ≥ 1000 |
| 上限/高级 | `reviewCoverageRetries` | 数字 | 0–5 |
| 上限/高级 | `reviewAgentMaxTokens` | 数字 | ≥ 1000 |
| 上限/高级 | `reviewAgentPreset` | 文本 | 字符串 |

`testCommand` 在 UI 里按行拆分、去空白行；任意一行都不能为空（空行忽略）。

### 5.2 持久化与优先级

- 覆盖文件：`<cacheDir()>/settings.json`，即 `~/.dsh/pr-review/settings.json`。
- 格式：`{ "version": 1, "updatedAt": <ms>, "overrides": { "<field>": <value> } }`。
- 优先级：`DEFAULTS` < `cordis.patch.yml` 配置 < `settings.json` 的 `overrides`。
- 启动（`apply`）时同步读取覆盖文件，把合法的覆盖值叠加到 `settings` 上。文件缺失直接忽略；解析失败或含非法字段时 `console.warn` 并忽略该文件，不阻止插件启动。
- `POST` 只把本次提交的字段合并进 `overrides` 并原子写入（临时文件 + rename）；写入失败时回滚内存中的改动并返回 500。
- 只接受白名单字段：`EDITABLE_FIELDS` = `DEFAULTS` 的全部键去掉 `token`，加上 `autoPublish`。请求体含白名单外字段（包括 `token`）→ 400 `bad-request`。

### 5.3 服务端校验

- `POST` 请求体须为 JSON 对象。
- 用 `Config({ ...当前可编辑有效值, ...patch })` 校验合并结果；抛错 → 400 `bad-request`，消息取校验错误，不落盘、不改内存。
- 校验通过后，仅取 patch 里出现的字段（规范化后的值）写入 `settings` 与覆盖文件。
- `pollSeconds` 变化时重建轮询定时器（见 §6）。

### 5.4 路由

| 路由 | 方法 | 请求 | 响应 |
|---|---|---|---|
| `/pr-review-api/settings` | GET | — | `{ ok: true, settings: { <全部可编辑字段的有效值> } }` |
| `/pr-review-api/settings` | POST | 部分字段 JSON | `{ ok: true, settings: { <全部可编辑字段的有效值> } }`；非法 400 `bad-request`；写盘失败 500 |

- `/pr-review-api/prs` 响应补 `autoPublish: settings.autoPublish === true` 与 `runTests: settings.runTests !== false`。

## 6. 轮询定时器

- 现有固定 `setInterval(pollSeconds)` 改为可重建的 `setTimeout` 链：每次触发后按当前 `settings.pollSeconds` 重新排期（下限 15 秒）。
- `POST /settings` 检测到 `pollSeconds` 变化时，清掉当前定时器并立即重新排期。
- `ctx.effect` 清理时清掉定时器。

## 7. 自动发布

### 7.1 触发点

- 在 `index.js` 的 `startAgentReview` 收尾处：轮次状态写为 `done`、记录 `finishedAt` 之后，调用 `maybeAutoPublish(record)`。
- 运行范围必须是该记录所属 bucket：在 `bucketScope.run(bucketOfRecord(record), ...)` 内执行（`publishReviewComment` 与 `ensureClient` 依赖当前 bucket）。
- 手动「立即审查」和轮询自动轮次都会走到同一收尾处。

### 7.2 规则

`maybeAutoPublish(record)`：

1. `settings.autoPublish !== true` → 直接返回。
2. `record.status !== 'done'` → 直接返回（`incomplete` / `error` 不发布）。
3. `latestSnapshotOf(record) === null` → 直接返回（没有结论）。
4. 若 `allPublished(record)` 已包含当前 `(round, snapshotVersion)` → 直接返回。
5. `record.publishing === true` → 直接返回（手动发布进行中）。
6. 调用 `publishReviewComment(record, { includeIds: null, force: false })`：发布全部非隐藏条目，与手动发布默认值一致；覆盖完整性、过期、重复校验沿用 `publishReviewComment`。
7. 成功：`record.autoPublishError = null`、`scheduleSave()`。
8. 失败：
   - `error.code` 为 `already-published` 或 `publishing` → 视为跳过，不记错误。
   - 其他错误（网络、平台 API、缺少凭据、`no-conclusion`、`stale-conclusion`、`incomplete-review` 等）→ `record.autoPublishError = message`，`scheduleSave()`，`console.warn('[pr-review] 自动发布评论失败', error)`。
   - 不修改 `record.status`、`record.error`、`record.run`。

### 7.3 错误状态的清理与持久化

- `record.autoPublishError` 初始为 `null`；`restoreReviewRecord` 恢复为字符串或 `null`；`persistedRecord` 随记录持久化。
- `rollNewRound` 时清为 `null`。
- 任何成功的 `publishReviewComment`（手动或自动）都把 `record.autoPublishError` 清为 `null`。
- `serializeReview` 暴露 `autoPublishError`（`string | null`）。

### 7.4 UI 展示

- 结论页在 `autoPublishError` 非空时显示一行警告：自动发布失败的原因 + 提示可手动点击「发布」重试。文案走 i18n（中英文）。

## 8. 设置弹窗（前端）

### 8.1 入口与组件

- `client.components.js`：`TopBar` 增加一个齿轮图标按钮（`iconOnly`，`ariaLabel`/`title` 用 i18n `settings`），放在刷新按钮旁；新增 `SettingsModal` 组件（复用 `prr-modal` 样式）。
- `SettingsModal`：
  - 打开时 `GET /pr-review-api/settings` 取有效值，填入本地草稿表单。
  - 按 §5.1 分「连接 / 审查行为 / 模型 / 上限与高级」四组渲染控件。
  - 底部「取消」「保存」：保存把全部可编辑字段（从草稿转换，`testCommand` 按行拆分）`POST` 到 `/pr-review-api/settings`；成功关闭弹窗并刷新 `/prs`；失败保留弹窗并显示错误。
  - 数字字段提交前转为 `Number`，空值保持原值或交给服务端 400；开关用复选框。
- `client.workspace.js`：保存设置等状态（打开标记、值、busy、error），接到 `TopBar` 和 `SettingsModal`；保存成功后调用列表刷新。
- `client.i18n.js`：补中英文文案（标题、分组标题、字段名与说明、保存/取消、错误提示、结论页自动发布失败提示）。
- `client.core.js`：内嵌 CSS 补设置弹窗表单网格、开关、分组标题、多行文本等样式。

## 9. 测试

- `tests/index.test.js`：
  - `Config`：`autoPublish` 默认 `false`，非布尔被拒。
  - 设置接口：GET 返回有效值；POST 更新并立即生效（例如 `/prs` 返回新开关）；持久化到 `~/.dsh/pr-review/settings.json`；重启（重新 `apply`）后覆盖值仍在且优先于 `cordis.patch.yml`。
  - 校验：未知字段、`token`、非法枚举、越界数字返回 400 且不改内存、不写文件。
  - 写盘失败回滚（可用不可写路径模拟）。
  - `pollSeconds` 修改后轮询间隔重建（用 fake timer 或检查排期行为）。
  - 自动发布：`done` 轮次且 `autoPublish` 开启时发布一条评论；已发布同版本不重复；`incomplete`/`error`、开关关闭、无结论时不发布；发布失败记录 `autoPublishError` 且不改变轮次状态；手动发布成功后清除错误；新轮次清除错误。
  - 轮询场景的 `done`（自动触发）也能自动发布。
- `tests/client.test.js`（如现有测试覆盖组件渲染/字符串）：补设置弹窗渲染与保存请求、TopBar 齿轮按钮、结论页自动发布失败提示的断言。

## 10. 文件清单

| 文件 | 改动 |
|---|---|
| `index.js` | `autoPublish` 配置；设置覆盖文件读写；`GET/POST /settings`；`maybeAutoPublish`；`autoPublishError` 生命周期；轮询定时器重建；`serializeReview` / `/prs` 字段 |
| `client.components.js` | TopBar 齿轮按钮、`SettingsModal` |
| `client.workspace.js` | 设置弹窗状态、请求、保存后刷新、结论页错误接线 |
| `client.views.js` / `client.conclusion.js` | 结论页自动发布失败提示 |
| `client.core.js` | 设置表单样式、必要的请求辅助 |
| `client.i18n.js` | 中英文设置与错误文案 |
| `cordis.patch.yml` | `autoPublish: false` 与注释 |
| `README.md`、`README.zh-CN.md` | `autoPublish` 配置说明、可视化设置说明 |
| `tests/index.test.js`、`tests/client.test.js` | 上述测试 |
