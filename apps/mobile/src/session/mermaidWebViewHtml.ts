import { repairMermaidSource } from '@cindy/maker-shared/mermaid-autofix';

import { darkColors, lightColors } from '@/theme/tokens';
import { i18n } from '@/i18n';
import { registerMemoryPressureReleaser } from '@/session/memoryPressureRegistry';
import { getCachedMermaidRuntime } from '@/session/webviewRuntimeAssets';
export { MOBILE_MERMAID_VERSION } from '@/session/richContentAssets.generated';

const MERMAID_LOCAL_TIMEOUT_MS = 1000;
const MERMAID_DATABASE_CLASS = 'cindyDatabaseCard';
const MERMAID_DATABASE_ICON_WIDTH = 15;
const MERMAID_DATABASE_ICON_RESERVE = 24;
const MERMAID_FLOWCHART_PADDING = 10;
const MERMAID_RANK_SPACING = 52;
const MERMAID_NODE_FONT_SIZE = '15px';
const MERMAID_BRANCH_FONT_SIZE = '13px';

function parseHexColor(color: string): [number, number, number] | null {
  const hex = color.trim().replace(/^#/, '');
  if (hex.length === 3 && /^[0-9a-fA-F]{3}$/.test(hex)) {
    return [
      parseInt(hex[0] + hex[0], 16),
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
    ];
  }
  if (hex.length === 6 && /^[0-9a-fA-F]{6}$/.test(hex)) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  return null;
}

export function mixMermaidHexColor(fg: string, bg: string, fgWeight: number): string {
  const a = parseHexColor(fg);
  const b = parseHexColor(bg);
  if (!a || !b) return bg;
  const w = Math.max(0, Math.min(1, fgWeight));
  const toHex = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${toHex(a[0] * w + b[0] * (1 - w))}${toHex(a[1] * w + b[1] * (1 - w))}${toHex(a[2] * w + b[2] * (1 - w))}`;
}

export function buildMermaidFlowchartCss(colors: {
  surfaceElevated: string;
  border: string;
  textPrimary: string;
  textSecondary: string;
  infoAccent: string;
}): { flowchartCss: string; databaseCss: string } {
  const nodeFill = mixMermaidHexColor(colors.textPrimary, colors.surfaceElevated, 0.04);
  const nodeStroke = mixMermaidHexColor(colors.textPrimary, colors.surfaceElevated, 0.24);
  const decisionFill = mixMermaidHexColor(colors.infoAccent, colors.surfaceElevated, 0.08);
  const decisionStroke = mixMermaidHexColor(colors.infoAccent, colors.surfaceElevated, 0.50);
  const linkColor = mixMermaidHexColor(colors.textPrimary, colors.surfaceElevated, 0.52);
  const databaseFill = mixMermaidHexColor(colors.infoAccent, colors.surfaceElevated, 0.04);
  const databaseStroke = mixMermaidHexColor(colors.infoAccent, colors.surfaceElevated, 0.30);
  const databaseIconStroke = mixMermaidHexColor(colors.infoAccent, colors.textPrimary, 0.80);

  const databaseCss = `
  .node.${MERMAID_DATABASE_CLASS} .label > * > div {
    box-sizing: border-box;
    padding-left: 24px;
  }
  .node rect.label-container.database {
    fill: ${databaseFill};
    stroke: ${databaseStroke};
  }
  .node .database-icon path {
    fill: none;
    stroke: ${databaseIconStroke};
    stroke-width: 1.6px;
    stroke-linejoin: round;
  }
`;

  const flowchartCss = `
  .node .label-container {
    fill: ${nodeFill};
    stroke: ${nodeStroke};
  }
  .node rect.basic.label-container:not([rx]), .cluster rect {
    rx: 14px;
    ry: 14px;
  }
  .node .nodeLabel p {
    text-align: center;
  }
  .node .label > :has(> div) {
    overflow: visible;
  }
  .node .label-container.decision {
    fill: ${decisionFill};
    stroke: ${decisionStroke};
    stroke-linejoin: round;
  }
  .cluster rect {
    fill: ${colors.surfaceElevated};
    stroke: ${colors.border};
  }
  .node .label, .cluster-label, .flowchartTitleText {
    font-weight: 500;
  }
  .label text, .label span, .cluster-label span, .cluster-label text, .flowchartTitleText {
    color: ${colors.textPrimary};
    fill: ${colors.textPrimary};
  }
  .flowchart-link, .marker {
    stroke: ${linkColor};
  }
  .flowchart-link { stroke-linejoin: round; stroke-linecap: round; }
  .flowchart-link.edge-thickness-normal {
    stroke-width: 1.5px;
  }
  .marker {
    fill: ${linkColor};
  }
  .marker[id$="-pointEnd"] .arrowMarkerPath, .marker[id$="-pointStart"] .arrowMarkerPath {
    stroke: none;
  }
  .edgeLabel, .edgeLabel p, .labelBkg {
    background-color: transparent;
  }
  .edgeLabel .labelBkg:has(.edgeLabel:not(:empty)) {
    padding: 3px 8px;
    border-radius: 12px;
    background-color: ${colors.surfaceElevated};
    font-size: ${MERMAID_BRANCH_FONT_SIZE};
    font-weight: 500;
  }
  .edgeLabel rect {
    opacity: 1;
    fill: ${colors.surfaceElevated};
  }
  .edgeLabel span, .edgeLabel text {
    fill: ${colors.textSecondary};
    color: ${colors.textSecondary};
  }
`;
  return { flowchartCss, databaseCss };
}

let cachedMermaidSource: string | undefined;
let serializedMermaidRuntime: string | undefined;

function serializeMermaidRuntime(runtimeJs: string): string {
  if (cachedMermaidSource === runtimeJs && serializedMermaidRuntime !== undefined) {
    return serializedMermaidRuntime;
  }
  cachedMermaidSource = runtimeJs;
  serializedMermaidRuntime = serializeForScript(runtimeJs);
  return serializedMermaidRuntime;
}

export function clearMermaidWebViewHtmlCache(): void {
  cachedMermaidSource = undefined;
  serializedMermaidRuntime = undefined;
}

registerMemoryPressureReleaser('mermaid-webview-html', clearMermaidWebViewHtmlCache);

export function buildMermaidLoaderJs(
  onReadyJs: string,
  onErrorJs = '',
  mermaidJs: string | null = getCachedMermaidRuntime(),
): string {
  return `
    (function () {
      var done = false;
      var timer = setTimeout(fail, ${MERMAID_LOCAL_TIMEOUT_MS});
      function fail() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { ${onErrorJs} } catch (error) { /* 保持源码展示 */ }
      }
      try {
        var script = document.createElement('script');
        script.textContent = ${serializeMermaidRuntime(mermaidJs ?? '')};
        document.head.appendChild(script);
        if (!window.mermaid) { fail(); return; }
        try { ${onReadyJs} } catch (error) { fail(); return; }
        done = true;
        clearTimeout(timer);
      } catch (error) {
        fail();
      }
    })();
  `;
}

export interface MermaidWebViewColors {
  surfaceChip?: string;
  surfaceElevated?: string;
  border?: string;
  infoAccent?: string;
  textPrimary?: string;
  textSecondary?: string;
  textTertiary?: string;
  dark?: boolean;
  deferSource?: boolean;
  zoomable?: boolean;
  preview?: boolean;
  mermaidJs?: string;
}

export function buildMermaidWebViewHtml(
  source: string,
  theme: MermaidWebViewColors = {},
): string {
  const palette = theme.dark ? darkColors : lightColors;
  const surfaceChip = theme.surfaceChip ?? palette.surfaceChip;
  const surfaceElevated = theme.surfaceElevated ?? palette.surfaceElevated;
  const border = theme.border ?? palette.border;
  const infoAccent = theme.infoAccent ?? palette.permAutoAccent;
  const textPrimary = theme.textPrimary ?? palette.textPrimary;
  const textSecondary = theme.textSecondary ?? palette.textSecondary;
  const textTertiary = theme.textTertiary ?? palette.textTertiary;
  const mermaidTheme = theme.dark ? 'dark' : 'default';
  const { flowchartCss, databaseCss } = buildMermaidFlowchartCss({
    surfaceElevated,
    border,
    textPrimary,
    textSecondary,
    infoAccent,
  });
  const serializedFlowchartCss = serializeForScript(flowchartCss);
  const serializedDatabaseCss = serializeForScript(databaseCss);
  const viewportContent = theme.zoomable
    ? 'width=device-width, initial-scale=1, maximum-scale=5'
    : 'width=device-width, initial-scale=1, maximum-scale=1';
  const trimmed = source.trim();
  const deferSource = !!theme.deferSource;
  const emptyDiagramLabel = i18n.t('message.renderer.mermaidEmpty');
  const serializedEmptyDiagramLabel = serializeForScript(emptyDiagramLabel);
  const firstFrameHtml = deferSource
    ? ''
    : `<pre>${escapeHtmlText(trimmed) || escapeHtmlText(emptyDiagramLabel)}</pre>`;
  const exhaustFallback = deferSource || theme.preview ? 'showSource();' : '';
  const serializedSource = serializeForScript(trimmed);
  const repaired = repairMermaidSource(trimmed);
  const serializedRepaired = serializeForScript(
    repaired === trimmed ? '' : repaired,
  );
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="${viewportContent}" />
  <style>
    html, body {
      margin: 0;
      padding: 0;
      background: ${surfaceChip};
      color: ${textPrimary};
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      overflow: auto;
    }
    #root {
      min-height: 100vh;
      box-sizing: border-box;
      padding: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    /* contain 模式:SVG 盒子撑满可视区,内容靠 preserveAspectRatio(默认 meet)
       等比缩放居中——小图放大、大图缩小,任何容器长宽比(竖屏/横屏/内联窄条)
       都不变形、不留大片空白、无内滚动。 */
    #root > svg {
      width: 100%;
      height: calc(100vh - 24px) !important;
    }
    #root.source {
      display: block;
    }
    pre {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 13px;
      line-height: 1.45;
      color: ${textSecondary};
    }
    .notice {
      margin-bottom: 8px;
      font-size: 12px;
      font-weight: 600;
      color: ${textTertiary};
      text-transform: uppercase;
    }
  </style>
</head>
<body>
  <!-- 首屏零外链阻塞:默认立即绘制图表源码;deferSource 模式留空背景。
       mermaid 就绪后原位升级为 SVG。 -->
  <div id="root" class="source">${firstFrameHtml}</div>
  <script>
    const source = ${serializedSource};
    const repairedSource = ${serializedRepaired};
    const root = document.getElementById('root');

    function showSource(label) {
      root.className = 'source';
      const pre = document.createElement('pre');
      pre.textContent = source || ${serializedEmptyDiagramLabel};
      root.innerHTML = '';
      if (label) {
        const notice = document.createElement('div');
        notice.className = 'notice';
        notice.textContent = label;
        root.appendChild(notice);
      }
      root.appendChild(pre);
      if (${theme.preview === true} && window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'mermaid-export', id: 'inline-preview', ok: false }));
      }
    }

    function snapshotPreview() {
      if (!${theme.preview === true}) return;
      Promise.resolve(document.fonts && document.fonts.ready).then(function () {
        window.__cindyMermaidExportPng('inline-preview', 3);
      });
    }

    const FLOWCHART_CSS = ${serializedFlowchartCss};
    const DATABASE_CSS = ${serializedDatabaseCss};
    const DATABASE_CLASS = '${MERMAID_DATABASE_CLASS}';
    const DATABASE_ICON_WIDTH = ${MERMAID_DATABASE_ICON_WIDTH};
    const DATABASE_ICON_RESERVE = ${MERMAID_DATABASE_ICON_RESERVE};
    const FLOWCHART_PADDING = ${MERMAID_FLOWCHART_PADDING};
    const RANK_SPACING = ${MERMAID_RANK_SPACING};

    function shouldStyleFlowchart(parsed) {
      if (!parsed || !parsed.diagramType) return false;
      var cfg = parsed.config || {};
      return (
        (parsed.diagramType === 'flowchart-v2' ||
          parsed.diagramType === 'flowchart' ||
          parsed.diagramType === 'flowchart-elk') &&
        !cfg.theme &&
        !cfg.themeVariables &&
        !cfg.themeCSS &&
        !cfg.look
      );
    }

    async function databaseLayout(mermaid, diagramSource) {
      if (
        (!diagramSource.includes('[(') && !diagramSource.includes('@{')) ||
        diagramSource.includes(DATABASE_CLASS)
      ) {
        return diagramSource;
      }
      var diagram = await mermaid.mermaidAPI.getDiagramFromText(diagramSource);
      var vertices = diagram && diagram.db && diagram.db.getVertices ? diagram.db.getVertices() : null;
      if (!vertices) return diagramSource;
      var dbTypes = { cylinder: true, cyl: true, db: true, database: true };
      var idPattern = /^[\\p{L}\\p{N}\\p{M}_.:/-]+$/u;
      var ids = [];
      vertices.forEach(function (vertex) {
        if (
          vertex &&
          vertex.type &&
          dbTypes[vertex.type] &&
          !vertex.icon &&
          !vertex.img &&
          typeof vertex.id === 'string' &&
          idPattern.test(vertex.id)
        ) {
          ids.push(vertex.id);
        }
      });
      if (!ids.length) return diagramSource;
      var lines = [diagramSource];
      for (var i = 0; i < ids.length; i++) {
        lines.push(ids[i] + '@{ shape: rect }');
      }
      lines.push('class ' + ids.join(',') + ' ' + DATABASE_CLASS);
      var layout = lines.join('\\n');
      var apiCfg = mermaid.mermaidAPI.getConfig ? mermaid.mermaidAPI.getConfig() : null;
      var maxTextSize = (apiCfg && apiCfg.maxTextSize) || 50000;
      return layout.length <= maxTextSize ? layout : diagramSource;
    }

    function roundBasicRects(fragment) {
      var rects = fragment.querySelectorAll('.node rect.basic.label-container:not([rx]), .cluster rect:not([rx])');
      for (var i = 0; i < rects.length; i++) {
        rects[i].setAttribute('rx', '14');
        rects[i].setAttribute('ry', '14');
      }
    }

    function resolveSvgTextBBoxHost() {
      if (typeof document !== 'undefined' && document.createElementNS) {
        var sampleText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        var proto = sampleText ? Object.getPrototypeOf(sampleText) : null;
        if (proto && typeof proto.getBBox === 'function') return proto;
      }
      if (typeof SVGElement !== 'undefined' && SVGElement.prototype && typeof SVGElement.prototype.getBBox === 'function') {
        return SVGElement.prototype;
      }
      return null;
    }

    async function renderWithDatabaseIconSpace(id, layout, reserveIconSpace) {
      if (!reserveIconSpace) {
        return { rendered: await window.mermaid.render(id, layout), dbMetrics: null };
      }
      var dbMetrics = {};
      var bboxHost = resolveSvgTextBBoxHost();
      var origGetBBox = bboxHost ? bboxHost.getBBox : null;
      var hadOwn = bboxHost ? Object.prototype.hasOwnProperty.call(bboxHost, 'getBBox') : false;
      var origDesc = hadOwn ? Object.getOwnPropertyDescriptor(bboxHost, 'getBBox') : null;
      if (bboxHost && origGetBBox) {
        bboxHost.getBBox = function () {
          var box = origGetBBox.call(this);
          var tag = this && this.tagName ? String(this.tagName).toLowerCase() : '';
          if (tag === 'text' && this.closest) {
            var dbNode = this.closest('.node.' + DATABASE_CLASS);
            if (dbNode && this.closest('.label')) {
              if (dbNode.id && box && Number.isFinite(box.x) && Number.isFinite(box.width)) {
                dbMetrics[dbNode.id] = { x: box.x, width: box.width };
              }
              if (box && Number.isFinite(box.width)) {
                var reservedWidth = box.width + DATABASE_ICON_RESERVE;
                if (typeof DOMRect === 'function') {
                  return new DOMRect(box.x, box.y, reservedWidth, box.height);
                }
                return { x: box.x, y: box.y, width: reservedWidth, height: box.height };
              }
            }
          }
          return box;
        };
      }
      try {
        return { rendered: await window.mermaid.render(id, layout), dbMetrics: dbMetrics };
      } finally {
        if (bboxHost && origGetBBox) {
          if (hadOwn && origDesc) {
            Object.defineProperty(bboxHost, 'getBBox', origDesc);
          } else {
            delete bboxHost.getBBox;
          }
        }
      }
    }

    function addDatabaseIcons(fragment, dbMetrics, labelPaddingX) {
      var rects = fragment.querySelectorAll('.node.' + DATABASE_CLASS + ' rect.label-container');
      var fallbackPadX = Number.isFinite(labelPaddingX) && labelPaddingX > 0 ? labelPaddingX : FLOWCHART_PADDING * 2;
      for (var i = 0; i < rects.length; i++) {
        var rect = rects[i];
        rect.classList.add('database');
        var node = rect.closest ? rect.closest('.node') : null;
        var icon = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        icon.setAttribute('class', 'database-icon');
        icon.setAttribute('aria-hidden', 'true');
        var fo = node ? node.querySelector('.label foreignObject') : null;
        if (fo) {
          var labelWidth = Number(fo.getAttribute('width')) || 0;
          icon.setAttribute('transform', 'translate(' + (-labelWidth / 2) + ', -10)');
        } else {
          var rx = Number(rect.getAttribute('x')) || 0;
          var labelGroup = node ? node.querySelector('.label') : null;
          var existingTransform = labelGroup ? (labelGroup.getAttribute('transform') || '') : '';
          var match = existingTransform.match(/translate\\(\\s*([+-]?[\\d.]+)(?:[\\s,]+([+-]?[\\d.]+))?\\s*\\)/);
          var tx = match ? (Number(match[1]) || 0) : 0;
          var ty = match && match[2] !== undefined ? Number(match[2]) : 0;
          var metric = dbMetrics && node && node.id ? dbMetrics[node.id] : null;
          var iconX;
          var shiftX;
          if (metric && Number.isFinite(metric.width) && Number.isFinite(metric.x)) {
            if (metric.width > 0) {
              iconX = -(metric.width + DATABASE_ICON_RESERVE) / 2;
              shiftX = (iconX + DATABASE_ICON_RESERVE) - (tx + metric.x);
            } else {
              iconX = -DATABASE_ICON_WIDTH / 2;
              shiftX = 0;
            }
          } else {
            iconX = rx + fallbackPadX;
            shiftX = DATABASE_ICON_RESERVE / 2;
          }
          if (labelGroup && shiftX !== 0) {
            if (match) {
              labelGroup.setAttribute(
                'transform',
                existingTransform.replace(match[0], 'translate(' + (tx + shiftX) + ', ' + ty + ')'),
              );
            } else {
              labelGroup.setAttribute('transform', ('translate(' + shiftX + ', 0) ' + existingTransform).trim());
            }
          }
          icon.setAttribute('transform', 'translate(' + iconX + ', -10)');
        }
        var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute(
          'd',
          'M0 4.25a7.5 2.5 0 1 0 15 0a7.5 2.5 0 1 0 -15 0v11.5a7.5 2.5 0 0 0 15 0V4.25M0 10a7.5 2.5 0 0 0 15 0',
        );
        icon.appendChild(path);
        if (rect.parentNode) rect.parentNode.insertBefore(icon, rect.nextSibling);
      }
    }

    function styleDecisionNodes(fragment) {
      var polygons = fragment.querySelectorAll('.node polygon.label-container');
      for (var i = 0; i < polygons.length; i++) {
        var polygon = polygons[i];
        var rawPoints = polygon.getAttribute('points');
        var pts = [];
        if (polygon.points && polygon.points.length === 4) {
          for (var j = 0; j < 4; j++) pts.push({ x: polygon.points[j].x, y: polygon.points[j].y });
        } else if (rawPoints) {
          var tokens = rawPoints.trim().split(/[\\s]+/);
          for (var k = 0; k < tokens.length; k++) {
            var parts = tokens[k].split(',');
            if (parts.length === 2) pts.push({ x: Number(parts[0]), y: Number(parts[1]) });
          }
        }
        if (pts.length !== 4) continue;
        var bottom = pts[0], right = pts[1], top = pts[2], left = pts[3];
        var r = bottom.x;
        if (
          !(r > 0) ||
          bottom.y !== 0 ||
          right.x !== 2 * r ||
          right.y !== -r ||
          top.x !== r ||
          top.y !== -2 * r ||
          left.x !== 0 ||
          left.y !== -r
        ) {
          continue;
        }
        polygon.classList.add('decision');
        if (!polygon.matches || !polygon.matches('.node.default > polygon:not([style])')) continue;
        var radius = Math.min(14, r * 0.32);
        var side = (r - radius) * Math.SQRT2 + 2 * radius;
        var rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('class', polygon.getAttribute('class') || '');
        rect.setAttribute('rx', String(radius));
        rect.setAttribute('ry', String(radius));
        rect.setAttribute('x', String(-side / 2));
        rect.setAttribute('y', String(-side / 2));
        rect.setAttribute('width', String(side));
        rect.setAttribute('height', String(side));
        rect.setAttribute(
          'transform',
          ((polygon.getAttribute('transform') || '') + ' translate(' + r + ' ' + (-r) + ') rotate(45)').trim(),
        );
        if (polygon.parentNode) polygon.parentNode.replaceChild(rect, polygon);
      }
    }

    function parseEdgePoints(encoded) {
      if (!encoded) return null;
      try {
        var points = JSON.parse(atob(encoded));
        if (
          Array.isArray(points) &&
          points.length === 3 &&
          points.every(function (p) { return p && Number.isFinite(p.x) && Number.isFinite(p.y); })
        ) {
          return points;
        }
      } catch (e) {
        return null;
      }
      return null;
    }

    function smoothStepLinks(fragment) {
      if (fragment.querySelector('.cluster, .node .label-container:not(rect.basic)')) return;
      var labelEls = fragment.querySelectorAll('.edgeLabels .label[data-id]');
      var labeledIds = {};
      for (var i = 0; i < labelEls.length; i++) {
        if (labelEls[i].textContent && labelEls[i].textContent.trim()) {
          labeledIds[labelEls[i].getAttribute('data-id')] = true;
        }
      }
      var edges = fragment.querySelectorAll('.edgePaths > path.flowchart-link[data-points][marker-end]:not([marker-start])');
      for (var j = 0; j < edges.length; j++) {
        var edge = edges[j];
        var edgeId = edge.getAttribute('data-id');
        var markerEnd = edge.getAttribute('marker-end') || '';
        if ((edgeId && labeledIds[edgeId]) || !markerEnd.endsWith('pointEnd)')) continue;
        var points = parseEdgePoints(edge.getAttribute('data-points'));
        if (!points) continue;
        var start = points[0], mid = points[1], end = points[2];
        if (
          end.y - start.y !== RANK_SPACING ||
          start.x === end.x ||
          (mid.x - start.x) * (end.x - mid.x) < 0
        ) {
          continue;
        }
        var y = end.y - 5;
        if (Math.abs(end.x - start.x) <= 6) {
          edge.setAttribute('d', 'M' + mid.x + ',' + start.y + 'V' + y);
          continue;
        }
        var bend = (y - start.y) * 0.57;
        edge.setAttribute(
          'd',
          'M' + start.x + ',' + start.y + 'C' + start.x + ',' + (start.y + bend) + ' ' + end.x + ',' + (y - bend) + ' ' + end.x + ',' + y,
        );
      }
    }

    function styleFlowchartSvg(svg, hasDatabaseCards, smooth, dbMetrics, labelPaddingX) {
      var template = document.createElement('template');
      template.innerHTML = svg;
      roundBasicRects(template.content);
      if (hasDatabaseCards) addDatabaseIcons(template.content, dbMetrics, labelPaddingX);
      if (smooth) smoothStepLinks(template.content);
      styleDecisionNodes(template.content);
      return template.innerHTML;
    }

    async function renderDiagram(id, diagramSource) {
      var baseConfig = {
        startOnLoad: false,
        suppressErrorRendering: true,
        securityLevel: 'strict',
        theme: '${mermaidTheme}',
        fontFamily: 'inherit',
        // htmlLabels:false 强制 SVG text 标签:foreignObject(HTML label)在 WebKit
        // 的 canvas 光栅化里会丢文字,导出 PNG 必须纯 SVG 文本;Mermaid 11.16 的
        // labelHelper 读取顶层 htmlLabels,必须在顶层与 flowchart 同时显式关闭。
        htmlLabels: false,
        flowchart: { useMaxWidth: false, htmlLabels: false },
        sequence: { useMaxWidth: false },
        class: { useMaxWidth: false },
        state: { useMaxWidth: false },
        er: { useMaxWidth: false },
        // gantt 不钉 useWidth 时按「渲染那一刻的窗口宽度」排版:竖屏打开即窄画布,
        // 日期轴挤叠,且 SVG 长宽比随渲染定死、旋转只缩放不重排。钉宽画布(横屏/
        // 桌面同级)让任何朝向打开都得到宽松布局,显示端 contain 等比缩放适配。
        gantt: { useMaxWidth: false, useWidth: 760 },
        journey: { useMaxWidth: false },
        pie: { useMaxWidth: false }
      };
      window.mermaid.initialize(baseConfig);
      var parsed = await window.mermaid.parse(diagramSource);
      var styled = shouldStyleFlowchart(parsed);
      var layout = diagramSource;
      if (styled) {
        try {
          layout = await databaseLayout(window.mermaid, diagramSource);
        } catch (dbErr) {
          layout = diagramSource;
        }
        var horizontal = /^\\s*(?:graph|flowchart(?:-elk)?)\\s+(?:LR|RL)\\b/im.test(diagramSource);
        window.mermaid.initialize(Object.assign({}, baseConfig, {
          themeCSS: layout === diagramSource ? FLOWCHART_CSS : FLOWCHART_CSS + DATABASE_CSS,
          themeVariables: { fontSize: '${MERMAID_NODE_FONT_SIZE}' },
          flowchart: {
            useMaxWidth: false,
            htmlLabels: false,
            curve: horizontal ? 'monotoneX' : 'monotoneY',
            wrappingWidth: 240,
            padding: FLOWCHART_PADDING,
            nodeSpacing: 40,
            rankSpacing: RANK_SPACING
          }
        }));
      }
      var hasDatabaseLayout = layout !== diagramSource;
      var renderResult;
      try {
        renderResult = await renderWithDatabaseIconSpace(id, layout, hasDatabaseLayout);
      } catch (renderErr) {
        if (!hasDatabaseLayout) throw renderErr;
        layout = diagramSource;
        hasDatabaseLayout = false;
        renderResult = await renderWithDatabaseIconSpace(id, diagramSource, false);
      }
      var rendered = renderResult.rendered;
      if (!styled) return rendered.svg;
      var cfg = (parsed && parsed.config) || {};
      var fc = cfg.flowchart || {};
      var isHorizontal = /^\\s*(?:graph|flowchart(?:-elk)?)\\s+(?:LR|RL)\\b/im.test(diagramSource);
      var smooth = !isHorizontal && !fc.curve && fc.padding == null && !/\\blinkStyle\\b|\\bcurve\\s*:/i.test(diagramSource);
      var effectivePadding = Number.isFinite(Number(fc.padding)) && Number(fc.padding) > 0 ? Number(fc.padding) : FLOWCHART_PADDING;
      return styleFlowchartSvg(rendered.svg, hasDatabaseLayout, smooth, renderResult.dbMetrics, effectivePadding * 2);
    }

    async function renderMermaid() {
      const trimmed = source.trim();
      if (!trimmed || !window.mermaid) return;
      try {
        const svg = await renderDiagram('mobile-mermaid-diagram', trimmed);
        root.className = '';
        root.innerHTML = svg;
        snapshotPreview();
      } catch (error) {
        // 原文失败 → 用 RN 侧预算好的修复版重试一次;再失败才降级源码展示。
        if (repairedSource) {
          try {
            const svg = await renderDiagram('mobile-mermaid-diagram-fixed', repairedSource);
            root.className = '';
            root.innerHTML = svg;
            snapshotPreview();
            return;
          } catch (retryError) {
            // fall through
          }
        }
        showSource('render failed');
      }
    }

    // 导出:把当前已渲染 SVG 光栅化为 PNG(base64)经 postMessage 回传 RN。
    // 尺寸取 viewBox 固有值(与显示缩放无关),按请求倍率放大并对 canvas 上限
    // (4096)收敛;实底填充查看器底色(透明 PNG 拷贝到浅/深底后难辨认)。
    window.__cindyMermaidExportPng = function (id, scale) {
      function post(payload) {
        if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      }
      try {
        var svg = root.querySelector('svg');
        if (!svg) { post({ type: 'mermaid-export', id: id, ok: false, error: 'not-rendered' }); return; }
        var vb = svg.viewBox && svg.viewBox.baseVal;
        var rect = svg.getBoundingClientRect();
        var w = (vb && vb.width) || rect.width || 800;
        var h = (vb && vb.height) || rect.height || 600;
        var effScale = Math.min(scale || 2, 4096 / Math.max(w, h));
        // Inline snapshots have a separate pixel budget; full-screen export keeps its resolution.
        if (id === 'inline-preview') effScale = Math.min(effScale, 1536 / Math.max(w, h));
        var xml = new XMLSerializer().serializeToString(svg);
        var img = new Image();
        img.onload = function () {
          try {
            var canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(w * effScale));
            canvas.height = Math.max(1, Math.round(h * effScale));
            var ctx = canvas.getContext('2d');
            ctx.fillStyle = '${surfaceChip}';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            var dataUrl = canvas.toDataURL('image/png');
            post({ type: 'mermaid-export', id: id, ok: true, width: canvas.width, height: canvas.height, base64: dataUrl.slice('data:image/png;base64,'.length) });
          } catch (e) {
            post({ type: 'mermaid-export', id: id, ok: false, error: String((e && e.message) || e) });
          }
        };
        img.onerror = function () { post({ type: 'mermaid-export', id: id, ok: false, error: 'svg-decode-failed' }); };
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
      } catch (e) {
        post({ type: 'mermaid-export', id: id, ok: false, error: String((e && e.message) || e) });
      }
    };

    // mermaid JS 随 Mobile 包分发,只在页面含图表时动态注入;
    // 执行失败停留在首屏源码,不产生空白页。
    (function () {
      if (!source.trim()) { ${exhaustFallback} return; }
      ${buildMermaidLoaderJs('renderMermaid();', exhaustFallback, theme.mermaidJs)}
    })();
  </script>
</body>
</html>`;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function serializeForScript(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
