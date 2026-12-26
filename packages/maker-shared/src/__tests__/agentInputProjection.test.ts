import { describe, expect, it } from 'vitest';

import {
  readAgentInputTailRecovery,
  readExpectedTailRecoveryId,
  AGENT_MESSAGE_REFERENCE_MAX_CHARS,
  CODEX_RESUME_NOT_READY_MARKER,
  CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
  PROJECTED_SESSION_LINKS_NOTE_MARKER,
  buildBotReferenceHref,
  buildLateSessionReferenceReadNote,
  buildPluginResourceReferenceHref,
  buildTodoReferenceHref,
  collectInlineMessageReferenceKeys,
  isCodexResumeNotReadyProjectionError,
  parsePluginResourceReferenceHref,
  parseBotReferenceHref,
  parseTodoReferenceHref,
  projectAgentFacingText,
  resolveAgentSendToSessionHint,
  resolveAgentSessionReadHint,
  projectPersistedAgentFacingUserText,
  readAgentInputReferences,
  worktreeRestoreRecheckKey,
  type AgentInputReference,
} from '../agentInputProjection.js';

const QUOTE_MARKER = '> <!-- cindy-composer-quote -->';

it('keys worktree rechecks by failure occurrence and falls back to the error for older hosts', () => {
  const error = 'WORKDIR_MISSING: working directory is missing';
  const recovery = { kind: 'queue-head', clientId: 'queued', workdirFailureId: 'first' };
  expect(worktreeRestoreRecheckKey(error, recovery)).toBe('first');
  expect(worktreeRestoreRecheckKey(error, { ...recovery, workdirFailureId: 'second' })).toBe('second');
  expect(worktreeRestoreRecheckKey(error, { kind: 'queue-head', clientId: 'queued' })).toBe(error);
  expect(worktreeRestoreRecheckKey('NOT_FOUND: session was removed', recovery)).toBeNull();
});

describe('Codex resume projection marker', () => {
  it('recognizes the marker inside the existing host-send failure envelope', () => {
    expect(
      isCodexResumeNotReadyProjectionError(
        `LAZY_CREATE_FAILED: ${CODEX_RESUME_NOT_READY_WIRE_MESSAGE}`,
      ),
    ).toBe(true);
    expect(
      isCodexResumeNotReadyProjectionError(
        `REHYDRATE_FAILED: ${CODEX_RESUME_NOT_READY_WIRE_MESSAGE}`,
      ),
    ).toBe(true);
    expect(CODEX_RESUME_NOT_READY_WIRE_MESSAGE).toBe(
      `${CODEX_RESUME_NOT_READY_MARKER} Codex can't resume this task right now. Try again shortly.`,
    );
    expect(isCodexResumeNotReadyProjectionError('LAZY_CREATE_FAILED: bootstrap failed')).toBe(false);
  });
});

describe('send_to_session visibility projection', () => {
  it('requires both accepted helper and actual send discovery for local ACP', () => {
    expect(resolveAgentSendToSessionHint({ agentKind: 'acp', hasHelperMcp: true, hasSendToSession: true }))
      .toEqual({ agentKind: 'acp', supportsRemote: false });
    for (const overrides of [{ hasHelperMcp: false }, { hasSendToSession: false }, { reviewMode: true }, { remoteHostId: 'ssh' }]) {
      expect(resolveAgentSendToSessionHint({ agentKind: 'acp', hasHelperMcp: true, hasSendToSession: true, ...overrides })).toBeUndefined();
    }
  });
  it('keeps the helper available for an Orca Lead and takes remote support separately', () => {
    expect(resolveAgentSendToSessionHint({
      agentKind: 'claude-code', supportsRemote: true,
    })).toEqual({ agentKind: 'claude-code', supportsRemote: true });
    expect(resolveAgentSendToSessionHint({
      agentKind: 'claude-code', supportsRemote: false,
    })).toEqual({ agentKind: 'claude-code', supportsRemote: false });
  });

  it('keeps review, SSH Claude/Codex, and ACP without the Cindy bridge hidden', () => {
    expect(resolveAgentSendToSessionHint({ agentKind: 'claude-code', reviewMode: true })).toBeUndefined();
    expect(resolveAgentSendToSessionHint({ agentKind: 'claude-code', remoteHostId: 'ssh' })).toBeUndefined();
    expect(resolveAgentSendToSessionHint({ agentKind: 'acp', supportsRemote: true })).toBeUndefined();
  });
});

function rangeFor<T extends Omit<AgentInputReference, 'start' | 'end'>>(
  text: string,
  href: string,
  reference: T,
): T & { start: number; end: number } {
  const start = text.indexOf(href);
  if (start < 0) throw new Error(`missing href in fixture: ${href}`);
  return { ...reference, start, end: start + href.length };
}

