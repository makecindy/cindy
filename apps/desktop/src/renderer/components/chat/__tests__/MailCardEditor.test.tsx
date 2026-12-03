// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GhostCardPreview, MailCardEditor } from '../GhostToolCard';
import { ImageGalleryContext } from '../ImageGalleryContext';
import { renderMailCard } from '../../../../main/cindy-brain/mailCards';
import { ingestCardPush } from '@/cindy-brain/ghostCardStore';
import type { MailCardData } from '@cindy/maker-shared/ghost-card-form';
import { pendingGhostCardFormDelivery } from '@cindy/maker-shared/ghost-card-form';
import { enableGhostCardTaskAutoArchive, isGhostCardTaskAutoArchivePending } from '@/cindy-brain/ghostCardTaskArchive';

const labels = vi.hoisted(() => ({ t: (key: string) => key }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: labels.t, i18n: { language: 'zh-CN' } }) }));
vi.mock('@/cindy-brain/useGhostCardThemeVars', () => ({ useGhostCardThemeVars: () => '' }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [{
    instanceKey: 'xd-sites',
    manifest: { id: 'xd-sites', name: 'XD Sites', card: { externalLinks: true } },
    enabled: true,
    iconDataUrl: null,
  }],
}));
vi.mock('@/features/right-sidebar/lib/mailPreview', () => ({ openMailCard: vi.fn() }));
const prStatuses = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/contexts/PrRefsContext', () => ({ useTaskPrArchiveEligibility: () => ({ eligible: true, checkEligibility: () => true }),
  usePrStatuses: () => ({ statuses: prStatuses }) }));
vi.mock('../GhostCardModelSelect', () => ({ GhostCardModelSelect: () => null }));
vi.mock('../GhostCardSessionLink', () => ({ GhostCardSessionLink: () => null }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// User regression (unit): syncing between pointerdown/click lost Send, and
// sending changed the editor key. Existing tests never rerendered these states.
it('keeps the send target and HTML preview alive across sync and send states', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  let finish!: (result: { ok: boolean }) => void;
  const dispatch = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finish = resolve; }));
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch } });
  const mail: MailCardData = {
    accountId: 'account', draftId: 'draft', key: '30000000-0000-0000-0000-000000000000',
    from: 'sender', fields: [
      ...['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
      { name: 'bodyHtml', kind: 'mail-html', label: 'Body', value: '<p>Hello</p>' },
    ],
    attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From',
  };
  const props = { callId: 'stable-editor', sessionId: 'stable-session', height: 80 };
  const view = render(<MailCardEditor {...props} html={renderMailCard(mail)} />);
  const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);
  const srcDoc = frame.srcdoc;
  const body = screen.getByTitle('chat.ghostCall.mailPreview');
  const send = frame.contentDocument!.querySelector<HTMLElement>('[data-ghost-submit]')!;
  fireEvent.pointerDown(send);
  view.rerender(<MailCardEditor {...props} html={renderMailCard({ ...mail, state: 'syncing', status: 'Syncing' })} />);
  expect(frame.contentDocument!.querySelector('[data-ghost-submit]')).toBe(send);
  fireEvent.click(send);
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(1);
  view.rerender(<MailCardEditor {...props} html={renderMailCard(mail)} />);
  // A save echo must retain both visual feedback and the delivery lock.
  expect(send.style.opacity).toBe('0.5');
  expect(send.style.pointerEvents).toBe('none');
  fireEvent.click(send);
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => finish({ ok: true }));
  // Another view can cancel preparation by editing. The acked view must
  // remain editable even if the provider only publishes syncing/draft again.
  const changed = { ...mail, fields: mail.fields.map(f => f.name === 'subject' ? { ...f, value: 'Other view edit' } : f) };
  view.rerender(<MailCardEditor {...props} html={renderMailCard({ ...changed, state: 'syncing' })} />);
  expect((screen.getByLabelText('subject') as HTMLInputElement).disabled).toBe(false);
  expect(send.getAttribute('aria-disabled')).toBeNull();
  fireEvent.click(send);
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(2);
  await act(async () => finish({ ok: false }));
  view.rerender(<MailCardEditor {...props} html={renderMailCard({ ...mail, state: 'error', status: 'Save failed' })} />);
  fireEvent.click(send);
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(3);
  await act(async () => finish({ ok: true }));
  const countdown: MailCardData = { ...mail, state: 'sending', status: 'sending', pendingSend: {
    deadline: Date.now() + 10000, label: 'sending in {seconds}', cancelLabel: 'Cancel', sendNowLabel: 'Now',
  } };
  for (const next of [countdown, { ...mail, state: 'sending' as const, status: 'sending' }, { ...mail, state: 'sent' as const, status: 'sent' }]) {
    view.rerender(<MailCardEditor {...props} html={renderMailCard(next)} />);
    expect(screen.getByTitle('chat.ghostCall.mailPreview')).toBe(body);
    expect(frame.srcdoc).toBe(srcDoc);
    expect(frame.contentDocument!.body.textContent).toContain(next.state);
    expect(frame.contentDocument!.querySelector('[data-ghost-submit]')).toBeNull();
  }
});

