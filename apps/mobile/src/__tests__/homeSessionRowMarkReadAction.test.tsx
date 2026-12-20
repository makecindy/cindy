import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as jsxRuntime from 'react/jsx-runtime';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { toRemoteSessionListItem } from '@cindy/maker-shared/session-list';
import type { SessionSwipeControls } from '@/session/SwipeableSessionRow';
import { latestMobileSessionRow, resolveMobileSessionRowRightSlots, resolveMobileSessionRowStatus } from '@/session/sessionRightStatus';

const source = ts.createSourceFile('HomeSurface.tsx', readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const rowSource = source.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'HomeSessionRowInner');
if (!rowSource) throw new Error('missing HomeSessionRowInner in HomeSurface.tsx');
const compiled = ts.transpileModule(rowSource.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

const dependencies = {
  exports: {}, require: () => jsxRuntime,
  latestMobileSessionRow, resolveMobileSessionRowStatus, resolveMobileSessionRowRightSlots,
  useHomeActiveSelection: () => ({}), useDisclosurePrepare: () => () => {}, useHomeStyles: () => ({}),
  useTheme: () => ({ colors: {}, mode: 'light' }), useWallpaper: () => ({ selected: 'none', appearance: 'light' }),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  useTaskFollowers: () => [], useHomeRowDisplay: () => ({ taskInfoFields: [], viewMode: 'text' }),
  useMobilePluginSessionIdentity: () => undefined, resolveMobileRowIdentity: () => ({}),
  useContext: () => new Set(), OrcaLeadRunningSessions: {}, useSessionRunning: () => false,
  useRemoteSessionMessagePreview: () => undefined, isSessionRowActive: () => false,
  readBooleanField: () => false, showsHomeSessionScheduleIcon: () => false, buildRemoteSessionCardPreview: () => '',
  conversationSearchAllowsLocalWrites: () => true, taskFollowerNames: () => '', SESSION_ROW_LONG_PRESS_MS: 500,
  resolveSidebarActiveFill: () => ({}), wallpaperRaisedFill: () => ({}), iconSize: {}, iconStroke: {},
  StatusSwap: 'status-swap', SessionRightSpinner: 'spinner', View: 'view', Text: 'text', Pressable: 'pressable',
  HomeSessionRowShell: 'shell', HomeReadingRow: 'row', SessionStatusMark: 'status-mark', ProjectPickerIcon: 'picker-icon',
  Crown: 'crown', TaskTagDots: 'tag-dots', DisclosureChevron: 'chevron', HomeRemoteDeviceIcon: 'remote-icon',
  AutomationTimerIcon: 'timer-icon', UsersRound: 'users', CornerDownRight: 'corner', TaskCreatorMark: 'creator-mark',
  TaskFollowMark: 'follow-mark', HomeSessionInfoMeta: 'info-meta', AutomationGroupPreviewText: 'group-preview',
  DisclosureItem: 'disclosure-item', AutomationGroupChildren: 'group-children',
};
const HomeSessionRowInner = new Function(...Object.keys(dependencies), `${compiled}; return HomeSessionRowInner;`)(...Object.values(dependencies));

type Element = ReactElement<Record<string, any>>;
type Unread = { attention?: boolean; pendingInteraction?: number; unreadRuns?: number };
function listItem(id: string, unread: Unread = {}, grouped = false) {
  const now = Date.now();
  const item = toRemoteSessionListItem({
    id, title: `Task ${id}`, status: 'active', agentKind: 'codex', model: 'model', workingDir: '/repo',
    createdAt: new Date(now - 1000).toISOString(), updatedAt: new Date(now - 1000).toISOString(),
  }, now);
  return {
    ...item,
    pendingInteractionCount: unread.pendingInteraction ?? 0,
    scheduleInfo: unread.unreadRuns ? { ...item.scheduleInfo, unreadCount: unread.unreadRuns } : item.scheduleInfo,
    liveActivity: unread.attention ? { phase: 'completed', attention: true } : item.liveActivity,
    automationGroup: grouped ? { key: 'group', sessionCount: 1, items: [item] } : item.automationGroup,
  };
}

function render(item: ReturnType<typeof listItem>, extra: Record<string, unknown> = {}) {
  const swipe = {
    registry: { closeOpenRow: vi.fn() },
    onMarkRead: vi.fn(),
    onArchive: vi.fn(),
    onTogglePin: vi.fn(),
    onShowOptions: vi.fn(),
  } as unknown as SessionSwipeControls;
  const tree = HomeSessionRowInner({ item, onOpenSession: vi.fn(), swipe, testID: 'home.sessionRow', ...extra } as any);
  const elements: Element[] = [];
  const visit = (node: ReactNode) => Children.forEach(node, (child) => {
    if (!isValidElement(child)) return;
    elements.push(child as Element);
    visit((child as Element).props.children);
  });
  visit(tree);
  const row = elements.find((element) => element.type === 'row');
  if (!row) throw new Error('missing reading row in the session row');
  return { row, swipe };
}

describe('session row mark-as-read accessibility action', () => {
  it.each([
    ['live attention', { attention: true }],
    ['a pending interaction', { pendingInteraction: 1 }],
    ['unread automation runs', { unreadRuns: 2 }],
  ] as const)('offers mark-as-read with its label on a button row when the task has %s', (_reason, unread) => {
    const { row } = render(listItem('unread', unread));
    expect(row.props.accessibilityRole).toBe('button');
    expect(row.props.accessibilityActions).toContainEqual({ name: 'markRead', label: 'session.row.markRead' });
  });

  it('marks the task read through the swipe action and closes the open row when the action fires', () => {
    const item = listItem('fired', { attention: true });
    const { row, swipe } = render(item);
    row.props.onAccessibilityAction({ nativeEvent: { actionName: 'markRead' } });
    expect(swipe.registry.closeOpenRow).toHaveBeenCalledTimes(1);
    expect(swipe.onMarkRead).toHaveBeenCalledTimes(1);
    expect(swipe.onMarkRead).toHaveBeenCalledWith(item.session);
    expect(swipe.onShowOptions).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing unread', () => listItem('read'), {}],
    ['no swipe controls', () => listItem('remote', { attention: true }), { swipe: undefined }],
    ['selection mode on', () => listItem('selected', { attention: true }), { selectionMode: true }],
    ['an automation group', () => listItem('grouped', { attention: true }, true), { onToggleAutomationGroup: vi.fn() }],
  ] as const)('keeps the accessibility action off a row with %s', (_reason, build, extra) => {
    const { row } = render(build(), extra);
    expect(row.props.accessibilityRole).toBe('button');
    expect(row.props.accessibilityActions).toBeUndefined();
    expect(row.props.onAccessibilityAction).toBeUndefined();
  });
});
