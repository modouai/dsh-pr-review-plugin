# 可视化设置弹窗（全局 + 项目级）与自动发布审查评论

日期：2026-12-20
状态：待实现
关联：`2026-11-22-agent-driven-review-design.md`（Agent 驱动审查与轮次状态）；`2026-12-06-review-run-tests-design.md`（`runTests` 等测试配置）

## 1. 背景与问题

插件目前所有配置都只能写在 `cordis.patch.yml`（或 profile 配置）里：`autoReview`、`autoAnalyze`、`autoDiagram`、`runTests`、`pollSeconds`、`commentLanguage`、模型、连接等。面板里没有任何设置入口，想临时关掉自动发起审核或换评论语言都要改配置文件并重启。

同时，审查评论目前只能手动发布（结论页「发布」按钮或 `review_publish` 工具），没有「结论生成后自动发布」的开关。

另一个问题是配置只有一份全局值，但不同项目（仓库）可能需要不同设置：不同仓库分属不同平台/主机（由工作区 git origin 自动识别），同一仓库也可能需要覆盖 `baseUrl`、`organizationId`、`projectId` 或行为/模型/语言等设置。

目标：在面板里提供可视化设置弹窗（全局默认 + 当前项目两层），覆盖除 token 外的全部配置项，并新增 `autoPublish` 自动发布开关。

## 2. 目标

1. 新增配置项 `autoPublish`（默认 `false`）：一轮审查 `done` 且写回了新结论后，自动发布一条 PR 评论。
2. 面板 TopBar 增加齿轮按钮，打开设置弹窗，可在「当前项目」和「全局默认」两个作用域下编辑配置。
3. 设置分层：`DEFAULTS < cordis.patch.yml < 全局可视化覆盖 < 项目覆盖（按仓库键）`，持久化到插件自己的覆盖文件，重启后保留，即时生效。
4. 每个仓库 bucket 使用自己的有效设置；项目作用域可覆盖 `baseUrl`、`organizationId`、`projectId` 等连接参数。
5. 设置接口：`GET /pr-review-api/settings`、`POST /pr-review-api/settings`，复用 `Config` schema 校验。
6. 自动发布失败不影响轮次状态，错误在结论页可见，可手动重试。

## 3. 非目标

- 在 UI 中编辑或展示 `token`；token 仍按原顺序从插件配置、环境变量、CLI 登录读取。设置文件里永远不写 token。
- 按项目配置 token（不同项目用不同 token）。
- 非 git 工作区手动填写连接配置：工作区不是 git 仓库时仍不激活仓库、不回退默认目标。
- 在项目作用域修改 `platform` / `repo`：二者由工作区 origin 决定，项目页签里只读展示。
- 修改 `cordis.patch.yml` 或调用宿主配置写接口。
- 自动发布历史轮次、重新发布已发布过的同版本、或对同版本追加多条评论。
- 手动改结论 / refreeze 时自动发布。
- 设置的「恢复默认」按钮。
- 旧设置文件迁移：`settings.json` 是本功能新增的文件，直接按新格式读写。

## 4. 配置项 `autoPublish`

- `DEFAULTS.autoPublish = false`；`Config` 增加 `autoPublish: Schema.boolean().default(DEFAULTS.autoPublish)`。
- `cordis.patch.yml` 加注释与 `autoPublish: false`；`README.md` / `README.zh-CN.md` 配置表补一行。
- 默认关闭：升级后不会未经确认就往 PR 发评论。

## 5. 设置分层与作用域

### 5.1 层级

```
DEFAULTS
  < cordis.patch.yml（apply 的 config）
    < 全局可视化覆盖（settings.json 的 global）
      < 项目覆盖（settings.json 的 projects[repoKey]）
```

