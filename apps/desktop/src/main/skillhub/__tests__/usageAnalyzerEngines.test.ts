import { describe, expect, it } from 'vitest';

import { createSkillUsageTranscriptAnalyzer, hashSkillContent, type SkillUsageAgentKind } from '../usageAnalyzer';

const timestamp = '2026-06-18T01:00:00.000Z';
const skillFile = '/fixture-home/skills/word-doc/SKILL.md';
const chartFile = '/fixture-home/skills/chart-kit/SKILL.md';

function skillDocument(skillName: string, body = 'Follow the sample steps.'): string {
  return ['---', `name: ${skillName}`, `description: ${skillName} description`, '---', `# ${skillName}`, '', body].join('\n');
}

function analyze(agentKind: SkillUsageAgentKind, records: Array<Record<string, unknown>>) {
  const analyzer = createSkillUsageTranscriptAnalyzer({
    agentKind,
    sessionId: 'fixture-session',
    sdkSessionId: 'fixture-sdk-session',
    rawFilePath: '/fixture-transcripts/session.jsonl',
  });
  for (const record of records) {
    if (agentKind === 'acp') analyzer.pushRecord(record);
    else analyzer.pushLine(JSON.stringify({ timestamp, ...record }));
  }
  return analyzer.finish().exposures;
}

function codexItem(payload: Record<string, unknown>): Record<string, unknown> {
  return { type: 'response_item', payload };
}

function codexScript(callId: string, input: string): Record<string, unknown> {
  return codexItem({ type: 'custom_tool_call', call_id: callId, name: 'exec', input });
}

function codexScriptOutput(callId: string, status: string, ...texts: string[]): Record<string, unknown> {
  return codexItem({
    type: 'custom_tool_call_output',
    call_id: callId,
    output: [`${status}\nWall time 0.1 seconds\nOutput:\n`, ...texts].map((text) => ({ type: 'input_text', text })),
  });
}

function piMessage(message: Record<string, unknown>): Record<string, unknown> {
  return { type: 'message', message };
}

function piToolCall(id: string, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return piMessage({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] });
}

function piToolResult(toolCallId: string, text: string, isError = false): Record<string, unknown> {
  return piMessage({ role: 'toolResult', toolCallId, content: [{ type: 'text', text }], isError });
}

function acpToolUse(toolUseId: string, content: Record<string, unknown>): Record<string, unknown> {
  return { role: 'tool_use', toolUseId, content, timestamp: Date.parse(timestamp) };
}

function acpToolResult(toolUseId: string, content: string, isError = false): Record<string, unknown> {
  return { role: 'tool_result', toolUseId, content, isError, timestamp: Date.parse(timestamp) };
}

describe('Codex script tool calls', () => {
  it('counts a skill file read through the exec script tool', () => {
    const document = skillDocument('word-doc');
    const exposures = analyze('codex', [
      codexScript('call_read', `const r = await tools.exec_command({cmd:"sed -n '1,200p' ${skillFile}"}); text(r.output);`),
      codexScriptOutput('call_read', 'Script completed', document),
    ]);

    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toMatchObject({
      skillName: 'word-doc',
      source: 'codex_skill_file_read',
      skillPath: '/fixture-home/skills/word-doc',
      skillDocumentHash: hashSkillContent(document),
    });
  });

  it('counts every skill read by one script once', () => {
    const exposures = analyze('codex', [
      codexScript('call_many', `await Promise.all([tools.exec_command({cmd:"cat ${skillFile}"}), tools.exec_command({cmd:"cat ${chartFile}"}), tools.exec_command({cmd:"cat ${skillFile}"})])`),
      codexScriptOutput('call_many', 'Script completed', skillDocument('word-doc'), skillDocument('chart-kit'), skillDocument('word-doc')),
    ]);

    expect(exposures.map(({ skillName }) => skillName)).toEqual(['word-doc', 'chart-kit']);
    expect(new Set(exposures.map(({ id }) => id)).size).toBe(2);
  });

  it('decodes script output that was serialized as JSON', () => {
    const document = skillDocument('word-doc');
    const exposures = analyze('codex', [
      codexScript('call_json', `text(JSON.stringify(await tools.exec_command({cmd:"cat ${skillFile}"})))`),
      codexScriptOutput('call_json', 'Script completed', JSON.stringify({ exit_code: 0, output: document })),
    ]);

    expect(exposures).toMatchObject([{ skillName: 'word-doc', skillDocumentHash: hashSkillContent(document) }]);
  });

  it('attributes the output of a script that finished after a wait call', () => {
    const exposures = analyze('codex', [
      codexScript('call_slow', `text((await tools.exec_command({cmd:"cat ${skillFile}"})).output)`),
      codexScriptOutput('call_slow', 'Script running with cell ID 12'),
      codexItem({ type: 'function_call', call_id: 'call_wait', name: 'wait', arguments: '{"cell_id":"12"}' }),
      codexScriptOutput('call_wait', 'Script completed', skillDocument('word-doc')),
    ]);

    expect(exposures).toMatchObject([{ skillName: 'word-doc', toolUseId: 'call_wait' }]);
  });

  it('does not count a failed read or a script that only mentions a skill', () => {
    expect(analyze('codex', [
      codexScript('call_failed', `await tools.exec_command({cmd:"cat ${skillFile}"})`),
      codexScriptOutput('call_failed', 'Script failed', 'No such file or directory'),
      codexScript('call_mention', `text("see ${skillFile}")`),
      codexScriptOutput('call_mention', 'Script completed', `see ${skillFile}`),
    ])).toEqual([]);
  });

  it.each([
    { cmd: `cat ${skillFile}` },
    { command: ['bash', '-lc', `cat ${skillFile}`] },
  ])('recognizes function call arguments shaped like %j', (args) => {
    expect(analyze('codex', [
      codexItem({ type: 'function_call', call_id: 'call_shell', name: 'exec_command', arguments: JSON.stringify(args) }),
      codexItem({ type: 'function_call_output', call_id: 'call_shell', output: `Process exited with code 0\nOutput:\n${skillDocument('word-doc')}` }),
    ])).toMatchObject([{ skillName: 'word-doc' }]);
  });

  it('leaves the document version unknown when the output was truncated', () => {
    expect(analyze('codex', [
      codexScript('call_long', `text((await tools.exec_command({cmd:"cat ${skillFile}"})).output)`),
      codexScriptOutput('call_long', 'Script completed', `${skillDocument('word-doc')}\n…120 tokens truncated…\nend`),
    ])).toMatchObject([{ skillName: 'word-doc', skillDocumentHash: null }]);
  });
});

