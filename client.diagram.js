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
      const source = Array.isArray(spec?.nodes) ? spec.nodes : [];
      const columns = Math.max(1, Math.min(
        Math.max(1, source.length),
        Math.floor((Math.max(320, containerWidth) - margin * 2 + gapX) / (nodeW + gapX)),
      ));
      const nodes = source.map((node, index) => ({
        ...node,
        x: margin + (index % columns) * (nodeW + gapX),
        y: margin + Math.floor(index / columns) * (nodeH + gapY),
        width: nodeW,
        height: nodeH,
      }));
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