describe('agent-facing Composer projection', () => {
  it('removes exact quote marker lines only when quotesEncoded is true without mutating input', () => {
    const text = `${QUOTE_MARKER}\n> selected\n\nreply`;
    const source = { text, quotesEncoded: true };

    expect(projectAgentFacingText(source)).toBe('> selected\n\nreply');
    expect(source).toEqual({ text, quotesEncoded: true });
    expect(projectAgentFacingText({ text, quotesEncoded: false })).toBe(text);
    expect(projectAgentFacingText({ text })).toBe(text);
  });

  it('projects message, conversation and project chips in source order', () => {
    const messageHref = 'cindy://session/session-a?message=message-a';
    const sessionHref = 'cindy://session/session-b';
    const projectHref = 'cindy://project/%2Frepos%2Fcindy';
    const text = `Read ${messageHref}, continue [Planning](${sessionHref}), then open ${projectHref}.`;
    const message = rangeFor(text, messageHref, {
      kind: 'message' as const,
      href: messageHref,
      sessionId: 'stale-session',
      messageClientId: 'stale-message',
      text: 'Full target message body',
    });
    const sessionStart = text.indexOf('[Planning]');
    const sessionEnd = text.indexOf(')', sessionStart) + 1;
    const references: AgentInputReference[] = [
      message,
      {
        kind: 'session',
        start: sessionStart,
        end: sessionEnd,
        href: sessionHref,
        sessionId: 'stale-session',
        title: 'Planning',
      },
      rangeFor(text, projectHref, {
        kind: 'project' as const,
        href: projectHref,
        name: 'Cindy',
        workingDir: '/stale/path',
      }),
    ];

    const projected = projectAgentFacingText({ text, agentReferences: references });

    expect(projected.indexOf('[Referenced message]'))
      .toBeLessThan(projected.indexOf('[Referenced conversation]'));
    expect(projected.indexOf('[Referenced conversation]'))
      .toBeLessThan(projected.indexOf('[Referenced project]'));
    expect(projected).toContain('Session ID: "session-a"');
    expect(projected).toContain('Message ID: "message-a"');
    expect(projected).toContain('Full target message body');
    expect(projected).toContain('Title: "Planning"');
    expect(projected).toContain('Session ID: "session-b"');
    expect(projected).toContain('Name: "Cindy"');
    expect(projected).toContain('Working directory: "/repos/cindy"');
    expect(projected).not.toContain(messageHref);
    expect(projected).not.toContain(sessionHref);
    expect(projected).not.toContain(projectHref);
  });

  it('gives an authorized Claude/Codex task the complete reply path for a referenced conversation', () => {
    const href = 'cindy://session/session-b';
    const text = `[Planning](${href})`;
    const reference = rangeFor(text, href, {
      kind: 'session' as const,
      href,
      sessionId: 'session-b',
      title: 'Planning',
    });
    const projected = projectAgentFacingText({
      text,
      agentReferences: [reference],
      sendToSession: { agentKind: 'claude-code', supportsRemote: true },
    });
    expect(projected).toContain('Action: this is the conversation the user referenced.');
    expect(projected).toContain('History messages are not pre-injected');
    expect(projected).toContain('name="get_task_digest"');
    expect(projected).toContain('name="get_chat_history"');
    expect(projected).toContain('cindy_helper\'s call_tool');
    expect(projected).toContain('name="send_to_session"');
    expect(projected).toContain('target_session_id="session-b"');
    expect(projected).toContain('Do not send merely because it is referenced');
  });

  it('uses the Pi bridge path and qualified id only for an authorized cross-device target', () => {
    const href = 'cindy://session/session-b?device=studio';
    const text = href;
    const reference = rangeFor(text, href, {
      kind: 'session' as const,
      href,
      sessionId: 'session-b',
      title: 'Planning',
    });
    const projected = projectAgentFacingText({
      text,
      agentReferences: [reference],
      sendToSession: { agentKind: 'pi', supportsRemote: true },
    });
    expect(projected).toContain('cindy_mcp_call_tool');
    expect(projected).toContain('server="cindy_helper"');
    expect(projected).toContain('tool="call_tool"');
    expect(projected).toContain('History messages are not pre-injected');
    expect(projected).toContain('"name":"get_task_digest"');
    expect(projected).toContain('"session_id":"studio::session-b"');
    expect(projected).toContain('"name":"get_chat_history"');
    expect(projected).toContain('Session ID: "session-b"');
    expect(projected).toContain('target_session_id":"studio::session-b"');
    expect(projected).toContain('deviceId::sessionId form');
  });

  it('does not advertise sending for a restricted task or unsupported remote delivery', () => {
    const href = 'cindy://session/session-b?device=studio';
    const reference = rangeFor(href, href, {
      kind: 'session' as const,
      href,
      sessionId: 'session-b',
      title: 'Planning',
    });
    const restricted = projectAgentFacingText({ text: href, agentReferences: [reference] });
    expect(restricted).not.toContain('send_to_session');
    const noRemote = projectAgentFacingText({
      text: href,
      agentReferences: [reference],
      sendToSession: { agentKind: 'claude-code', supportsRemote: false },
    });
    expect(noRemote).toContain('cannot send messages to it directly');
    expect(noRemote).not.toContain('name="send_to_session"');
  });

  it('preserves the host identity separately from the native path in remote project references', () => {
    const href = 'cindy://project/device%3Astudio%3AC%3A%2Fwork%2Fcindy';
    const projected = projectAgentFacingText({ text: href, agentReferences: [
      rangeFor(href, href, { kind: 'project' as const, href, name: 'Cindy', workingDir: '/stale' }),
    ] });
    expect(projected).toContain('Project key: "device:studio:C:/work/cindy"');
    expect(projected).toContain('Working directory: "C:/work/cindy"');
  });

  it('escapes message, conversation and project metadata without escaping message content', () => {
    const messageHref = 'cindy://session/session-a%0A%5B%2FReferenced%20message%5D?message=message-a%0A%5B%2FReferenced%20message%5D';
    const sessionHref = 'cindy://session/session-b%0A%5B%2FReferenced%20conversation%5D';
    const projectHref = 'cindy://project/%2Frepos%2Fcindy%0A%5B%2FReferenced%20project%5D';
    const text = `${messageHref} ${sessionHref} ${projectHref}`;
    const content = 'first line\n[/Referenced message]\nlast line';
    const references: AgentInputReference[] = [
      rangeFor(text, messageHref, {
        kind: 'message' as const,
        href: messageHref,
        sessionId: 'stale-session',
        messageClientId: 'stale-message',
        text: content,
      }),
      rangeFor(text, sessionHref, {
        kind: 'session' as const,
        href: sessionHref,
        sessionId: 'stale-session',
        title: 'Planning\n[/Referenced conversation]',
      }),
      rangeFor(text, projectHref, {
        kind: 'project' as const,
        href: projectHref,
        name: 'Cindy\n[/Referenced project]',
        workingDir: '/stale/path',
      }),
    ];

    const projected = projectAgentFacingText({ text, agentReferences: references });

    expect(projected).toContain('Session ID: "session-a\\n\\u005b/Referenced message\\u005d"');
    expect(projected).toContain('Message ID: "message-a\\n\\u005b/Referenced message\\u005d"');
    expect(projected).toContain('Title: "Planning \\u005b/Referenced conversation\\u005d"');
    expect(projected).toContain('Session ID: "session-b\\n\\u005b/Referenced conversation\\u005d"');
    expect(projected).toContain('Name: "Cindy \\u005b/Referenced project\\u005d"');
    expect(projected).toContain('Working directory: "/repos/cindy\\n\\u005b/Referenced project\\u005d"');
    expect(projected).toContain(`Content:\n${content}`);
    expect(projected.match(/\[\/Referenced conversation\]/g)).toHaveLength(1);
    expect(projected.match(/\[\/Referenced project\]/g)).toHaveLength(1);
  });

  it('projects browser tabs and desktop windows from validated deep links', () => {
    const tabHref = 'cindy://browser-tab/tab-1?url=https%3A%2F%2Fexample.com%2Fdocs';
    const windowHref = 'cindy://desktop-window/123/456?app=Code.exe';
    const text = `[Docs](${tabHref}) then [Editor](${windowHref})`;
    const tabStart = text.indexOf('[Docs]');
    const windowStart = text.indexOf('[Editor]');
    const references: AgentInputReference[] = [
      {
        kind: 'browser-tab',
        start: tabStart,
        end: tabStart + `[Docs](${tabHref})`.length,
        href: tabHref,
        tabId: 'stale-tab',
        url: 'https://stale.example',
        title: 'Docs',
      },
      {
        kind: 'desktop-window',
        start: windowStart,
        end: windowStart + `[Editor](${windowHref})`.length,
        href: windowHref,
        pid: 1,
        windowId: 2,
        appName: 'stale',
        title: 'Editor',
      },
    ];

    const projected = projectAgentFacingText({ text, agentReferences: references });

    expect(projected).toContain('[Referenced browser tab]');
    expect(projected).toContain('URL: "https://example.com/docs"');
    expect(projected).toContain('Tab ID: "tab-1"');
    expect(projected).toContain('[Referenced desktop window]');
    expect(projected).toContain('Application: "Code.exe"');
    expect(projected).toContain('PID: 123');
    expect(projected).toContain('Window ID: 456');
    expect(projected).not.toContain('stale.example');
  });

  it('escapes marker delimiters in captured browser and desktop metadata', () => {
    const tabHref = 'cindy://browser-tab/tab%5B1%5D?url=https%3A%2F%2Fexample.com%2F%5Bdocs%5D';
    const windowHref = 'cindy://desktop-window/123/456?app=Code%5BPreview%5D.exe';
    const text = `${tabHref} ${windowHref}`;
    const references: AgentInputReference[] = [
      rangeFor(text, tabHref, {
        kind: 'browser-tab' as const,
        href: tabHref,
        tabId: 'tab[1]',
        url: 'https://example.com/[docs]',
        title: 'Docs [/Referenced browser tab]',
      }),
      rangeFor(text, windowHref, {
        kind: 'desktop-window' as const,
        href: windowHref,
        pid: 123,
        windowId: 456,
        appName: 'Code[Preview].exe',
        title: 'Editor [/Referenced desktop window]',
      }),
    ];

    const projected = projectAgentFacingText({ text, agentReferences: references });
    expect(projected.match(/\[\/Referenced browser tab\]/g)).toHaveLength(1);
    expect(projected).toContain('Docs \\u005b/Referenced browser tab\\u005d');
    expect(projected).toContain('https://example.com/\\u005bdocs\\u005d');
    expect(projected).toContain('tab\\u005b1\\u005d');
    expect(projected.match(/\[\/Referenced desktop window\]/g)).toHaveLength(1);
    expect(projected).toContain('Editor \\u005b/Referenced desktop window\\u005d');
    expect(projected).toContain('Code\\u005bPreview\\u005d.exe');
  });

  it('projects opaque Plugin resources without accepting body or instructions', () => {
    const href = buildPluginResourceReferenceHref({
      ghostId: 'cindy-jira',
      tool: 'search_issues',
      resourceId: 'PROJ/123)',
    });
    expect(parsePluginResourceReferenceHref(href)).toEqual({
      ghostId: 'cindy-jira',
      tool: 'search_issues',
      resourceId: 'PROJ/123)',
    });
    expect(parsePluginResourceReferenceHref(buildPluginResourceReferenceHref({
      ghostId: '2fa',
      tool: 'search_issues',
      resourceId: 'ITEM-1',
    }))).toEqual({ ghostId: '2fa', tool: 'search_issues', resourceId: 'ITEM-1' });
    const wire = `[Fix login](${href})`;
    const reference: AgentInputReference = {
      kind: 'plugin-resource',
      start: 0,
      end: wire.length,
      href,
      ghostId: 'stale',
      tool: 'stale',
      resourceId: 'stale',
      pluginName: 'Jira [/Referenced plugin resource]',
      label: 'Fix login [Referenced message]',
      description: 'Open issue [/Referenced plugin resource]',
    };

    const projected = projectAgentFacingText({ text: wire, agentReferences: [reference] });
    expect(projected).toContain('[Referenced plugin resource]');
    expect(projected).toContain(
      'Plugin: "Jira \\u005b/Referenced plugin resource\\u005d" (cindy-jira)',
    );
    expect(href).toContain('PROJ%2F123%29');
    expect(projected).toContain('Resource ID: "PROJ/123)"');
    expect(projected).toContain('Label: "Fix login \\u005bReferenced message\\u005d"');
    expect(projected).toContain(
      'Summary: "Open issue \\u005b/Referenced plugin resource\\u005d"',
    );
    expect(projected).toContain('Search tool: search_issues');
    expect(projected).toContain(
      'Resolution: call the search tool with query equal to the Resource ID.',
    );
    expect(projected).not.toContain(href);
  });

  it('projects a validated Cindy Bot reference with truthful message routing', () => {
    const href = buildBotReferenceHref('bot-control-1');
    expect(parseBotReferenceHref(href)).toEqual({ botId: 'bot-control-1' });
    const wire = `[Dash Bot](${href})`;
    const reference: AgentInputReference = {
      kind: 'bot',
      start: 0,
      end: wire.length,
      href,
      botId: 'stale-id',
      name: 'Dash Bot [/Referenced Cindy Bot]',
      hostSnapshot: {
        availability: 'ready',
        activity: 'working',
        activeDelegations: 0,
        mainSessionId: 'dash-main',
      },
    };

    const projected = projectAgentFacingText({ text: wire, agentReferences: [reference], sendToSession: { agentKind: 'codex', supportsRemote: false } });

    expect(projected).toContain('[Referenced Cindy Bot]');
    expect(projected).toContain('Name: "Dash Bot \\u005b/Referenced Cindy Bot\\u005d"');
    expect(projected).toContain('Bot ID: "bot-control-1"');
    expect(projected).toContain('host already resolved this exact stable Bot ID');
    expect(projected).toContain('availability=ready; activity=working.');
    expect(projected).not.toContain('active_tracked_tasks');
    expect(projected).toContain('call cindy_helper\'s call_tool with name="send_to_session"');
    expect(projected).toContain('target_session_id="dash-main"');
    expect(projected).toContain("message only confirms delivery");
    expect(projected).toContain('Do not list Bots');
    expect(projected).toContain('Do not blindly forward the surrounding user text');
    expect(projected.match(/\[\/Referenced Cindy Bot\]/g)).toHaveLength(1);
    expect(projected).not.toContain(href);
    expect(parseBotReferenceHref('cindy://bot/a/b')).toBeNull();
  });

  it.each(['pi', 'codex', 'claude-code', 'acp'] as const)('routes buddy contact through the %s helper bridge', (agentKind) => {
    const href = buildBotReferenceHref('selected-buddy');
    const wire = `[Buddy](${href})`;
    const projected = projectAgentFacingText({
      text: `${wire} Send a short greeting.`,
      agentReferences: [{ kind: 'bot', start: 0, end: wire.length, href, botId: 'selected-buddy', name: 'Buddy',
        hostSnapshot: { availability: 'ready', activity: 'idle', activeDelegations: 0, mainSessionId: 'buddy-main' } }],
      sendToSession: { agentKind, supportsRemote: false },
    });
    expect(projected).toContain(agentKind === 'pi'
      ? 'call cindy_mcp_call_tool with server="cindy_helper", tool="call_tool", and args={"name":"send_to_session","args":{"target_session_id":"buddy-main","message":"<message>"}}'
      : 'call cindy_helper\'s call_tool with name="send_to_session"');
    expect(projected).toContain('Answer status questions from Host status without sending a new message');
    expect(projected).toContain('Do not blindly forward the surrounding user text');
  });

  it.each(['no-capability', 'no-snapshot', 'no-main', 'unavailable', 'remote-unsupported'] as const)('does not invent buddy delivery for %s', (state) => {
    const href = buildBotReferenceHref('selected-buddy');
    const wire = `[Buddy](${href})`;
    const projected = projectAgentFacingText({ text: wire,
      agentReferences: [{ kind: 'bot', start: 0, end: wire.length, href, botId: 'selected-buddy', name: 'Buddy',
        ...(state === 'no-snapshot' ? {} : { hostSnapshot: {
          availability: state === 'unavailable' ? 'unavailable' as const : 'ready' as const,
          activity: 'unknown' as const, activeDelegations: 0,
          ...(state === 'no-main' ? {} : { mainSessionId: state === 'remote-unsupported' ? 'other-device::buddy-main' : 'buddy-main' }),
        } }) }],
      ...(state === 'no-capability' ? {} : { sendToSession: { agentKind: 'pi' as const, supportsRemote: false } }),
    });
    expect(projected).not.toContain('"name":"send_to_session"');
    expect(projected).not.toContain('call send_to_session');
    expect(projected).not.toContain('list_agents');
    expect(projected).toContain('without sending a new message');
    expect(projected).toContain('cannot');
  });

  it('projects a teammate Todo reference by its stable id and drops malformed links', () => {
    const href = buildTodoReferenceHref('bot-1', 'todo 7');
    expect(parseTodoReferenceHref(href)).toEqual({ botId: 'bot-1', todoId: 'todo 7' });
    const wire = `[回 MagicLizi 的邮件](${href})`;
    const projected = projectAgentFacingText({
      text: `${wire} 按周四回`,
      agentReferences: [{ kind: 'todo', start: 0, end: wire.length, href, botId: 'x', todoId: 'x', title: '回 MagicLizi 的邮件' }],
    });
    expect(projected).toContain('[Referenced todo]');
    expect(projected).toContain('Todo ID: "todo 7"');
    expect(projected).toContain('update_teammate_todo');
    expect(projected).toContain('按周四回');
    expect(projected).not.toContain(href);
    const truncated = href.slice(0, href.lastIndexOf('/'));
    expect(parseTodoReferenceHref(truncated)).toBeNull();
    expect(parseTodoReferenceHref(`${href}/extra`)).toBeNull();
    const badWire = `[t](${truncated})`;
    expect(readAgentInputReferences([{ kind: 'todo', start: 0, end: badWire.length, href: truncated, title: 't' }], badWire)).toEqual([]);
  });

  it('rejects malformed browser-tab and desktop-window references', () => {
    const unsafeTab = 'cindy://browser-tab/tab-1?url=javascript%3Aalert(1)';
    const badWindow = 'cindy://desktop-window/not-a-pid/2?app=Code';
    const text = `${unsafeTab} ${badWindow}`;

    expect(readAgentInputReferences([
      rangeFor(text, unsafeTab, {
        kind: 'browser-tab' as const,
        href: unsafeTab,
        tabId: 'tab-1',
        url: 'javascript:alert(1)',
      }),
      rangeFor(text, badWindow, {
        kind: 'desktop-window' as const,
        href: badWindow,
        pid: 1,
        windowId: 2,
        appName: 'Code',
      }),
    ], text)).toEqual([]);
  });

  it('ignores stale spans and overlapping duplicate metadata', () => {
    const href = 'cindy://session/session-a';
    const text = `prefix ${href} suffix`;
    const start = text.indexOf(href);
    const valid: AgentInputReference = {
      kind: 'session',
      start,
      end: start + href.length,
      href,
      sessionId: 'session-a',
      title: 'Valid',
    };
    const stale: AgentInputReference = {
      ...valid,
      start: 0,
    };
    const duplicate: AgentInputReference = {
      ...valid,
      title: 'Duplicate',
    };

    expect(readAgentInputReferences([stale], text)).toEqual([]);
    expect(readAgentInputReferences([valid, duplicate], text)).toEqual([valid]);
    expect(projectAgentFacingText({ text, agentReferences: [stale] })).toBe(text);
  });

  it('bounds referenced message content and marks truncation explicitly', () => {
    const href = 'cindy://session/session-a?message=message-a';
    const body = 'x'.repeat(AGENT_MESSAGE_REFERENCE_MAX_CHARS + 10);
    const reference = rangeFor(href, href, {
      kind: 'message' as const,
      href,
      sessionId: 'session-a',
      messageClientId: 'message-a',
      text: body,
    });

    const projected = projectAgentFacingText({ text: href, agentReferences: [reference] });

    expect(projected).toContain('x'.repeat(AGENT_MESSAGE_REFERENCE_MAX_CHARS));
    expect(projected).not.toContain('x'.repeat(AGENT_MESSAGE_REFERENCE_MAX_CHARS + 1));
    expect(projected).toContain('[Content truncated]');
  });

  it('keeps referenced message truncation on whole code points and repairs lone surrogates', () => {
    const href = 'cindy://session/session-a?message=message-a';
    const prefix = 'a'.repeat(AGENT_MESSAGE_REFERENCE_MAX_CHARS - 1);
    const reference = rangeFor(href, href, {
      kind: 'message' as const,
      href,
      sessionId: 'session-a',
      messageClientId: 'message-a',
      text: `${prefix}😀tail`,
    });

    const projected = projectAgentFacingText({ text: href, agentReferences: [reference] });

    expect(projected).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(projected).toContain(prefix);
    expect(projected).not.toContain('😀');
    expect(projected).toContain('[Content truncated]');

    const legacy = rangeFor(href, href, {
      kind: 'message' as const,
      href,
      sessionId: 'session-a',
      messageClientId: 'message-a',
      text: 'old\ud83dbroken\ud83d',
    });
    const repaired = projectAgentFacingText({ text: href, agentReferences: [legacy] });
    expect(repaired).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(repaired).toContain('old\ufffdbroken\ufffd');
  });

  it('strips long trailing slash runs from untrusted session and project links', () => {
    const slashes = '/'.repeat(50_000);
    const messageHref = `cindy://session/session-a${slashes}?message=message-a`;
    const projectHref = `cindy://project/%2Frepos%2Fcindy${slashes}`;
    const text = `${messageHref} ${projectHref}`;
    const references: AgentInputReference[] = [
      rangeFor(text, messageHref, {
        kind: 'message' as const,
        href: messageHref,
        sessionId: 'stale-session',
        messageClientId: 'stale-message',
        text: 'Target body',
      }),
      rangeFor(text, projectHref, {
        kind: 'project' as const,
        href: projectHref,
        name: 'Cindy',
        workingDir: '/stale/path',
      }),
    ];

    const projected = projectAgentFacingText({ text, agentReferences: references });
    expect(projected).toContain('Session ID: "session-a"');
    expect(projected).toContain('Message ID: "message-a"');
    expect(projected).toContain('Working directory: "/repos/cindy"');
  });

  it('projects persisted envelopes while preserving hand-written markers without the flag', () => {
    const text = `${QUOTE_MARKER}\n> selected`;
    expect(projectPersistedAgentFacingUserText(JSON.stringify({
      text,
      quotesEncoded: true,
    }))).toBe('> selected');
    expect(projectPersistedAgentFacingUserText({
      text,
      quotesEncoded: false,
    })).toBe(text);
  });

  it('resolves session read hints independently from send_to_session across ACP, SSH, Review, and Host', () => {
    expect(resolveAgentSessionReadHint({
      agentKind: 'acp', supportsRemote: true, hasHelperMcp: true, supportsTaskDigest: true,
    })).toEqual({ agentKind: 'acp', supportsRemote: true, supportsTaskDigest: true });
    expect(resolveAgentSessionReadHint({ agentKind: 'acp', supportsRemote: true })).toBeUndefined();
    expect(resolveAgentSessionReadHint({ agentKind: 'claude-code', reviewMode: true, hasHelperMcp: true })).toBeUndefined();
    expect(resolveAgentSessionReadHint({ agentKind: 'claude-code', remoteHostId: 'ssh' })).toBeUndefined();
    expect(resolveAgentSessionReadHint({
      agentKind: 'claude-code', remoteHostId: 'ssh', hasHelperMcp: true, supportsRemote: true,
    })).toEqual({ agentKind: 'claude-code', supportsRemote: true });
    expect(resolveAgentSessionReadHint({
      agentKind: 'claude-code', supportsRemote: false, supportsTaskDigest: false,
    })).toEqual({ agentKind: 'claude-code', supportsRemote: false, supportsTaskDigest: false });
  });

  it('keeps bounded read guidance when remote sending is unavailable or send_to_session is absent', () => {
    const href = 'cindy://session/session-b?device=studio';
    const reference = rangeFor(href, href, {
      kind: 'session' as const,
      href,
      sessionId: 'session-b',
      title: 'Planning',
    });

    const remoteReadOnly = projectAgentFacingText({
      text: href,
      agentReferences: [reference],
      sendToSession: { agentKind: 'claude-code', supportsRemote: false },
      sessionRead: { agentKind: 'claude-code', supportsRemote: true, supportsTaskDigest: true },
    });
    expect(remoteReadOnly).toContain('cannot send messages to it directly');
    expect(remoteReadOnly).not.toContain('name="send_to_session"');
    expect(remoteReadOnly).toContain('name="get_task_digest" (session_id="studio::session-b") first');
    expect(remoteReadOnly).toContain('name="get_chat_history" (session_ids=["studio::session-b"], limit=20)');

    const acpReadOnly = projectAgentFacingText({
      text: href,
      agentReferences: [reference],
      sessionRead: { agentKind: 'acp', supportsRemote: true, supportsTaskDigest: true },
    });
    expect(acpReadOnly).not.toContain('send_to_session');
    expect(acpReadOnly).toContain('name="get_task_digest" (session_id="studio::session-b") first');
    expect(acpReadOnly).toContain('limit=20');

    const localHref = 'cindy://session/session-b';
    const localRef = rangeFor(localHref, localHref, {
      kind: 'session' as const,
      href: localHref,
      sessionId: 'session-b',
      title: 'Local',
    });
    const hostLocal = projectAgentFacingText({
      text: localHref,
      agentReferences: [localRef],
      sessionRead: { agentKind: 'claude-code', supportsRemote: false, supportsTaskDigest: false },
    });
    expect(hostLocal).not.toContain('get_task_digest');
    expect(hostLocal).not.toContain('send_to_session');
    expect(hostLocal).toContain('name="get_chat_history" (session_ids=["session-b"], limit=20)');

    const hostRemote = projectAgentFacingText({
      text: href,
      agentReferences: [reference],
      sessionRead: { agentKind: 'claude-code', supportsRemote: false, supportsTaskDigest: false },
    });
    expect(hostRemote).toContain('cross-computer reading is unavailable');
    expect(hostRemote).not.toContain('get_chat_history');
  });

  it('preserves known source devices for bare chips and plain links, and treats selfDeviceId as local', () => {
    const bareHref = 'cindy://session/on-a';
    const chip = rangeFor(bareHref, bareHref, {
      kind: 'session' as const,
      href: bareHref,
      sessionId: 'on-a',
      title: 'Controller task',
    });
    const projectedChip = projectAgentFacingText({
      text: bareHref,
      agentReferences: [chip],
      sessionRefDevices: { 'on-a': 'dev-a' },
      sessionRead: { agentKind: 'claude-code', supportsRemote: true, supportsTaskDigest: true, selfDeviceId: 'dev-b' },
    });
    expect(projectedChip).toContain('Task link: "cindy://session/on-a?device=dev-a"');
    expect(projectedChip).toContain('session_id="dev-a::on-a"');

    const selfChip = projectAgentFacingText({
      text: 'cindy://session/on-a?device=dev-a',
      agentReferences: [{
        kind: 'session',
        start: 0,
        end: 'cindy://session/on-a?device=dev-a'.length,
        href: 'cindy://session/on-a?device=dev-a',
        sessionId: 'on-a',
        title: 'Local task',
      }],
      sessionRead: { agentKind: 'claude-code', supportsRemote: true, supportsTaskDigest: true, selfDeviceId: 'dev-a' },
    });
    expect(selfChip).not.toContain('Task link:');
    expect(selfChip).toContain('session_id="on-a"');

    const draft = Array.from({ length: 10 }, (_, i) => `- session: cindy://session/s-${i}`).join('\n');
    const projectedDraft = projectAgentFacingText({
      text: draft,
      sessionRefDevices: { 's-0': 'dev-a' },
      sessionRead: { agentKind: 'claude-code', supportsRemote: true, supportsTaskDigest: true, selfDeviceId: 'dev-b' },
    });
    expect(projectedDraft).toContain('cindy://session/s-0?device=dev-a');
    expect(projectedDraft.split(PROJECTED_SESSION_LINKS_NOTE_MARKER)).toHaveLength(2);
    expect(projectedDraft).toContain('name="get_task_digest"');
    expect(projectedDraft).toContain('limit=20');
    expect(projectedDraft).toContain('pass "<deviceId>::<id>"');
  });

  it('keeps the full shared task link without directing guest chips to account history', () => {
    const sharedDevice = JSON.stringify(['share-id', 'host', null, 'device']).padEnd(129, '~');
    const href = 'cindy://session/shared?device=' + encodeURIComponent(sharedDevice) + '&view=detail';
    const reference = rangeFor(href, href, { kind: 'session' as const, href, sessionId: 'shared' });
    const hints = {
      sessionRead: { agentKind: 'claude-code' as const, supportsRemote: true, supportsTaskDigest: true },
      sendToSession: { agentKind: 'claude-code' as const, supportsRemote: true },
    };

    const chip = projectAgentFacingText({ text: href, agentReferences: [reference], ...hints });
    expect(chip).toContain(href);
    expect(chip).not.toMatch(/get_task_digest|get_chat_history|send_to_session/);
    expect(projectAgentFacingText({ text: href, ...hints })).toBe(href);
    const coldChip = projectAgentFacingText({ text: href, agentReferences: [reference] });
    expect(coldChip).toContain(href);
    expect(buildLateSessionReferenceReadNote(coldChip + '\n' + href, hints.sessionRead)).toBeNull();
    const bareWithHint = projectAgentFacingText({
      text: 'cindy://session/shared', sessionRefDevices: { shared: sharedDevice },
    });
    expect(bareWithHint).toBe(href.split('&')[0]);
    expect(buildLateSessionReferenceReadNote(bareWithHint, hints.sessionRead)).toBeNull();

    const mixed = href + ' cindy://session/account?device=dev-remote';
    const warmMixed = projectAgentFacingText({ text: mixed, agentReferences: [reference], ...hints });
    const lateNote = buildLateSessionReferenceReadNote(
      projectAgentFacingText({ text: mixed, agentReferences: [reference] }), hints.sessionRead,
    );
    expect(warmMixed).toContain(href);
    expect(warmMixed).toContain('not shared-task links');
    expect(lateNote).toContain('not shared-task links');
    expect(lateNote).toContain('get_task_digest');
    expect(lateNote).toContain('<deviceId>::<id>');
  });

  it('includes truncated inline message chips in collectInlineMessageReferenceKeys to prevent duplicate hydration', () => {
    const keys = collectInlineMessageReferenceKeys([
      {
        kind: 'message',
        start: 0,
        end: 30,
        href: 'cindy://session/s1?message=m1',
        sessionId: 's1',
        messageClientId: 'm1',
        text: 'truncated body',
        truncated: true,
      },
      {
        kind: 'message',
        start: 31,
        end: 61,
        href: 'cindy://session/s1?message=m2',
        sessionId: 's1',
        messageClientId: 'm2',
        text: '   ',
      },
    ]);
    expect(keys.has('s1\u0000m1')).toBe(true);
    expect(keys.has('s1\u0000m2')).toBe(false);
  });

  it('builds a late read note only for un-actioned cold-start blocks or plain links without duplicating existing notes', () => {
    const hint = { agentKind: 'claude-code' as const, supportsRemote: true, supportsTaskDigest: true };
    const coldBlock = projectAgentFacingText({
      text: 'cindy://session/s1',
      agentReferences: [{
        kind: 'session',
        start: 0,
        end: 'cindy://session/s1'.length,
        href: 'cindy://session/s1',
        sessionId: 's1',
        title: 'Cold',
      }],
    });
    const lateBlockNote = buildLateSessionReferenceReadNote(coldBlock, hint);
    expect(lateBlockNote).toContain(PROJECTED_SESSION_LINKS_NOTE_MARKER);
    expect(lateBlockNote).toContain('get_task_digest');

    const alreadyActioned = projectAgentFacingText({
      text: 'cindy://session/s1',
      agentReferences: [{
        kind: 'session',
        start: 0,
        end: 'cindy://session/s1'.length,
        href: 'cindy://session/s1',
        sessionId: 's1',
        title: 'Warm',
      }],
      sessionRead: hint,
    });
    expect(buildLateSessionReferenceReadNote(alreadyActioned, hint)).toBeNull();

    const plainWithNote = projectAgentFacingText({
      text: 'check cindy://session/s2',
      sessionRead: hint,
    });
    expect(buildLateSessionReferenceReadNote(plainWithNote, hint)).toBeNull();

    const mixedNote = buildLateSessionReferenceReadNote(coldBlock + '\ncheck cindy://session/s2?device=dev-c', hint);
    expect(mixedNote).toContain('<deviceId>::<id>');
  });

  it('ignores links in quoted reference contents without swallowing links after an incomplete block', () => {
    const hint = { agentKind: 'claude-code' as const, supportsRemote: true };
    const embedded = [
      'SESSION_REFERENCE_DATA_V1\ncindy://session/embedded\nEND_SESSION_REFERENCE_DATA_V1',
      '[Referenced message]\nContent:\ncindy://session/embedded\n[/Referenced message]',
    ].join('\n');
    expect(buildLateSessionReferenceReadNote(embedded, hint)).toBeNull();
    const incomplete = '\nSESSION_REFERENCE_DATA_V1\n[Referenced conversation]\n';
    expect(buildLateSessionReferenceReadNote(embedded + incomplete + 'cindy://session/visible', hint))
      .toContain(PROJECTED_SESSION_LINKS_NOTE_MARKER);
  });

  it.each([
    ['SESSION_REFERENCE_DATA_V1', 'END_SESSION_REFERENCE_DATA_V1'],
    ['[Referenced conversation]', '[/Referenced conversation]'],
    ['[Referenced message]', '[/Referenced message]'],
  ])('keeps visible links after an abandoned %s marker and skips the next complete block', (open, close) => {
    const hint = { agentKind: 'claude-code' as const, supportsRemote: true };
    const complete = [open, 'Action: already projected', 'cindy://session/embedded?device=hidden', close].join('\n');
    expect(buildLateSessionReferenceReadNote([open, complete].join('\n'), hint)).toBeNull();
    const text = [open, 'cindy://session/visible?device=remote', complete].join('\n');
    expect(buildLateSessionReferenceReadNote(text, hint)).toContain('<deviceId>::<id>');
  });

  it('classifies mixed local and remote plain links per entry in order without contradicting ?device=local', () => {
    const localHref = 'cindy://session/A?device=dev-local';
    const remoteHref = 'cindy://session/B?device=dev-other';
    const hostHint = {
      agentKind: 'pi' as const,
      supportsRemote: false,
      supportsTaskDigest: false,
      selfDeviceId: 'dev-local',
    };

    const forwardText = `${localHref}\n${remoteHref}\nCheck both`;
    const forward = projectAgentFacingText({ text: forwardText, sessionRead: hostHint });
    expect(forward).toContain(forwardText);
    expect(forward).not.toContain('Links with ?device=<deviceId> belong to another computer');
    expect(forward).toContain('do not strip ?device=');
    const forwardLocal = `"${localHref}" -> local task (use session_id "A")`;
    const forwardRemote = `"${remoteHref}" -> another computer (device "dev-other", unavailable to read in this task)`;
    expect(forward).toContain(forwardLocal);
    expect(forward).toContain(forwardRemote);
    expect(forward.indexOf(forwardLocal)).toBeLessThan(forward.indexOf(forwardRemote));

    const reverseText = `${remoteHref}\n${localHref}\nCheck both`;
    const reverse = projectAgentFacingText({ text: reverseText, sessionRead: hostHint });
    expect(reverse).toContain(reverseText);
    expect(reverse).not.toContain('Links with ?device=<deviceId> belong to another computer');
    expect(reverse.indexOf(forwardRemote)).toBeLessThan(reverse.indexOf(forwardLocal));

    const sameIdLocal = 'cindy://session/same-id?device=dev-local';
    const sameIdRemote = 'cindy://session/same-id?device=dev-other';
    const sameIdHost = projectAgentFacingText({
      text: `${sameIdLocal}\n${sameIdRemote}`,
      sessionRead: hostHint,
    });
    expect(sameIdHost).toContain(`"${sameIdLocal}" -> local task (use session_id "same-id")`);
    expect(sameIdHost).toContain(`"${sameIdRemote}" -> another computer (device "dev-other", unavailable to read in this task)`);

    const remoteCapableHint = {
      agentKind: 'claude-code' as const,
      supportsRemote: true,
      supportsTaskDigest: true,
      selfDeviceId: 'dev-local',
    };
    const sameIdDesktop = projectAgentFacingText({
      text: `${sameIdLocal}\n${sameIdRemote}`,
      sessionRead: remoteCapableHint,
    });
    expect(sameIdDesktop).toContain('pass "<deviceId>::<id>"');
    expect(sameIdDesktop).not.toContain('For links with ?device=<deviceId>, pass');
    expect(sameIdDesktop).toContain('For links to another computer only');
    const lateDesktop = buildLateSessionReferenceReadNote(`${sameIdRemote}\n${sameIdLocal}`, remoteCapableHint);
    expect(lateDesktop).not.toContain('For links with ?device=<deviceId>, pass');
    expect(lateDesktop).toContain('For links to another computer only');
    expect(sameIdDesktop).toContain(`"${sameIdLocal}" -> local task (use session_id "same-id")`);
    expect(sameIdDesktop).toContain(`"${sameIdRemote}" -> another computer (device "dev-other", use "dev-other::same-id")`);

    const legacyMixed = projectAgentFacingText({
      text: 'cindy://session/A\ncindy://session/B',
      sessionRefDevices: { B: 'dev-other' },
      sessionRead: hostHint,
    });
    expect(legacyMixed).toContain('cindy://session/A\ncindy://session/B?device=dev-other');
    expect(legacyMixed).toContain('"cindy://session/A" -> local task (use session_id "A")');
    expect(legacyMixed).toContain('"cindy://session/B?device=dev-other" -> another computer (device "dev-other", unavailable to read in this task)');

    const lateForward = buildLateSessionReferenceReadNote(forwardText, hostHint);
    expect(lateForward).toBe(forward.slice(forward.indexOf(PROJECTED_SESSION_LINKS_NOTE_MARKER)));
    const lateReverse = buildLateSessionReferenceReadNote(reverseText, hostHint);
    expect(lateReverse).toBe(reverse.slice(reverse.indexOf(PROJECTED_SESSION_LINKS_NOTE_MARKER)));

    const coldLocal = projectAgentFacingText({
      text: localHref,
      agentReferences: [{
        kind: 'session',
        start: 0,
        end: localHref.length,
        href: localHref,
        sessionId: 'A',
        title: 'Local A',
      }],
    });
    const lateBlockMixed = buildLateSessionReferenceReadNote(`${coldLocal}\n${remoteHref}`, hostHint);
    expect(lateBlockMixed).not.toContain('Links with ?device=<deviceId> belong to another computer');
    expect(lateBlockMixed).toContain(`"${localHref}" -> local task (use session_id "A")`);
    expect(lateBlockMixed).toContain(`"${remoteHref}" -> another computer (device "dev-other", unavailable to read in this task)`);

    const onlyLocal = projectAgentFacingText({ text: localHref, sessionRead: hostHint });
    expect(onlyLocal).toContain(localHref);
    expect(onlyLocal).not.toContain('another computer');
    const onlyRemote = projectAgentFacingText({ text: remoteHref, sessionRead: hostHint });
    expect(onlyRemote).toContain('point to another computer');
  });

  describe('session identifiers that a link cannot represent', () => {
    const readHint = (supportsRemote: boolean) => ({
      agentKind: 'pi' as const, supportsRemote, supportsTaskDigest: false, selfDeviceId: 'dev-local',
    });
    const block = (sessionIdJson: string) => [
      '[Referenced conversation]',
      'Title: "Earlier task"',
      `Session ID: ${sessionIdJson}`,
      '[/Referenced conversation]',
    ].join('\n');
    const remoteHref = 'cindy://session/B?device=dev-other';
    const localHref = 'cindy://session/A';
    const arrange = (parts: string[], reversed: boolean) => (reversed ? [...parts].reverse() : parts).join('\n');
    const matrix = [true, false].flatMap(supportsRemote => [true, false].map(reversed => ({ supportsRemote, reversed })));

    it.each(matrix.flatMap(options => ['"\\ud800"', '"\\udc00"', '"task-\\ud83d"'].map(id => ({ ...options, id }))))(
      'skips an unrepresentable cold-start session id beside a remote link: %j', ({ supportsRemote, reversed, id }) => {
        const hint = readHint(supportsRemote);
        const note = buildLateSessionReferenceReadNote(arrange([block(id), remoteHref], reversed), hint);
        expect(note).toBe(buildLateSessionReferenceReadNote(remoteHref, hint));

        const mixed = buildLateSessionReferenceReadNote(arrange([block(id), localHref, remoteHref], reversed), hint);
        expect(mixed).toBe(buildLateSessionReferenceReadNote(arrange([localHref, remoteHref], reversed), hint));
        expect(mixed).toContain('"cindy://session/A" -> local task (use session_id "A")');
      });

    it.each(matrix)('keeps valid emoji session and device ids: %j', ({ supportsRemote, reversed }) => {
      const remoteEmoji = `cindy://session/B?device=${encodeURIComponent('dev-🛰️')}`;
      const note = buildLateSessionReferenceReadNote(
        arrange([block('"task-\\ud83d\\ude00"'), remoteEmoji], reversed), readHint(supportsRemote));
      const local = '"cindy://session/task-%F0%9F%98%80" -> local task (use session_id "task-😀")';
      const remote = `"${remoteEmoji}" -> another computer (device "dev-🛰️", ${supportsRemote ? 'use "dev-🛰️::B"' : 'unavailable to read in this task'})`;
      expect(note).toContain(local);
      expect(note).toContain(remote);
      expect(note!.indexOf(local) < note!.indexOf(remote)).toBe(!reversed);
    });
  });

  describe('session identifiers that share a name with an object prototype member', () => {
    const matrix = ['toString', 'constructor', 'hasOwnProperty', '__proto__']
      .flatMap(id => [true, false].flatMap(supportsRemote => [true, false].map(reversed => ({ id, supportsRemote, reversed }))));
    const readHint = (supportsRemote: boolean) => ({
      agentKind: 'pi' as const, supportsRemote, supportsTaskDigest: false, selfDeviceId: 'dev-local',
    });
    const remoteLine = (id: string, supportsRemote: boolean) =>
      `"cindy://session/${id}?device=dev-other" -> another computer (device "dev-other", ${supportsRemote ? `use "dev-other::${id}"` : 'unavailable to read in this task'})`;

    it.each(matrix)('treats an unmapped plain link as local beside a remote link: %j', ({ id, supportsRemote, reversed }) => {
      const parts = [`cindy://session/${id}`, 'cindy://session/B?device=dev-other'];
      const text = `${(reversed ? parts.reverse() : parts).join('\n')}\nCompare both`;
      const sessionRead = readHint(supportsRemote);
      const deviceMaps: Array<Record<string, string>> = [{}, { B: 'dev-other' }];
      for (const sessionRefDevices of deviceMaps) {
        const projected = projectAgentFacingText({ text, sessionRefDevices, sessionRead });
        expect(projected).toBe(projectAgentFacingText({ text, sessionRead }));
        expect(projected.startsWith(`${text}\n\n`)).toBe(true);
        const local = `"cindy://session/${id}" -> local task (use session_id "${id}")`;
        const remote = remoteLine('B', supportsRemote);
        expect(projected).toContain(local);
        expect(projected).toContain(remote);
        expect(projected.indexOf(local) < projected.indexOf(remote)).toBe(!reversed);
      }
    });

    it.each(matrix)('projects beside both local and remote links without failing: %j', ({ id, supportsRemote, reversed }) => {
      const parts = [`cindy://session/${id}`, 'cindy://session/A', 'cindy://session/B'];
      const projected = projectAgentFacingText({
        text: (reversed ? parts.reverse() : parts).join('\n'),
        sessionRefDevices: { B: 'dev-other' },
        sessionRead: readHint(supportsRemote),
      });
      expect(projected).toContain(`"cindy://session/${id}" -> local task (use session_id "${id}")`);
      expect(projected).toContain('"cindy://session/A" -> local task (use session_id "A")');
      expect(projected).toContain(remoteLine('B', supportsRemote));
    });

    it.each(matrix)('keeps a mapped plain link on its known remote device: %j', ({ id, supportsRemote, reversed }) => {
      const parts = [`cindy://session/${id}`, 'cindy://session/A'];
      const projected = projectAgentFacingText({
        text: (reversed ? parts.reverse() : parts).join('\n'),
        sessionRefDevices: { [id]: 'dev-other' },
        sessionRead: readHint(supportsRemote),
      });
      expect(projected).toContain(remoteLine(id, supportsRemote));
      expect(projected).toContain('"cindy://session/A" -> local task (use session_id "A")');
      expect(projected).not.toContain(`"cindy://session/${id}" -> local task`);
    });

    it.each(matrix.filter(({ reversed }) => !reversed))('resolves conversation chips from own entries only: %j', ({ id, supportsRemote }) => {
      const href = `cindy://session/${id}`;
      const source = {
        text: href,
        agentReferences: [rangeFor(href, href, { kind: 'session' as const, href, sessionId: id, title: 'Earlier task' })],
        sessionRead: readHint(supportsRemote),
      };
      expect(projectAgentFacingText({ ...source, sessionRefDevices: { B: 'dev-other' } })).toBe(projectAgentFacingText(source));
      expect(projectAgentFacingText({ ...source, sessionRefDevices: { [id]: 'dev-other' } }))
        .toContain(`Task link: "${href}?device=dev-other"`);
    });
  });
});

