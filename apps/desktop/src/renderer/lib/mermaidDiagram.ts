import type { Mermaid, MermaidConfig, ParseResult } from 'mermaid';
import type { FlowDB } from 'mermaid/dist/diagrams/flowchart/flowDb.js';

import { UI_TEXT_TOKEN_SIZES } from '../styles/generated/token-mappings';

const nodeFontSize = `${UI_TEXT_TOKEN_SIZES[15]}px`;
const branchFontSize = `${UI_TEXT_TOKEN_SIZES[13]}px`;

const databaseClass = 'cindyDatabaseCard';
const rankSpacing = 52;

const databaseCss = `
  .node.${databaseClass} .label > * > div {
    box-sizing: border-box;
    padding-left: 24px;
  }
  .node rect.label-container.database {
    fill: color-mix(in srgb, var(--info-700) 4%, var(--surface-elevated));
    stroke: color-mix(in srgb, var(--info-700) 30%, var(--surface-elevated));
  }
  .node .database-icon path {
    fill: none;
    stroke: color-mix(in srgb, var(--info-700) 80%, var(--text-primary));
    stroke-width: 1.6px;
    stroke-linejoin: round;
  }
`;

const flowchartCss = `
  .node .label-container {
    fill: color-mix(in srgb, var(--text-primary) 4%, var(--surface-elevated));
    stroke: color-mix(in srgb, var(--text-primary) 24%, var(--surface-elevated));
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
    fill: color-mix(in srgb, var(--info-700) 8%, var(--surface-elevated));
    stroke: color-mix(in srgb, var(--info-700) 50%, var(--surface-elevated));
    stroke-linejoin: round;
  }
  .cluster rect {
    fill: var(--surface-elevated);
    stroke: var(--border-default);
  }
  .node .label, .cluster-label, .flowchartTitleText {
    font-weight: 500;
  }
  .label text, .label span, .cluster-label span, .cluster-label text, .flowchartTitleText {
    color: var(--text-primary);
    fill: var(--text-primary);
  }
  .flowchart-link, .marker {
    stroke: color-mix(in srgb, var(--text-primary) 52%, var(--surface-elevated));
  }
  .flowchart-link { stroke-linejoin: round; stroke-linecap: round; }
  .flowchart-link.edge-thickness-normal {
    stroke-width: 1.5px;
  }
  .marker {
    fill: color-mix(in srgb, var(--text-primary) 52%, var(--surface-elevated));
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
    background-color: var(--surface-elevated);
    font-size: ${branchFontSize};
    font-weight: 500;
  }
  .edgeLabel rect {
    opacity: 1;
    fill: var(--surface-elevated);
  }
  .edgeLabel span, .edgeLabel text {
    fill: var(--text-secondary-mid);
    color: var(--text-secondary-mid);
  }
`;

const flowchartTokens = new Set((flowchartCss + databaseCss).match(/--[a-z0-9-]+/g));

export function inlineFlowchartColors(svg: SVGSVGElement): void {
  if (!svg.classList.contains('flowchart')) return;
  const theme = getComputedStyle(document.documentElement);
  for (const token of flowchartTokens) {
    svg.style.setProperty(token, theme.getPropertyValue(token));
  }
}

export function standaloneMermaidSvg(svg: string): string {
  if (![...flowchartTokens].some((token) => svg.includes(`var(${token})`))) return svg;
  const template = document.createElement('template');
  template.innerHTML = svg;
  const diagram = template.content.querySelector('svg');
  if (!diagram?.classList.contains('flowchart')) return svg;
  inlineFlowchartColors(diagram);
  // HTML parsing leaves Mermaid's XHTML namespace as a plain attribute.
  // XMLSerializer supplies the declaration itself for foreignObject labels.
  for (const label of diagram.querySelectorAll('foreignObject [xmlns]')) {
    if (label.getAttribute('xmlns') === label.namespaceURI) label.removeAttribute('xmlns');
  }
  return new XMLSerializer().serializeToString(diagram);
}