- `baseSettings` = `DEFAULTS` + `cordis` config + `global` 覆盖。
- `repoKey` 与现有 bucket 键一致：`${platform}:${repo}`（`gitea` 归一为 `forgejo` 后的平台名）。
- 每个 bucket 持有 `bucket.settings` = `baseSettings` 与该项目覆盖合并后的有效设置，且：
  - `platform`、`repo` 固定为 bucket.provider 的值（origin 决定，项目覆盖不能改）。
  - `baseUrl`：项目覆盖的 `baseUrl` 非空时用它；否则用工作区 origin 推导的 `baseUrl`；没有 origin 时用 `baseSettings.baseUrl`。
  - `organizationId` / `projectId`：项目覆盖非空时用它（`resolveProviderConfig` 据此覆盖 origin 推导）；否则沿用全局值/推导。
- 工作区激活（`/context`）时 bucket 记录 origin 推导值 `origin = { platform, repo, baseUrl }`，供项目覆盖清空/修改时回退与重算。
- 没有工作区时（`initialBucket`）使用 `baseSettings` 与 `resolveProviderConfig(baseSettings)`。

### 5.2 可编辑字段

| 作用域 | 可编辑字段 |
|---|---|
| 全局（`global`） | 除 `token` 外的全部配置字段（含 `platform`、`baseUrl`、`repo`、`organizationId`、`projectId`） |
| 项目（`projects[repoKey]`） | 除 `token`、`platform`、`repo` 外的全部配置字段（`platform`、`repo` 只读展示；`baseUrl` 留空表示跟随 origin） |

字段与控件（两个作用域相同）：

| 分组 | 字段 | 控件 | 约束（与 `Config` 一致） |
|---|---|---|---|
| 连接 | `platform`（仅全局） | 下拉：`github` / `gitea` / `forgejo` / `gitlab` / `gitee` / `gitcode` / `atomgit` / `codeup` | 枚举 |
| 连接 | `baseUrl`、`repo`（仅全局）、`organizationId`、`projectId` | 文本 | 字符串，默认空 |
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

`testCommand` 在 UI 里按行拆分、去空白行；空行忽略。

### 5.3 持久化

- 覆盖文件：`<cacheDir()>/settings.json`，即 `~/.dsh/pr-review/settings.json`。
- 格式：
  ```json
  {
    "version": 1,
    "updatedAt": 0,
    "global": { "<field>": "<value>" },
    "projects": { "github:owner/repo": { "<field>": "<value>" } }
  }
  ```
- 启动（`apply`）时同步读取覆盖文件；文件缺失忽略；解析失败或含非法字段时 `console.warn` 并忽略该文件（或忽略非法项），不阻止插件启动。
- `POST` 只把本次提交的字段合并进对应作用域的覆盖对象并原子写入（临时文件 + rename）；写入失败时回滚内存中的改动并返回 500。
- 字段白名单：全局 = 除 `token` 外全部配置键；项目 = 全局白名单去掉 `platform`、`repo`。请求体含白名单外字段（包括 `token`，或项目作用域里的 `platform`/`repo`）→ 400 `bad-request`。

### 5.4 服务端校验

- `POST` 请求体须为 JSON 对象，`scope` 为 `'project'`（默认）或 `'global'`，`overrides` 为对象。
- 用 `Config({ ...该作用域当前有效值, ...overrides })` 校验合并结果；抛错 → 400 `bad-request`，消息取校验错误，不落盘、不改内存。
- 校验通过后，仅取 `overrides` 里出现的字段（规范化后的值）写入对应覆盖对象。

### 5.5 生效逻辑

- bucket 内所有读取配置的地方改用当前 bucket 的有效设置（`effectiveSettings()` 读取 `currentBucket().settings`）：
  - `refreshPulls` 的 `autoReview`；
  - `startAgentReview` / `createReviewRunner` 的 `autoAnalyze`、`runTests`、`testCommand`、`testTimeoutMs`、`testOutputChars`、模型选择（`resolveSelection`）、`reasoningEffort`、`reviewAgentPreset`、`reviewCoverageRetries`、`reviewAgentMaxTokens`；
  - `evaluateDiagramGate` 的 `autoDiagram`；
  - `commentLanguage()`、`publishReviewComment`、评论预览、`/prs` 的展示字段；
  - 工具层的 `runTests`、`maxDiffCharsPerFile` 等；
  - 自动发布的 `autoPublish`（见 §7）。
