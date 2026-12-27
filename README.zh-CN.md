# dsh-pr-review-plugin

[English](README.md) | [简体中文](README.zh-CN.md)

面向 DeepSeek Harness Web UI 的 AI 拉取请求审查插件。插件监视 GitHub、GitLab、Gitea 系（Gitea / Forgejo / Codeberg）、Gitee 系（Gitee / GitCode / AtomGit）或阿里云 Codeup 仓库的 open PR，用当前 Harness 会话背后的模型审查新提交，并在主对话旁边的面板里呈现完整审查结果：报告、逐文件分析、多轮审查与最终结论。审查结论以普通 PR 评论发布，后续讨论在主对话里进行。

![审查面板：总览、逐文件审查发现，以及对话旁的面板入口](docs/images/panel-overview.zh.png)

![审查面板：diff 与逐段分析](docs/images/panel-diff.zh.png)

## 功能

- **按工作区识别仓库**：每个会话工作区的 git `origin` 决定仓库与平台（GitHub；GitLab；Gitea / Forgejo / Codeberg；Gitee / GitCode / AtomGit；Codeup）；面板只显示该仓库的 PR，切换工作区即切换对应的审查数据。
- **自动轮次**：插件后台轮询 open PR，出现新提交（head sha 变化）即自动开始新一轮审查（可用 `autoReview` 关闭）。
- **全量分析**：每轮审查由只读 Agent 完成；`autoAnalyze` 控制任务是否包含逐文件分析（默认包含）。关闭时只写总体报告与结论。变更文件较多时按 `autoAnalyzeMaxFiles`（默认 25）个文件一批依次分析：每批完成写回后再下发下一批，报告与结论等最后一批完成后写回（`autoAnalyzeMaxFiles: 0` 显式跳过逐文件分析）。复审轮次会按「上一轮 head → 本轮 head」的增量，只重新分析变更文件，未变更文件沿用上一轮分析与 finding。每份逐文件分析都带按 hunk 的逐段分析，在 diff 里点 hunk 即可查看。
- **审查面板**：会话内右侧边栏面板——总览 / 变更文件 / 结论三页导航。总览呈现对话状态（作者回复与跨轮对照）、改动概述、唯一一份审查发现清单与审查完备性；点击文件进入 diff 与逐文件分析；结论页承载最终结论、发布装配与已发布记录。列宽可拖动。
- **最终结论**：由只读 Agent 通过 `review_update_conclusion` 写回，带审查覆盖率（已分析 X/Y 文件）与版本号。报告/分析在结论之后更新时，面板标记结论过期；需要重审请开新一轮。面板上唯一的判定出口，总览不再显示初筛判定。**判定由 finding 派生**：任一 `block` finding → 阻塞，否则任一 `suggest` → 建议，零 finding → 通过；severity 只写在 finding 上，结论条目只引用 finding，不另存 verdict 或独立的阻塞/建议列表。
- **版本历史**：每个结论版本都保留，每轮审查有独立页签，历史轮次与旧版本随时可回看（只读）。
- **实现者反馈闭环**：自动读取实现者在上一轮审查评论后的回复原文并展示；下一轮复审时 Agent 用 `resolutions` 逐项写回「已修复 / 仍未解决 / 待定」并附证据，跨轮对照据此显示。
- **发布**：在结论页条目上直接勾选「纳入发布」，评论预览按勾选实时生成；发布弹窗只做最终确认（全文与冲突提示）。评论只追加、不覆盖，并标注被审 commit、轮次、结论版本与覆盖率。
- **对话集成**：主对话通过 `review_*` 工具读取和修改审查数据，面板实时刷新——说「第 1 条风险不成立」「把第 2 条建议改成阻塞项」，审查数据直接更新。

### 对话工具

读取：`review_list_prs`、`review_get`、`review_get_report`、`review_list_files`、`review_get_analysis`、`review_get_findings`、`review_get_diff`、`review_get_file`、`review_list_rounds`、`review_get_round`、`review_get_comments`

