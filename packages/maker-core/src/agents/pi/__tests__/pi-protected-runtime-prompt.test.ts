import { describe, expect, it } from 'vitest';

import { PI_PROTECTED_RUNTIME_PROMPT } from '../index.js';

describe('PI protected runtime prompt', () => {
  it('pins the exact wording: runtime copies read-only, project originals editable within task permissions', () => {
    expect(PI_PROTECTED_RUNTIME_PROMPT).toBe([
      '<cindy-protected-runtime-directory>',
      'Cindy keeps a per-session runtime directory holding read-only copies of the instructions and skills shown you, and only those copies are read-only — the originals in the project or working directory, including AGENTS.md and skills, stay editable whenever the task permissions allow edits, so do not create or modify files in the runtime directory and write working files in the task working directory or a system temporary directory.',
      '</cindy-protected-runtime-directory>',
    ].join('\n'));
  });

  it('carries no per-session path so the cached system prefix stays stable', () => {
    expect(PI_PROTECTED_RUNTIME_PROMPT).not.toContain('run-tmp');
    expect(PI_PROTECTED_RUNTIME_PROMPT.replace(/<\/?cindy-protected-runtime-directory>/g, ''))
      .not.toMatch(/[\\/]|[A-Za-z]:/);
    expect(PI_PROTECTED_RUNTIME_PROMPT.split('\n').filter((line) => line.startsWith('Cindy '))).toHaveLength(1);
  });
});
