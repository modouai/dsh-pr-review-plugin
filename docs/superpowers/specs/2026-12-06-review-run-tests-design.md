# 审查 Agent 跑测试：`review_run_tests`

日期：2026-12-06
状态：已实现，待实机验证
关联：`2026-11-22-agent-driven-review-design.md`（只读审查 Agent 与工具面边界）；`2026-12-05-overview-change-diagram-design.md`（同一分支的变更图 host 侧）

## 1. 背景与问题

审查 Agent 现在只能读代码和测试，不能执行。实机测试里出现了一条与源码/测试不符的 block 主张：模型按代码形态推断失败路径，没有先确认现有测试是否已经覆盖。提示里已经加了「先复现再下结论」，但只读 Agent 无法真的复现，只能读测试和走调用链。

目标：让审查 Agent 在报 block 前能真的跑相关测试，并把结果作为 finding 的证据之一。

## 2. 目标

1. 新增工具 `review_run_tests`：在 PR head 的临时 worktree 里运行项目测试，返回退出码、耗时和输出尾部。
2. 命令由插件控制：优先用 profile 配置的 `testCommand`，没有配置时按仓库 manifest 自动探测；Agent 只能传一个受限的测试过滤串，拿不到通用 shell。
3. 执行有边界：超时杀进程组、输出截断、环境变量清洗、同一 PR 单并发、轮次取消时杀掉在跑的测试。
4. 测试运行不改审查数据：只记审计，不 bump revision。
5. 提示要求报 block 前先跑测试；跑不了时不得断言测试覆盖或测试会红。

## 3. 非目标

- 给 Agent 通用 shell / bash / PowerShell。
- 并行跑多套测试；跨轮缓存测试结果。
- 把测试结果发布到 PR 评论或写进结论快照。
- 安装依赖：head worktree 是全新检出，Node/Python 仓库可能缺依赖；需要装依赖的仓库由 `testCommand` 指向仓库内的 wrapper 脚本。
- OS 级沙箱（网络/文件系统隔离）。v1 的边界只有临时 worktree、无 shell、环境变量清洗、超时和单并发；后续可加 macOS `sandbox-exec`。

## 4. 总体流程

```
审查 Agent 判断某条路径可能有问题
  → 调用 review_run_tests（可选 filter）
  → host：校验会话与轮次 → 解析命令（配置 / 探测）
  → 在 record.reviewCwd（PR head 临时 worktree）spawn 配置的 argv
  → 收集 stdout/stderr 尾部，超时杀进程组
  → 返回退出码/耗时/输出；记一条审计（不 bump revision）
  → Agent 读输出后再决定是否写 block
```

## 5. 配置

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `runTests` | boolean | `true` | 总开关。关闭时工具返回「测试执行已关闭」 |
| `testCommand` | string[] | `[]` | 显式 argv，如 `["cargo", "test"]`；不经 shell |
| `testTimeoutMs` | number | `300000` | 超时毫秒数，最小 1000；超时杀整个进程组 |
| `testOutputChars` | number | `20000` | stdout、stderr 各保留尾部这么多字符 |

`testCommand` 非空时直接使用；为空时按 §6 探测。显式命令优先于探测。

## 6. 命令探测

在 `record.reviewCwd`（PR head worktree 根目录）按顺序检查：

| 条件 | 命令 |
|---|---|
| `Cargo.toml` | `cargo test` |
| `go.mod` | `go test ./...` |
| `package.json` 且 `scripts.test` 非空 | 按锁文件选包管理器：`pnpm-lock.yaml` → `pnpm test`；`yarn.lock` → `yarn test`；`bun.lockb` / `bun.lock` → `bun run test`；否则 `npm test` |
| `pyproject.toml` / `pytest.ini` / `setup.cfg` | `python3 -m pytest` |
| 都没有 | 返回「未配置测试命令，且无法从仓库 manifest 探测」 |

