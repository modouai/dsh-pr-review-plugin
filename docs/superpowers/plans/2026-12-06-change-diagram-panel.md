# 总览变更图面板（阶段 2）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在总览页「改动概述」与「审查发现」之间渲染阶段 1 已下发的 `review.diagram`：三种图的 React 原生 SVG、页签、图例、变更清单、悬停/聚焦、缩放与拖拽。

**Architecture:** 新增 chunk `client.diagram.js`，导出纯函数 `layoutDiagram(type, spec, measure, width)` 与组件 `DiagramCanvas` / `DiagramSection`；`client.js` 的 AREAS 增加 `diagram` area，`client.views.js` 依赖它并在 `OverviewPage` 渲染；i18n 增加变更图文案，`client.core.js` 增加 SVG/CSS。面板只读 `review.diagram`，不推导数据。

**Tech Stack:** React（宿主运行时）、原生 SVG、CSS 变量、node:test + 现有 fake React 夹具。

**Spec:** `docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md` §11；数据契约见 §6/§10。

---

## 文件结构

| 文件 | 变化 |
|---|---|
| `client.diagram.js`（新） | 布局纯函数、SVG 画布、视图工具条、状态节 |
| `client.js` | AREAS 加 `diagram`；chunk 戳更新 |
| `client.views.js` | 依赖 `diagram`；`OverviewPage` 在「改动概述」后渲染 `DiagramSection` |
| `client.i18n.js` | 变更图文案（中英） |
| `client.core.js` | SVG / 面板 CSS |
| `tests/client.test.js` | 布局、画布、状态、集成测试；`EXPOSED` 增加新导出 |
| `tests/chunks.test.js` | 自动覆盖新 chunk 与依赖 |
| `README.md`、`README.zh-CN.md`、spec | 面板说明与状态 |

---

## Task 1: 布局纯函数与 chunk 骨架

**Files:**
- Create: `client.diagram.js`
- Modify: `client.js`（AREAS）、`tests/client.test.js`（EXPOSED + 布局测试）

- [ ] **Step 1: 写失败测试**

`tests/client.test.js` 的 `EXPOSED` 加 `'layoutDiagram'`，并加：

```js
test('layoutDiagram layers architecture nodes and keeps them apart', () => {
  const { parts } = loadClient();
  const spec = {
    nodes: [
      { id: 'a', label: 'A', change: 'added' },
      { id: 'b', label: 'B', change: 'modified' },
      { id: 'c', label: 'C' },
    ],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
    groups: [],
  };
  const layout = plain(parts.layoutDiagram('architecture', spec, (value) => String(value).length * 8));
  assert.equal(layout.nodes.length, 3);
  const xOf = (id) => layout.nodes.find((node) => node.id === id).x;
  assert.ok(xOf('b') > xOf('a') && xOf('c') > xOf('b'), 'longest path orders the columns');
  for (const [first, second] of [['a', 'b'], ['b', 'c'], ['a', 'c']]) {
    const one = layout.nodes.find((node) => node.id === first);
    const two = layout.nodes.find((node) => node.id === second);
    const overlap = one.x < two.x + two.width && two.x < one.x + one.width
      && one.y < two.y + two.height && two.y < one.y + one.height;
    assert.equal(overlap, false, `${first} and ${second} must not overlap`);
  }
  assert.equal(layout.edges.length, 2);
  assert.ok(layout.edges.every((edge) => edge.path.startsWith('M ')));
});

test('layoutDiagram lays sequence participants in a row and messages top-down', () => {
  const { parts } = loadClient();
  const spec = {
    nodes: [{ id: 'ui', label: 'UI' }, { id: 'daemon', label: 'Daemon' }],
    edges: [{ from: 'ui', to: 'daemon', label: 'query' }, { from: 'daemon', to: 'daemon', label: 'retry' }],
  };
  const layout = plain(parts.layoutDiagram('sequence', spec, (value) => String(value).length * 8));
  assert.equal(layout.nodes[0].x < layout.nodes[1].x, true);
  assert.equal(layout.edges.length, 2);
  assert.equal(layout.edges[0].y < layout.edges[1].y, true);
  assert.match(layout.edges[1].path, /c /, 'a self call draws a loop');
});

test('layoutDiagram grids erd cards to the container width', () => {
  const { parts } = loadClient();
  const spec = {
    nodes: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: id.toUpperCase() })),
    edges: [{ from: 'a', to: 'b', label: '1:N' }],
  };
  const layout = plain(parts.layoutDiagram('erd', spec, (value) => String(value).length * 8, 640));
  assert.equal(layout.nodes.length, 5);
  assert.equal(layout.nodes[0].y, layout.nodes[1].y, 'first row shares y');
  assert.equal(layout.nodes[3].x, layout.nodes[0].x, 'second row returns to the first column');
  assert.ok(layout.nodes[3].y > layout.nodes[0].y);
  assert.match(layout.edges[0].path, /L /);
});

test('layoutDiagram tolerates malformed specs', () => {
  const { parts } = loadClient();
  for (const type of ['architecture', 'sequence', 'erd']) {
    const layout = plain(parts.layoutDiagram(type, {}, (value) => String(value).length * 8));
    assert.equal(layout.nodes.length, 0);
    assert.equal(layout.edges.length, 0);
    assert.ok(layout.width > 0 && layout.height > 0);
  }
});
```

- [ ] **Step 2: 确认失败**

Run: `node --test tests/client.test.js`
Expected: FAIL，`layoutDiagram is not a function` / chunk 未注册。

- [ ] **Step 3: 创建 `client.diagram.js`（布局部分）**