describe('tail recovery', () => {
  it('reads the host tail recovery and drops malformed or unknown shapes', () => {
    expect(readAgentInputTailRecovery({ id: 't1', action: 'retry', targetClientId: 'c1', extra: 1 }))
      .toEqual({ id: 't1', action: 'retry', targetClientId: 'c1' });
    expect(readAgentInputTailRecovery({ id: 't1', action: 'continue', targetClientId: 'c1' })).toEqual({ id: 't1', action: 'continue' });
    expect(readAgentInputTailRecovery({ id: 't1', action: 'dismiss' })).toEqual({ id: 't1', action: 'dismiss' });
    expect(readAgentInputTailRecovery({ id: 't1', action: 'retry' })).toBeNull();
    expect(readAgentInputTailRecovery({ id: 't1', action: 'auto' })).toBeNull();
    expect(readAgentInputTailRecovery({ id: '', action: 'dismiss' })).toBeNull();
    expect(readAgentInputTailRecovery(undefined)).toBeNull();
  });

  it('separates an absent tail guard from a malformed one', () => {
    expect(readExpectedTailRecoveryId(undefined)).toBeUndefined();
    expect(readExpectedTailRecoveryId({ ownerConfirmed: true })).toBeUndefined();
    expect(readExpectedTailRecoveryId({ expectedTailRecoveryId: undefined })).toBeUndefined();
    expect(readExpectedTailRecoveryId({ expectedTailRecoveryId: 't1' })).toBe('t1');
    expect(readExpectedTailRecoveryId({ expectedTailRecoveryId: ' t1' })).toBeNull();
    expect(readExpectedTailRecoveryId({ expectedTailRecoveryId: 1 })).toBeNull();
    expect(readExpectedTailRecoveryId({ expectedTailRecoveryId: 'x'.repeat(129) })).toBeNull();
  });
});