function shouldStyleFlowchart({ diagramType, config }: ParseResult): boolean {
  return (
    (diagramType === 'flowchart-v2' ||
      diagramType === 'flowchart' ||
      diagramType === 'flowchart-elk') &&
    !config.theme &&
    !config.themeVariables &&
    !config.themeCSS &&
    !config.look
  );
}

async function databaseLayout(
  mermaid: Mermaid,
  source: string,
  config: MermaidConfig,
): Promise<string> {
  if (
    (!source.includes('[(') && !source.includes('@{')) ||
    config.htmlLabels === false ||
    config.flowchart?.htmlLabels === false ||
    source.includes(databaseClass)
  )
    return source;
  const { db } = await mermaid.mermaidAPI.getDiagramFromText(source);
  const vertices = (db as Partial<FlowDB>).getVertices?.();
  if (!vertices) return source;
  const ids = Array.from(vertices.values())
    .filter(
      ({ type, id, icon, img }) =>
        type &&
        ['cylinder', 'cyl', 'db', 'database'].includes(type) &&
        !icon &&
        !img &&
        /^[\p{L}\p{N}\p{M}_.-]+$/u.test(id),
    )
    .map(({ id }) => id);
  if (!ids.length) return source;
  const layout = [
    source,
    ...ids.map((id) => `${id}@{ shape: rect }`),
    `class ${ids.join(',')} ${databaseClass}`,
  ].join('\n');
  return layout.length <= (mermaid.mermaidAPI.getConfig().maxTextSize ?? 50000) ? layout : source;
}

function addDatabaseIcons(root: DocumentFragment): void {
  for (const rect of root.querySelectorAll<SVGRectElement>(
    `.node.${databaseClass} rect.label-container`,
  )) {
    rect.classList.add('database');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    icon.setAttribute('class', 'database-icon');
    icon.setAttribute('aria-hidden', 'true');
    const label = rect.closest('.node')?.querySelector('.label foreignObject');
    const labelWidth = Number(label?.getAttribute('width'));
    icon.setAttribute('transform', `translate(${-labelWidth / 2}, -10)`);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute(
      'd',
      'M0 4.25a7.5 2.5 0 1 0 15 0a7.5 2.5 0 1 0 -15 0v11.5a7.5 2.5 0 0 0 15 0V4.25M0 10a7.5 2.5 0 0 0 15 0',
    );
    icon.append(path);
    rect.after(icon);
  }
}

function styleDecisionNodes(root: DocumentFragment): void {
  const polygons = root.querySelectorAll<SVGPolygonElement>('.node polygon.label-container');
  for (const polygon of polygons) {
    if (polygon.points.length !== 4) continue;
    const [bottom, right, top, left] = Array.from(polygon.points);
    const r = bottom.x;
    if (
      r <= 0 ||
      bottom.y !== 0 ||
      right.x !== 2 * r ||
      right.y !== -r ||
      top.x !== r ||
      top.y !== -2 * r ||
      left.x !== 0 ||
      left.y !== -r
    )
      continue;

    polygon.classList.add('decision');
    if (!polygon.matches('.node.default > polygon:not([style])')) continue;

    const radius = Math.min(14, r * 0.32);
    const side = (r - radius) * Math.SQRT2 + 2 * radius;
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('class', polygon.classList.value);
    rect.setAttribute('rx', String(radius));
    rect.setAttribute('x', String(-side / 2));
    rect.setAttribute('y', String(-side / 2));
    rect.setAttribute('width', String(side));
    rect.setAttribute('height', String(side));
    rect.setAttribute(
      'transform',
      `${polygon.getAttribute('transform') ?? ''} translate(${r} ${-r}) rotate(45)`,
    );
    polygon.replaceWith(rect);
  }
}

function edgePoints(encoded: string | undefined): { x: number; y: number }[] | undefined {
  if (!encoded) return;
  try {
    const points = JSON.parse(atob(encoded));
    if (
      Array.isArray(points) &&
      points.length === 3 &&
      points.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))
    )
      return points;
  } catch {
    return;
  }
}