```js
// Package-local browser chunk. Registered by __ModuleLoader__.load and materialized on
// first require.async from client.js; it shares no scope with the entry.
window.__ModuleLoader__.load({
  id: '@modouai/dsh-pr-review',
  chunk: 'client.diagram.js',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** The SVG text style used by the layout measurer and the renderer. */
    const NODE_FONT = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';

    function defaultMeasure(value) {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return String(value).length * 7;
      }
      const canvas = document.createElement('canvas');
      const context = canvas.getContext?.('2d');
      if (context === null || context === undefined) return String(value).length * 7;
      context.font = NODE_FONT;
      return context.measureText(String(value)).width;
    }

    const textOf = (value) => (typeof value === 'string' ? value : String(value ?? ''));
    const widthOf = (measure, value, fallback) => {
      try {
        const width = Number(measure(textOf(value)));
        return Number.isFinite(width) ? width : fallback;
      } catch {
        return fallback;
      }
    };
    const nodeLabel = (node) => (typeof node?.label === 'string' && node.label.trim() !== ''
      ? node.label
      : String(node?.id ?? ''));
    const nodeSize = (node, measure) => {
      const label = nodeLabel(node);
      const width = Math.min(220, Math.max(96, Math.ceil(widthOf(measure, label, label.length * 7)) + 28));
      return { width, height: typeof node?.sublabel === 'string' && node.sublabel !== '' ? 52 : 40 };
    };
    const edgeId = (edge, index) => `${edge.from}->${edge.to}#${index}`;

    /** Architecture: layered by longest path, columns left to right, groups around members. */
    function layoutArchitecture(spec, measure) {
      const margin = 24;
      const gapX = 64;
      const gapY = 18;
      const nodes = Array.isArray(spec?.nodes) ? spec.nodes : [];
      const edges = Array.isArray(spec?.edges) ? spec.edges : [];
      const byId = new Map(nodes.map((node) => [node.id, node]));
      const layer = new Map();
      const visiting = new Set();
      const layerOf = (id) => {
        if (layer.has(id)) return layer.get(id);
        if (visiting.has(id)) return 0;
        visiting.add(id);
        let value = 0;
        for (const edge of edges) {
          if (edge.to !== id || edge.from === id || !byId.has(edge.from)) continue;
          value = Math.max(value, layerOf(edge.from) + 1);
        }
        visiting.delete(id);
        layer.set(id, value);
        return value;
      };
      nodes.forEach((node) => layerOf(node.id));
      const maxLayer = nodes.length === 0 ? 0 : Math.max(...layer.values());
      const columns = Array.from({ length: maxLayer + 1 }, () => []);
      nodes.forEach((node) => columns[layer.get(node.id) ?? 0].push(node));
      const sizes = new Map(nodes.map((node) => [node.id, nodeSize(node, measure)]));
      const nodeWidth = Math.max(96, ...[...sizes.values()].map((size) => size.width));
      const columnHeights = columns.map((column) => column.reduce((sum, node) => sum + sizes.get(node.id).height + gapY, 0) - gapY);
      const innerHeight = Math.max(0, ...columnHeights);
      const placed = new Map();
      columns.forEach((column, index) => {
        let y = margin + (innerHeight - columnHeights[index]) / 2;
        const x = margin + index * (nodeWidth + gapX);
        for (const node of column) {
          const size = sizes.get(node.id);
          placed.set(node.id, { ...node, x, y, width: size.width, height: size.height });
          y += size.height + gapY;
        }
      });
      const width = margin * 2 + (maxLayer + 1) * nodeWidth + maxLayer * gapX;
      const height = innerHeight + margin * 2;
      const layoutEdges = edges.map((edge, index) => {
        const from = placed.get(edge.from);
        const to = placed.get(edge.to);
        if (from === undefined || to === undefined) return null;
        const x1 = from.x + from.width;
        const y1 = from.y + from.height / 2;
        const x2 = to.x;
        const y2 = to.y + to.height / 2;
        const bend = Math.max(24, gapX / 2);
        const path = x2 >= x1 + 8
          ? `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1 + bend} ${Math.min(y1, y2) - 36}, ${x2 - bend} ${Math.min(y1, y2) - 36}, ${x2} ${y2}`;
        return { ...edge, id: edgeId(edge, index), path, labelX: (x1 + x2) / 2, labelY: (y1 + y2) / 2 - 6 };
      }).filter(Boolean);
      const groups = (Array.isArray(spec?.groups) ? spec.groups : []).map((group) => {
        const members = [...placed.values()].filter((node) => node.group === group.id);
        if (members.length === 0) return null;
        const left = Math.min(...members.map((node) => node.x)) - 12;
        const top = Math.min(...members.map((node) => node.y)) - 18;
        const right = Math.max(...members.map((node) => node.x + node.width)) + 12;
        const bottom = Math.max(...members.map((node) => node.y + node.height)) + 12;
        return { ...group, x: left, y: top, width: right - left, height: bottom - top };
      }).filter(Boolean);
      return { type: 'architecture', width, height, nodes: [...placed.values()], edges: layoutEdges, groups };
    }

    /** Sequence: participants in array order; messages in array order, one row each. */
    function layoutSequence(spec) {
      const margin = 24;
      const nodeW = 128;
      const gapX = 44;
      const headY = 20;
      const headH = 40;
      const rowH = 34;
      const nodes = (Array.isArray(spec?.nodes) ? spec.nodes : []).map((node, index) => ({
        ...node, x: margin + index * (nodeW + gapX), y: headY, width: nodeW, height: headH,
      }));
      const byId = new Map(nodes.map((node) => [node.id, node]));
      const edges = (Array.isArray(spec?.edges) ? spec.edges : []).map((edge, index) => {
        const from = byId.get(edge.from);
        const to = byId.get(edge.to);
        if (from === undefined || to === undefined) return null;
        const y = headY + headH + 30 + index * rowH;
        if (from === to) {
          const x = from.x + from.width / 2;
          return { ...edge, id: edgeId(edge, index), path: `M ${x} ${y} c 20 -24, 40 -24, 0 0`, labelX: x + 24, labelY: y - 12, y };
        }
        const x1 = from.x + from.width / 2;
        const x2 = to.x + to.width / 2;
        return { ...edge, id: edgeId(edge, index), path: `M ${x1} ${y} L ${x2} ${y}`, labelX: (x1 + x2) / 2, labelY: y - 6, y };
      }).filter(Boolean);
      const width = margin * 2 + Math.max(0, nodes.length * nodeW + (nodes.length - 1) * gapX);
      const height = headY + headH + 30 + edges.length * rowH + margin;
      return { type: 'sequence', width, height, nodes, edges, groups: [] };
    }

    /** ERD: entity cards on a grid whose column count follows the container width. */
    function layoutErd(spec, containerWidth = 640) {
      const margin = 24;
      const gapX = 24;
      const gapY = 24;
      const nodeW = 150;
      const nodeH = 44;
      const nodes = (Array.isArray(spec?.nodes) ? spec.nodes : []).map((node, index) => {
        const columns = Math.max(1, Math.min(
          Math.max(1, (Array.isArray(spec?.nodes) ? spec.nodes.length : 0)),
          Math.floor((Math.max(320, containerWidth) - margin * 2 + gapX) / (nodeW + gapX)),
        ));
        return {
          ...node,
          x: margin + (index % columns) * (nodeW + gapX),
          y: margin + Math.floor(index / columns) * (nodeH + gapY),
          width: nodeW,
          height: nodeH,
        };
      });
      const byId = new Map(nodes.map((node) => [node.id, node]));
      const edges = (Array.isArray(spec?.edges) ? spec.edges : []).map((edge, index) => {
        const from = byId.get(edge.from);
        const to = byId.get(edge.to);
        if (from === undefined || to === undefined) return null;
        const x1 = from.x + from.width / 2;
        const y1 = from.y + from.height / 2;
        const x2 = to.x + to.width / 2;
        const y2 = to.y + to.height / 2;
        return { ...edge, id: edgeId(edge, index), path: `M ${x1} ${y1} L ${x2} ${y2}`, labelX: (x1 + x2) / 2, labelY: (y1 + y2) / 2 - 6 };
      }).filter(Boolean);
      const columns = Math.max(1, Math.min(
        Math.max(1, nodes.length),
        Math.floor((Math.max(320, containerWidth) - margin * 2 + gapX) / (nodeW + gapX)),
      ));
      const rows = Math.ceil(Math.max(1, nodes.length) / columns);
      return {
        type: 'erd',
        width: margin * 2 + columns * nodeW + (columns - 1) * gapX,
        height: margin * 2 + rows * nodeH + (rows - 1) * gapY,
        nodes,
        edges,
        groups: [],
      };
    }

    /** Pure layout for one view; `measure` is a text-width function, `width` the container. */
    function layoutDiagram(type, spec, measure = defaultMeasure, width = 640) {
      if (type === 'sequence') return layoutSequence(spec);
      if (type === 'erd') return layoutErd(spec, width);
      return layoutArchitecture(spec, measure);
    }

    return { layoutDiagram };
  },
});
```

- [ ] **Step 4: 接入 chunk 表**

`client.js` 的 `AREAS` 在 `views` 之前加：

```js
      { area: 'diagram', file: 'client.diagram.js', deps: [] },
