import { expect, it, vi } from 'vitest';

import { renderMermaidDiagram } from '../mermaidDiagram';

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  mermaidAPI: {
    getConfig: vi.fn(() => ({})),
    getDiagramFromText: vi.fn(),
  },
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

it('renders the original diagram if Mermaid rejects the database card layout', async () => {
  const source = 'flowchart TD\n  D[(Storage)]';
  mermaid.parse.mockResolvedValue({ diagramType: 'flowchart-v2', config: {} });
  mermaid.mermaidAPI.getDiagramFromText.mockResolvedValue({
    db: { getVertices: () => new Map([['D', { id: 'D', type: 'cylinder' }]]) },
  });
  mermaid.render
    .mockClear()
    .mockRejectedValueOnce(new Error('layout rejected'))
    .mockResolvedValueOnce({ svg: '<svg />' });

  await expect(renderMermaidDiagram('storage', source, false, () => false)).resolves.toBe(
    '<svg />',
  );
  expect(mermaid.render).toHaveBeenCalledTimes(2);
  expect(mermaid.render.mock.calls[0][1]).not.toEqual(source);
  expect(mermaid.render.mock.calls[1][1]).toEqual(source);
});
