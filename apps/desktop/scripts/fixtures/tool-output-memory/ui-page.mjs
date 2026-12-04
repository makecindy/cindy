import inherited from '../performance-benchmark/ui-page.mjs';

export default {
  name: 'tool-output-memory', entry: './fixture.tsx',
  viewport: { width: 1000, height: 700 },
  real: 'Production ToolCallCard output rendering in an isolated Electron renderer',
  notCovered: 'Real model/tool request, Cindy session persistence, Main IPC pipeline, foreground paint',
  stubs: inherited.stubs,
  cases: { default: { about: 'Isolated tool card before emitting a synthetic result' } },
};