```

`views` 的 deps 加 `'diagram'`：

```js
      { area: 'views', file: 'client.views.js', deps: ['core', 'components', 'conclusion', 'diagram'] },
```

- [ ] **Step 5: 跑测试**

Run: `node --test tests/client.test.js tests/chunks.test.js`
Expected: 新增 4 个布局用例通过；chunks 契约通过。

- [ ] **Step 6: 提交**

```sh
git add client.diagram.js client.js tests/client.test.js
git commit -m "feat(diagram): lay out the three change-diagram views" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 2: SVG 画布、聚焦与 CSS

**Files:**
- Modify: `client.diagram.js`（追加 `DiagramCanvas`）
- Modify: `client.core.js`（CSS）
- Modify: `tests/client.test.js`（EXPOSED + 画布测试）

- [ ] **Step 1: 写失败测试**

`EXPOSED` 加 `'DiagramCanvas'`，并加：

```js
test('DiagramCanvas dims everything but the focused node and its neighbours', () => {
  const { parts, fake } = loadClient();
  const t = translator(parts);
  const spec = {
    nodes: [
      { id: 'a', label: 'A', note: '改了入口', evidence: { path: 'src/a.ts', line: 3 } },
      { id: 'b', label: 'B' },
      { id: 'c', label: 'C' },
    ],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
  };
  const layout = plain(parts.layoutDiagram('architecture', spec, (value) => String(value).length * 8));
  const opened = [];
  const rendered = fake.render(fake.React.createElement(parts.DiagramCanvas, {
    layout, focusedId: 'a', onFocus: () => {}, onOpenFile: (path, line) => opened.push([path, line]), t,
  }));
  const node = (id) => rendered.elements.find((element) => element.type === 'g' && element.props['data-node-id'] === id);
  assert.equal(node('a').props['data-focused'], 'true');
  assert.equal(node('b').props.className.includes('prr-dg-dim'), false);
  assert.equal(node('c').props.className.includes('prr-dg-dim'), true);
  assert.match(rendered.textOnly, /改了入口/);
  rendered.elements.find((element) => element.type === 'button' && fake.textOf(element) === '打开 diff').props.onClick();
  assert.deepEqual(opened, [['src/a.ts', 3]]);
});

test('DiagramCanvas opens base-side evidence without a line', () => {
  const { parts, fake } = loadClient();
  const t = translator(parts);
  const spec = {
    nodes: [{ id: 'a', label: 'A', evidence: { path: 'src/a.ts', baseLine: 7 } }],
    edges: [],
  };
  const layout = plain(parts.layoutDiagram('architecture', spec, (value) => String(value).length * 8));
  const opened = [];
  const rendered = fake.render(fake.React.createElement(parts.DiagramCanvas, {
    layout, focusedId: 'a', onFocus: () => {}, onOpenFile: (path, line) => opened.push([path, line]), t,
  }));
  rendered.elements.find((element) => element.type === 'button' && fake.textOf(element) === '打开 diff').props.onClick();
  assert.deepEqual(opened, [['src/a.ts', 0]]);
});
```

