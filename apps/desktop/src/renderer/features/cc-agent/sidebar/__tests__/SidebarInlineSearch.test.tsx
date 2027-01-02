// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useConversationSearch } from '../ConversationSearchBox';
import { SidebarInlineSearch } from '../SidebarInlineSearch';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/tooltip', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/ui/tooltip')>(),
  Tip: ({ children }: { children: ReactNode }) => children,
}));

const COLLAPSED = 'ccAgent.search.open';
const EXPANDED = 'ccAgent.search.placeholder';
const projects: [] = [];

function Sidebar() {
  const search = useConversationSearch({ enabled: true, navigate: vi.fn(), allKnownProjects: projects });
  return <>
    <SidebarInlineSearch search={search} allKnownProjects={projects} openSignal={0} />
    <button type="button">Next row</button>
  </>;
}

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { platform: 'win32' } });
});
afterEach(cleanup);

it('collapses when the pointer leaves from the element it first entered', () => {
  render(<Sidebar />);
  const entered = screen.getByLabelText(COLLAPSED);
  const nextRow = screen.getByRole('button', { name: 'Next row' });

  fireEvent.mouseOut(nextRow, { relatedTarget: entered });
  expect(screen.getByLabelText(EXPANDED)).toBeTruthy();
  expect(entered.isConnected).toBe(true);

  fireEvent.mouseOut(entered, { relatedTarget: nextRow });
  expect(screen.queryByLabelText(EXPANDED)).toBeNull();
  expect(screen.getByLabelText(COLLAPSED)).toBe(entered);
});

it.each(['click', 'Tab'])('accepts typing right after %s and collapses on leaving', async (entry) => {
  const user = userEvent.setup();
  render(<Sidebar />);
  if (entry === 'Tab') await user.tab();
  else await user.click(screen.getByLabelText(COLLAPSED));
  await user.keyboard('a');
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: EXPANDED });
  expect(input.value).toBe('a');
  await user.keyboard('{Backspace}');
  await user.click(screen.getByRole('button', { name: 'Next row' }));
  expect(screen.queryByLabelText(EXPANDED)).toBeNull();
});