// Regression: an old useId must not block chat after the failed editor is gone.
it('releases a failed view on unmount and allows the remounted editor to sync', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const dispatch = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch } });
  const mail: MailCardData = { accountId: 'account', draftId: 'draft', key: '20000000-0000-0000-0000-000000000000',
    from: 'sender', fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '', multiline: name === 'body' })),
    attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From' };
  const props = { callId: 'failed-view', sessionId: 'reopened-session', height: 80, html: renderMailCard(mail) };
  const first = render(<MailCardEditor {...props} />);
  fireEvent.change(screen.getByLabelText('body'), { target: { value: 'First edit' } });
  await act(async () => {});
  expect(await pendingGhostCardFormDelivery(props.sessionId)).toBe(false);
  first.unmount();
  await act(async () => {});
  expect(pendingGhostCardFormDelivery(props.sessionId)).toBeUndefined();
  render(<MailCardEditor {...props} />);
  fireEvent.change(screen.getByLabelText('body'), { target: { value: 'New edit' } });
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(pendingGhostCardFormDelivery(props.sessionId)).toBeUndefined();
});

// User regression (unit): a transient failed mail:change previously left Send
// silently dead in the same editor view even though Send carries the full form.
it('still delivers Send with full form values after a transient edit sync failure in the same view', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const dispatch = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch } });
  const mail: MailCardData = { accountId: 'account', draftId: 'draft', key: '40000000-0000-0000-0000-000000000000',
    from: 'sender', fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '', multiline: name === 'body' })),
    attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From' };
  render(<MailCardEditor callId="retry-send" sessionId="retry-send-session" height={80} html={renderMailCard(mail)} />);
  const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);
  fireEvent.change(screen.getByLabelText('body'), { target: { value: 'Unsynced edit' } });
  await act(async () => {});
  expect(await pendingGhostCardFormDelivery('retry-send-session')).toBe(false);
  fireEvent.click(frame.contentDocument!.querySelector('[data-ghost-submit]')!);
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[1][1]).toBe(`mail:send:${mail.key}`);
  expect(dispatch.mock.calls[1][3].body).toBe('Unsynced edit');
  expect(pendingGhostCardFormDelivery('retry-send-session')).toBeUndefined();
});