- [ ] **Step 2: 确认失败**

Run: `node --test tests/client.test.js`
Expected: FAIL，`DiagramCanvas` 未导出。

- [ ] **Step 3: 追加 `DiagramCanvas`**

在 `client.diagram.js` 的 `layoutDiagram` 之后、`return` 之前加：

```js
    /** The SVG for one laid-out view. Focus dims everything but the node and its neighbours. */
    function DiagramCanvas({ layout, focusedId = null, onFocus, onOpenFile, t, zoom = 1, pan = { x: 0, y: 0 } }) {
      if (layout === null || layout === undefined) return null;
      const focus = focusedId === null || focusedId === undefined ? null : focusedId;
      const neighbour = new Set();
      if (focus !== null) {
        neighbour.add(focus);
        for (const edge of layout.edges) {
          if (edge.from === focus) neighbour.add(edge.to);
          if (edge.to === focus) neighbour.add(edge.from);
        }
      }
      const focusedNode = focus === null ? null : layout.nodes.find((node) => node.id === focus) ?? null;
      return h('div', { className: 'prr-dg-canvas' },
        h('svg', {
          className: 'prr-dg-svg',
          viewBox: `0 0 ${layout.width} ${layout.height}`,
          width: '100%',
          role: 'img',
          'aria-label': t('diagramTitle'),
        },
        h('defs', null,
          h('marker', {
            id: 'prr-dg-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5,
            markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
          }, h('path', { d: 'M 0 0 L 10 5 L 0 10 z', className: 'prr-dg-arrow' }))),
        h('g', { transform: `translate(${pan.x} ${pan.y}) scale(${zoom})` },
          layout.groups.map((group) => h('g', { key: `g:${group.id}`, className: 'prr-dg-group' },
            h('rect', { x: group.x, y: group.y, width: group.width, height: group.height, rx: 10 }),
            h('text', { x: group.x + 8, y: group.y + 14, className: 'prr-dg-group-label' }, group.label))),
          layout.edges.map((edge) => h('g', {
            key: `e:${edge.id}`,
            className: `prr-dg-edge${focus !== null && edge.from !== focus && edge.to !== focus ? ' prr-dg-dim' : ''}`,
            'data-change': edge.change ?? '',
            'data-kind': edge.kind ?? '',
          },
          h('path', { d: edge.path, markerEnd: 'url(#prr-dg-arrow)' }),
          edge.label ? h('text', { x: edge.labelX, y: edge.labelY, className: 'prr-dg-edge-label' }, edge.label) : null)),
          layout.nodes.map((node) => h('g', {
            key: `n:${node.id}`,
            className: `prr-dg-node${focus !== null && !neighbour.has(node.id) ? ' prr-dg-dim' : ''}`,
            'data-node-id': node.id,
            'data-change': node.change ?? '',
            'data-emphasis': node.emphasis === true ? 'true' : 'false',
            'data-focused': node.id === focus ? 'true' : 'false',
            role: 'button',
            tabIndex: 0,
            onClick: (event) => {
              event.stopPropagation();
              onFocus(node.id);
            },
          },
          h('rect', { x: node.x, y: node.y, width: node.width, height: node.height, rx: 8 }),
          h('text', { x: node.x + 10, y: node.y + 17, className: 'prr-dg-label' }, nodeLabel(node)),
          node.sublabel ? h('text', { x: node.x + 10, y: node.y + 33, className: 'prr-dg-sublabel' }, node.sublabel) : null)),
        ),
        focusedNode ? h('div', { className: 'prr-dg-detail' },
          h('div', { className: 'prr-dg-detail-title' }, nodeLabel(focusedNode)),
          focusedNode.note ? h('div', { className: 'prr-text' }, focusedNode.note) : null,
          focusedNode.evidence
            ? h('button', {
                type: 'button',
                className: 'prr-linklike prr-dg-open',
                onClick: () => onOpenFile(focusedNode.evidence.path, focusedNode.evidence.line ?? 0),
              }, t('diagramOpenDiff'))
            : null,
        ) : null,
      );
    }
```

把 `return { layoutDiagram };` 改成 `return { layoutDiagram, DiagramCanvas };`。

- [ ] **Step 4: 追加 CSS**

在 `client.core.js` 的 CSS 字符串里，`.prr-md{...}` 之前加：

