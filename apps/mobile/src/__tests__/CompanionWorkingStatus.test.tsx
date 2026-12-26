// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import type { RemoteSessionReconnectAttempt } from '../session/remoteSessionStore';
import type { RemoteMessage } from '../session/types';
const h = vi.hoisted(() => ({ activity: { phase: 'running', workingPhase: 'reading-memory' } as Record<string, string>, invoke: vi.fn(), listener: () => {},
  epoch: 1, cachedBotId: '', os: 'ios', announce: vi.fn(), announceQueued: vi.fn(), routeFocused: true,
  rowProps: [] as Array<{ index: number; focused?: unknown }> }));
vi.mock('react-native', () => ({ ActivityIndicator: () => null, View: 'div', StyleSheet: { create: (v: unknown) => v },
  AccessibilityInfo: { announceForAccessibility: h.announce, announceForAccessibilityWithOptions: h.announceQueued },
  Platform: { get OS() { return h.os; } } }));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/theme', () => ({ spacing: {}, typeScale: {}, lineHeight: {}, useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('../session/WorkingStatusText', () => ({ WorkingStatusText: ({ text }: { text: string }) => text }));
const readSnapshot = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/device-link/remoteResourceCache', () => ({
  cachedBotIdForSession: (_user: string, collection: string, device: string, session: string) =>
    collection === 'teammates' && device === 'host' && session === 'chat' ? h.cachedBotId : '',
  cachedBotItem: (_user: string, collection: string, device: string, botId: string) =>
    collection === 'teammates' && device === 'host' && botId === h.cachedBotId
      ? { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, display: { title: { fallback: 'Mimi' } }, links: [], revision: 'r' } : null,
  readRemoteResourceSnapshot: readSnapshot,
  remoteResourceCacheRevision: () => 0,
  subscribeRemoteResourceCache: () => () => {},
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1, user: { id: 'owner' } }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, connectionEpoch: h.epoch }) }));
vi.mock('../session/remoteSessionStore', () => ({ remoteSessionStore: {
  getSessionLiveActivity: () => h.activity,
  subscribe: (listener: () => void) => { h.listener = listener; return () => {}; },
} }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: () => null }));
vi.mock('@/session/ThinkingDots', () => ({ ThinkingDots: () => null }));
import { CompanionWorkingStatus, useCompanionDisplayResource, useCompanionWorkingLabel } from '../session/CompanionWorkingStatus';
const screen = ts.createSourceFile('screen.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const screenContent = screen.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'SessionScreenContent');
const screenRows: ts.JsxSelfClosingElement[] = [];
(function collect(node: ts.Node) {
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(screen) === 'CompanionWorkingStatus') screenRows.push(node);
  ts.forEachChild(node, collect);
})(screen);
const screenRowFocus = screenRows.map(row => {
  const focus = row.attributes.properties.find((node): node is ts.JsxAttribute =>
    ts.isJsxAttribute(node) && node.name.getText(screen) === 'focused');
  const expression = focus?.initializer && ts.isJsxExpression(focus.initializer) ? focus.initializer.expression : undefined;
  const declaration = screenContent?.body?.statements.find(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(decl => ts.isIdentifier(decl.name) && decl.name.text === expression?.getText(screen)));
  return { declaration: declaration && expression ? declaration.getText(screen) : '', attribute: focus ? focus.getText(screen) : '' };
});
const screenRowSource = ts.transpileModule(`function ScreenRow() {
  ${[...new Set(screenRowFocus.map(row => row.declaration))].filter(Boolean).join('\n  ')}
  return [${screenRowFocus.map((row, index) => `<Capture index={${index}} ${row.attribute} />`).join(', ')}];
}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
const ScreenRow = new Function('React', 'useIsFocused', 'Capture', `${screenRowSource}; return ScreenRow;`)(
  { createElement }, () => h.routeFocused, (props: { index: number; focused?: unknown }) => { h.rowProps[props.index] = props; return null; });
const messages: RemoteMessage[] = [];
function Probe({ retry = null, recoveryLabel }: { retry?: RemoteSessionReconnectAttempt | null; recoveryLabel?: string }) {
  return useCompanionWorkingLabel({ sessionId: 'chat', deviceId: 'host', botId: 'bot', active: true, messages, reconnectAttempt: retry, recoveryLabel });
}
it('shows engine retry progress and replaces it with the host source switch', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.activity = { phase: 'running' };
  const node = document.createElement('div');
  const root = createRoot(node);
  try {
    for (const [kind, label] of [
      ['reconnect', 'session.screen.networkReconnecting'], ['overload', 'session.screen.modelBusyRetrying'],
      ['rate-limit', 'session.screen.rateLimitRetrying'], ['retry', 'chat.routeRecovery.retrying'],
    ] as const) {
      await act(async () => root.render(createElement(Probe, { retry: { kind, attempt: 1, maxAttempts: 2 } })));
      expect(node.textContent).toBe(`${label} · 1/2`);
    }
    await act(async () => root.render(createElement(Probe, { retry: { kind: 'retry' }, recoveryLabel: 'Trying another source…' })));
    expect(node.textContent).toBe('Trying another source…');
  } finally {
    await act(async () => root.unmount());
    h.activity = { phase: 'running', workingPhase: 'reading-memory' };
  }
});

it('uses the host public phase without messages and immediately drops terminal, error or interaction status', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const node = document.createElement('div'); const root = createRoot(node);
  let finish!: (value: unknown) => void;
  h.invoke.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  try {
    await act(async () => root.render(createElement(Probe)));
    expect(node.textContent).toBe('devices.companions.working.reading-memory');
    for (const phase of ['completed', 'error', 'needs-interaction']) {
      await act(async () => { h.activity = { phase }; h.listener(); });
      expect(node.textContent).toBe('');
    }
    await act(async () => finish({ blocks: [{ id: 'working', primitive: 'status', fallbackMarkdown: 'Late caption' }] }));
    expect(node.textContent).toBe('');
    expect(h.invoke).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); }
});


it('uses host compaction for an unopened chat, ignores old copy, and clears on resume/stop/failure', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.invoke.mockReset();
  h.activity = { phase: 'running', workingPhase: 'reading-memory' };
  let finish!: (value: unknown) => void;
  h.invoke.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { h.activity = { phase: 'running', workingPhase: 'compacting' }; h.listener(); });
    await act(async () => finish({ blocks: [{ id: 'working', primitive: 'status', fallbackMarkdown: 'Old copy' }] }));
    expect(node.textContent).toBe('devices.companions.working.compacting');
    expect(h.invoke).toHaveBeenCalledTimes(1);
    await act(async () => { h.activity = { phase: 'running', workingPhase: 'replying' }; h.listener(); });
    expect(node.textContent).toBe('devices.companions.working.replying');
    for (const phase of ['completed', 'error', 'needs-interaction']) {
      await act(async () => { h.activity = { phase, workingPhase: 'compacting' }; h.listener(); });
      expect(node.textContent).toBe('');
    }
    await act(async () => { h.activity = { phase: 'running', compactDetail: 'Compacting context…' }; h.listener(); });
    expect(node.textContent).toBe('devices.companions.working.compacting');
  } finally { await act(async () => root.unmount()); }
});

function EntryProbe({ botId }: { botId: string }) {
  return useCompanionWorkingLabel({ sessionId: 'chat', deviceId: 'host', botId, active: true, messages, reconnectAttempt: null });
}

it('names the teammate from the cached roster link when an ordinary task route has no resource', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.invoke.mockReset().mockResolvedValue({ blocks: [{ id: 'working', primitive: 'status', fallbackMarkdown: 'Checking what you told me' }] });
  h.activity = { phase: 'running', workingPhase: 'reading-memory' };
  h.cachedBotId = 'mimi';
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(EntryProbe, { botId: '' })));
    expect(h.invoke).toHaveBeenCalledWith('host', expect.any(String), [expect.objectContaining({
      ref: { collectionId: 'teammates', kind: 'bot', id: 'working:mimi/reading-memory' },
    })]);
    expect(node.textContent).toBe('Checking what you told me');
    h.invoke.mockClear();
    await act(async () => root.render(createElement(EntryProbe, { botId: 'resource-bot' })));
    expect(h.invoke).toHaveBeenCalledWith('host', expect.any(String), [expect.objectContaining({
      ref: expect.objectContaining({ id: 'working:resource-bot/reading-memory' }),
    })]);
  } finally { h.cachedBotId = ''; await act(async () => root.unmount()); }
});

it('names and pictures a chat opened from a task link from its cached roster row, only for teammate chats', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.cachedBotId = 'mimi';
  const seen: unknown[] = [];
  function DisplayProbe({ resource, enabled }: { resource: any; enabled: boolean }) {
    seen.push(useCompanionDisplayResource('host', 'chat', resource, enabled));
    return null;
  }
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(DisplayProbe, { resource: null, enabled: true })));
    expect(seen.at(-1)).toMatchObject({ ref: { id: 'mimi' }, display: { title: { fallback: 'Mimi' } } });
    const routed = { ref: { collectionId: 'teammates', kind: 'bot', id: 'resource-bot' }, display: { title: { fallback: 'Sora' } }, links: [], revision: 'r' };
    await act(async () => root.render(createElement(DisplayProbe, { resource: routed, enabled: true })));
    expect(seen.at(-1)).toBe(routed);
    await act(async () => root.render(createElement(DisplayProbe, { resource: null, enabled: false })));
    expect(seen.at(-1)).toBeNull();
  } finally { h.cachedBotId = ''; await act(async () => root.unmount()); }
});

const turnStart: RemoteMessage = { id: 'turn', clientId: 'turn', sessionId: 'chat', role: 'user', content: 'hi', toolUseId: null,
  agentMeta: null, createdAt: '' };
const reading: RemoteMessage = { id: 'tool', clientId: 'tool', sessionId: 'chat', role: 'tool_use', content: { toolName: 'Read', input: { file_path: 'notes.md' } },
  toolUseId: null, agentMeta: null, createdAt: '' };
function LabelProbe({ active, messages }: { active: boolean; messages: readonly RemoteMessage[] }) {
  return useCompanionWorkingLabel({ sessionId: 'chat', deviceId: 'host', botId: '', active, messages, reconnectAttempt: null });
}

it('skips the teammate roster read while the companion status cannot show and starts it once it can', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  readSnapshot.mockClear();
  h.invoke.mockReset().mockResolvedValue({});
  h.activity = { phase: 'running', workingPhase: 'reading-memory' };
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(LabelProbe, { active: false, messages: [] })));
    await act(async () => root.render(createElement(LabelProbe, { active: false, messages: [turnStart] })));
    expect(node.textContent).toBe('');
    expect(readSnapshot).not.toHaveBeenCalled();
    await act(async () => root.render(createElement(LabelProbe, { active: true, messages: [turnStart] })));
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  } finally { readSnapshot.mockClear(); await act(async () => root.unmount()); }
});

it('skips the history scan while the companion status cannot show and scans again once it can', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let reads = 0;
  const rows: RemoteMessage[] = Array.from({ length: 12 }, (_, index) => {
    const row: RemoteMessage = { id: `a${index}`, clientId: `a${index}`, sessionId: 'chat', role: 'assistant', content: '',
      toolUseId: null, agentMeta: null, createdAt: '' };
    Object.defineProperty(row, 'content', { get: () => { reads += 1; return `part ${index}`; } });
    return row;
  });
  h.invoke.mockReset().mockResolvedValue({});
  h.activity = { phase: 'running' };
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(LabelProbe, { active: false, messages: [] })));
    await act(async () => root.render(createElement(LabelProbe, { active: false, messages: [turnStart, ...rows] })));
    expect(node.textContent).toBe('');
    expect(reads).toBe(0);
    await act(async () => root.render(createElement(LabelProbe, { active: true, messages: [turnStart, ...rows] })));
    expect(reads).toBe(rows.length);
    expect(node.textContent).toBe('devices.companions.working.replying');
  } finally { await act(async () => root.unmount()); h.activity = { phase: 'running', workingPhase: 'reading-memory' }; }
});

it('still labels a working companion from its history and the cached roster', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  readSnapshot.mockClear();
  h.invoke.mockReset().mockResolvedValue({});
  h.activity = { phase: 'running' };
  h.cachedBotId = 'mimi';
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(LabelProbe, { active: true, messages: [turnStart, reading] })));
    expect(node.textContent).toBe('devices.companions.working.reading-file');
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith('host', expect.any(String), [expect.objectContaining({
      ref: { collectionId: 'teammates', kind: 'bot', id: 'working:mimi/reading-file' },
    })]);
  } finally { h.cachedBotId = ''; readSnapshot.mockClear(); await act(async () => root.unmount()); h.activity = { phase: 'running', workingPhase: 'reading-memory' }; }
});

it('retries a lost caption once per reconnect and keeps a delivered caption', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.activity = { phase: 'running', workingPhase: 'reading-file' };
  h.epoch = 1;
  h.invoke.mockReset().mockRejectedValueOnce(new Error('link lost'))
    .mockResolvedValue({ blocks: [{ id: 'working', primitive: 'status', fallbackMarkdown: 'Opening your notes' }] });
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(EntryProbe, { botId: 'mimi' })));
    expect(node.textContent).toBe('devices.companions.working.reading-file');
    expect(h.invoke).toHaveBeenCalledTimes(1);
    await act(async () => root.render(createElement(EntryProbe, { botId: 'mimi' })));
    expect(h.invoke).toHaveBeenCalledTimes(1);
    h.epoch = 2;
    await act(async () => root.render(createElement(EntryProbe, { botId: 'mimi' })));
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(node.textContent).toBe('Opening your notes');
    h.epoch = 3;
    await act(async () => root.render(createElement(EntryProbe, { botId: 'mimi' })));
    expect(h.invoke).toHaveBeenCalledTimes(2);
    expect(node.textContent).toBe('Opening your notes');
  } finally { h.epoch = 1; await act(async () => root.unmount()); }
});

function announced(): string[] {
  return [...h.announce.mock.calls, ...h.announceQueued.mock.calls].map(call => String(call[0]));
}

it('announces a changed working label to VoiceOver once and stays silent for the first and the repeated label', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.os = 'ios'; h.announce.mockReset(); h.announceQueued.mockReset();
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Reading memory' })));
    expect(node.textContent).toBe('Reading memory');
    expect(announced()).toEqual([]);
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Replying' })));
    expect(node.textContent).toBe('Replying');
    expect(announced()).toEqual(['Replying']);
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Replying' })));
    expect(announced()).toEqual(['Replying']);
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Reading memory' })));
    expect(announced()).toEqual(['Replying', 'Reading memory']);
  } finally { await act(async () => root.unmount()); h.os = 'ios'; }
});

it('queues each announcement behind the speech VoiceOver is already producing', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.os = 'ios'; h.announce.mockReset(); h.announceQueued.mockReset();
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Reading memory' })));
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Replying' })));
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Searching files' })));
    expect(h.announceQueued).toHaveBeenCalledWith('Replying', { queue: true });
    expect(h.announceQueued).toHaveBeenCalledTimes(2);
    expect(h.announceQueued).toHaveBeenLastCalledWith('Searching files', { queue: true });
    expect(h.announce).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); h.os = 'ios'; }
});

it('stays silent while the chat route is covered, remembers the missed labels and does not replay them on return', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.os = 'ios'; h.announce.mockReset(); h.announceQueued.mockReset();
  const node = document.createElement('div'); const root = createRoot(node);
  const show = (label: string, focused: boolean) => act(async () => root.render(createElement(CompanionWorkingStatus, { label, focused })));
  try {
    await show('Reading memory', true);
    await show('Reading memory', false);
    expect(node.textContent).toBe('Reading memory');
    await show('Replying', false);
    expect(node.textContent).toBe('Replying');
    expect(announced()).toEqual([]);
    await show('Searching files', false);
    expect(announced()).toEqual([]);
    await show('Searching files', true);
    expect(announced()).toEqual([]);
    await show('Writing the answer', true);
    expect(announced()).toEqual(['Writing the answer']);
    await show('Reading memory', false);
    expect(announced()).toEqual(['Writing the answer']);
  } finally { await act(async () => root.unmount()); h.os = 'ios'; }
});

it('feeds every session screen row the route focus that screen reads for its own back handling', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.rowProps = [];
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    h.routeFocused = false;
    await act(async () => root.render(createElement(ScreenRow)));
    expect(h.rowProps.length).toBeGreaterThan(0);
    expect(h.rowProps.map(props => props.focused)).toEqual(h.rowProps.map(() => false));
    h.routeFocused = true;
    await act(async () => root.render(createElement(ScreenRow)));
    expect(h.rowProps.map(props => props.focused)).toEqual(h.rowProps.map(() => true));
  } finally { await act(async () => root.unmount()); h.routeFocused = true; }
});

it('keeps the polite live region on Android and leaves the announcement to it', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.os = 'android'; h.announce.mockReset(); h.announceQueued.mockReset();
  const node = document.createElement('div'); const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Reading memory' })));
    await act(async () => root.render(createElement(CompanionWorkingStatus, { label: 'Replying' })));
    expect(node.textContent).toBe('Replying');
    expect(node.firstElementChild?.getAttribute('accessibilityliveregion')).toBe('polite');
    expect(announced()).toEqual([]);
  } finally { await act(async () => root.unmount()); h.os = 'ios'; }
});