写入：`review_update_analysis`、`review_update_report`、`review_add_finding`、`review_update_finding`、`review_remove_finding`、`review_update_conclusion`、`review_update_diagram`（乐观锁保护），以及面板动作 `review_publish`、`review_get_links`。finding 是唯一事实源，severity 只有 `block` / `suggest`；总览、结论与发布评论的 verdict 都由 finding 派生。

变更图（`review_update_diagram`）只在审查 Agent 的任务要求出图时写入：改动是实质性的才出图，带变更的元素都要指向 PR diff 里真实存在的一行。面板里的「变更图」一节在「改动概述」与「审查发现」之间：三种图（architecture / sequence / erd）以原生 SVG 渲染，支持页签、悬停高亮、单击聚焦、缩放与拖拽，也可以「打开大图」在弹窗里查看；图下方是服务端派生的变更清单，点击可打开对应 diff。

审查 Agent 还可以用 `review_run_tests` 在 PR head 的临时 worktree 里运行项目测试（配置的 `testCommand`，或按仓库 manifest 探测），返回退出码、耗时和输出尾部；它不写审查数据，只用于在报 block 前复现。结果带一行判定：环境或依赖不可用时明确写「测试没有真正执行」，不能当成测试失败。

复审结论必须有证据：`fixed` / `still-open` 判定要带 `evidence`，写「路径:行」并附反引号里的真实代码片段（`still-open` 引用的行必须覆盖 finding 的行）；审查 Agent 报 `block` 时，`problem` 里也要写「路径:行」并贴出这几行里的代码。口径 / 取舍这类决策问题不能报 `block`，写成 `suggest`。证据不足会被拒写。

## 环境要求