探测只读 manifest，不执行任何安装脚本。

## 7. 工具 `review_run_tests`

| 参数 | 类型 | 约束 |
|---|---|---|
| `number` | integer | 可选，同其他工具 |
| `filter` | string | 可选，≤120 字符，只允许 `A-Z a-z 0-9 _ . / : -`；作为单个 argv 追加到命令末尾 |

执行规则：

1. `requireToolReview`。
2. 调用方必须是本记录当前的 runner 会话（审查运行 `record.run.agentSessionId`）；否则 `CONFLICT`，文案「测试只能由审查 Agent 在本轮审查轮次内运行」。
3. `runTests === false` → `CONFLICT`「测试执行已关闭（runTests: false）」。
4. `record.reviewCwd` 为空 → `CONFLICT`「测试只能在审查轮次内运行（当前没有 PR head 工作区）」。
5. `filter` 不合法 → `INVALID_ARGS`，指出允许的字符集与长度。
6. 解析命令；解析不到 → `INVALID_ARGS`「未配置测试命令，且无法从仓库 manifest 探测」。
7. 同一 PR 已有测试在跑 → `CONFLICT`「已有测试在运行，等它结束再试」。
8. `spawn` 执行；环境变量清洗；超时杀进程组；输出尾部截断。
9. 记一条审计（不 bump revision），返回结果文本。

返回文本包含：命令、cwd、filter、退出码、耗时、是否超时/截断、stdout 尾部、stderr 尾部。命令与路径原样返回，便于 Agent 判断；不回传环境变量。

## 8. 执行与取消

- `spawn(command[0], [...command.slice(1), ...filter], { cwd, env, stdio: ['ignore','pipe','pipe'], detached: true })`，不经 shell。
- POSIX 下 `detached: true` 建立进程组，超时 `kill(-pid, 'SIGKILL')`；Windows 下 `taskkill /PID <pid> /T /F`。
- `testTimeoutMs` 到点或 `exec.signal` 中止时杀进程组，结果标记 `timedOut` / `signal`。
- 同一 PR 同时只允许一个测试进程；`activeTestRuns` 按 PR 编号登记。
- `runAgentReview` 的 `finally` 在清理 worktree 前先 `stopTestRun(record.number)`，避免清理时仍有子进程占用目录。
- 进程退出码、`signal`、`durationMs` 一并返回；`spawn` 失败（命令不存在）作为正常结果返回（`exitCode: null`，错误文本在 `stderr`），不抛异常。

## 9. 环境变量清洗

复制 `process.env` 后删除匹配以下任一条件的键：

- 名称为 `AWS_*`、`GITHUB_*`、`GITLAB_*`、`GH_*`；
- 名称含 `TOKEN`、`SECRET`、`PASSWORD`、`PASSWD`、`API_KEY`、`PRIVATE_KEY`、`CREDENTIAL`、`AUTH`、`SESSION`、`COOKIE`（不区分大小写）。

保留 `PATH`、`HOME`、`TMPDIR`、`LANG`、`LC_ALL`、`CARGO_HOME`、`RUSTUP_HOME`、`GOPATH` 等工具链需要的变量。清洗只降低泄露面，不是沙箱。

## 10. 提示

`review-runner.js` 的逐文件分析规则与 `prompts/fragments/review-framework.md` 的「先复现再下结论」改为：

- 报 block 前先调用 `review_run_tests` 跑相关测试（可带 `filter`）；先读相关测试确认覆盖面。
- 工具返回失败、超时、未配置或已关闭时，不要声称「测试覆盖不到」或「测试会红」；把实际输出作为依据写进 `problem`，或降级为 suggest / 不报。
- 只凭代码形态推断、走不通触发路径的怀疑不写 block。

`READONLY_AGENT_PROMPT` 增加一句：可以用 `review_run_tests` 运行测试（只读执行，不改审查数据）；测试失败不等于 finding 成立，先看输出。

