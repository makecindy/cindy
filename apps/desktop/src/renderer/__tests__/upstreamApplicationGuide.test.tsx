// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import {
  getGroupedUpstreamAccess,
  UpstreamApplicationGuide,
  useUpstreamApplicationDialog,
  type UpstreamApplication,
} from '@/components/new-chat/UpstreamApplicationGuide';
import en from '@/i18n/locales/en/common.json';

vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values: Record<string, string> = {}) => {
    const copy = en.newChat.modelSelector.upstreamApplication;
    const name = key.split('.').at(-1) as keyof typeof copy;
    return (copy[name] ?? key).replace(/\{\{(\w+)\}\}/g, (_, field: string) => values[field] ?? '');
  },
}) }));

function Fixture({ access }: { access: UpstreamApplication }) {
  const show = useUpstreamApplicationDialog();
  return <>
    <UpstreamApplicationGuide access={access} provider="Example Models" />
    <UpstreamApplicationGuide access={access} />
    <button type="button" onClick={() => show('Example Chat', 'Example Models', access)}>Example Chat</button>
  </>;
}

const applyUrl = 'https://apply.example.test/request';
const hint = 'Complete training';
const description = 'Read <b>the documentation</b>\nVisit https://example.test for details.';
const cases = [
  { upstreamGuide: undefined, hint: undefined, body: undefined },
  { upstreamGuide: { hint }, hint, body: hint },
  { upstreamGuide: { description }, hint: 'Application required before use. Click for details.', body: description },
  { upstreamGuide: { hint, description }, hint, body: description },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each(cases.flatMap(entry => [undefined, applyUrl].map(link => ({ ...entry, link }))))(
  'renders the fallback matrix in the banner, row and dialog ($upstreamGuide / $link)', async test => {
    const copy = en.newChat.modelSelector.upstreamApplication;
    const openExternal = vi.fn();
    vi.stubGlobal('electronAPI', { openExternal });
    const access = { providerId: 'byok-example', applyUrl: test.link, upstreamGuide: test.upstreamGuide };
    const view = render(<ConfirmDialogProvider><Fixture access={access} /></ConfirmDialogProvider>);
    const group = view.container.querySelector('[data-upstream-application-guide="group"]')! as HTMLElement;
    const row = view.container.querySelector('[data-upstream-application-guide="row"]')! as HTMLElement;
    expect(within(group).getByText(test.hint ?? (test.link ? copy.group : copy.groupNoLink).replace('{{provider}}', 'Example Models'))).toBeTruthy();
    expect(within(row).getByText(test.hint ?? (test.link ? copy.row : copy.rowNoLink))).toBeTruthy();
    for (const guide of [group, row]) {
      const action = within(guide).queryByRole('button', { name: copy.action });
      expect(Boolean(action)).toBe(Boolean(test.link));
      expect(action?.getAttribute('title') ?? null).toBe(test.link && test.body ? copy.action + ' (apply.example.test)' : null);
    }
    const trigger = test.upstreamGuide && !test.upstreamGuide.hint
      ? within(group).getByRole('button', { name: copy.customHint })
      : screen.getByRole('button', { name: 'Example Chat' });
    await act(async () => { fireEvent.click(trigger); });
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(test.body ? copy.customTitle : copy.title)).toBeTruthy();
    expect(Boolean(within(dialog).queryByText('Provider: Example Models'))).toBe(Boolean(test.body));
    expect(Boolean(within(dialog).queryByText('Opens apply.example.test'))).toBe(Boolean(test.body && test.link));
    const body = document.getElementById(dialog.getAttribute('aria-describedby')!);
    expect(body?.textContent).toBe(test.body ?? (test.link ? copy.description : copy.descriptionNoLink).replace('{{model}}', 'Example Chat'));
    if (test.body === description) {
      expect(body?.classList.contains('whitespace-pre-line')).toBe(true);
      expect(body?.querySelector('b, a')).toBeNull();
    }
    expect(within(dialog).getAllByRole('button').map(button => button.textContent)).toEqual(test.link
      ? [copy.dismiss, copy.action] : [copy.dismiss]);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: test.link ? copy.action : copy.dismiss })); });
    expect(openExternal.mock.calls).toEqual(test.link ? [[test.link]] : []);
  },
);

it('only groups locked rows that agree on provider, link, hint and description', () => {
  const access = { providerId: 'byok-example', applyUrl, upstreamGuide: { hint, description } };
  const group = (other?: UpstreamApplication) => getGroupedUpstreamAccess([access, other], row => row);
  expect(group({ ...access, upstreamGuide: { ...access.upstreamGuide } })).toEqual(access);
  expect(group({ ...access, providerId: 'byok-other' })).toBeUndefined();
  expect(group({ ...access, applyUrl: undefined })).toBeUndefined();
  expect(group({ ...access, upstreamGuide: { ...access.upstreamGuide, hint: 'Different' } })).toBeUndefined();
  expect(group({ ...access, upstreamGuide: { ...access.upstreamGuide, description: 'Different' } })).toBeUndefined();
  expect(group()).toBeUndefined();
  const pluginOnly = { ...access, pluginPreparation: 'plugin-only' as const };
  expect(getGroupedUpstreamAccess([pluginOnly, pluginOnly], row => row)?.pluginPreparation).toBe('plugin-only');
  expect(getGroupedUpstreamAccess([pluginOnly, access], row => row)?.pluginPreparation).toBe('mixed');
});

it.each(['plugin-only', 'mixed'] as const)('shows the matching plugin expectations and refreshes without opening the application (%s)', async pluginPreparation => {
  const openExternal = vi.fn();
  const retryByok = vi.fn(async () => ({ state: 'ready' }));
  vi.stubGlobal('electronAPI', { openExternal, modelAccess: { retryByok } });
  render(<ConfirmDialogProvider><Fixture access={{ providerId: 'byok-example', applyUrl, pluginPreparation }} /></ConfirmDialogProvider>);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Example Chat' })); });
  const dialog = within(screen.getByRole('alertdialog'));
  const copy = en.newChat.modelSelector.upstreamApplication;
  const mixed = pluginPreparation === 'mixed';
  expect(dialog.getByText(mixed ? copy.pluginPreparationMixed : copy.pluginPreparation)).toBeTruthy();
  expect(dialog.queryByText(mixed ? copy.pluginPreparation : copy.pluginPreparationMixed)).toBeNull();
  await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'settings.providers.byok.refresh' })); });
  expect(retryByok).toHaveBeenCalledExactlyOnceWith();
  expect(openExternal).not.toHaveBeenCalled();
});

it('focuses the dismiss action when the guide offers refresh without an application link', async () => {
  const retryByok = vi.fn(async () => ({ state: 'ready' }));
  vi.stubGlobal('electronAPI', { modelAccess: { retryByok } });
  render(<ConfirmDialogProvider><Fixture access={{ providerId: 'byok-example', pluginPreparation: 'mixed' }} /></ConfirmDialogProvider>);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Example Chat' })); });
  const dialog = within(screen.getByRole('alertdialog'));
  const dismiss = dialog.getByRole('button', { name: en.newChat.modelSelector.upstreamApplication.dismiss });
  const refresh = dialog.getByRole('button', { name: 'settings.providers.byok.refresh' });
  await waitFor(() => expect(document.activeElement).toBe(dismiss));
  await act(async () => { fireEvent.click(refresh); });
  expect(retryByok).toHaveBeenCalledOnce();
});