- 已安装 DeepSeek Harness（DSH）Web UI，版本 0.3.0-rc.1 起、0.3 线内（见 `engines.dsh`；不满足时安装/启动会拒绝）。插件以 Cordis function-plugin 形式运行，模型调用走 Harness 的 `llm` 服务（无需单独 API key，默认用 Harness 当前模型，也可通过 `provider` / `model` 指定）。
- 本机装有 `git` 命令行，用于解析工作区的 `origin` remote。
- 受支持的代码平台（见[支持的代码平台](#支持的代码平台)）。Gogs、Bitbucket、SVN **不支持**。
- 代码平台的 token，需有读取 PR 与发布评论的权限。

## 支持的代码平台

插件按工作区连接一个代码平台。工作区的 `git origin` 决定用哪个平台；`platform` / `baseUrl` / `repo` 设置插件的默认目标（见[仓库如何选择](#仓库如何选择)）。

| 平台 | `platform` | origin 主机 | `baseUrl` 为空时 | 仓库格式 | token 来源 | CLI 登录 |
|---|---|---|---|---|---|---|
| GitHub | `github` | `github.com` | `https://api.github.com` | `owner/name` | `token`、`GITHUB_TOKEN`、`GH_TOKEN` | `gh` |
| GitLab | `gitlab` | 仅 `gitlab.com`；自建实例回退到 Gitea | `https://gitlab.com`（适配器补 `/api/v4`） | `group/subgroup/project` | `token`、`GITLAB_TOKEN`、`PR_REVIEW_TOKEN` | — |
| Gitea / Forgejo / Codeberg | `forgejo`（别名 `gitea`） | 自建 Gitea / Forgejo 主机、`codeberg.org` | 站点根，不带 `/api/v1`（适配器补上；留空时由工作区 origin 推导） | `owner/name` | `token`、`GITEA_TOKEN`、`FORGEJO_TOKEN`、`PR_REVIEW_TOKEN` | `tea` |
| Gitee | `gitee` | `gitee.com` | `https://gitee.com/api/v5`（也接受站点根） | `owner/name` | `token`、`GITEE_TOKEN`、`PR_REVIEW_TOKEN` | — |
| GitCode | `gitcode` | `gitcode.com`、`gitcode.net` | `https://api.gitcode.com/api/v5`（也接受站点根） | `owner/name` | `token`、`GITCODE_TOKEN`、`GITEE_TOKEN`、`PR_REVIEW_TOKEN` | — |
| AtomGit | `atomgit` | `atomgit.com` | `https://api.atomgit.com/api/v5`（也接受站点根） | `owner/name` | `token`、`ATOMGIT_TOKEN`、`GITEE_TOKEN`、`PR_REVIEW_TOKEN` | — |
| Codeup | `codeup` | `codeup.aliyun.com` | `https://openapi-rdc.aliyuncs.com` | `org/group/repo` | `token`、`CODEUP_TOKEN`、`YUNXIAO_TOKEN`、`PR_REVIEW_TOKEN` | — |

- `baseUrl` 字段本身默认空；表里写的是留空时适配器使用的值（Gitea / Forgejo 取工作区 origin）。
- `gitea` 与 `forgejo` 是同一套 Gitea API 的别名，共用一份缓存。
- GitCode 与 AtomGit 接受 `GITEE_TOKEN`，因为三者共用 Gitee v5 API。
- `tea` 登录适用于任意 Gitea 兼容主机，包括 Codeberg。
- Codeup 还需要 `organizationId`（留空取 `repo` 首段）和可选的 `projectId`（留空时调 API 解析）。
- 自建 Gitea / Forgejo 主机由 origin 识别。未匹配已知平台主机名的主机一律回退到 Gitea 适配器，包括自建 GitLab 与 GitHub Enterprise；面板会对它们使用 Gitea 接口，`platform: gitlab` 会在工作区 origin 识别后被覆盖。
- `platform: forgejo` 且 `baseUrl` 为空时，插件没有可轮询的地址，直到工作区 origin 提供一个；此间不会轮询。
- 本表与 `providers.js` 的平台映射一起维护，平台变更时两处同步更新。
- token 需有读取 PR 与发布评论的权限；私有仓库还需仓库读权限。

## 安装

本插件是一个 DSH 组合包，用官方 CLI 安装进 profile：

```sh
dsh plugin --profile <name> add github:modouai/dsh-pr-review-plugin
```

需要锁定实际运行的代码时，在地址后加 tag 或 commit（`…#<tag-or-sha>`）。包已发布到 npm，也可以按包名安装：`dsh plugin --profile <name> add @modouai/dsh-pr-review`。安装本地 checkout 则传路径：`dsh plugin --profile <name> add ./dsh-pr-review-plugin`（先在 checkout 里执行 `pnpm install`，链接安装保留各自独立的 `node_modules`）。

启动 Harness 之前，先为你的平台准备 token：环境变量、配置里的 `token`，或 GitHub / Gitea 的 CLI 登录（见[支持的代码平台](#支持的代码平台)）。GitLab、Gitee 系与 Codeup 用 `token` 或环境变量，没有 CLI 登录。工作区是 git 仓库时不需要填仓库；origin 会决定仓库与平台。

验证层，再启动 Harness：

```sh
dsh --profile <name> --dump-config   # 应出现 "# == @modouai/dsh-pr-review" 层
dsh --profile <name>
```

启动后 host 会打印 `[pr-review] ready: …`，带当前平台与 API 地址。包自带默认配置（[`cordis.patch.yml`](cordis.patch.yml)）；默认目标与其余键见[配置](#配置)。

## 配置

### 配置文件在哪

插件是 DSH 加载器树里的一行。默认配置由包内 [`cordis.patch.yml`](cordis.patch.yml) 提供，同时声明在插件的 `Config` schema 里。加载器按 schema 校验取值、补齐缺省字段后才启动插件；超出 schema 的取值（例如 `pollSeconds: 5`、`platform: svn`）会在加载时被拒绝。

改配置时，编辑所装 profile 的 patch 层（默认位置）：

```text
~/.dsh/profiles/<name>/cordis.patch.yml
```

文件顶层是 YAML 数组。保留这一行（`dsh plugin add` 会写入）：

```yaml
- id: pr-review
  name: '@modouai/dsh-pr-review'
  config:
    platform: forgejo
    baseUrl: ''
    repo: ''
    token: ''
    organizationId: ''
    projectId: ''
    pollSeconds: 60
    autoReview: true
    autoAnalyze: true
    autoAnalyzeMaxFiles: 25
    autoDiagram: true
    runTests: true
    testCommand: []
    testTimeoutMs: 300000
    testOutputChars: 20000
    commentLanguage: zh
    provider: ''
    model: ''
    reasoningEffort: 'off'
    maxDiffCharsPerFile: 14000
```

patch 会**整体替换**该行的 `config`。没写的键回落到 schema 默认值（即上面的取值），不会与包内行合并。改的时候从完整块复制，只动需要的键。

改完重启 Harness：host 侧（`index.js`、`providers.js`、`llm.js`）不热加载。启动前检查合并结果：

```sh
dsh --profile <name> --dump-config
```

### 仓库如何选择

仓库选择以工作区为准：

- 会话工作区是配置了 `origin` 的 git 仓库时，由该 remote 决定仓库与平台。主机映射见[支持的代码平台](#支持的代码平台)；未识别主机回退到 Gitea API。
- 切换工作区即切换当前仓库、PR 列表与缓存。
- `platform`、`baseUrl`、`repo` 只在工作区解析出仓库之前使用：显式填写时，host 在后台轮询该目标。工作区挂上后，以它的 origin 为准，面板跟随工作区。

工作区不是 git 仓库时不会激活任何仓库：面板显示工作区错误，不会回退到默认目标。自建 GitLab 与 GitHub Enterprise 的 origin 不会被识别为对应平台，见[支持的代码平台](#支持的代码平台)。

### 连接配置

| 字段 | 取值 | 默认 | 作用 |
|---|---|---|---|
| `platform` | `github`、`gitea`、`forgejo`、`gitlab`、`gitee`、`gitcode`、`atomgit`、`codeup` | `forgejo` | 默认目标使用的 API 家族。`gitea` 与 `forgejo` 是同一套 Gitea API 的别名；`gitee`、`gitcode`、`atomgit` 共用一个适配器。 |
| `baseUrl` | URL 或空 | 空 | 默认目标主机。留空时使用[支持的代码平台](#支持的代码平台)里的平台默认值；Gitea / Forgejo 的默认值即工作区 origin。 |
| `repo` | `owner/name` 或空 | 空 | 默认目标仓库。GitLab 支持子组（`group/subgroup/project`）；Codeup 用 `org/group/repo`。留空表示按工作区 origin 识别。 |
| `organizationId` | 字符串或空 | 空 | 仅 Codeup：组织 ID。留空取 `repo` 首段（工作区提供时即 origin 路径）。 |
| `projectId` | 字符串或空 | 空 | 仅 Codeup：数值项目 ID。留空时用组织 ID + 仓库路径调 Codeup API 解析。 |
| `token` | token 字符串或空 | 空 | 显式 token。留空回退环境变量；GitHub 与 Gitea / Forgejo 还会尝试 CLI 登录（见下）。 |

### 审查行为

| 字段 | 取值 | 默认 | 作用 |
|---|---|---|---|
| `pollSeconds` | 数字，≥ 15 | `60` | 轮询 open PR 的间隔，也决定新提交多久被发现；最小 15 秒。 |
| `autoReview` | 布尔 | `true` | PR 首次出现或 head sha 变化时自动开启一轮审查。设为 `false` 后只在点「立即审查」时审查。失败的轮次 5 分钟后重试。 |
| `autoAnalyze` | 布尔 | `true` | Agent 任务是否包含逐文件分析；关闭时 Agent 只写总体报告与结论。 |
| `autoAnalyzeMaxFiles` | 数字，≥ 0 | `25` | 每批逐文件分析覆盖的变更文件数。超过此值时按批依次分析：每批下发本批文件清单与匹配的规则包，写回后再进入下一批，报告与结论在最后一批后写回。`0` 表示跳过逐文件分析，只写总体报告与结论。 |
| `autoDiagram` | 布尔 | `true` | 审查轮次是否自动出变更图。关闭之后开始的轮次既不要求审查 Agent 出图，也不下发变更图数据。 |
| `autoPublish` | 布尔 | `false` | 审查轮次 `done` 且写回新结论后自动发布一条 PR 评论（全部非隐藏条目）；同轮同版本不重复发布，失败记录在结论页错误提示中。 |
| `runTests` | 布尔 | `true` | 是否允许审查 Agent 跑测试；关闭后 `review_run_tests` 直接拒绝。 |
| `testCommand` | 字符串数组 | `[]` | 显式测试命令（argv 数组，不经 shell），如 `["cargo", "test"]`；为空时按仓库 manifest 探测。 |
| `testTimeoutMs` | 数字，≥ 1000 | `300000` | 单次测试超时毫秒数；超时杀整个进程组。 |
| `testOutputChars` | 数字，≥ 1000 | `20000` | stdout、stderr 各保留尾部这么多字符。 |
| `commentLanguage` | `zh`、`en` | `zh` | 发布评论的语言（固定标签、标题、附录、署名行），也是内置提示词要求模型使用的输出语言：逐文件分析、最终结论、讨论回答、反馈解析。默认 `zh`，英文仓库需要显式设置 `commentLanguage: en`。语言只在生成时生效，已生成的内容不会被重写。 |

运行测试会以当前用户权限执行 PR 的测试代码。v1 的边界只有临时 worktree、无 shell、环境变量清洗、超时和单并发，没有网络/文件系统沙箱；不想跑测试的仓库设 `runTests: false`。临时 worktree 会复用工作区里已装好的依赖（软链 `node_modules`，含两级子包），探测到的命令因此能真正跑起来；只有两边 lockfile 一致时才软链。测试进程可以透过软链写主工作区的依赖，跑不可信 PR 前请确认接受这一点。工作区没有依赖时，结果会明确写「测试没有真正执行」，不能当成测试失败。

插件配置是全局默认；面板顶部的齿轮按钮可以打开设置弹窗，按「当前项目（仓库）」或「全局默认」修改除 `token` 外的全部配置。可视化设置保存在 `~/.dsh/pr-review/settings.json`，优先级为：项目覆盖 > 全局覆盖 > `cordis.patch.yml` > 默认值；项目覆盖可覆盖该仓库的 `baseUrl`、`organizationId`、`projectId` 等参数。项目作用域里 platform 与 repo 由 origin 决定、只读展示；baseUrl 留空表示跟随工作区 origin。`token` 仍只从插件配置、环境变量或 CLI 登录读取，不写入设置文件。

### 模型与上限

| 字段 | 取值 | 默认 | 作用 |
|---|---|---|---|
| `provider` / `model` | 字符串或空 | 空 | 两个都填才生效；否则用 Harness 当前默认模型。只填一个也回落到默认模型。 |
| `reasoningEffort` | `off`、`low`、`high`、`max` | `off` | 审查 Agent 会话的思考档位。模型不支持该档位时，插件去掉档位重试。 |
| `reviewCoverageRetries` | 数字，0-5 | `2` | 缺口补齐的 follow-up 次数上限。 |
| `maxDiffCharsPerFile` | 数字，≥ 1000 | `14000` | `review_get_diff` 单次返回的 diff 字符数上限；为匹配工具结果裁剪阈值，单次实际最多约 7000 字符，超出部分用 `offset` 分页读取。 |

### token 读取顺序

第一个非空值生效：

| 平台 | 读取顺序 |
|---|---|
| `github` | `config.token` → `GITHUB_TOKEN` → `GH_TOKEN` → `gh auth login` |
| `gitea` / `forgejo` | `config.token` → `GITEA_TOKEN` → `FORGEJO_TOKEN` → `PR_REVIEW_TOKEN` → `tea` 登录 |
| `gitlab` | `config.token` → `GITLAB_TOKEN` → `PR_REVIEW_TOKEN` |
| `gitee` | `config.token` → `GITEE_TOKEN` → `PR_REVIEW_TOKEN` |
| `gitcode` | `config.token` → `GITCODE_TOKEN` → `GITEE_TOKEN` → `PR_REVIEW_TOKEN` |
| `atomgit` | `config.token` → `ATOMGIT_TOKEN` → `GITEE_TOKEN` → `PR_REVIEW_TOKEN` |
| `codeup` | `config.token` → `CODEUP_TOKEN` → `YUNXIAO_TOKEN` → `PR_REVIEW_TOKEN` |

token 需有读取 PR 与发布评论的权限；私有仓库还需仓库读权限。

CLI 登录只覆盖 GitHub（`gh`）与 Gitea / Forgejo（`tea`）；GitLab、Gitee、GitCode、AtomGit、Codeup 只从 `config.token` 或对应环境变量读取。

优先用环境变量或 CLI 登录，不要把 token 写进 `cordis.patch.yml`：该文件是明文。插件不会把 token 写进审查缓存。

### 配置示例

**跟随工作区（默认）**：仓库键留空，token 走环境变量：

```sh
export GITEA_TOKEN=...     # Gitea / Forgejo
export GITHUB_TOKEN=...    # GitHub
export GITLAB_TOKEN=...    # GitLab
export GITEE_TOKEN=...     # Gitee；也是 GitCode / AtomGit 的回退
export GITCODE_TOKEN=...   # GitCode（可选覆盖）
export ATOMGIT_TOKEN=...   # AtomGit（可选覆盖）
export CODEUP_TOKEN=...    # Codeup（也认 YUNXIAO_TOKEN）
```

**固定 Gitea / Forgejo 仓库**：用于在工作区挂上之前先轮询；git 工作区仍会把面板切到自己的 origin：

```yaml
- id: pr-review
  name: '@modouai/dsh-pr-review'
  config:
    platform: forgejo
    baseUrl: https://git.example.com
    repo: acme/portal
    token: ''
    pollSeconds: 60
    autoReview: true
    autoAnalyze: true
    autoAnalyzeMaxFiles: 25
    autoDiagram: true
    runTests: true
    testCommand: []
    testTimeoutMs: 300000
    testOutputChars: 20000
    commentLanguage: zh
    provider: ''
    model: ''
    reasoningEffort: 'off'
    maxDiffCharsPerFile: 14000
```

**固定 GitHub 仓库**：`platform` 用 `github`，`baseUrl` 填 GitHub API 根：

```yaml
- id: pr-review
  name: '@modouai/dsh-pr-review'
  config:
    platform: github
    baseUrl: https://api.github.com
    repo: acme/portal
    token: ''
    pollSeconds: 60
    autoReview: true
    autoAnalyze: true
    autoAnalyzeMaxFiles: 25
    autoDiagram: true
    runTests: true
    testCommand: []
    testTimeoutMs: 300000
    testOutputChars: 20000
    commentLanguage: en
    provider: ''
    model: ''
    reasoningEffort: 'off'
    maxDiffCharsPerFile: 14000
```

**固定 GitLab 仓库**：`baseUrl` 填实例根，子组写进 `repo`：

```yaml
- id: pr-review
  name: '@modouai/dsh-pr-review'
  config:
    platform: gitlab
    baseUrl: https://gitlab.com
    repo: group/subgroup/project
    token: ''
    pollSeconds: 60
    autoReview: true
    autoAnalyze: true
    autoAnalyzeMaxFiles: 25
    autoDiagram: true
    runTests: true
    testCommand: []
    testTimeoutMs: 300000
    testOutputChars: 20000
    commentLanguage: en
    provider: ''
    model: ''
    reasoningEffort: 'off'
    maxDiffCharsPerFile: 14000
```

该示例面向 `gitlab.com`；自建 GitLab 的 origin 不会被识别，会回退到 Gitea 适配器。不要依赖 `platform: gitlab` 覆盖：工作区 origin 识别后会覆盖它。

**固定 Codeup 仓库**：`repo` 用 `org/group/repo`；`organizationId` 留空取首段，`projectId` 留空时由 Codeup API 解析：

```yaml
- id: pr-review
  name: '@modouai/dsh-pr-review'
  config:
    platform: codeup
    baseUrl: https://openapi-rdc.aliyuncs.com
    repo: <organizationId>/<group>/<repo>
    organizationId: ''
    projectId: ''
    token: ''
    pollSeconds: 60
    autoReview: true
    autoAnalyze: true
    autoAnalyzeMaxFiles: 25
    autoDiagram: true
    runTests: true
    testCommand: []
    testTimeoutMs: 300000
    testOutputChars: 20000
    commentLanguage: zh
    provider: ''
    model: ''
    reasoningEffort: 'off'
    maxDiffCharsPerFile: 14000
```

`repo` 用 `org/group/repo` 形式时，`organizationId` 显式填写会覆盖首段；其余部分作为仓库路径。

**固定 Gitee 系仓库**：`platform` 用 `gitee`、`gitcode` 或 `atomgit`；`baseUrl` 填站点根或对应 API 根；`repo` 仍是 `owner/name`。

**降低开销与等待**：少轮询、只在手动点「立即审查」时审查、少送 diff。以下键放进该行的 `config:`：

```yaml
    pollSeconds: 180
    autoReview: false
    autoAnalyze: false
    reasoningEffort: 'off'
    maxDiffCharsPerFile: 8000
```

**更充分的审查**：给报告与结论更多思考预算，并让结论自动跟上：

```yaml
    reasoningEffort: high
    autoAnalyzeMaxFiles: 50
```

后两段是局部片段：没写的键保持默认值。编辑完整行时，把这些键并进完整块。

## 使用

1. 在会话里点头部的「审查 PR」按钮（空会话点输入框下方的「审查 PR」卡片）。
2. 顶部选择 PR；`autoReview` 开启时首轮审查在后台自动开始，关闭时点「立即审查」。
3. 总览页看改动概述、审查发现与完备性；左栏点文件进入明细页查看 diff 与逐文件分析；`autoAnalyze` 开启时文件在后台陆续分析，批次未跑完时点开文件可能仍显示未分析；关闭时点开文件才开始分析。点 hunk 看逐段讲解；需要时切换完整文件视图。
4. 在主对话里继续讨论——例如「第 1 条风险不成立」「把第 2 条建议改成阻塞项」——审查数据直接更新。
5. 左栏「结论」入口进入结论页；结论由只读 Agent 通过 `review_update_conclusion` 写入。报告之后有更新时结论会标记过期，需要重审请开新一轮。
6. 在结论条目上勾选「纳入发布」，展开「评论预览」确认 Markdown 后点「发布」。每轮追加一条新评论，不覆盖历史。
7. 顶部轮次页签可回看历史轮次与旧版结论（只读）。
8. 实现者在上一轮审查评论下回复后，点「检查实现者反馈」（面板打开时每 2 分钟也会自动检查一次）查看回复原文；下一轮复审会把这些回复映射为逐项 `resolutions`（已修复 / 仍未解决 / 待定，附证据），并显示跨轮对照。新提交会开启下一轮。

## 数据位置

审查结果按仓库缓存在 `~/.dsh/pr-review/<platform>-<repo>.json`（`gitea` 与 `forgejo` 共用 `forgejo` 前缀，两个名字读同一份缓存）。所有结论版本与轮次历史都在缓存里，重启后仍可查看；diff 与文件内容按需重新拉取。

每条记录只有一份实时 finding 列表（`findings` 数组）；逐文件分析不引用 finding id，轮次快照则保存 findings 的冻结副本（连同 report、conclusion、verdict、coverage 与 resolutions），历史不会被实时列表改变。severity 只在 finding 上（`block` / `suggest`），verdict、fileVerdicts、coverage、delta 与历史快照的 `view` 全部由服务端派生后下发，客户端不做推导。

缓存格式已随 finding 单一事实源升级：加载时只接受新形状（`findings` / `analyses` / `rounds` 都是数组），旧形状记录直接忽略（等同未审查），下次轮询会按新 head 重新审查；不做旧字段映射，也没有迁移分支。

## 说明

- 升级插件：浏览器侧（`client.js` 及其 `client.<area>.js` 区域 chunk）热加载；host 侧（`index.js` / `providers.js` / `llm.js`）需重启 Harness 生效。改动 chunk 后先运行 `pnpm stamp` 再测试（见[开发](#开发)）。
- PR 列表只显示最近更新的 20 个 open PR；更早的存在时面板会明确提示。
- 缓存采用「临时文件 + 改名」原子写入。缓存读取失败时，插件把原文件另存为 `<文件名>.corrupt-<时间戳>` 而不是覆盖，并在面板提示。
- 发布的评论带插件署名行，语言跟随 `commentLanguage`；模型写出的正文同样跟随。
- 评论超出平台 60000 字符上限时依次收缩：先精简附录、再省略条目，截断处会指向审查面板查看完整内容。

## 开发

浏览器侧是薄入口（`client.js`）+ 若干区域 chunk（chunk：按区域拆分的浏览器侧脚本文件，形如 `client.<area>.js`）。Harness 客户端加载器按包解析一个模块，并把每个 `require.async('./client.<area>.js')` 脚本放在独立作用域里执行，所以各区域是真正的模块——没有打包器，也没有构建步骤：

| 文件 | 内容 |
|---|---|
| `client.js` | 注册、chunk 加载、装配、slot 注册 |
| `client.i18n.js` | 界面文案与 locale |
| `client.core.js` | host API、审查记录辅助、渲染原语、样式、跨区域单例 |
| `client.components.js` | 顶栏、轮次条、版本控件、列表 |
| `client.conclusion.js` | 结论/反馈/覆盖率渲染、markdown |
| `client.preview.js` | 发布预览弹窗 |
| `client.hooks.js` | 有状态的工作区 hook |
| `client.views.js` | 文件列表、diff 视图、总览、diff 内容区 |
| `client.workspace.js` | 工作区容器、布局、dock、浮层 |
| `client.sidebar.js` | 右侧栏标签页 |
| `client.entries.js` | 会话头部与空状态的入口胶囊 |

宿主只根据入口文件推导包 revision，而所有区域 chunk 的 URL 都带这个 revision，因此改动 chunk 后要运行 `pnpm stamp`（戳：把各 chunk 的内容哈希写进入口注释），否则浏览器可能继续使用缓存中的旧 chunk。`pnpm test` 会在戳过期时失败，并提示运行 `pnpm stamp`。

以下命令在仓库根目录执行，需先 `pnpm install`：

```sh
pnpm test    # 区域 chunk 契约 + 戳校验 + 单元测试
pnpm stamp   # 改动 chunk 后重写入口里的戳，然后提交 client.js
```

### 基准与回放

`benchmark.js` 从本地审查缓存或脱敏 fixture 计算质量代理指标（finding 精确率代理、覆盖率、失败率、已修复判定率、重复上报已否决、平均耗时），并对比两组结果：

```sh
node scripts/benchmark.js summarize [~/.dsh/pr-review/<slug>.json ...]
node scripts/benchmark.js extract [cache.json ...] --out fixture.json   # 脱敏导出 fixture（去掉仓库/PR 文案，URL 与邮箱替换为占位符）
node scripts/benchmark.js compare baseline.json candidate.json          # 输出指标对比表
```

不传文件时 `summarize` / `extract` 读取 `~/.dsh/pr-review/` 下的全部缓存；`benchmarks/sample-fixture.json` 是 fixture 形状示例。指标口径见 `benchmark.js` 顶部注释：`precisionProxy` 以人工 dismissed 墓碑为负例、当前 findings 为未决样本，是代理指标而非标注真值。

## License

[MIT](LICENSE)
