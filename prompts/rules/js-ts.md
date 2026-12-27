#### 明显错误与死代码

- 变量名、函数名、组件名、Props 名称或日志/错误文案里的拼写错误
- 永远不会执行的分支、`return` 之后的代码、声明但未读取的变量、大段注释掉的代码

#### JS/TS 语言习惯

- `var` 声明；应使用 `let` / `const`
- `==` / `!=` 松散比较；应使用 `===` / `!==`
- 不必要的 `any`（确需使用时应有注释说明）
- 访问属性或解构前缺少空值判断，可能触发空指针 / 运行时 TypeError
- 嵌套三元表达式
- 硬编码业务字符串（URL 路径、业务数字等）；简单 UI 文案可放宽

#### React

- Hooks 只在顶层调用、只在 React 函数内调用；`useEffect` 的依赖数组与清理函数是否处理
- 组件渲染期间产生副作用（发起请求、操作 DOM）
- 在组件内部声明新的子组件
- 状态位置不合理、过度提升；不必要的 `memo` / `useMemo` / `useCallback`（过优化同样要指出）
- 非动态样式使用内联 `style`

#### 异步

- `async` 函数缺少错误处理，或错误信息对用户不可操作
- 可并行的独立异步操作被串行 `await`（考虑 `Promise.all`）
- 回调地狱；优先 `async` / `await`

#### 安全

- 用户输入未转义直接进入 HTML；`innerHTML`、`outerHTML`、`insertAdjacentHTML` 拼接外部数据（应改用 `textContent` 或转义）
- `eval()`、`new Function()`、字符串形式的 `setTimeout` / `setInterval`
- `document.write()`
- 硬编码的 API key / 敏感数据
- 修改原生对象原型（`Array.prototype`、`Object.prototype`）
