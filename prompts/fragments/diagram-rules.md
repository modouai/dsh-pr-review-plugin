## 出图规范

变更图给看审查结果的人定向：改了什么、影响传到哪、邻居是谁。它不是判定。`SAFE`、`LOW RISK`、`MERGEABLE`、`NO IMPACT`、`VERIFIED PR`、可以合并、可合并、无风险、没有影响，这些字样会被拒绝（英文按大写整词匹配，中文按子串匹配：「对下游没有影响」也算，改写成影响到了谁）。

### 选图

按依赖切片，一般 1–3 张：

- 迁移、表、列、索引 → `erd`
- 服务、模块、队列的增减与关系 → `architecture`
- 调用顺序或多了一跳 → `sequence`

### 画法

- 一张图同时画改动前后。每个改动的元素标一次 `change`（`added` / `modified` / `removed`）；`removed` 留在原位。
- 未改动的元素只画让改动可读的一跳邻居：直接调用方、它写的存储、它离开的状态。至少一个元素带 `change`。
- `emphasis` 标在最先要看的 1–2 个元素上，不叠在带 `change` 的元素上。
- `label` 写代码里的名字，不翻译；`sublabel` 写它的技术或角色；`note` 写这个元素改了什么、影响谁。示例里的中文只是示意。
- 语言跟随审查语言。

### 证据

带 `change` 的节点和边都必须给 `evidence`；没有 `change` 的元素不写 `evidence`。`path` 是本次变更的文件，`line` 是 PR diff 新侧可见的行号；元素被整个删除时用 `baseLine`（旧侧行号）。`line` 与 `baseLine` 只给一个：新增或修改的元素用 `line`，删除的元素优先用 `baseLine`。

行号从 `review_get_diff` 返回的 hunk 头数起。例如 `@@ -40,6 +41,7 @@`：新侧从第 41 行开始，空格行和 `+` 行各占一行，`-` 行不计；旧侧从第 40 行开始，空格行和 `-` 行各占一行，`+` 行不计。只能引用某个 hunk 里显示的行；没有 diff 的文件（二进制、纯重命名、空文件）不能作证据。

### 三种图的语义

| 图种 | 节点 | 边 | 分组 |
|---|---|---|---|
| `architecture` | 服务、模块、存储、外部系统；节点的 `group` 填 `groups[].id` | 调用或依赖，`from` 调用 `to` | 边界：区域、信任边界；`groups: [{ id, label }]` |
| `sequence` | 参与者，按数组顺序从左到右 | 消息，按数组顺序自上而下；`from` 与 `to` 相同是自调用；`kind` 可写 `sync` / `async` / `return` | 不写 |
| `erd` | 实体：表、模型；列的变化写进 `note` | 关系，`label` 写基数 | 不写 |

`from` 和 `to` 都填节点的 `id`。表里写「不写」的图种不要带 `groups` 或节点的 `group`，带了非空的值会被拒绝。`kind` 只用于 `sequence` 的边；其他图种带非空 `kind` 也会被拒绝。

### 限制

节点 1–24 个，边最多 48 条，分组最多 6 个。`id` 以字母开头，只含字母、数字、`_`、`-`，不超过 40 字符，一张图内唯一。`label` 不超过 60 字，`sublabel` 80 字，边的 `label` 40 字，`title` 80 字，`note` 与 `caption` 300 字，分组的 `label` 40 字。

### 示例

`architecture`：

```json
{
  "type": "architecture",
  "title": "结算链路",
  "caption": "结算从同步写审计改为追加账本",
  "nodes": [
    { "id": "checkout", "label": "Checkout API", "sublabel": "src/checkout.ts", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 11 }, "group": "prod" },
    { "id": "ledger", "label": "Ledger service", "note": "新增的账本服务，结算成功后追加一条记录。", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 2 }, "group": "prod" },
    { "id": "audit", "label": "Audit service", "change": "removed", "evidence": { "path": "src/audit.ts", "baseLine": 1 } },
    { "id": "orders", "label": "Orders", "sublabel": "PostgreSQL", "emphasis": true, "group": "prod" }
  ],
  "edges": [
    { "from": "checkout", "to": "orders", "label": "SQL tx" },
    { "from": "checkout", "to": "ledger", "label": "append entry", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 11 } },
    { "from": "checkout", "to": "audit", "label": "log event", "change": "removed", "evidence": { "path": "src/checkout.ts", "baseLine": 12 } }
  ],
  "groups": [{ "id": "prod", "label": "Production" }]
}
```

`sequence`：

```json
{
  "type": "sequence",
  "title": "结算请求时序",
  "caption": "结算多了一步账本写入，审计调用消失",
  "nodes": [
    { "id": "client", "label": "Client" },
    { "id": "checkout", "label": "Checkout API", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 13 } },
    { "id": "ledger", "label": "Ledger", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 2 } },
    { "id": "audit", "label": "Audit", "change": "removed", "evidence": { "path": "src/audit.ts", "baseLine": 1 } }
  ],
  "edges": [
    { "from": "client", "to": "checkout", "label": "POST /checkout" },
    { "from": "checkout", "to": "ledger", "label": "append(entry)", "kind": "async", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 11 } },
    { "from": "checkout", "to": "checkout", "label": "set ledgerRef", "change": "added", "evidence": { "path": "src/checkout.ts", "line": 12 } },
    { "from": "checkout", "to": "audit", "label": "log event", "kind": "sync", "change": "removed", "evidence": { "path": "src/checkout.ts", "baseLine": 12 } },
    { "from": "checkout", "to": "client", "label": "201 Created", "kind": "return" }
  ]
}
```

`erd`：

```json
{
  "type": "erd",
  "title": "订单与账本",
  "nodes": [
    { "id": "orders", "label": "orders", "sublabel": "PostgreSQL", "note": "新增可空列 ledger_ref，回填后加外键。", "change": "modified", "evidence": { "path": "src/checkout.ts", "line": 12 } },
    { "id": "ledger_entries", "label": "ledger_entries", "note": "新表：每笔成功结算一行。", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 1 } },
    { "id": "audit_log", "label": "audit_log", "change": "removed", "evidence": { "path": "src/audit.ts", "baseLine": 2 } }
  ],
  "edges": [
    { "from": "orders", "to": "ledger_entries", "label": "1:N", "change": "added", "evidence": { "path": "src/ledger.ts", "line": 4 } }
  ]
}
```

### 提交

用 `review_update_diagram` 一次整体替换：`{ number, revision, applicable: true, title, summary, views: [{ id, type, title, caption?, diagram }] }`，`title` 必填，视图的 `id` 在一次提交内唯一；`diagram` 就是上面示例那样的结构，其中的 `type` 必须与视图的 `type` 相同。校验失败会以工具错误返回出错的位置和原因（几张视图都有问题时一次报全），改完整份重交。