describe('Pi transcripts', () => {
  it('counts a skill expanded from a slash command and the tools it used', () => {
    const exposures = analyze('pi', [
      piMessage({
        role: 'user',
        content: [{
          type: 'text',
          text: `<skill name="word-doc" location="${skillFile}">\nReferences are relative to /fixture-home/skills/word-doc.\n\n# word-doc\n</skill>\n\nDraft a sample`,
        }],
      }),
      piToolCall('tool_test', 'bash', { command: 'pnpm test' }),
      piToolResult('tool_test', 'failed', true),
    ]);

    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toMatchObject({
      agentKind: 'pi',
      skillName: 'word-doc',
      source: 'pi_skill_injection',
      skillPath: '/fixture-home/skills/word-doc',
      skillDocumentHash: null,
      observation: { toolCallCount: 1, toolErrorCount: 1, commandCallCount: 1 },
    });
  });

  it.each([
    ['read', { path: skillFile }],
    ['bash', { command: `cat ${skillFile}` }],
  ])('counts a skill file read with the %s tool', (name, args) => {
    const document = skillDocument('word-doc');
    expect(analyze('pi', [piToolCall('tool_read', name, args), piToolResult('tool_read', document)]))
      .toMatchObject([{ source: 'pi_skill_file_read', skillDocumentHash: hashSkillContent(document) }]);
  });

  it('does not count a failed read', () => {
    expect(analyze('pi', [
      piToolCall('tool_read', 'read', { path: skillFile }),
      piToolResult('tool_read', 'ENOENT: no such file', true),
    ])).toEqual([]);
  });
});

describe('plugin engine messages', () => {
  it('counts a slash command and a Skill tool call', () => {
    expect(analyze('acp', [
      { role: 'user', content: '/cindy:word-doc draft a sample', timestamp: Date.parse(timestamp) },
      acpToolUse('tool_skill', { toolName: 'Skill', input: { skill: 'chart-kit' } }),
    ])).toMatchObject([
      { agentKind: 'acp', skillName: 'word-doc', source: 'acp_skill_invocation', skillDocumentHash: null },
      { agentKind: 'acp', skillName: 'chart-kit', source: 'acp_skill_invocation', toolUseId: 'tool_skill' },
    ]);
  });

  it('does not treat an absolute path in a message as a slash command', () => {
    expect(analyze('acp', [
      { role: 'user', content: `${skillFile} looks wrong`, timestamp: Date.parse(timestamp) },
    ])).toEqual([]);
  });

  it('counts a successful read even when the engine returns no document text', () => {
    expect(analyze('acp', [
      acpToolUse('tool_read', { toolName: 'Read file', acpKind: 'read', acpLocations: [{ path: skillFile }] }),
      acpToolResult('tool_read', ''),
    ])).toMatchObject([{ skillName: 'word-doc', source: 'acp_skill_file_read', skillDocumentHash: null }]);
  });

  it('uses the declared name when the engine returns the document', () => {
    const document = skillDocument('word-writer');
    expect(analyze('acp', [
      acpToolUse('tool_read', { toolName: 'Read', acpKind: 'read', input: { file_path: skillFile } }),
      acpToolResult('tool_read', document),
    ])).toMatchObject([{ skillName: 'word-writer', skillDocumentHash: hashSkillContent(document) }]);
  });

  it('ignores failed reads, edits and commands without document output', () => {
    expect(analyze('acp', [
      acpToolUse('tool_failed', { toolName: 'Read', acpKind: 'read', input: { path: skillFile } }),
      acpToolResult('tool_failed', 'not found', true),
      acpToolUse('tool_edit', { toolName: 'Edit', acpKind: 'edit', input: { path: skillFile }, acpLocations: [{ path: skillFile }] }),
      acpToolResult('tool_edit', 'updated'),
      acpToolUse('tool_list', { toolName: 'Terminal', acpKind: 'execute', input: { command: `ls -l ${skillFile}` } }),
      acpToolResult('tool_list', skillFile),
    ])).toEqual([]);
  });
});
