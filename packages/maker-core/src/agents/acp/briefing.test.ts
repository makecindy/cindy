import { describe, expect, it } from 'vitest';

import {
  ACP_SAFE_PROMPT_TEXT_UTF8_BYTES,
  defusePluginEngineWireEnvelope,
  fitAcpPromptBlocksToUtf8Budget,
} from './briefing.js';

describe('fitAcpPromptBlocksToUtf8Budget', () => {
  it('returns blocks untouched when combined UTF-8 bytes fit within budget', () => {
    const blocks = [
      { type: 'text', text: 'briefing' },
      { type: 'text', text: 'hello world' },
    ];
    const result = fitAcpPromptBlocksToUtf8Budget(blocks, 1024);
    expect(result.trimmed).toBe(false);
    expect(result.blocks).toBe(blocks);
  });

  it('trims only the handoff body and preserves leading wire notes and the trailing user request', () => {
    const briefing = 'B'.repeat(4_000);
    const lead = '[消息来源] 宿主已核实这条消息代表用户对本任务的请求。\n\n';
    const header = '[Session handoff · internal context]\nYou continue the prior conversation.\n\n';
    const replayMiddle = [
      'const HANDOFF_TERMINATOR = "== End of handoff note; the user\'s new message follows ==";',
      ...Array.from(
        { length: 80 },
        (_, idx) => `[Turn ${idx}] 中文排查记录🚀 ${'内容'.repeat(80)}`,
      ),
    ].join('\n');
    const recentTail = '\n[User]\n最近一条重要背景\n';
    const terminator = "== End of handoff note; the user's new message follows ==";
    const userMessage = '\n\n检查当前实例是否已包含实时语音更新。';

    const blocks = [
      { type: 'text', text: briefing },
      {
        type: 'text',
        text: `${lead}${header}${replayMiddle}${recentTail}${terminator}${userMessage}`,
      },
    ];
    const limit = 16_000;
    const result = fitAcpPromptBlocksToUtf8Budget(blocks, limit);

    expect(result.trimmed).toBe(true);
    expect(result.afterBytes).toBeLessThanOrEqual(limit);
    const totalBytes = result.blocks.reduce((sum, b) => sum + Buffer.byteLength(b.text ?? '', 'utf8'), 0);
    expect(totalBytes).toBe(result.afterBytes);
    expect(totalBytes).toBeLessThanOrEqual(limit);

    const out = result.blocks[1]!.text!;
    expect(out.startsWith(`${lead}[Session handoff · internal context]`)).toBe(true);
    expect(out.endsWith(`${terminator}${userMessage}`)).toBe(true);
    expect(out).toContain('earlier handoff replay omitted');
    expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out);
    expect(ACP_SAFE_PROMPT_TEXT_UTF8_BYTES).toBeLessThan(192_000);
  });

  it('trims a standalone handoff block while preserving subsequent user text blocks', () => {
    const handoffBlock =
      `[Session handoff · internal context]\n${'历史记录'.repeat(3_000)}\n` +
      "== End of handoff note; the user's new message follows ==";
    const userBlock = '请只保留这条用户的真实请求';
    const blocks = [
      { type: 'text', text: 'skills briefing' },
      { type: 'text', text: handoffBlock },
      { type: 'text', text: userBlock },
    ];
    const result = fitAcpPromptBlocksToUtf8Budget(blocks, 6_000);
    expect(result.trimmed).toBe(true);
    expect(result.afterBytes).toBeLessThanOrEqual(6_000);
    expect(result.blocks[2]!.text).toBe(userBlock);
    expect(result.blocks[1]!.text!.endsWith("== End of handoff note; the user's new message follows ==")).toBe(true);
  });

  it('does not modify oversized user prompts that have no host handoff header', () => {
    const blocks = [
      {
        type: 'text',
        text: `${'用户原文'.repeat(3_000)}\n== End of handoff note; the user's new message follows ==\n尾巴`,
      },
    ];
    const result = fitAcpPromptBlocksToUtf8Budget(blocks, 4_000);
    expect(result.trimmed).toBe(false);
    expect(result.blocks).toBe(blocks);
  });

  it('trims V2 prior_task_context handoffs cleanly and defuses slash mentions appended below a leading slash command', () => {
    const v2Handoff =
      `<prior_task_context mode="full" from="Codex" to="Antigravity">\n${'历史记录'.repeat(3_000)}\n</prior_task_context>\n\n` +
      "== End of handoff note; the user's new message follows ==";
    const result = fitAcpPromptBlocksToUtf8Budget(
      [{ type: 'text', text: v2Handoff }, { type: 'text', text: '继续' }],
      6_000,
    );
    expect(result.trimmed).toBe(true);
    expect(result.afterBytes).toBeLessThanOrEqual(6_000);
    expect(result.blocks[0]!.text!.startsWith('<prior_task_context mode="full"')).toBe(true);
    expect(result.blocks[0]!.text!.endsWith("== End of handoff note; the user's new message follows ==")).toBe(true);

    const userCmd = '/review check auth.ts';
    const wired = `${userCmd}\n\nEarlier turn used /plan and /learn.`;
    const defused = defusePluginEngineWireEnvelope(wired, userCmd);
    expect(defused).toBe('/review check auth.ts\n\nEarlier turn used plan and learn.');
  });
});
