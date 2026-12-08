// Package-local browser chunk. Registered by __ModuleLoader__.load and materialized on
// first require.async from client.js; it shares no scope with the entry.
window.__ModuleLoader__.load({
  id: '@modouai/dsh-pr-review',
  chunk: 'client.diagram.js',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** The SVG text style used by the layout measurer and the renderer. */
    const NODE_FONT = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';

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
    const clipText = (measure, value, maxWidth) => {
      const text = textOf(value);
      const limit = Math.max(24, maxWidth);
      if (widthOf(measure, text, text.length * 7) <= limit) return text;
      let low = 0;
      let high = text.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const candidate = `${text.slice(0, middle)}…`;
        if (widthOf(measure, candidate, candidate.length * 7) <= limit) low = middle;
        else high = middle - 1;
      }
      return `${text.slice(0, low)}…`;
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
      const gapX = 112;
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
          placed.set(node.id, { ...node, x, y, width: size.width, height: size.height, layer: index });
          y += size.height + gapY;
        }
      });
      const forward = [];
      const backward = [];
      for (const [index, edge] of edges.entries()) {
        const from = placed.get(edge.from);
        const to = placed.get(edge.to);
        if (from === undefined || to === undefined || from.id === to.id) continue;
        const record = { edge, index, from, to };
        if (to.layer > from.layer) forward.push(record);
        else backward.push(record);
      }
      // Keep room above the graph for a couple of back-edge lanes; without it the top is
      // exactly `margin`, so every back edge would fall back to the bottom lane.
      const topPad = backward.length > 0 ? 48 : 0;
      if (topPad > 0) {
        for (const node of placed.values()) node.y += topPad;
      }
      const width = margin * 2 + (maxLayer + 1) * nodeWidth + maxLayer * gapX;
      let height = innerHeight + margin * 2 + topPad;
      const placedNodes = [...placed.values()];
      const graphTop = placedNodes.length === 0 ? margin : Math.min(...placedNodes.map((node) => node.y));
      const graphBottom = placedNodes.length === 0 ? margin : Math.max(...placedNodes.map((node) => node.y + node.height));
      const topCapacity = Math.max(0, Math.floor((graphTop - 44) / 16) + 1);
      // Distribute edges along the node side they leave or enter, so a fan of edges
      // does not collapse onto one arrow point. The node object is the key: restored
      // specs may carry ids that are missing or contain separators.
      const sideGroups = new Map();
      const addPort = (node, side, record, end) => {
        let bySide = sideGroups.get(node);
        if (bySide === undefined) {
          bySide = new Map();
          sideGroups.set(node, bySide);
        }
        const list = bySide.get(side) ?? [];
        list.push({ record, end });
        bySide.set(side, list);
      };
      let aboveLane = 0;
      let belowLane = 0;
      for (const record of forward) {
        addPort(record.from, 'right', record, 'from');
        addPort(record.to, 'left', record, 'to');
      }
      for (const record of backward) {
        record.side = aboveLane < topCapacity ? 'top' : 'bottom';
        record.lane = record.side === 'top' ? aboveLane++ : belowLane++;
        addPort(record.from, record.side, record, 'from');
        addPort(record.to, record.side, record, 'to');
      }
      const ports = new Map();
      for (const [node, bySide] of sideGroups) {
        for (const [side, list] of bySide) {
          list.forEach((entry, position) => {
            const fraction = (position + 1) / (list.length + 1);
            let x;
            let y;
            if (side === 'right') {
              x = node.x + node.width;
              y = node.y + node.height * fraction;
            } else if (side === 'left') {
              x = node.x;
              y = node.y + node.height * fraction;
            } else {
              x = node.x + node.width * fraction;
              y = side === 'top' ? node.y : node.y + node.height;
            }
            const point = ports.get(entry.record) ?? {};
            if (entry.end === 'from') {
              point.x1 = x;
              point.y1 = y;
            } else {
              point.x2 = x;
              point.y2 = y;
            }
            ports.set(entry.record, point);
          });
        }
      }
      // Lanes run above or below the whole graph, so the horizontal segment never
      // crosses a node in an intermediate column.
      const laneYOf = (record) => (record.side === 'top'
        ? Math.max(20, graphTop - 24 - record.lane * 16)
        : graphBottom + 24 + record.lane * 16);
      const layoutEdges = [...forward, ...backward].sort((a, b) => a.index - b.index).map((record) => {
        const point = ports.get(record) ?? {};
        const { x1, y1, x2, y2 } = point;
        if (record.side === undefined) {
          const bend = Math.max(24, gapX / 2);
          return {
            ...record.edge,
            id: edgeId(record.edge, record.index),
            path: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
            labelX: (x1 + x2) / 2,
            labelY: (y1 + y2) / 2 - 6,
            x1, y1, x2, y2,
          };
        }
        const laneY = laneYOf(record);
        const direction = record.side === 'top' ? -1 : 1;
        const radius = 12;
        const path = `M ${x1} ${y1} L ${x1} ${laneY - direction * radius} Q ${x1} ${laneY} ${x1 + radius} ${laneY} L ${x2 - radius} ${laneY} Q ${x2} ${laneY} ${x2} ${laneY - direction * radius} L ${x2} ${y2}`;
        if (record.side === 'bottom') height = Math.max(height, laneY + margin);
        return {
          ...record.edge,
          id: edgeId(record.edge, record.index),
          path,
          labelX: (x1 + x2) / 2,
          labelY: laneY + (record.side === 'top' ? -6 : 14),
          x1, y1, x2, y2,
        };
      });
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
      const sourceEdges = Array.isArray(spec?.edges) ? spec.edges : [];
      const edges = [];
      for (const [index, edge] of sourceEdges.entries()) {
        const from = byId.get(edge.from);
        const to = byId.get(edge.to);
        if (from === undefined || to === undefined) continue;
        const row = edges.length;
        const y = headY + headH + 30 + row * rowH;
        if (from === to) {
          const x = from.x + from.width / 2;
          edges.push({ ...edge, id: edgeId(edge, index), path: `M ${x} ${y} c 20 -24, 40 -24, 0 0`, labelX: x + 24, labelY: y - 12, y });
          continue;
        }
        const x1 = from.x + from.width / 2;
        const x2 = to.x + to.width / 2;
        edges.push({ ...edge, id: edgeId(edge, index), path: `M ${x1} ${y} L ${x2} ${y}`, labelX: (x1 + x2) / 2, labelY: y - 6, y });
      }
      const width = margin * 2 + Math.max(0, nodes.length * nodeW + (nodes.length - 1) * gapX);
      const height = headY + headH + 30 + edges.length * rowH + margin;
      return { type: 'sequence', width, height, nodes, edges, groups: [] };
    }

    /** Where a centre-to-centre line leaves the card rectangle. */
    function edgeAnchor(node, towardX, towardY) {
      const cx = node.x + node.width / 2;
      const cy = node.y + node.height / 2;
      const dx = towardX - cx;
      const dy = towardY - cy;
      const sx = dx === 0 ? Infinity : (node.width / 2) / Math.abs(dx);
      const sy = dy === 0 ? Infinity : (node.height / 2) / Math.abs(dy);
      const scale = Math.min(sx, sy);
      if (!Number.isFinite(scale)) return [cx, cy];
      return [cx + dx * scale, cy + dy * scale];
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
        if (from === undefined || to === undefined || from === to) return null;
        const [x1, y1] = edgeAnchor(from, to.x + to.width / 2, to.y + to.height / 2);
        const [x2, y2] = edgeAnchor(to, from.x + from.width / 2, from.y + from.height / 2);
        return {
          ...edge,
          id: edgeId(edge, index),
          path: `M ${x1} ${y1} L ${x2} ${y2}`,
          labelX: (x1 + x2) / 2,
          labelY: (y1 + y2) / 2 - 6,
          x1, y1, x2, y2,
        };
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

    /** The SVG for one laid-out view. Focus dims everything but the node and its neighbours. */
    function DiagramCanvas({ layout, focusedId = null, hoverId = null, onFocus, onHover = null, onOpenFile, t, zoom = 1, pan = { x: 0, y: 0 }, markerId = 'prr-dg-arrow' }) {
      if (layout === null || layout === undefined) return null;
      const focus = focusedId === null || focusedId === undefined ? null : focusedId;
      const active = focus ?? (hoverId ?? null);
      const neighbour = new Set();
      if (active !== null) {
        neighbour.add(active);
        for (const edge of layout.edges) {
          if (edge.from === active) neighbour.add(edge.to);
          if (edge.to === active) neighbour.add(edge.from);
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
            id: markerId, viewBox: '0 0 10 10', refX: 9, refY: 5,
            markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
          }, h('path', { d: 'M 0 0 L 10 5 L 0 10 z', className: 'prr-dg-arrow' }))),
        h('g', { transform: `translate(${pan.x} ${pan.y}) scale(${zoom})` },
          layout.groups.map((group) => h('g', { key: `g:${group.id}`, className: 'prr-dg-group' },
            h('rect', { x: group.x, y: group.y, width: group.width, height: group.height, rx: 10 }),
            h('text', { x: group.x + 8, y: group.y + 14, className: 'prr-dg-group-label' }, group.label))),
          layout.edges.map((edge) => h('g', {
            key: `e:${edge.id}`,
            className: `prr-dg-edge${focus !== null && edge.from !== focus && edge.to !== focus ? ' prr-dg-dim' : ''}`,
            'data-edge-id': edge.id,
            'data-change': edge.change ?? '',
            'data-kind': edge.kind ?? '',
          },
          h('path', { d: edge.path, markerEnd: `url(#${markerId})` }),
          edge.label ? h('text', { x: edge.labelX, y: edge.labelY, className: 'prr-dg-edge-label' }, clipText(defaultMeasure, edge.label, 180)) : null)),
          layout.nodes.map((node) => h('g', {
            key: `n:${node.id}`,
            className: `prr-dg-node${focus !== null && !neighbour.has(node.id) ? ' prr-dg-dim' : ''}${focus === null && active !== null && neighbour.has(node.id) ? ' prr-dg-hover' : ''}`,
            'data-node-id': node.id,
            'data-change': node.change ?? '',
            'data-emphasis': node.emphasis === true ? 'true' : 'false',
            'data-focused': node.id === focus ? 'true' : 'false',
            role: 'button',
            tabIndex: 0,
            onMouseEnter: () => onHover?.(node.id),
            onMouseLeave: () => onHover?.(null),
            onClick: (event) => {
              event.stopPropagation();
              onFocus(node.id);
            },
            onKeyDown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              event.stopPropagation();
              onFocus(node.id);
            },
          },
          h('rect', { x: node.x, y: node.y, width: node.width, height: node.height, rx: 8 }),
          h('text', { x: node.x + 10, y: node.y + 17, className: 'prr-dg-label' }, clipText(defaultMeasure, nodeLabel(node), node.width - 20)),
          node.sublabel ? h('text', { x: node.x + 10, y: node.y + 33, className: 'prr-dg-sublabel' }, clipText(defaultMeasure, node.sublabel, node.width - 20)) : null)),
        ),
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

    const MODAL_FOCUSABLE = 'button, [role="button"], [tabindex]:not([tabindex="-1"])';

    /** Where Tab should land inside a modal, or null when the browser default is fine. */
    function modalTabTarget(panel, activeElement, shiftKey) {
      if (panel === null || panel === undefined) return null;
      const focusables = [...panel.querySelectorAll(MODAL_FOCUSABLE)].filter((element) => !element.disabled);
      if (focusables.length === 0) return null;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (activeElement === null || activeElement === panel || !panel.contains(activeElement)) return first;
      if (!shiftKey && activeElement === last) return first;
      if (shiftKey && activeElement === first) return last;
      return null;
    }

    /** Full-screen view: the same canvas with more room, zoom and pan. */
    function DiagramModal({ view, t, onOpenFile, onClose, initialFocusedId = null }) {
      const [zoom, setZoom] = React.useState(1);
      const [pan, setPan] = React.useState({ x: 0, y: 0 });
      const [focusedId, setFocusedId] = React.useState(initialFocusedId);
      const [hoverId, setHoverId] = React.useState(null);
      const [stageWidth, setStageWidth] = React.useState(1200);
      const stageRef = React.useRef(null);
      const panelRef = React.useRef(null);
      const closeRef = React.useRef(null);
      const previousFocusRef = React.useRef(null);
      const dragRef = React.useRef(null);
      const suppressClickRef = React.useRef(false);
      const measure = React.useMemo(() => defaultMeasure, []);
      React.useEffect(() => {
        previousFocusRef.current = typeof document === 'undefined' ? null : document.activeElement;
        if (typeof document !== 'undefined' && document.body) {
          const previousOverflow = document.body.style.overflow;
          document.body.style.overflow = 'hidden';
          closeRef.current?.focus?.();
          return () => {
            document.body.style.overflow = previousOverflow;
            previousFocusRef.current?.focus?.();
          };
        }
        closeRef.current?.focus?.();
        return () => previousFocusRef.current?.focus?.();
      }, []);
      React.useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
            return;
          }
          if (event.key !== 'Tab') return;
          const panel = panelRef.current;
          if (panel === null) return;
          const root = typeof panel.getRootNode === 'function' ? panel.getRootNode() : document;
          const active = root?.activeElement ?? document.activeElement;
          const target = modalTabTarget(panel, active, event.shiftKey);
          if (target !== null) {
            event.preventDefault();
            target.focus();
          }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
      }, [onClose]);
      React.useEffect(() => {
        const element = stageRef.current;
        if (element === null || typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect?.width;
          if (Number.isFinite(width) && width > 0) setStageWidth(width);
        });
        observer.observe(element);
        return () => observer.disconnect();
      }, []);
      const layout = React.useMemo(
        () => layoutDiagram(view.type, view.spec, measure, stageWidth),
        [view, measure, stageWidth],
      );
      const zoomBy = (factor) => setZoom((value) => Math.min(3, Math.max(0.4, Math.round(value * factor * 10) / 10)));
      const onPointerDown = (event) => {
        if (event.button !== 0) return;
        if (typeof event.target?.closest === 'function' && event.target.closest('.prr-dg-node, button, .prr-dg-detail')) return;
        suppressClickRef.current = false;
        dragRef.current = { x: event.clientX, y: event.clientY, pan: { ...pan } };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      };
      const onPointerMove = (event) => {
        const start = dragRef.current;
        if (start === null) return;
        if (Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y) > 4) suppressClickRef.current = true;
        setPan({ x: start.pan.x + event.clientX - start.x, y: start.pan.y + event.clientY - start.y });
      };
      return h('div', {
        className: 'prr-dg-modal',
        onClick: onClose,
      },
      h('div', {
        className: 'prr-dg-modal-panel',
        ref: panelRef,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': view.title ?? t('diagramTitle'),
        tabIndex: -1,
        onClick: (event) => event.stopPropagation(),
      },
      h('div', { className: 'prr-dg-modal-head' },
        h('div', { className: 'prr-dg-modal-title' }, view.title ?? ''),
        h('button', { ref: closeRef, type: 'button', className: 'prr-btn prr-btn-sm', onClick: onClose }, t('close')),
      ),
      h('div', { className: 'prr-dg-modal-toolbar' },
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
        ref: stageRef,
        className: 'prr-dg-modal-stage',
        onPointerDown,
        onPointerMove,
        onPointerUp: () => { dragRef.current = null; },
        onPointerCancel: () => { dragRef.current = null; },
        onClick: (event) => {
          if (typeof event.target?.closest === 'function' && event.target.closest('.prr-dg-node, button, .prr-dg-detail')) return;
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          setFocusedId(null);
        },
      }, h(DiagramCanvas, {
        layout,
        focusedId,
        hoverId,
        onFocus: setFocusedId,
        onHover: setHoverId,
        onOpenFile: (path, line) => {
          onClose();
          onOpenFile(path, line);
        },
        t,
        zoom,
        pan,
        markerId: `prr-dg-arrow-modal-${view.id ?? 'view'}`,
      })),
      ));
    }

    /** One view: toolbar, canvas, legend, caption and the server-derived change list. */
    function DiagramView({ view, t, onOpenFile }) {
      const [zoom, setZoom] = React.useState(1);
      const [pan, setPan] = React.useState({ x: 0, y: 0 });
      const [focusedId, setFocusedId] = React.useState(null);
      const [hoverId, setHoverId] = React.useState(null);
      const [expanded, setExpanded] = React.useState(false);
      const [containerWidth, setContainerWidth] = React.useState(640);
      const containerRef = React.useRef(null);
      const dragRef = React.useRef(null);
      const suppressClickRef = React.useRef(false);
      const measure = React.useMemo(() => defaultMeasure, []);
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
        if (event.button !== 0) return;
        if (typeof event.target?.closest === 'function' && event.target.closest('.prr-dg-node, button, .prr-dg-detail')) return;
        suppressClickRef.current = false;
        dragRef.current = { x: event.clientX, y: event.clientY, pan: { ...pan } };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      };
      const onPointerMove = (event) => {
        const start = dragRef.current;
        if (start === null) return;
        if (Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y) > 4) suppressClickRef.current = true;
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
          h('button', { type: 'button', className: 'prr-btn prr-btn-sm', onClick: () => setExpanded(true) }, t('diagramExpand')),
        ),
        h('div', {
          ref: containerRef,
          className: 'prr-dg-stage',
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel: () => { dragRef.current = null; },
          onClick: (event) => {
            if (typeof event.target?.closest === 'function' && event.target.closest('.prr-dg-node, button, .prr-dg-detail')) return;
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              return;
            }
            setFocusedId(null);
          },
        }, h(DiagramCanvas, { layout, focusedId, hoverId, onFocus: setFocusedId, onHover: setHoverId, onOpenFile, t, zoom, pan })),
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
        expanded
          ? h(DiagramModal, { view, t, onOpenFile, onClose: () => setExpanded(false), initialFocusedId: focusedId })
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
              h(DiagramView, { key: active.id, view: active, t, onOpenFile }),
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

    return {
      layoutDiagram,
      DiagramCanvas,
      DiagramSection,
      DiagramModal,
      modalTabTarget,
    };
  },
});