// Regression boundary (unit): two views of one draft. Form-only tests do not
// cover the send bridge: sending from the stale view must use the delivered edit.
it('sends the latest delivered text when the other view has not repainted yet', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const mail: MailCardData = { accountId: 'account', draftId: 'draft', key: '10000000-0000-0000-0000-000000000000',
    from: 'sender', fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name === 'body' ? 'Original' : '', multiline: name === 'body' })),
    attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From' };
  const callId = 'shared-editor-test';
  let complete!: () => void;
  const dispatch = vi.fn((_id: string, action: string, _prompt: unknown, values: Record<string, string>) => {
    if (action.startsWith('mail:change:')) return new Promise<{ ok: boolean }>(resolve => {
      complete = () => {
        ingestCardPush({ callId, sessionId: 'editor-session', ghostId: 'provider', toolUseId: null, height: 80,
          html: renderMailCard({ ...mail, fields: mail.fields.map(f => ({ ...f, value: values[f.name] })) }) });
        resolve({ ok: true });
      };
    });
    return Promise.resolve({ ok: true });
  });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch } });
  const props = { callId, sessionId: 'editor-session', height: 80, html: renderMailCard(mail) };
  render(<><MailCardEditor {...props} /><MailCardEditor {...props} /></>);
  fireEvent.change(screen.getAllByLabelText('body')[0], { target: { value: 'Edited in sidebar' } });
  await act(async () => {});
  const frame = screen.getAllByTitle('mailReader.title')[1] as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);
  fireEvent.click(frame.contentDocument!.querySelector('[data-ghost-submit]')!);
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => complete());
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[1][1]).toBe(`mail:send:${mail.key}`);
  expect(dispatch.mock.calls[1][3].body).toBe('Edited in sidebar');
});

// #9118 (unit): exercise the shared production GhostCardCanvas through its
// existing editor entry. Prior tests only loaded complete iframe documents.
// A Document with no root during srcdoc replacement must not crash the task;
// the subsequent load must still bind actions exactly once.
it('waits for the iframe root and body and binds actions after each document loads', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const dispatch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch } });
  let current = document.implementation.createHTMLDocument('');
  current.removeChild(current.documentElement);
  const content = vi.spyOn(HTMLIFrameElement.prototype, 'contentDocument', 'get')
    .mockImplementation(() => current);
  try {
    const props = { callId: 'loading-card', sessionId: 'loading-session', height: 80 };
    const html = '<button data-ghost-action="retry">Retry</button>';
    const view = render(<MailCardEditor {...props} html={html} />);
    const frame = screen.getByTitle('mailReader.title');
    for (const action of ['retry', 'next']) {
      current = document.implementation.createHTMLDocument('');
      current.body.remove();
      view.rerender(<MailCardEditor {...props} html={`${html}<!--${action}-->`} />);
      const body = current.createElement('body');
      body.innerHTML = `<button data-ghost-action="${action}">Continue</button>`;
      current.documentElement.append(body);
      fireEvent.load(frame);
      fireEvent.load(frame);
      body.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await act(async () => {});
      expect(dispatch).toHaveBeenLastCalledWith(props.callId, action);
    }
    expect(dispatch).toHaveBeenCalledTimes(2);
  } finally {
    content.mockRestore();
  }
});

// Review of PR 9147: a card replaced in place by content without any PR marker must withdraw its own
// auto-archive eligibility, or the task-level "pending" and "seen" state outlives the card's declaration.
// Production entry: the card canvas, rerendered with the new card HTML (card-update).
it('withdraws auto-archive when the card is replaced by content without PR markers', () => {
  prStatuses.set('octo/repo#9', { ok: true, owner: 'octo', repo: 'repo', prNumber: 9, status: 'merged', title: 'T', htmlUrl: '', branch: 'b', unresolvedCount: 0, checks: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 } });
  const disable = enableGhostCardTaskAutoArchive('review-session');
  const props = { callId: 'pr-card', sessionId: 'review-session', height: 80 };
  const merged = '<div><button data-ghost-task-archive="octo/repo#9" data-ghost-task-archive-auto aria-label="Archive" style="display:none"></button></div>';
  const view = render(<MailCardEditor {...props} html={merged} />);
  const load = () => {
    const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
    frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
    fireEvent.load(frame);
  };
  load();
  expect(isGhostCardTaskAutoArchivePending('review-session')).toBe(true);
  view.rerender(<MailCardEditor {...props} html="<div>No PR here</div>" />);
  load();
  expect(isGhostCardTaskAutoArchivePending('review-session')).toBe(false);
  disable();
  prStatuses.clear();
});

