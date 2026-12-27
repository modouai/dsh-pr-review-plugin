#### 错误、panic 与契约

- 被忽略、覆盖或转成默认值的错误（有意的 best-effort 操作除外，需要能从上下文判断是安全的）
- `fmt.Errorf` 用 `%v` 丢失原错误身份（调用方需要 `errors.Is` / `errors.As` 时应保留 `%w`）
- 请求、worker、库或清理路径里的 `panic` / `log.Fatal` / `os.Exit`（能返回错误的情况）
- `defer` 清理覆盖主错误、丢掉有意义的 `Close` / `Commit` / `Rollback` 错误

#### nil、接口与值语义

- 类型化的 nil 指针 / map / slice / channel / error 装进非 nil 接口，后续当「不存在」判断
- 写入 nil map、使用 nil channel（永久阻塞）、解引用可能为 nil 的指针
- 首次使用后复制含 `sync.Mutex` / `RWMutex` / `Once` / `Pool` / `atomic` 的值（值接收者、赋值、返回、append、map 值）
- 值接收者只改了副本，调用方以为共享状态被更新（结构体含 map / slice / 指针 / 锁时）
- 用 `sync.Once` 做需要失败重试的工作（`Once.Do` 不因闭包报错而重试）

#### context、goroutine 与取消

- 请求链路里使用 `context.Background()` / `TODO()`，本该继承调用方的 deadline / 取消 / 追踪
- `context.Context` 存进结构体或换成自定义接口（应作为第一个参数显式传递）
- `WithCancel` / `WithTimeout` / `WithDeadline` 的 cancel 未在不再需要时调用
- 请求 / worker 链路上可能阻塞的 IO、等待、重试、select、循环缺少取消或超时
- goroutine 可能因永久等待 channel / 锁 / IO 而泄漏出宿主生命周期

#### 并发与共享状态

- 共享 map / 切片 / 字段的读写没有互斥或原子保护（先确认并发调用路径真实可达）
- 锁的获取顺序、延迟解锁、循环内持锁等可能死锁的形态
- 循环变量捕获、闭包引用可变变量等并发陷阱

不要重复报告 `go vet`、staticcheck、`go test -race`、编译器或 `gofmt` 能直接确定的问题，除非 diff 展示了这些工具无法表达的具体后果。