```css
.prr-dg-canvas{position:relative;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-base);overflow:hidden;cursor:grab}
.prr-dg-canvas:active{cursor:grabbing}
.prr-dg-svg{display:block;width:100%;height:auto;user-select:none}
.prr-dg-group rect{fill:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 55%,transparent);stroke:var(--dsw-alias-border-l1);stroke-dasharray:4 4}
.prr-dg-group-label{font:600 11px/1 inherit;fill:var(--dsw-alias-label-secondary)}
.prr-dg-node{cursor:pointer}
.prr-dg-node rect{fill:var(--dsw-alias-bg-layer-1);stroke:var(--dsw-alias-label-secondary);stroke-width:1.2}
.prr-dg-node[data-change="added"] rect{stroke:var(--dsw-alias-brand-primary);stroke-width:2.2}
.prr-dg-node[data-change="modified"] rect{stroke:var(--dsw-alias-brand-primary);stroke-width:2.6}
.prr-dg-node[data-change="removed"] rect{stroke:var(--dsw-alias-label-secondary);stroke-width:1.6;stroke-dasharray:5 4;opacity:.65}
.prr-dg-node[data-emphasis="true"] rect{stroke-width:3.2}
.prr-dg-node[data-focused="true"] rect{stroke:var(--dsw-alias-brand-primary);stroke-width:3}
.prr-dg-label{font:600 12px/1 inherit;fill:var(--dsw-alias-label-primary)}
.prr-dg-sublabel{font:11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;fill:var(--dsw-alias-label-secondary)}
.prr-dg-edge{fill:none;stroke:var(--dsw-alias-label-secondary);stroke-width:1.2;opacity:.7}
.prr-dg-edge[data-change="added"]{stroke:var(--dsw-alias-brand-primary);opacity:1}
.prr-dg-edge[data-change="modified"]{stroke:var(--dsw-alias-brand-primary);stroke-width:2;opacity:1}
.prr-dg-edge[data-change="removed"]{stroke-dasharray:5 4;opacity:.55}
.prr-dg-edge[data-kind="async"]{stroke-dasharray:2 3}
.prr-dg-edge[data-kind="return"]{stroke-dasharray:7 4}
.prr-dg-arrow{fill:var(--dsw-alias-label-secondary)}
.prr-dg-edge-label{font:11px/1 inherit;fill:var(--dsw-alias-label-secondary);text-anchor:middle}
.prr-dg-dim{opacity:.16}
.prr-dg-detail{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.prr-dg-detail-title{font-size:12.5px;font-weight:600}
.prr-dg-open{width:auto;display:inline-block}
```

- [ ] **Step 5: 跑测试**

Run: `node --test tests/client.test.js`
Expected: 新增 2 个画布用例通过。

- [ ] **Step 6: 提交**

```sh
git add client.diagram.js client.core.js tests/client.test.js
git commit -m "feat(diagram): render the change diagram as focusable SVG" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 3: 状态节、页签、变更清单与 i18n

**Files:**
- Modify: `client.diagram.js`（追加 `DiagramView` / `DiagramSection`）
- Modify: `client.i18n.js`（文案）
- Modify: `tests/client.test.js`（EXPOSED + 状态测试）

- [ ] **Step 1: 写失败测试**

`EXPOSED` 加 `'DiagramSection'`，并加：

```js
function diagramReview(overrides = {}) {
  return {
    status: 'done',
    pull: { headSha: 'abc' },
    diagram: {
      gate: { decision: 'material', reasons: ['material-change'], forced: false },
      status: 'done',
      error: null,
      headSha: 'abc',
      title: '命令路径上下文',
      summary: '判定侧拆成三个模块',
      reason: '',
      views: [{
        id: 'modules', type: 'architecture', title: '模块变化', caption: '看模块层',
        spec: {
          type: 'architecture', title: '模块变化', nodes: [{ id: 'a', label: 'A', change: 'added' }],
          edges: [], groups: [],
        },
        changes: [{ subject: 'A', change: 'added', path: 'src/a.ts', line: 3, side: 'head', nodeId: 'a' }],
      }],
      ...overrides,
    },
  };
}

test('DiagramSection renders the done state with tabs, summary and changes', () => {
  const { parts, fake } = loadClient();
  const t = translator(parts);
  const opened = [];
  const rendered = fake.render(fake.React.createElement(parts.DiagramSection, {
    review: diagramReview(), t, onOpenFile: (path, line) => opened.push([path, line]),
  }));
  const text = rendered.textOnly;
  assert.match(text, /变更图/);
  assert.match(text, /命令路径上下文/);
  assert.match(text, /判定侧拆成三个模块/);
  assert.match(text, /变更清单/);
  assert.match(text, /src\/a\.ts:3/);
  const change = rendered.elements.find((element) => element.type === 'button' && element.props.className === 'prr-dg-change');
  change.props.onClick();
  assert.deepEqual(opened, [['src/a.ts', 3]]);
});

test('DiagramSection explains each non-done state', () => {
  const { parts, fake } = loadClient();
  const t = translator(parts);
  const render = (diagram) => fake.render(fake.React.createElement(parts.DiagramSection, {
    review: { status: 'done', pull: { headSha: 'abc' }, diagram }, t, onOpenFile: () => {},
  })).textOnly;
  assert.match(render({ gate: { decision: 'immaterial', reasons: ['small-change'] }, status: 'pending' }), /改动不涉及架构、流程或数据结构/);
  assert.match(render({ gate: { decision: 'material' }, status: 'running' }), /正在生成变更图/);
  assert.match(render({ gate: { decision: 'material' }, status: 'error', error: '生成失败' }), /生成失败/);
  assert.match(render({ gate: { decision: 'material' }, status: 'not-applicable', reason: '没有结构性变化' }), /没有结构性变化/);
  assert.match(render({ gate: { decision: 'material' }, status: 'pending' }), /本轮没有变更图/);
  assert.equal(fake.render(fake.React.createElement(parts.DiagramSection, {
    review: { status: 'done', pull: { headSha: 'abc' }, diagram: null }, t, onOpenFile: () => {},
  })), null);
});

