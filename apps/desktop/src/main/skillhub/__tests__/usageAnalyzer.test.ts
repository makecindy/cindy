import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { analyzeSkillUsageTranscript, hashSkillContent } from '../usageAnalyzer';

const claudeSessionId = '15356275-b340-401f-abd1-3bc2bd4824c5';
const tmpRoots: string[] = [];

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function claudeLine(value: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: claudeSessionId,
    timestamp: '2026-06-18T01:00:00.000Z',
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-ts',
    cwd: 'D:\\agent-workspaces\\sample-project',
    ...value,
  });
}

function codexLine(value: Record<string, unknown>): string {
  return JSON.stringify({
    timestamp: '2026-06-18T01:00:00.000Z',
    ...value,
  });
}

function createSkillDir(skillName: string, skillDocument: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `xdt-skill-${skillName}-`));
  const skillDir = path.join(root, skillName);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillDocument);
  tmpRoots.push(root);
  return skillDir;
}

function skillDocument(skillName: string, body: string): string {
  return [
    '---',
    `name: ${skillName}`,
    `description: ${skillName} description`,
    '---',
    `# ${skillName}`,
    '',
    body,
  ].join('\n');
}

function claudeSkillInjection(skillDir: string, document: string, extraLines: string[] = []): string {
  return [
    `Base directory for this skill: ${skillDir}`,
    '',
    document,
    ...(extraLines.length > 0 ? ['', ...extraLines] : []),
  ].join('\n');
}

function codexSkillInjection(skillName: string, skillDir: string, document: string): string {
  return [
    `<skill name="${skillName}">`,
    `Base directory for this skill: ${skillDir}`,
    '',
    document,
    '</skill>',
  ].join('\n');
}

function codexToolCall(callId: string, command: string): string {
  return codexLine({
    type: 'response_item',
    payload: {
      type: 'function_call',
      call_id: callId,
      name: 'functions.shell_command',
      arguments: JSON.stringify({ command }),
    },
  });
}

function codexToolOutput(callId: string, output = 'Exit code: 0\nOK'): string {
  return codexLine({
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      call_id: callId,
      output,
    },
  });
}

