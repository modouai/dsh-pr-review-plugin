#### 安全

- `pull_request_target` 与 `actions/checkout` 一起使用时是否引用了 PR head 代码（会以写权限运行不可信代码）
- secrets 是否被打印到日志（如 `echo ${{ secrets.X }}`）；只应通过 `env:` 传给需要的步骤
- `permissions` 是否最小权限；`write-all` 或缺少 `permissions` 应指出
- 第三方 action 是否锁定到完整 commit SHA（`actions/*` 可接受 `v4` 之类 tag）
- `${{ github.event.* }}` 等表达式直接用在 `run:` 里的脚本注入，应改经环境变量传入
- 工作流里硬编码的 token / 密码 / API key

#### 正确性

- 需要 git 历史（tag、merge-base、changelog）时 `actions/checkout` 是否设置 `fetch-depth: 0`
- `if:` 条件是否用对了事件（`pull_request` / `pull_request_target`），布尔表达式是否加引号
- matrix 是否覆盖必要平台；`fail-fast: true` 时所有矩阵腿是否都必须成功
- 自托管 runner 上的多行 `run:` 是否显式指定 `shell`
- `needs:` 引用是否对应真实 job id、是否成环
- action input 名称拼写错误（会被静默忽略）

#### 可靠性

- 缺少 `timeout-minutes`；没有 `concurrency` 控制；依赖安装没有缓存
- 已弃用语法（`set-output`、`save-state`、`::set-output`）
- `continue-on-error` 与 `|| true` 是否掩盖了真实失败
- 容器镜像使用 `latest` 标签
