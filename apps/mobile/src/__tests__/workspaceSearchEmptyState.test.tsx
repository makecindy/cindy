// @vitest-environment jsdom
// #14657, unit: render the production empty-state component and observe the three
// states. The catalogs are incomplete until they settle, so "no results" must not be
// claimed while pending (Codex P2).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  ActivityIndicator: () => <span data-testid="workspace-empty-loading" />,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (make: (colors: object) => unknown) => make({}),
}));
vi.mock('@/theme/tokens', () => ({
  lineHeight: {},
  spacing: {},
  typeScale: {},
}));

import { WorkspaceSearchEmptyState } from '@/session/WorkspaceSearchEmptyState';

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

function render(props: { pending: boolean; hasQuery: boolean }) {
  act(() => root.render(<WorkspaceSearchEmptyState {...props} />));
}

it('shows a loading state instead of an empty result while the catalogs are pending', () => {
  render({ pending: true, hasQuery: true });
  expect(container.querySelector('[data-testid="workspace-empty-loading"]')).not.toBeNull();
  expect(container.textContent).not.toContain('devices.presentation.sessionList.context.noResults');
  expect(container.textContent).not.toContain('session.new.noProjects');
});

it('shows the empty result once the catalogs have settled', () => {
  render({ pending: false, hasQuery: true });
  expect(container.textContent).toContain('devices.presentation.sessionList.context.noResults');
  render({ pending: false, hasQuery: false });
  expect(container.textContent).toContain('session.new.noProjects');
});