describe('analyzeSkillUsageTranscript', () => {
  it('hashes injected skill content as the observed document version', () => {
    const document = skillDocument('parallel-web-search', 'Use parallel-cli for web search.');
    const skillDir = createSkillDir('parallel-web-search', document);
    const first = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: 'D:\\agent-transcripts\\claude\\session-a.jsonl',
      lines: [
        claudeLine({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'text',
                text: claudeSkillInjection(skillDir, document, [
                  'ARGUMENTS:',
                  'Search the web for: canonical version hash',
                  'Run: parallel-cli search "canonical version hash"',
                ]),
              },
            ],
          },
        }),
      ],
    });
    const second = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: 'D:\\agent-transcripts\\claude\\session-b.jsonl',
      lines: [
        claudeLine({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'text',
                text: claudeSkillInjection(skillDir, document, [
                  'ARGUMENTS:',
                  'Search the web for: injected instance hash',
                  'Run: parallel-cli search "injected instance hash"',
                ]),
              },
            ],
          },
        }),
      ],
    });

    expect(first.exposures).toHaveLength(1);
    expect(second.exposures).toHaveLength(1);
    expect(first.exposures[0]).toMatchObject({
      skillName: 'parallel-web-search',
      skillPath: skillDir,
      source: 'claude_skill_content_injection',
      skillDocumentHash: hashSkillContent(document),
      documentHashSource: 'transcript_skill_content',
    });
    expect(second.exposures[0].skillDocumentHash).toBe(first.exposures[0].skillDocumentHash);
    expect(second.exposures[0].exposureContentHash).not.toBe(first.exposures[0].exposureContentHash);
  });

  it('does not rewrite historical injection versions from the current local SKILL.md', () => {
    const historicalDocument = skillDocument('word-doc', 'Use mammoth for legacy Word extraction.');
    const currentDocument = skillDocument('word-doc', 'Use markitdown for current Word extraction.');
    const skillDir = createSkillDir('word-doc', currentDocument);
    const result = analyzeSkillUsageTranscript({
      agentKind: 'codex',
      sessionId: 'codex-local',
      sdkSessionId: '019ed673-c614-7ac1-8d22-c0ddc81f9cf0',
      rawFilePath: '/agent-transcripts/codex/2026/06/18/historical-version.jsonl',
      lines: [
        codexLine({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: codexSkillInjection('word-doc', skillDir, historicalDocument) }],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(1);
    expect(result.exposures[0]).toMatchObject({
      skillName: 'word-doc',
      skillPath: skillDir,
      source: 'codex_skill_injection',
      skillDocumentHash: hashSkillContent(historicalDocument),
      documentHashSource: 'transcript_skill_content',
    });
    expect(result.exposures[0].skillDocumentHash).not.toBe(hashSkillContent(currentDocument));
  });

  it('hashes injected exposures even when the local SKILL.md is unavailable', () => {
    const missingSkillDir = path.join(os.tmpdir(), 'xdt-missing-skill', 'word-doc');
    const document = skillDocument('word-doc', 'Use python-docx for Word files.');
    const result = analyzeSkillUsageTranscript({
      agentKind: 'codex',
      sessionId: 'codex-local',
      sdkSessionId: '019ed673-c614-7ac1-8d22-c0ddc81f9cf0',
      rawFilePath: '/agent-transcripts/codex/2026/06/18/rollout.jsonl',
      lines: [
        codexLine({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: codexSkillInjection('word-doc', missingSkillDir, document) }],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(1);
    expect(result.exposures[0]).toMatchObject({
      skillName: 'word-doc',
      skillPath: missingSkillDir,
      source: 'codex_skill_injection',
      skillDocumentHash: hashSkillContent(document),
      documentHashSource: 'transcript_skill_content',
    });
    expect(result.exposures[0].exposureContentHash).toBe(hashSkillContent(document));
  });

  it('uses SKILL.md file-read content as the document hash source', () => {
    const document = skillDocument('code-discipline', 'Use local patterns before editing.');
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: 'D:\\agent-transcripts\\claude\\subagents\\agent.jsonl',
      lines: [
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_read_skill',
                name: 'Read',
                input: { file_path: 'D:\\agent-skill-roots\\claude\\code-discipline\\SKILL.md' },
              },
            ],
          },
        }),
        claudeLine({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_read_skill',
                content: [
                  '1\t---',
                  '2\tname: code-discipline',
                  '3\tdescription: code-discipline description',
                  '4\t---',
                  '5\t# code-discipline',
                  '6\t',
                  '7\tUse local patterns before editing.',
                ].join('\n'),
              },
            ],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(1);
    expect(result.exposures[0]).toMatchObject({
      skillName: 'code-discipline',
      skillPath: 'D:\\agent-skill-roots\\claude\\code-discipline',
      source: 'claude_skill_file_read',
      toolUseId: 'toolu_read_skill',
      skillDocumentHash: hashSkillContent(document),
      exposureContentHash: hashSkillContent(document),
      documentHashSource: 'transcript_file_read',
    });
  });

  it('does not mis-parse a Pi transcript as Codex (Pi is explicitly skipped, no exposures)', () => {
    const document = skillDocument('code-discipline', 'Use local patterns before editing.');
    const result = analyzeSkillUsageTranscript({
      agentKind: 'pi',
      sessionId: 'pi-local',
      sdkSessionId: '019ed673-c614-7ac1-8d22-c0ddc81f9cf0',
      rawFilePath: '/agent-transcripts/pi/2026/06/18/skip.jsonl',
      lines: [
        codexLine({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: codexSkillInjection('code-discipline', '/agent-skill-roots/pi/code-discipline', document),
              },
            ],
          },
        }),
      ],
    });
    expect(result.exposures).toEqual([]);
  });

  it('counts repeated tool calls only inside the active exposure window', () => {
    const firstDocument = skillDocument('code-discipline', 'Use local patterns before editing.');
    const secondDocument = skillDocument('systematic-debugging', 'Find the root cause first.');
    const result = analyzeSkillUsageTranscript({
      agentKind: 'codex',
      sessionId: 'codex-local',
      sdkSessionId: '019ed673-c614-7ac1-8d22-c0ddc81f9cf0',
      rawFilePath: '/agent-transcripts/codex/2026/06/18/repeated-scope.jsonl',
      lines: [
        codexLine({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: codexSkillInjection('code-discipline', '/agent-skill-roots/codex/code-discipline', firstDocument),
              },
            ],
          },
        }),
        codexToolCall('call_first_test', 'pnpm test'),
        codexToolOutput('call_first_test'),
        codexLine({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: codexSkillInjection(
                  'systematic-debugging',
                  '/agent-skill-roots/codex/systematic-debugging',
                  secondDocument,
                ),
              },
            ],
          },
        }),
        codexToolCall('call_second_test', 'pnpm test'),
        codexToolOutput('call_second_test'),
        codexToolCall('call_second_test_repeat', 'pnpm test'),
        codexToolOutput('call_second_test_repeat'),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    expect(result.exposures[0].observation).toMatchObject({
      toolCallCount: 1,
      repeatedToolCallCount: 0,
      commandCallCount: 1,
    });
    expect(result.exposures[1].observation).toMatchObject({
      toolCallCount: 2,
      repeatedToolCallCount: 1,
      commandCallCount: 2,
    });
  });

  it('attributes tool observations to every active skill exposure in the same turn', () => {
    const firstDocument = skillDocument('code-discipline', 'Use local patterns before editing.');
    const secondDocument = skillDocument('systematic-debugging', 'Find the root cause first.');
    const firstSkillDir = createSkillDir('code-discipline', firstDocument);
    const secondSkillDir = createSkillDir('systematic-debugging', secondDocument);
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: 'D:\\agent-transcripts\\claude\\session-multi-skill.jsonl',
      lines: [
        claudeLine({
          type: 'system',
          attachment: {
            type: 'invoked_skills',
            skills: [
              { name: 'code-discipline', content: claudeSkillInjection(firstSkillDir, firstDocument) },
              { name: 'systematic-debugging', content: claudeSkillInjection(secondSkillDir, secondDocument) },
            ],
          },
        }),
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_test',
                name: 'Bash',
                input: { command: 'pnpm test' },
              },
            ],
          },
        }),
        claudeLine({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_test',
                content: 'Exit code: 1\nOutput:\nfailed',
              },
            ],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    for (const exposure of result.exposures) {
      expect(exposure.observation).toMatchObject({
        toolCallCount: 1,
        repeatedToolCallCount: 0,
        toolErrorCount: 1,
        commandCallCount: 1,
        commandFailureCount: 1,
      });
    }
  });

  it('counts a tool result once when the transcript repeats it', () => {
    const document = skillDocument('code-discipline', 'Use local patterns before editing.');
    const result = analyzeSkillUsageTranscript({
      agentKind: 'codex',
      sessionId: 'codex-local',
      sdkSessionId: '019ed673-c614-7ac1-8d22-c0ddc81f9cf0',
      rawFilePath: '/agent-transcripts/codex/2026/06/18/repeated-result.jsonl',
      lines: [
        codexLine({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: codexSkillInjection('code-discipline', '/agent-skill-roots/codex/code-discipline', document),
              },
            ],
          },
        }),
        codexToolCall('call_failed_test', 'pnpm test'),
        codexToolOutput('call_failed_test', 'Exit code: 1\nOutput:\nfailed'),
        codexToolOutput('call_failed_test', 'Exit code: 1\nOutput:\nfailed'),
      ],
    });

    expect(result.exposures).toHaveLength(1);
    expect(result.exposures[0].observation).toMatchObject({
      toolCallCount: 1,
      toolErrorCount: 1,
      commandCallCount: 1,
      commandFailureCount: 1,
    });
  });

  it('stops attributing Codex tool calls after the next user turn starts', () => {
    const document = skillDocument('code-discipline', 'Use local patterns before editing.');
    const result = analyzeSkillUsageTranscript({
      agentKind: 'codex',
      sessionId: 'codex-local',
      sdkSessionId: '019ed673-c614-7ac1-8d22-c0ddc81f9cf0',
      rawFilePath: '/agent-transcripts/codex/2026/06/18/turn-boundary.jsonl',
      lines: [
        codexLine({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: codexSkillInjection('code-discipline', '/agent-skill-roots/codex/code-discipline', document),
              },
            ],
          },
        }),
        codexToolCall('call_in_turn', 'pnpm test'),
        codexToolOutput('call_in_turn'),
        codexLine({
          type: 'event_msg',
          payload: { type: 'user_message', message: '继续改另一个问题' },
        }),
        codexToolCall('call_next_turn', 'pnpm test'),
        codexToolOutput('call_next_turn'),
      ],
    });

    expect(result.exposures).toHaveLength(1);
    expect(result.exposures[0].observation).toMatchObject({
      toolCallCount: 1,
      commandCallCount: 1,
    });
  });

  it('produces the same document hash for Claude Skill tool body without frontmatter and Read output with a trailing blank line', () => {
    const document = skillDocument('code-discipline', 'Use local patterns before editing.');
    const bodyOnly = ['# code-discipline', '', 'Use local patterns before editing.'].join('\n');
    const skillDir = '/agent-skill-roots/claude/code-discipline';
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: '/agent-transcripts/claude/session-skill-and-read.jsonl',
      lines: [
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_skill',
                name: 'Skill',
                input: { skill: 'code-discipline' },
              },
            ],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          sourceToolUseID: 'toolu_skill',
          message: {
            role: 'user',
            content: [
              {
                type: 'text',
                text: claudeSkillInjection(skillDir, bodyOnly),
              },
            ],
          },
        }),
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_read_trailing_tab',
                name: 'Read',
                input: { file_path: `${skillDir}/SKILL.md` },
              },
            ],
          },
        }),
        claudeLine({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_read_trailing_tab',
                content: [
                  '     1\t---',
                  '     2\tname: code-discipline',
                  '     3\tdescription: code-discipline description',
                  '     4\t---',
                  '     5\t# code-discipline',
                  '     6\t',
                  '     7\tUse local patterns before editing.',
                  '     8\t',
                ].join('\n'),
              },
            ],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    const expectedHash = hashSkillContent(document);
    expect(result.exposures[0]).toMatchObject({
      skillName: 'code-discipline',
      source: 'claude_skill_tool',
      skillDocumentHash: expectedHash,
    });
    expect(result.exposures[1]).toMatchObject({
      skillName: 'code-discipline',
      source: 'claude_skill_file_read',
      skillDocumentHash: expectedHash,
    });
  });

  it('keeps leading horizontal rules intact when hashing frontmatter-less skill bodies and handles arrow line numbers', () => {
    const bodyWithRule = ['---', '# section one', '---', 'Body line.'].join('\n');
    const document = ['---', 'name: rule-skill', 'description: desc', '---', bodyWithRule].join('\n');
    const skillDir = '/agent-skill-roots/claude/rule-skill';
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: '/agent-transcripts/claude/session-arrow-and-rule.jsonl',
      lines: [
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_skill', name: 'Skill', input: { skill: 'rule-skill' } }],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          sourceToolUseID: 'toolu_skill',
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection(skillDir, bodyWithRule) }],
          },
        }),
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_read_arrow', name: 'Read', input: { file_path: `${skillDir}/SKILL.md` } }],
          },
        }),
        claudeLine({
          type: 'user',
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: 'toolu_read_arrow',
              content: [
                '     1→---',
                '     2→name: rule-skill',
                '     3→description: desc',
                '     4→---',
                '     5→---',
                '     6→# section one',
                '     7→---',
                '     8→Body line.',
                '     9→',
              ].join('\n'),
            }],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    expect(result.exposures[0].skillDocumentHash).toBe(hashSkillContent(document));
    expect(result.exposures[1].skillDocumentHash).toBe(hashSkillContent(document));
  });

  it('preserves leading labeled Markdown blocks in stripped Claude Skill bodies', () => {
    const firstBody = ['---', 'Note: follow v1 rules', '---', 'Shared body.'].join('\n');
    const secondBody = ['---', 'Note: follow v2 rules', '---', 'Shared body.'].join('\n');
    const firstDocument = ['---', 'name: note-skill', 'description: desc', '---', firstBody].join('\n');
    const secondDocument = ['---', 'name: note-skill', 'description: desc', '---', secondBody].join('\n');
    const skillDir = '/agent-skill-roots/claude/note-skill';
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: '/agent-transcripts/claude/session-note-section.jsonl',
      lines: [
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_v1', name: 'Skill', input: { skill: 'note-skill' } }],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          sourceToolUseID: 'toolu_v1',
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection(skillDir, firstBody) }],
          },
        }),
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_v2', name: 'Skill', input: { skill: 'note-skill' } }],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          sourceToolUseID: 'toolu_v2',
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection(skillDir, secondBody) }],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    expect(result.exposures[0].skillDocumentHash).toBe(hashSkillContent(firstDocument));
    expect(result.exposures[1].skillDocumentHash).toBe(hashSkillContent(secondDocument));
    expect(result.exposures[0].skillDocumentHash).not.toBe(result.exposures[1].skillDocumentHash);
  });

  it('prefers exact pending skill name over cindy-prefixed alias when matching without sourceToolUseID', () => {
    const userDocument = skillDocument('learn', 'User learn instructions.');
    const builtInBody = ['# Learn', '', 'Built-in learn instructions.'].join('\n');
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: '/agent-transcripts/claude/session-pending-precedence.jsonl',
      lines: [
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_builtin', name: 'Skill', input: { skill: 'cindy:learn' } },
              { type: 'tool_use', id: 'toolu_user', name: 'Skill', input: { skill: 'learn' } },
            ],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection('/user-skills/learn', userDocument) }],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection('/app/managed-agent-skills/cindy/skills/learn', builtInBody) }],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    expect(result.exposures[0]).toMatchObject({
      skillName: 'learn',
      toolUseId: 'toolu_user',
      skillDocumentHash: hashSkillContent(userDocument),
    });
    expect(result.exposures[1]).toMatchObject({
      skillName: 'cindy:learn',
      toolUseId: 'toolu_builtin',
      skillDocumentHash: hashSkillContent(builtInBody),
    });
  });

  it('preserves leading non-YAML Markdown blocks that contain a description label', () => {
    const firstBody = ['---', 'Read this first.', 'description: v1', '---', 'Shared body.'].join('\n');
    const secondBody = ['---', 'Read this first.', 'description: v2', '---', 'Shared body.'].join('\n');
    const firstDocument = ['---', 'name: prose-skill', 'description: desc', '---', firstBody].join('\n');
    const secondDocument = ['---', 'name: prose-skill', 'description: desc', '---', secondBody].join('\n');
    const skillDir = '/agent-skill-roots/claude/prose-skill';
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: '/agent-transcripts/claude/session-prose-section.jsonl',
      lines: [
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_v1', name: 'Skill', input: { skill: 'prose-skill' } }],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          sourceToolUseID: 'toolu_v1',
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection(skillDir, firstBody) }],
          },
        }),
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_v2', name: 'Skill', input: { skill: 'prose-skill' } }],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          sourceToolUseID: 'toolu_v2',
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection(skillDir, secondBody) }],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    expect(result.exposures[0].skillDocumentHash).toBe(hashSkillContent(firstDocument));
    expect(result.exposures[1].skillDocumentHash).toBe(hashSkillContent(secondDocument));
    expect(result.exposures[0].skillDocumentHash).not.toBe(result.exposures[1].skillDocumentHash);
  });

  it('does not match a third-party plugin skill to a pending cindy-prefixed call without sourceToolUseID', () => {
    const externalBody = ['# Tools Learn', '', 'External plugin learn instructions.'].join('\n');
    const builtInBody = ['# Cindy Learn', '', 'Built-in learn instructions.'].join('\n');
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: '/agent-transcripts/claude/session-external-plugin-pending.jsonl',
      lines: [
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_external', name: 'Skill', input: { skill: 'tools:learn' } },
              { type: 'tool_use', id: 'toolu_builtin', name: 'Skill', input: { skill: 'cindy:learn' } },
            ],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection('/plugins/tools/skills/learn', externalBody) }],
          },
        }),
        claudeLine({
          type: 'user',
          isMeta: true,
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection('/app/managed-agent-skills/cindy/skills/learn', builtInBody) }],
          },
        }),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    expect(result.exposures[0]).toMatchObject({
      skillName: 'tools:learn',
      toolUseId: 'toolu_external',
      skillDocumentHash: hashSkillContent(externalBody),
    });
    expect(result.exposures[1]).toMatchObject({
      skillName: 'cindy:learn',
      toolUseId: 'toolu_builtin',
      skillDocumentHash: hashSkillContent(builtInBody),
    });
  });

  it.each([
    ['unquoted colon in description', 'Use when: the user asks'],
    ['unquoted triggers colon in description', 'Review code. Triggers: x, y'],
    ['leading bracket prefix in description', '[beta] do x'],
  ])('matches full SKILL.md hash with stripped body when frontmatter has %s', (_label, description) => {
    const bodyOnly = ['# loose-skill', '', 'Follow these steps.'].join('\n');
    const document = ['---', 'name: loose-skill', `description: ${description}`, '---', bodyOnly].join('\n');
    const expectedHash = hashSkillContent(bodyOnly);
    expect(hashSkillContent(document)).toBe(expectedHash);
    expect(hashSkillContent(document)).toBe(expectedHash);
  });

  it.each([
    {
      label: 'plugin and user skill (plugin arrives first)',
      pending: [
        { id: 'toolu_plugin', skill: 'tools:learn' },
        { id: 'toolu_user', skill: 'learn' },
      ],
      arrivals: [
        { dir: '/plugins/tools/skills/learn', body: '# Tools Learn\n\nPlugin body.', expectedId: 'toolu_plugin', expectedName: 'tools:learn' },
        { dir: '/home/u/.claude/skills/learn', body: '# User Learn\n\nUser body.', expectedId: 'toolu_user', expectedName: 'learn' },
      ],
    },
    {
      label: 'plugin and user skill (user arrives first)',
      pending: [
        { id: 'toolu_plugin', skill: 'tools:learn' },
        { id: 'toolu_user', skill: 'learn' },
      ],
      arrivals: [
        { dir: '/home/u/.claude/skills/learn', body: '# User Learn\n\nUser body.', expectedId: 'toolu_user', expectedName: 'learn' },
        { dir: '/plugins/tools/skills/learn', body: '# Tools Learn\n\nPlugin body.', expectedId: 'toolu_plugin', expectedName: 'tools:learn' },
      ],
    },
    {
      label: 'unknown plugin path falls back to FIFO without stealing user call',
      pending: [
        { id: 'toolu_plugin', skill: 'tools:learn' },
        { id: 'toolu_user', skill: 'learn' },
      ],
      arrivals: [
        { dir: '/opt/custom-ext/skills/learn', body: '# Custom Plugin\n\nCustom body.', expectedId: 'toolu_plugin', expectedName: 'tools:learn' },
        { dir: '/home/u/.claude/skills/learn', body: '# User Learn\n\nUser body.', expectedId: 'toolu_user', expectedName: 'learn' },
      ],
    },
    {
      label: 'two plugins with same skill name (first arrives first)',
      pending: [
        { id: 'toolu_tools', skill: 'tools:learn' },
        { id: 'toolu_other', skill: 'other:learn' },
      ],
      arrivals: [
        { dir: '/home/u/.claude/plugins/cache/public/tools/1.0.0/skills/learn', body: '# Tools\n\nBody 1.', expectedId: 'toolu_tools', expectedName: 'tools:learn' },
        { dir: '/plugins/other/skills/learn', body: '# Other\n\nBody 2.', expectedId: 'toolu_other', expectedName: 'other:learn' },
      ],
    },
    {
      label: 'two plugins with same skill name (second arrives first)',
      pending: [
        { id: 'toolu_tools', skill: 'tools:learn' },
        { id: 'toolu_other', skill: 'other:learn' },
      ],
      arrivals: [
        { dir: '/plugins/other/skills/learn', body: '# Other\n\nBody 2.', expectedId: 'toolu_other', expectedName: 'other:learn' },
        { dir: '/home/u/.claude/plugins/cache/public/tools/1.0.0/skills/learn', body: '# Tools\n\nBody 1.', expectedId: 'toolu_tools', expectedName: 'tools:learn' },
      ],
    },
    {
      label: 'built-in cindy skill and user skill (built-in arrives first)',
      pending: [
        { id: 'toolu_builtin', skill: 'cindy:learn' },
        { id: 'toolu_user', skill: 'learn' },
      ],
      arrivals: [
        { dir: '/tmp/cindy-claude-skills-abc123/cindy/skills/learn', body: '# Cindy Learn\n\nBuilt-in body.', expectedId: 'toolu_builtin', expectedName: 'cindy:learn' },
        { dir: '/home/u/.claude/skills/learn', body: '# User Learn\n\nUser body.', expectedId: 'toolu_user', expectedName: 'learn' },
      ],
    },
    {
      label: 'built-in cindy skill and user skill (user arrives first)',
      pending: [
        { id: 'toolu_builtin', skill: 'cindy:learn' },
        { id: 'toolu_user', skill: 'learn' },
      ],
      arrivals: [
        { dir: '/home/u/.claude/skills/learn', body: '# User Learn\n\nUser body.', expectedId: 'toolu_user', expectedName: 'learn' },
        { dir: '/tmp/cindy-claude-skills-abc123/cindy/skills/learn', body: '# Cindy Learn\n\nBuilt-in body.', expectedId: 'toolu_builtin', expectedName: 'cindy:learn' },
      ],
    },
    {
      label: 'project and user skill with same name (project arrives first)',
      pending: [
        { id: 'toolu_first', skill: 'learn' },
        { id: 'toolu_second', skill: 'learn' },
      ],
      arrivals: [
        { dir: '/repo/.claude/skills/learn', body: '# Project Learn\n\nProject body.', expectedId: 'toolu_first', expectedName: 'learn' },
        { dir: '/home/u/.claude/skills/learn', body: '# User Learn\n\nUser body.', expectedId: 'toolu_second', expectedName: 'learn' },
      ],
    },
    {
      label: 'project and user skill with same name (user arrives first)',
      pending: [
        { id: 'toolu_first', skill: 'learn' },
        { id: 'toolu_second', skill: 'learn' },
      ],
      arrivals: [
        { dir: '/home/u/.claude/skills/learn', body: '# User Learn\n\nUser body.', expectedId: 'toolu_first', expectedName: 'learn' },
        { dir: '/repo/.claude/skills/learn', body: '# Project Learn\n\nProject body.', expectedId: 'toolu_second', expectedName: 'learn' },
      ],
    },
  ])('matches pending Claude Skill calls without sourceToolUseID for $label', ({ pending, arrivals }) => {
    const result = analyzeSkillUsageTranscript({
      agentKind: 'claude-code',
      sessionId: 'claude-local',
      sdkSessionId: claudeSessionId,
      rawFilePath: '/agent-transcripts/claude/session-same-name-pending.jsonl',
      lines: [
        claudeLine({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: pending.map(({ id, skill }) => ({
              type: 'tool_use',
              id,
              name: 'Skill',
              input: { skill },
            })),
          },
        }),
        ...arrivals.map(({ dir, body }) => claudeLine({
          type: 'user',
          isMeta: true,
          message: {
            role: 'user',
            content: [{ type: 'text', text: claudeSkillInjection(dir, body) }],
          },
        })),
      ],
    });

    expect(result.exposures).toHaveLength(2);
    for (const [index, arrival] of arrivals.entries()) {
      expect(result.exposures[index]).toMatchObject({
        skillName: arrival.expectedName,
        toolUseId: arrival.expectedId,
        skillPath: arrival.dir,
        skillDocumentHash: hashSkillContent(arrival.body),
      });
    }
  });
});
