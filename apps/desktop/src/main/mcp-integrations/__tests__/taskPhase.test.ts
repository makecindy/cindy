import { describe, expect, it } from 'vitest';

import { parseActiveSessionList, summarizeInteraction } from '../taskPhase.js';

describe('pending interaction identity and active-session responses', () => {
  it('keeps every interaction id for change detection but only exposes permission ids for approval', () => {
    expect(summarizeInteraction({ kind: 'ask_user_question', requestId: 'q1', questions: [{ question: '用哪个分支？' }] }))
      .toEqual({ summary: '用哪个分支？', waitingFor: 'answer', requestId: null, interactionId: 'q1' });
    expect(summarizeInteraction({ kind: 'host_confirm', requestId: 'c1' }))
      .toEqual({ summary: null, waitingFor: 'permission', requestId: null, interactionId: 'c1' });
  });

  it('reads both the v2 wrapper and the legacy array from list-active, and rejects anything else', () => {
    const rows = [{ sessionId: 's1' }];
    expect(parseActiveSessionList({ format: 'active-sessions-v2', sessions: rows })).toBe(rows);
    expect(parseActiveSessionList(rows)).toBe(rows);
    expect(parseActiveSessionList({ format: 'unknown' })).toBeNull();
    expect(parseActiveSessionList(null)).toBeNull();
  });
});

describe('waiting-row summary for a permission request', () => {
  it('shows an MCP tool as "server · tool" instead of the raw mcp__ identifier, and keeps other names', () => {
    const mcp = summarizeInteraction({ kind: 'permission', requestId: 'r1', toolName: 'mcp__cindy_helper__call_tool' });
    expect(mcp).toEqual({ summary: 'cindy_helper · call_tool', waitingFor: 'permission', requestId: 'r1', interactionId: 'r1' });
    const bash = summarizeInteraction({ kind: 'permission', requestId: 'r2', title: 'bash' });
    expect(bash?.summary).toBe('bash');
  });
});