// Rule (2026-11-14): the PR card's copy button matches the title-bar PR popover. The plugin hides it, the host
// reveals it, and a click copies the declared link on the host side without dispatching to the plugin.
// Production entry: the card canvas with sanitizer-shaped HTML.
it('reveals the copy-link button and copies its link without dispatching a card action', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  const dispatch = vi.fn();
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch } });
  render(<MailCardEditor callId="copy-card" sessionId="copy-session" height={80}
    html={'<div><button data-ghost-copy-link="https://github.com/octo/repo/pull/9" type="button" style="display:none"></button></div>'} />);
  const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);
  const button = frame.contentDocument!.querySelector<HTMLElement>('button[data-ghost-copy-link]')!;
  expect(button.style.display).toBe('inline-flex');
  expect(button.getAttribute('aria-label')).toBe('sharing.copyLink');
  fireEvent.click(button);
  await act(async () => {});
  expect(writeText).toHaveBeenCalledExactlyOnceWith('https://github.com/octo/repo/pull/9');
  expect(dispatch).not.toHaveBeenCalled();
});

// PR #10521 regression (unit): existing copy coverage never combined open-only with copy-link
// or changed the language on a live iframe. The real editor must preserve visibility across
// merged/closed → open → merged and update accessible labels without duplicating copy events.
it.each(['merged', 'closed'])('keeps copy visibility under PR status control (%s) and refreshes labels', async (ended) => {
  const props = { callId: 'copy-status', sessionId: 'copy-status-session', height: 80,
    html: '<button data-ghost-pr-open-only="octo/repo#9" data-ghost-copy-link="https://github.com/octo/repo/pull/9" style="display:none"></button>' };
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  const originalT = labels.t;
  prStatuses.set('octo/repo#9', { ok: true, status: ended });
  const view = render(<MailCardEditor {...props} />);
  try {
    const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
    frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
    fireEvent.load(frame);
    const button = frame.contentDocument!.querySelector('button')!;
    expect(button.style.display).toBe('none');
    prStatuses.set('octo/repo#9', { ok: true, status: 'open' });
    labels.t = (key: string) => key === 'sharing.copyLink' ? '复制链接' : key;
    view.rerender(<MailCardEditor {...props} />);
    expect(button.style.display).toBe('inline-flex');
    expect(button.getAttribute('aria-label')).toBe('复制链接');
    expect(button.title).toBe('复制链接');
    fireEvent.click(button);
    await act(async () => {});
    expect(writeText).toHaveBeenCalledExactlyOnceWith('https://github.com/octo/repo/pull/9');
    prStatuses.set('octo/repo#9', { ok: true, status: ended });
    labels.t = originalT;
    view.rerender(<MailCardEditor {...props} />);
    expect(button.style.display).toBe('none');
  } finally {
    labels.t = originalT;
    prStatuses.clear();
  }
});