test('DiagramSection flags a diagram from an earlier head', () => {
  const { parts, fake } = loadClient();
  const t = translator(parts);
  const review = diagramReview();
  review.diagram.headSha = 'old';
  const rendered = fake.render(fake.React.createElement(parts.DiagramSection, {
    review, t, onOpenFile: () => {},
  }));
  assert.match(rendered.textOnly, /这张图对应较早的提交/);
});
```

- [ ] **Step 2: 确认失败**

Run: `node --test tests/client.test.js`
Expected: FAIL，`DiagramSection` 未导出 / 文案缺失。

- [ ] **Step 3: 追加视图与状态节**

在 `client.diagram.js` 的 `DiagramCanvas` 之后、`return` 之前加：

```js
    /** One view: toolbar, canvas, legend, caption and the server-derived change list. */
    function DiagramView({ view, t, onOpenFile }) {
      const [zoom, setZoom] = React.useState(1);
      const [pan, setPan] = React.useState({ x: 0, y: 0 });
      const [focusedId, setFocusedId] = React.useState(null);
      const [containerWidth, setContainerWidth] = React.useState(640);
      const containerRef = React.useRef(null);
      const dragRef = React.useRef(null);
      const measure = React.useMemo(() => defaultMeasure(), []);
      React.useEffect(() => {
        const element = containerRef.current;
        if (element === null || typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect?.width;
          if (Number.isFinite(width) && width > 0) setContainerWidth(width);
        });
        observer.observe(element);
        return () => observer.disconnect();
      }, []);
      const layout = React.useMemo(
        () => layoutDiagram(view.type, view.spec, measure, containerWidth),
        [view, measure, containerWidth],
      );
      const zoomBy = (factor) => setZoom((value) => Math.min(3, Math.max(0.4, Math.round(value * factor * 10) / 10)));
      const onPointerDown = (event) => {
        dragRef.current = { x: event.clientX, y: event.clientY, pan: { ...pan } };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      };
      const onPointerMove = (event) => {
        const start = dragRef.current;
        if (start === null) return;
        setPan({ x: start.pan.x + event.clientX - start.x, y: start.pan.y + event.clientY - start.y });
      };
      const onPointerUp = () => { dragRef.current = null; };
      const changes = Array.isArray(view.changes) ? view.changes : [];
      return h('div', { className: 'prr-dg' },
        h('div', { className: 'prr-dg-toolbar' },
          h('button', { type: 'button', className: 'prr-btn prr-btn-sm', onClick: () => zoomBy(0.8) }, t('diagramZoomOut')),
          h('button', { type: 'button', className: 'prr-btn prr-btn-sm', onClick: () => zoomBy(1.25) }, t('diagramZoomIn')),
          h('button', {
            type: 'button',
            className: 'prr-btn prr-btn-sm',
            onClick: () => { setZoom(1); setPan({ x: 0, y: 0 }); },
          }, t('diagramZoomReset')),
          h('span', { className: 'prr-subtle' }, `${Math.round(zoom * 100)}%`),
        ),
        h('div', {
          ref: containerRef,
          className: 'prr-dg-stage',
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onClick: () => setFocusedId(null),
        }, h(DiagramCanvas, { layout, focusedId, onFocus: setFocusedId, onOpenFile, t, zoom, pan })),
        h('div', { className: 'prr-dg-legend' },
          h('span', null, h('i', { 'data-change': 'added' }), t('diagramLegendAdded')),
          h('span', null, h('i', { 'data-change': 'modified' }), t('diagramLegendModified')),
          h('span', null, h('i', { 'data-change': 'removed' }), t('diagramLegendRemoved')),
          h('span', null, h('i', { 'data-change': 'context' }), t('diagramLegendContext')),
        ),
        view.caption ? h('div', { className: 'prr-subtle' }, view.caption) : null,
        changes.length > 0
          ? h('div', null,
              h('div', { className: 'prr-h2' }, t('diagramChanges')),
              h('div', { className: 'prr-card' }, changes.map((change, index) => h('button', {
                key: index,
                type: 'button',
                className: 'prr-dg-change',
                onClick: () => onOpenFile(change.path, change.side === 'head' ? change.line : 0),
              },
              h('span', { className: 'prr-tag' }, t(`diagramChange_${change.change}`)),
              h('span', { className: 'prr-dg-change-subject' }, change.subject),
              h('span', { className: 'prr-filetag' }, change.side === 'head' ? `${change.path}:${change.line}` : `${change.path} (base ${change.line})`),
              ))),
            )
          : null,
      );
    }

    /** The overview section: gate/status text, then tabs and the active view. */
    function DiagramSection({ review, t, onOpenFile }) {
      const [activeId, setActiveId] = React.useState('');
      const diagram = review?.diagram ?? null;
      if (diagram === null) return null;
      const views = Array.isArray(diagram.views) ? diagram.views : [];
      const active = views.find((view) => view.id === activeId) ?? views[0] ?? null;
      const staleHead = typeof diagram.headSha === 'string' && diagram.headSha !== ''
        && typeof review?.pull?.headSha === 'string' && review.pull.headSha !== ''
        && diagram.headSha !== review.pull.headSha;
      const reasons = Array.isArray(diagram.gate?.reasons) ? diagram.gate.reasons.join('、') : '';
      let body;
      if (diagram.gate?.decision === 'immaterial') {
        body = h('div', { className: 'prr-card' }, h('div', { className: 'prr-text' }, `${t('diagramImmaterial')}${reasons === '' ? '' : `（${reasons}）`}`));
      } else if (diagram.status === 'done') {
        body = active === null
          ? h('div', { className: 'prr-card' }, h('div', { className: 'prr-subtle' }, t('diagramNoViews')))
          : h('div', null,
              views.length > 1
                ? h('div', { className: 'prr-dg-tabs' }, views.map((view) => h('button', {
                    key: view.id,
                    type: 'button',
                    className: 'prr-dg-tab',
                    'data-active': view.id === active.id ? 'true' : 'false',
                    onClick: () => setActiveId(view.id),
                  }, view.title)))
                : null,
              h('div', { className: 'prr-card' },
                h('div', { className: 'prr-text' }, diagram.title ?? ''),
                diagram.summary ? h('div', { className: 'prr-text prr-subtle' }, diagram.summary) : null,
              ),
              h(DiagramView, { view: active, t, onOpenFile }),
            );
      } else if (diagram.status === 'running') {
        body = h('div', { className: 'prr-card' }, h('div', { className: 'prr-subtle' }, t('diagramRunning')));
      } else if (diagram.status === 'error') {
        body = h('div', { className: 'prr-card' }, h('div', { className: 'prr-text' }, diagram.error || t('diagramError')));
      } else if (diagram.status === 'not-applicable') {
        body = h('div', { className: 'prr-card' }, h('div', { className: 'prr-text' }, diagram.reason || t('diagramNotApplicable')));
      } else if (diagram.status === 'pending') {
        body = h('div', { className: 'prr-card' }, h('div', { className: 'prr-subtle' }, review?.status === 'reviewing' ? t('diagramPending') : t('diagramMissing')));
      } else {
        body = h('div', { className: 'prr-card' }, h('div', { className: 'prr-subtle' }, t('diagramMissing')));
      }
      return h('div', { className: 'prr-dg-section' },
        h('div', { className: 'prr-h2' }, t('diagramTitle')),
        staleHead ? h('div', { className: 'prr-notice' }, t('diagramOlderHead')) : null,
        body,
      );
    }