- 工具执行已在 `bucketScope.run(bucketForAgent(...))` 内；请求经 `withRequestBucket` 进入 bucket scope，`currentBucket()` 即可拿到对应项目的有效设置。
- `requestRepoConfig(req)` 按请求里的 `repo`/`platform` 计算 `repoKey`，把该项目的覆盖合并到配置后再 `resolveProviderConfig`。
- `/context` 解析 origin 后：记录 `bucket.origin`，按 `repoKey` 合成 `bucket.settings` 与 provider（项目 `baseUrl` 覆盖优先于 origin 推导值）。
- 保存设置后重算：
  - 全局作用域变化：重算全部已有 bucket 的 `bucket.settings`（以及 `initialBucket`/`initialProvider`）。
  - 项目作用域变化：重算该项目的 `bucket.settings`；若有效 `baseUrl` 变化，更新 `bucket.provider` 并清掉 `bucket.client`（下次请求重建客户端）。

### 5.6 轮询定时器（按项目）

- 每个 bucket 独立排期：`scheduleBucketPoll(bucket)` 用 `bucket.settings.pollSeconds`（下限 15 秒）走 `setTimeout` 链，每次触发后按当前值重新排期。
- 设置保存改变了某个 bucket 的 `pollSeconds` 时，只重建该 bucket 的定时器；全局改动则全部重建。
- `ctx.effect` 清理时清掉所有 bucket 的定时器。

### 5.7 路由

| 路由 | 方法 | 请求 | 响应 |
|---|---|---|---|
| `/pr-review-api/settings` | GET | 可选 `?repo=&platform=&baseUrl=` 指明项目 | 见下 |
| `/pr-review-api/settings` | POST | `{ scope?: 'project' \| 'global', overrides: { ... } }` | 保存后的 GET 同形响应；非法 400 `bad-request`；写盘失败 500 |

GET 响应：

```json
{
  "ok": true,
  "project": {
    "key": "github:owner/repo",
    "platform": "github",
    "repo": "owner/repo",
    "originBaseUrl": "https://api.github.com",
    "overrides": {},
    "effective": { "<全部可编辑字段的有效值>": "..." }
  },
  "global": { "overrides": {}, "effective": { "<除 token 外全部配置的有效值>": "..." } }
}
```

- 请求未指明项目仓库时，`project` 为 `null`，只返回 `global`；此时 POST `scope: 'project'` → 400 `bad-request`。
- `project.effective` 包含只读的 `platform`、`repo` 与有效 `baseUrl`；`project.overrides` 只含该项目显式覆盖过的字段。
- `/pr-review-api/prs` 响应补 `autoPublish: settings.autoPublish === true` 与 `runTests: settings.runTests !== false`，所有开关取当前项目有效设置。

## 6. 设置弹窗（前端）

### 6.1 入口与组件

- `client.components.js`：`TopBar` 增加一个齿轮图标按钮（`iconOnly`，`ariaLabel`/`title` 用 i18n `settings`），放在刷新按钮旁；新增 `SettingsModal` 组件（复用 `prr-modal` 样式）。
- `SettingsModal`：
  - 打开时 `GET /pr-review-api/settings`（带 `withRepo` 查询参数）取当前项目与全局数据。
  - 顶部两个作用域页签：「当前项目（repo 名）」与「全局默认」；没有当前项目时只显示全局页签。
  - 项目页签顶部只读展示平台/仓库（来自 origin），其余按 §5.2 分「连接 / 审查行为 / 模型 / 上限与高级」四组渲染控件；全局页签同样分组，连接组多出 `platform`、`repo`。
  - 每个作用域各自维护草稿表单：切换页签不丢未保存草稿；底部「取消」「保存」保存当前页签作用域的草稿。
  - 保存只提交相对当前有效值有改动的字段（避免把继承自全局/默认的值固化成项目覆盖），`POST` 到 `/pr-review-api/settings`（带 `scope` 和 `overrides`）；成功关闭弹窗并刷新 `/prs`；失败保留弹窗并显示错误。
  - 数字字段提交前转为 `Number`；非法值由服务端 400 返回并展示。