// Performance optimization (unit): non-mail cards (e.g. PR settings toggle) must update the loaded
// iframe DOM in place without changing srcdoc, clear the click lock immediately on card-update, and
// preserve filled Lucide icons on untouched header buttons.
it('reconciles non-mail card updates in place without reloading srcdoc and clears click locks', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const dispatch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch } });
  const closed = '<div><button data-ghost-action="prui:settings" aria-label="PR 设置"><span data-ghost-icon="settings">g</span></button></div>';
  const opened = '<div><button data-ghost-action="prui:settings" aria-label="收起 PR 设置"><span data-ghost-icon="settings">g</span></button><div data-ghost-pr-settings="PR 设置"><button data-ghost-action="prset:scope:repo">本仓库</button></div></div>';
  const props = { callId: 'pr-fast-card', sessionId: 'pr-fast-session', height: 120 };
  const view = render(<MailCardEditor {...props} html={closed} />);
  const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);
  const initialSrcDoc = frame.srcdoc;
  const gear = frame.contentDocument!.querySelector<HTMLButtonElement>('button[data-ghost-action="prui:settings"]')!;
  const iconSlot = gear.querySelector('[data-ghost-icon="settings"]')!;
  fireEvent.click(gear);
  expect(gear.getAttribute('aria-disabled')).toBe('true');
  expect(gear.style.opacity).toBe('0.5');

  view.rerender(<MailCardEditor {...props} html={opened} />);
  expect(frame.srcdoc).toBe(initialSrcDoc);
  expect(frame.contentDocument!.querySelector('button[data-ghost-action="prui:settings"]')).toBe(gear);
  expect(gear.querySelector('[data-ghost-icon="settings"]')).toBe(iconSlot);
  expect(gear.getAttribute('aria-disabled')).toBeNull();
  expect(gear.style.opacity).toBe('');
  expect(gear.getAttribute('aria-label')).toBe('收起 PR 设置');
  const repoTab = frame.contentDocument!.querySelector<HTMLButtonElement>('button[data-ghost-action="prset:scope:repo"]')!;
  expect(repoTab).not.toBeNull();
  fireEvent.click(repoTab);
  await act(async () => {});
  expect(dispatch).toHaveBeenLastCalledWith('pr-fast-card', 'prset:scope:repo');
});

// Unit regression (#14199): reusing a card image node must keep the click aligned with the
// task gallery. A second image appended to a live iframe used to reopen the first one.
it('opens the appended card image at its current position in the task gallery', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const callId = 'photo-card';
  const images = ['a', 'b'].map((char, index) => ({
    src: `cindy-media://blobs/${char.repeat(64)}.png`,
    galleryId: `ghost-card:${callId}:${index}`,
  }));
  const card = (count: number) => (
    <ImageGalleryContext.Provider value={images.slice(0, count)}>
      <MailCardEditor callId={callId} sessionId="photo-session" height={120} html={images.slice(0, count).map(({ src }) => `<img src="${src}">`).join('')} />
    </ImageGalleryContext.Provider>
  );
  const view = render(card(1));
  const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
  const doc = frame.contentDocument!;
  doc.open(); doc.write(frame.srcdoc); doc.close();
  const complete = vi.spyOn(Object.getPrototypeOf(doc.createElement('img')), 'complete', 'get').mockReturnValue(true);
  try {
    fireEvent.load(frame);
    const first = doc.querySelector('img');
    view.rerender(card(2));
    const [retained, appended] = doc.querySelectorAll('img');
    expect(retained).toBe(first);
    fireEvent.click(appended);
    expect(screen.getByText('2 / 2')).toBeTruthy();
  } finally {
    complete.mockRestore();
  }
});

// Regression: clicking an external web link in a plugin card must open directly in the system
// browser without showing a confirmation modal. Gap: previous desktop card tests only tested the
// deleted confirmation component in isolation. Minimal failing input: clicking a non-GitHub
// data-ghost-link opened an alertdialog instead of calling electronAPI.openExternal. Tier: unit.
it('opens plugin card external web links directly without confirmation dialog', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const openExternal = vi.fn().mockResolvedValue({ success: true });
  vi.stubGlobal('electronAPI', { openExternal });
  const url = 'https://powder-holiday.workers.xd-sites.com';
  render(
    <GhostCardPreview
      callId="site-link-card"
      ghostId="xd-sites"
      sessionId="site-session"
      html={`<button data-ghost-link="${url}">打开</button>`}
    />,
  );
  const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);
  const button = frame.contentDocument!.querySelector<HTMLElement>('[data-ghost-link]')!;
  fireEvent.click(button);
  await act(async () => {});
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
  expect(screen.queryByRole('alertdialog')).toBeNull();
});
