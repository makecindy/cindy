import type { MermaidConfig, ParseResult } from 'mermaid';

import { UI_TEXT_TOKEN_SIZES } from '../styles/generated/token-mappings';

const nodeFontSize = `${UI_TEXT_TOKEN_SIZES[15]}px`;
const branchFontSize = `${UI_TEXT_TOKEN_SIZES[13]}px`;

const flowchartCss = `
  .node .label-container {
    fill: color-mix(in srgb, var(--text-primary) 4%, var(--surface-elevated));
    stroke: color-mix(in srgb, var(--text-primary) 24%, var(--surface-elevated));
  }
  .node rect.basic.label-container:not([rx]), .cluster rect {
    rx: 14px;
    ry: 14px;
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
    stroke: color-mix(in srgb, var(--text-secondary) 85%, var(--surface-elevated));
  }
  .flowchart-link { stroke-linejoin: round; stroke-linecap: round; }
  .flowchart-link.edge-thickness-normal {
    stroke-width: 1.65px;
  }
  .marker {
    fill: color-mix(in srgb, var(--text-secondary) 85%, var(--surface-elevated));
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

const flowchartTokens = new Set(flowchartCss.match(/--[a-z0-9-]+/g));

export function inlineFlowchartColors(svg: SVGSVGElement): void {
  if (!svg.classList.contains('flowchart')) return;
  const theme = getComputedStyle(document.documentElement);
  for (const token of flowchartTokens) {
    svg.style.setProperty(token, theme.getPropertyValue(token));
  }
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

function styleDecisionNodes(svg: string): string {
  if (!svg.includes('<polygon')) return svg;
  const template = document.createElement('template');
  template.innerHTML = svg;
  const polygons = template.content.querySelectorAll<SVGPolygonElement>(
    '.node polygon.label-container',
  );
  let changed = false;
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
    changed = true;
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
  return changed ? template.innerHTML : svg;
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
    if (styled) {
      mermaid.initialize({
        ...base,
        themeCSS: flowchartCss,
        themeVariables: { fontSize: nodeFontSize },
        flowchart: {
          useMaxWidth: false,
          curve: /^\s*(?:graph|flowchart(?:-elk)?)\s+(?:LR|RL)\b/im.test(source)
            ? 'monotoneX'
            : 'monotoneY',
          padding: 10,
          nodeSpacing: 40,
          rankSpacing: 46,
        },
      });
    }
    const stagingId = `staging-${id}`;
    const { svg } = await mermaid.render(stagingId, source);
    if (isCancelled()) return null;
    return (styled ? styleDecisionNodes(svg) : svg).replaceAll(stagingId, id);
  });
  renderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}
