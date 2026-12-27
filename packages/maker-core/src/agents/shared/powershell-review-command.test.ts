import { describe, expect, it } from 'vitest';

import { normalizeBuiltinToolForAutoReview } from '../claude-code/auto-review-policy.js';
import { classifyPiToolForAutoReview, normalizePiToolForAutoReview } from '../pi/auto-review-policy.js';
import { classifyShellCommand } from './auto-review.js';

const roots = ['C:/repo'];

function piAction(toolName: string, command: string) {
  return normalizePiToolForAutoReview({
    toolName, input: { command }, workspaceRoots: roots, resolvedCredentialPaths: [],
  });
}

function piVerdict(toolName: string, command: string) {
  return classifyPiToolForAutoReview({
    toolName, input: { command }, workspaceRoots: roots, resolvedCredentialPaths: [],
  });
}

const QUOTED_TRAILING_BACKSLASH = 'echo "C:\\repo\\"; npm test #"';

const NOT_AN_INTERPRETER_CALL = [
  'dir=/pwsh ls src',
  '& "dir=/pwsh" ls src',
  "& 'dir=/pwsh' ls src",
  'cat</pwsh',
  'ls;dir=/pwsh ls src',
  '& "/bin/pwsh"/../ls src',
];

describe('PowerShell 命令按 PowerShell 规则审核', () => {
  it('Pi 与 Claude 引擎交给审核的内容一致', () => {
    for (const command of [
      'git status',
      "Get-Content 'C:\\repo\\a.txt'",
      'pwsh -File a.ps1',
      "& 'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe' -File a.ps1",
      '   ',
      QUOTED_TRAILING_BACKSLASH,
      ...NOT_AN_INTERPRETER_CALL,
    ]) {
      expect(piAction('powershell', command), command)
        .toEqual(normalizeBuiltinToolForAutoReview('PowerShell', { command }));
    }
    expect(piAction('powershell', 'git status'))
      .toEqual({ kind: 'exec', command: "pwsh -Command 'git status'" });
  });

  it('引号内的反斜杠按 PowerShell 理解,不直接放行', () => {
    expect(piVerdict('powershell', QUOTED_TRAILING_BACKSLASH)).toBe('prompt');
  });

  it('bash 命令原样交给审核,判定不变', () => {
    for (const command of ['git status', 'echo "a b"', QUOTED_TRAILING_BACKSLASH]) {
      expect(piAction('bash', command), command).toEqual({ kind: 'exec', command });
      expect(piVerdict('bash', command), command).toBe('auto-approve');
    }
  });

  it('只有首个词确实是 PowerShell 程序时才原样透传', () => {
    for (const command of NOT_AN_INTERPRETER_CALL) {
      for (const action of [
        piAction('powershell', command),
        normalizeBuiltinToolForAutoReview('PowerShell', { command }),
      ]) {
        expect(action, command)
          .toMatchObject({ kind: 'exec', command: expect.stringMatching(/^pwsh -Command '/) });
        expect(action.kind === 'exec' && classifyShellCommand(action.command, roots), command)
          .toBe('prompt');
      }
    }
  });

  it('普通只读命令交给审核模型,不直接放行,也不升级为每次必问', () => {
    for (const command of ['git status', 'ls', 'cat README.md', 'Get-ChildItem', 'Get-Location']) {
      expect(piVerdict('powershell', command), command).toBe('prompt');
    }
  });
});