```

把 `return { layoutDiagram, DiagramCanvas };` 改成：

```js
    return { layoutDiagram, DiagramCanvas, DiagramSection };
```

- [ ] **Step 4: 追加 CSS**

在 Task 2 的 CSS 后加：

```css
.prr-dg{display:flex;flex-direction:column;gap:8px}
.prr-dg-section{display:flex;flex-direction:column;gap:8px;margin-bottom:4px}
.prr-dg-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.prr-dg-stage{cursor:grab}
.prr-dg-stage:active{cursor:grabbing}
.prr-dg-legend{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary)}
.prr-dg-legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;border:1.6px solid var(--dsw-alias-label-secondary)}
.prr-dg-legend i[data-change="added"]{border-color:var(--dsw-alias-brand-primary)}
.prr-dg-legend i[data-change="modified"]{border-color:var(--dsw-alias-brand-primary);border-width:2.4px}
.prr-dg-legend i[data-change="removed"]{border-style:dashed;opacity:.65}
.prr-dg-tabs{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:6px}
.prr-dg-tab{height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:12px/1 inherit;cursor:pointer}
.prr-dg-tab[data-active="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:600}
.prr-dg-change{display:flex;align-items:center;gap:6px;width:100%;padding:5px 0;border:0;border-bottom:1px dashed var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.prr-dg-change:last-child{border-bottom:0}
.prr-dg-change:hover{text-decoration:underline}
.prr-dg-change-subject{font-weight:600}
```

- [ ] **Step 5: 加 i18n 文案**

`client.i18n.js` 的 `zh` 表在 `digestTitle` 后加：

```js
        diagramTitle: '变更图',
        diagramRunning: '正在生成变更图…',
        diagramPending: '本轮审查收尾时生成',
        diagramMissing: '本轮没有变更图',
        diagramImmaterial: '改动不涉及架构、流程或数据结构，未出图',
        diagramNotApplicable: '变更图不适用',
        diagramError: '变更图生成失败',
        diagramNoViews: '变更图数据损坏，没有可显示的视图',
        diagramOlderHead: '这张图对应较早的提交',
        diagramZoomIn: '放大',
        diagramZoomOut: '缩小',
        diagramZoomReset: '重置',
        diagramOpenDiff: '打开 diff',
        diagramChanges: '变更清单',
        diagramLegendAdded: '新增',
        diagramLegendModified: '修改',
        diagramLegendRemoved: '删除',
        diagramLegendContext: '未改动',
        diagramChange_added: '新增',
        diagramChange_modified: '修改',
        diagramChange_removed: '删除',
```

`en` 表在 `digestTitle` 后加：

```js
        diagramTitle: 'Change diagram',
        diagramRunning: 'Generating the change diagram…',
        diagramPending: 'Generated when this round finishes',
        diagramMissing: 'No diagram for this round',
        diagramImmaterial: 'No architecture, flow or data-structure change; no diagram',
        diagramNotApplicable: 'Diagram not applicable',
        diagramError: 'The change diagram failed',
        diagramNoViews: 'Diagram data is damaged; no view to show',
        diagramOlderHead: 'This diagram is for an earlier commit',
        diagramZoomIn: 'Zoom in',
        diagramZoomOut: 'Zoom out',
        diagramZoomReset: 'Reset',
        diagramOpenDiff: 'Open diff',
        diagramChanges: 'Changes',
        diagramLegendAdded: 'Added',
        diagramLegendModified: 'Modified',
        diagramLegendRemoved: 'Removed',
        diagramLegendContext: 'Unchanged',
        diagramChange_added: 'Added',
        diagramChange_modified: 'Modified',
        diagramChange_removed: 'Removed',
```

- [ ] **Step 6: 跑测试**

Run: `node --test tests/client.test.js`
Expected: 新增 3 个状态用例通过。

- [ ] **Step 7: 提交**

```sh
git add client.diagram.js client.i18n.js client.core.js tests/client.test.js
git commit -m "feat(diagram): add the overview diagram section and its states" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 4: 接进总览页

**Files:**
- Modify: `client.views.js`（依赖与 `OverviewPage`）
- Modify: `tests/client.test.js`（集成测试）

- [ ] **Step 1: 写失败测试**

```js
test('OverviewPage renders the diagram between the digest and the findings', () => {
  const { parts, fake } = loadClient();
  const t = translator(parts);
  const review = diagramReview();
  review.report = { summary: '改动概述正文', order: [] };
  review.findings = [];
  review.coverage = { analyzed: 1, total: 1, unanalyzed: [] };
  const rendered = fake.render(fake.React.createElement(parts.OverviewPage, {
    review, t, phase: 'done', onOpenFile: () => {}, feedbackBusy: false, onCheckFeedback: () => {},
  }));
  const text = rendered.textOnly;
  const digestAt = text.indexOf('改动概述正文');
  const diagramAt = text.indexOf('命令路径上下文');
  const findingsAt = text.indexOf('审查发现');
  assert.ok(digestAt >= 0 && diagramAt > digestAt, 'diagram follows the digest');
  assert.ok(findingsAt > diagramAt, 'findings follow the diagram');
});
```

- [ ] **Step 2: 确认失败**

Run: `node --test tests/client.test.js`
Expected: FAIL，总览页没有「变更图」。

- [ ] **Step 3: 接线**

`client.views.js` 的 `createViews` 参数加 `diagram`：

```js
    return function createViews({
      core, components, conclusion, diagram,
    }) {
```

在 `conclusion` 解构后加：

```js
      const { DiagramSection } = diagram;
```

`OverviewPage` 的 digest 卡片之后、`findingList` 之前加：

```js
          h(DiagramSection, { review, t, onOpenFile: props.onOpenFile }),
```

即：

```js
          h('div', { className: 'prr-h2' }, t('digestTitle')),
          h('div', { className: 'prr-card' }, h('div', { className: 'prr-text' }, review.report?.summary ?? '')),
          h(DiagramSection, { review, t, onOpenFile: props.onOpenFile }),
          h('div', { className: 'prr-h2' }, `${t('findingList')} · ${findings.length}`),
```

- [ ] **Step 4: 更新 chunk 戳**

Run: `node scripts/stamp.js`
Expected: `stamped client.js with ... (chunks: ... client.diagram.js ...)`。

- [ ] **Step 5: 跑测试**

Run: `node scripts/stamp.js --check && node --test tests/client.test.js tests/chunks.test.js`
Expected: 全部通过；chunks 契约覆盖 `client.diagram.js`。

- [ ] **Step 6: 提交**

```sh
git add client.views.js client.js tests/client.test.js
git commit -m "feat(diagram): show the change diagram on the overview" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## Task 5: 文档、设计状态与全量验证

**Files:**
- Modify: `README.md`、`README.zh-CN.md`
- Modify: `docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md`

- [ ] **Step 1: README 双语**

在「对话工具」/ 变更图说明附近加一段：

中文：

```markdown
总览页在「改动概述」与「审查发现」之间显示变更图：三种图（architecture / sequence / erd）以原生 SVG 渲染，支持页签、悬停高亮、单击聚焦、缩放与拖拽；图下方是服务端派生的变更清单，点击可打开对应 diff。
```

英文：

```markdown
The overview shows the change diagram between the change digest and the findings: architecture, sequence and ERD views rendered as native SVG, with tabs, hover highlighting, click-to-focus, zoom and pan. The server-derived change list below the diagram opens the corresponding diff.
```

- [ ] **Step 2: 设计文档状态**

`docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md` 的状态行改为：

```markdown
状态：阶段 1 与阶段 2 已实现，待实机验证
```

- [ ] **Step 3: 全量验证**

Run: `node scripts/stamp.js --check && node --test tests/*.test.js`
Expected: 全部通过（约 350 个）。

- [ ] **Step 4: 提交**

```sh
git add README.md README.zh-CN.md docs/superpowers/specs/2026-12-05-overview-change-diagram-design.md
git commit -m "docs: describe the overview change-diagram panel" -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## 自检清单

- [ ] 三种图的布局不重叠、边连接正确；容器宽度变化时 ERD 重排。
- [ ] 聚焦只高亮节点与一跳邻居；其余变淡；点空白取消。
- [ ] 变更清单覆盖节点和边；旧侧证据只打开文件；新侧打开行。
- [ ] 各状态（material/immaterial/pending/running/error/not-applicable/缺视图/旧 head）都有文案。
- [ ] 新 chunk 注册、依赖、戳、`files` 与 chunks 测试通过。
- [ ] 全量测试通过；README 与设计文档同步。