function smoothStepLinks(root: DocumentFragment): void {
  if (root.querySelector('.cluster, .node .label-container:not(rect.basic)')) return;
  const labels = new Set(
    Array.from(root.querySelectorAll<SVGGElement>('.edgeLabels .label[data-id]'))
      .filter((label) => label.textContent?.trim())
      .map((label) => label.dataset.id),
  );
  for (const edge of root.querySelectorAll<SVGPathElement>(
    '.edgePaths > path.flowchart-link[data-points][marker-end]:not([marker-start])',
  )) {
    if (labels.has(edge.dataset.id) || !edge.getAttribute('marker-end')?.endsWith('pointEnd)'))
      continue;
    const points = edgePoints(edge.dataset.points);
    if (!points) continue;
    const [start, mid, end] = points;
    if (
      end.y - start.y !== rankSpacing ||
      start.x === end.x ||
      (mid.x - start.x) * (end.x - mid.x) < 0
    )
      continue;
    const y = end.y - 5;
    if (Math.abs(end.x - start.x) <= 6) {
      edge.setAttribute('d', `M${mid.x},${start.y}V${y}`);
      continue;
    }
    const bend = (y - start.y) * 0.57;
    edge.setAttribute(
      'd',
      `M${start.x},${start.y}C${start.x},${start.y + bend} ${end.x},${y - bend} ${end.x},${y}`,
    );
  }
}

function styleFlowchart(svg: string, cards: boolean, smooth: boolean): string {
  if (!cards && !svg.includes('<polygon') && !(smooth && svg.includes('data-points='))) return svg;
  const template = document.createElement('template');
  template.innerHTML = svg;
  if (cards) addDatabaseIcons(template.content);
  if (smooth) smoothStepLinks(template.content);
  styleDecisionNodes(template.content);
  return template.innerHTML;
}

let renderQueue = Promise.resolve();

export function renderMermaidDiagram(
  id: string,
  source: string,
  dark: boolean,
  isCancelled: () => boolean,
): Promise<string | null> {
  const task = renderQueue.then(async () => {
    if (isCancelled()) return null;
    const { default: mermaid } = await import('mermaid');
    if (isCancelled()) return null;
    const base: MermaidConfig = {
      startOnLoad: false,
      suppressErrorRendering: true,
      securityLevel: 'strict',
      fontFamily: 'inherit',
      theme: dark ? 'dark' : 'default',
      flowchart: { useMaxWidth: false },
      sequence: { useMaxWidth: false },
      class: { useMaxWidth: false },
      state: { useMaxWidth: false },
      er: { useMaxWidth: false },
      gantt: { useMaxWidth: false },
      journey: { useMaxWidth: false },
      pie: { useMaxWidth: false },
    };
    mermaid.initialize(base);
    const parsed = await mermaid.parse(source);
    if (isCancelled()) return null;
    const styled = shouldStyleFlowchart(parsed);
    let layout = styled
      ? await databaseLayout(mermaid, source, parsed.config).catch(() => source)
      : source;
    if (isCancelled()) return null;
    const horizontal = /^\s*(?:graph|flowchart(?:-elk)?)\s+(?:LR|RL)\b/im.test(source);
    if (styled) {
      mermaid.initialize({
        ...base,
        themeCSS: layout === source ? flowchartCss : flowchartCss + databaseCss,
        themeVariables: { fontSize: nodeFontSize },
        flowchart: {
          useMaxWidth: false,
          curve: horizontal ? 'monotoneX' : 'monotoneY',
          wrappingWidth: 240,
          padding: 10,
          nodeSpacing: 40,
          rankSpacing,
        },
      });
    }
    const stagingId = `staging-${id}`;
    let svg: string;
    try {
      svg = (await mermaid.render(stagingId, layout)).svg;
    } catch (error) {
      if (isCancelled()) return null;
      if (layout === source) throw error;
      layout = source;
      svg = (await mermaid.render(stagingId, source)).svg;
    }
    if (isCancelled()) return null;
    if (!styled) return svg.replaceAll(stagingId, id);
    const smooth =
      !horizontal &&
      !parsed.config.flowchart?.curve &&
      parsed.config.flowchart?.padding == null &&
      !/\blinkStyle\b|\bcurve\s*:/i.test(source);
    return styleFlowchart(svg, layout !== source, smooth).replaceAll(stagingId, id);
  });
  renderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}
