import inherited from '../performance-benchmark/ui-page.mjs';

export default {
  name: 'markdown-render-benchmark',
  entry: './fixture.tsx',
  viewport: { width: 1000, height: 700 },
  real: 'Production MarkdownRenderer including highlighted code, GFM tables and Mermaid SVG',
  notCovered: 'Full message stream, visible display paint, GPU frames, model stream, persistence and IPC',
  stubs: inherited.stubs,
  cases: { default: { about: 'Empty isolated Markdown render benchmark before measured mount' } },
};
