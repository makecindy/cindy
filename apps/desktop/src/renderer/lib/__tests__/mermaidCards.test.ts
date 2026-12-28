// @vitest-environment jsdom
import { expect, it } from 'vitest';

import { renderMermaidDiagram } from '../mermaidDiagram';

it('renders database cards for namespaced IDs alongside plain IDs', async () => {
  Object.defineProperty(SVGElement.prototype, 'getBBox', {
    configurable: true,
    value: () => ({ width: 80, height: 30, x: 0, y: 0 }),
  });
  try {
    const source = 'flowchart LR\nA[(Local)] --> db:prod[(Users)] --> db/archive[(Archive)]';
    const svg = await renderMermaidDiagram('stores', source, false, () => false);
    const root = document.createElement('div');
    root.innerHTML = svg!;
    expect(root.querySelectorAll('.flowchart-link')).toHaveLength(2);
    expect(root.querySelectorAll('.node .database-icon')).toHaveLength(3);
    expect(root.querySelectorAll('rect.label-container.database')).toHaveLength(3);
  } finally {
    Reflect.deleteProperty(SVGElement.prototype, 'getBBox');
  }
});
