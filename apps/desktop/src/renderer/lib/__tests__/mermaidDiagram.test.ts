import { expect, it, vi } from 'vitest';

import { renderMermaidDiagram } from '../mermaidDiagram';

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({ default: mermaid }));

it('skips cancelled diagrams during parsing and in the queue without blocking the next diagram', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const parsed = { diagramType: 'flowchart-v2', config: { theme: 'default' } };
  mermaid.parse.mockResolvedValue(parsed).mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return parsed;
  });
  mermaid.render.mockResolvedValue({ svg: '<svg />' });

  let cancelled = false;
  const parsing = renderMermaidDiagram('a', 'graph TD; A', false, () => cancelled);
  await started.promise;
  const queued = renderMermaidDiagram('b', 'graph TD; B', false, () => cancelled);
  cancelled = true;
  const current = renderMermaidDiagram('c', 'graph TD; C', false, () => false);
  resume.resolve();

  expect(await Promise.all([parsing, queued, current])).toEqual([null, null, '<svg />']);
  expect(mermaid.parse.mock.calls.map(([source]) => source)).toEqual([
    'graph TD; A',
    'graph TD; C',
  ]);
  expect(mermaid.render.mock.calls.map(([, source]) => source)).toEqual(['graph TD; C']);
});