## 11. 安全与风险

- PR 的测试代码会以当前用户权限在本机执行。v1 没有网络/文件系统沙箱；临时 worktree、无 shell、环境变量清洗、超时、单并发只是降低风险，不是隔离。
- 自动探测意味着只要仓库有 manifest，默认会执行 PR 测试；不想跑的仓库设 `runTests: false`。
- 过滤串只允许安全字符集，避免参数注入；命令本身来自配置或固定探测表，不来自 PR。
- 测试产物写在临时 worktree，随轮次结束清理。

## 12. 测试策略

- `tests/test-runner.test.js`（新）：`validateTestFilter`、`sanitizeTestEnv`、`detectTestCommand`（各 manifest 与锁文件组合）、`resolveTestCommand`（配置优先）、`runTestCommand`（成功、超时杀进程、输出截断、spawn 失败、signal 中止）用 fake spawn。
- `tests/index.test.js`：工具注册；非 runner / 轮次外 / 关闭 / 非法 filter / 未配置的拒绝；成功写入审计但不 bump revision；并发拒绝；取消轮次杀进程（宿主 dispose → runner.cancel → finally → stopTestRun，fake child 记录 kill）。
- `tests/review-runner.test.js`：任务提示含「先调用 review_run_tests」与失败时不断言测试结论。
- `tests/prompts.test.js`：框架片段含更新后的「先复现」规则。
- 全量 `node scripts/stamp.js --check && node --test tests/*.test.js`。

## 13. 文档与配置

- `README.md` / `README.zh-CN.md`：工具清单加 `review_run_tests`；配置表加四个字段；安全说明一段（PR 测试代码会执行、如何关闭、如何配 wrapper）。
- `cordis.patch.yml`：加默认值与注释。
- `package.json`：`files` 加 `test-runner.js`。
- 设计文档本篇；计划 `docs/superpowers/plans/2026-12-06-review-run-tests.md`。

## 14. 验收标准

1. 配置 `testCommand` 时按 argv 运行并返回结果；未配置时按 manifest 探测；探测不到时明确拒绝。
2. 非当前 runner 会话、轮次外、`runTests: false`、非法 filter 均被拒绝，且记录不变。
3. 超时杀进程组并标记 `timedOut`；输出按 `testOutputChars` 截断；同一 PR 并发被拒；轮次取消会杀掉在跑的测试。
4. 审计记录测试运行，但 revision 不变。
5. 提示要求报 block 前先跑测试，并禁止在测试不可用时断言测试结论。
6. 全量测试通过；README、配置、设计文档同步。

## 15. 模块边界

| 文件 | 变化 |
|---|---|
| `test-runner.js`（新） | 纯函数：过滤串校验、环境清洗、命令探测/解析、结果格式化；`runTestCommand` 接受可注入的 spawn |
| `index.js` | 配置四字段、`review_run_tests` 工具、活动进程登记与取消、审计不 bump revision、轮次清理钩子 |
| `review-runner.js` | 逐文件规则与只读 Agent 提示提及测试工具 |
| `prompts/fragments/review-framework.md` | 「先复现」规则更新 |
| `README.md`、`README.zh-CN.md`、`cordis.patch.yml`、`package.json` | 配置、工具清单、安全说明、文件清单 |
| `tests/test-runner.test.js`（新）、`tests/index.test.js`、`tests/review-runner.test.js`、`tests/prompts.test.js` | 覆盖上述行为 |

## 16. 已知局限

- 没有 OS 级沙箱：PR 测试代码可以访问当前用户可访问的文件和网络；`runTests: false` 是唯一的不执行保证。
- Node/Python 临时 worktree 不安装依赖，自动探测的 `npm test` / `pytest` 可能因缺依赖失败；工具原样返回失败，Agent 不得据此下结论。
- 测试结果不缓存，也不进入发布评论；同一轮重复调用会重新运行。
