// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionImportSheet } from '@/session/SessionImportSheet';

const h = vi.hoisted(() => ({
  os: 'android', width: 1024, invoke: vi.fn(), openLink: vi.fn(), action: vi.fn(),
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => h }));
vi.mock('@/device-link/remoteResources', () => ({
  SESSION_IMPORT_REMOTE_COLLECTION: 'fixture', SESSION_IMPORT_REMOTE_PRIMITIVES: ['scan'],
  invokeRemoteResourceAction: h.action,
}));
vi.mock('@cindy/device-link', () => ({ REMOTE_RESOURCE_GET_CHANNEL: 'read', REMOTE_RESOURCE_PROTOCOL_VERSION: 1 }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return h.os; } },
  Dimensions: { get: (name: string) => ({ width: name === 'screen' ? h.width : 390, height: 800 }) },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, accessibilityLabel, accessibilityRole, accessibilityState, onPress, disabled }: {
    children: ReactNode; accessibilityLabel: string; accessibilityRole: string;
    accessibilityState: { checked: boolean; disabled: boolean }; onPress: () => void; disabled: boolean;
  }) => <button role={accessibilityRole} aria-label={accessibilityLabel} aria-checked={accessibilityState.checked}
    aria-disabled={accessibilityState.disabled} disabled={disabled} onClick={onPress}>{children}</button>,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: ({ value, onChangeText }: { value: string; onChangeText: (value: string) => void }) =>
    <input value={value} onChange={event => onChangeText(event.target.value)} />,
}));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('@cindy/model-providers/branding', () => ({ PROVIDER_LOGO_PATHS: {} }));
vi.mock('react-native-svg', () => ({ default: () => null, G: () => null, Path: () => null }));
vi.mock('lucide-react-native', () => ({ Check: () => null }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), iconSize: {}, iconStroke: {},
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key.replace('devices.sessionImport.', '') }),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function show(os: string, width: number) {
  Object.assign(h, { os, width });
  const row = { title: 'Review', source: 'codex', group: 'a', groupName: 'Alpha', sizeBytes: 1, unsupported: false };
  const candidates = [
    { ...row, key: 'one' },
    { ...row, key: 'two', source: 'claude' },
    { ...row, key: 'three', archived: true },
    { ...row, key: 'four', group: 'b', groupName: 'Beta' },
    { ...row, key: 'five', group: 'dialogue', groupName: 'ignored', unsupported: true, archived: true },
  ];
  h.invoke.mockResolvedValueOnce({ blocks: [] }).mockResolvedValueOnce({
    blocks: [{ primitive: 'scan', data: { kind: 'scan', candidates, total: candidates.length } }],
  });
  const view = render(<SessionImportSheet visible deviceId="fixture" deviceName="Fixture" online
    onClose={vi.fn()} onOpenSession={vi.fn()} />);
  await view.findAllByRole('checkbox');
  return view;
}

it.each([1024, 600])('distinguishes identical session titles in a split Android tablet window (%i dp screen)', async width => {
  const view = await show('android', width);
  const checkbox = (name: string) => view.getByRole('checkbox', { name });
  const first = checkbox('Review, Codex, Alpha');
  fireEvent.click(checkbox('Review, Claude Code, Alpha'));
  expect(first.getAttribute('aria-checked')).toBe('false');
  expect(checkbox('Review, Claude Code, Alpha').getAttribute('aria-checked')).toBe('true');
  expect(checkbox('Review, Codex, Alpha, archived').getAttribute('aria-checked')).toBe('false');
  expect(checkbox('Review, Codex, dialogue, unsupported').getAttribute('aria-disabled')).toBe('true');
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'Beta' } });
  expect(view.getAllByRole('checkbox')).toEqual([checkbox('Review, Codex, Beta')]);
  expect(h.action).not.toHaveBeenCalled();
});

it.each([['android', 390], ['ios', 1024]] as const)('keeps title-only labels on %s screen %i', async (os, width) => {
  const view = await show(os, width);
  expect(view.getAllByRole('checkbox', { name: 'Review' })).toHaveLength(5);
  expect(h.action).not.toHaveBeenCalled();
});