- `client.workspace.js`：保存设置弹窗所需状态（打开标记、数据、草稿、busy、error），接到 `TopBar` 和 `SettingsModal`；保存成功后调用列表刷新。
- `client.i18n.js`：补中英文文案（标题、作用域页签、分组标题、字段名与说明、保存/取消、错误提示、结论页自动发布失败提示）。
- `client.core.js`：内嵌 CSS 补设置弹窗表单网格、开关、页签、分组标题、多行文本等样式。

## 7. 自动发布

### 7.1 触发点

- 在 `index.js` 的 `startAgentReview` 收尾处：轮次状态写为 `done`、记录 `finishedAt` 之后，调用 `maybeAutoPublish(record)`。
- 运行范围必须是该记录所属 bucket：在 `bucketScope.run(bucketOfRecord(record), ...)` 内执行（`publishReviewComment` 与 `ensureClient` 依赖当前 bucket）。
- 手动「立即审查」和轮询自动轮次都会走到同一收尾处。

### 7.2 规则

`maybeAutoPublish(record)`：

1. 当前 bucket 有效设置 `autoPublish !== true` → 直接返回。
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

## 8. 测试

- `tests/index.test.js`：
  - `Config`：`autoPublish` 默认 `false`，非布尔被拒。
  - 设置接口：GET 返回全局与当前项目有效值；POST（global / project）更新并立即生效；持久化到 `~/.dsh/pr-review/settings.json`；重启（重新 `apply`）后覆盖值仍在且优先级正确（项目 > 全局 > cordis > 默认）。
  - 校验：未知字段、`token`、项目作用域的 `platform`/`repo`、非法枚举、越界数字、无项目时写项目作用域返回 400 且不改内存、不写文件。
  - 写盘失败回滚（不可写路径模拟）。
  - 项目隔离：两个仓库 bucket 各自的项目覆盖互不影响；项目覆盖 `baseUrl` / `organizationId` / `projectId` 生效于该 bucket 的 provider；改项目 `baseUrl` 后 client 重建。
  - 项目 `pollSeconds` 独立排期/重建（fake timer 或排期行为断言）。
  - 自动发布：`done` 轮次且 `autoPublish` 开启时发布一条评论；已发布同版本不重复；`incomplete`/`error`、开关关闭、无结论时不发布；发布失败记录 `autoPublishError` 且不改变轮次状态；手动发布成功后清除错误；新轮次清除错误；项目覆盖 `autoPublish` 只影响该项目。
  - 轮询场景的 `done`（自动触发）也能自动发布。
- `tests/client.test.js`（如现有测试覆盖组件渲染/字符串）：补设置弹窗渲染、作用域页签、保存请求（带 scope）、TopBar 齿轮按钮、结论页自动发布失败提示的断言。

## 9. 文件清单

| 文件 | 改动 |
|---|---|
| `index.js` | `autoPublish` 配置；设置覆盖文件读写（global + projects）；`bucket.settings` 有效设置；`GET/POST /settings`；`maybeAutoPublish`；`autoPublishError` 生命周期；按 bucket 独立轮询定时器；`serializeReview` / `/prs` 字段；各配置读取点切到当前 bucket 有效设置 |
| `client.components.js` | TopBar 齿轮按钮、`SettingsModal`（作用域页签 + 表单） |
| `client.workspace.js` | 设置弹窗状态、请求、草稿、保存后刷新 |
| `client.views.js` / `client.conclusion.js` | 结论页自动发布失败提示 |
| `client.core.js` | 设置弹窗样式与页签、必要的请求辅助 |
| `client.i18n.js` | 中英文设置与错误文案 |
| `cordis.patch.yml` | `autoPublish: false` 与注释 |
| `README.md`、`README.zh-CN.md` | `autoPublish` 配置说明、可视化设置（全局/项目）说明 |
| `tests/index.test.js`、`tests/client.test.js` | 上述测试 |
