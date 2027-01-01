// @vitest-environment jsdom
import { Activity, useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { GhostCardPreview, GhostToolCard, MailCardEditor } from '../GhostToolCard';
import { ImageGalleryContext } from '../ImageGalleryContext';
import { renderMailCard } from '../../../../main/cindy-brain/mailCards';
import { __resetGhostCardStoreForTest, ensureRemoteCard, getGhostCardEntry, getGhostCardSnapshot, ingestCardPending, ingestCardPush, subscribeGhostCards } from '@/cindy-brain/ghostCardStore';
import { GHOST_CARD_SPAWN_SEP } from '../../../../shared/ghost';
import type { MailCardData } from '@cindy/maker-shared/ghost-card-form';
import { pendingGhostCardFormDelivery, trackGhostCardFormDelivery } from '@cindy/maker-shared/ghost-card-form';
import { __resetGhostCardActionsForTest } from '@/cindy-brain/ghostCardActions';
import { enableGhostCardTaskAutoArchive, isGhostCardTaskAutoArchivePending } from '@/cindy-brain/ghostCardTaskArchive';
import { installHiddenAnimationGate } from '@/lib/hiddenAnimationGate';
import { toast } from '@/lib/toast';
import { GhostCardActionDispatcher } from '../../../../main/cindy-brain/cardActionDispatch';
import { CardActionPendingTracker } from '../../../../main/cindy-brain/cardActionPending';
import { localCardActionReply } from '../../../../main/cindy-brain/pluginInteractionCommandsCore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { InstalledGhost } from '../../../../shared/ghost';
import { buildRemoteMediaUrl, parseRemoteMediaUrl, toRequestedRemoteMediaUrl } from '../../../../shared/remoteMediaUrl';

const labels = vi.hoisted(() => ({ t: (key: string) => key }));
const themeVarsState = vi.hoisted(() => ({ value: '' }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: labels.t, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/cindy-brain/useGhostCardThemeVars', () => ({ useGhostCardThemeVars: () => themeVarsState.value }));
vi.mock('@/lib/mediaPlaybackBus', () => ({ registerMedia: () => () => undefined }));
vi.mock('@/components/ui/media-scrubber', () => ({ MediaScrubber: () => null }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [{
    instanceKey: 'xd-sites',
    manifest: { id: 'xd-sites', name: 'XD Sites', card: { externalLinks: true } },
    enabled: true,
    iconDataUrl: null,
  }],
}));
vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return { ...actual, toast: { ...actual.toast, error: () => '', success: () => '' } };
});
vi.mock('@/features/right-sidebar/lib/mailPreview', () => ({ openMailCard: vi.fn() }));
const prStatuses = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/contexts/PrRefsContext', () => ({ useTaskPrArchiveEligibility: () => ({ eligible: true, checkEligibility: () => true }),
  usePrStatuses: () => ({ statuses: prStatuses }) }));
vi.mock('../GhostCardModelSelect', () => ({ GhostCardModelSelect: () => null }));
const sessionLinkCalls = vi.hoisted(() => [] as Array<{ element: HTMLElement; href?: string; defaultDeviceId?: string }>);
vi.mock('../GhostCardSessionLink', () => ({
  GhostCardSessionLink: (props: { element: HTMLElement; href?: string; defaultDeviceId?: string }) => {
    sessionLinkCalls.push(props);
    return null;
  },
}));
afterEach(() => { cleanup(); themeVarsState.value = ''; vi.unstubAllGlobals(); sessionLinkCalls.length = 0; __resetGhostCardStoreForTest(); });
const hostReports = { onCardPending: () => () => {}, getCardPendingSnapshot: async () => ({}) };

const heightCard = { callId: 'height-card', ghostId: 'xd-sites', toolUseId: null, html: '<div>Card</div>', height: 80 };

function StoredToolCard() {
  const entry = useSyncExternalStore(subscribeGhostCards, getGhostCardSnapshot).byCallId.get(heightCard.callId);
  if (entry?.status !== 'ready') throw new Error('Expected a loaded card');
  return <GhostToolCard callId={heightCard.callId} ghostId={entry.ghostId} html={entry.html}
    height={entry.height} running={false} toolName="demo" toolInput={null} />;
}

async function measureCard(frame: HTMLIFrameElement, height: () => number) {
  const doc = frame.contentDocument!;
  await act(async () => {
    doc.open();
    doc.write(frame.srcdoc);
    doc.close();
  });
  return vi.spyOn(doc.body, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 300, height()));
}

it('preserves the cached height while the empty initial iframe still reports a scroll height', async () => {
  const reportCardHeight = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { ...hostReports, reportCardHeight } });
  ingestCardPush(heightCard);
  const { container } = render(<StoredToolCard />);
  const frame = container.querySelector('iframe')!;
  const blank = frame.contentDocument!;
  expect(blank.URL).toBe('about:blank');
  Object.defineProperty(blank.body, 'scrollHeight', { value: 48 });
  await act(async () => { fireEvent.load(frame); });
  expect(frame.style.height).toBe('80px');
  expect(getGhostCardEntry(heightCard.callId)).toMatchObject({ height: 80 });
  expect(reportCardHeight).not.toHaveBeenCalled();
});

it('settles a viewport-dependent card without measuring again on height feedback', async () => {
  const reportCardHeight = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { ...hostReports, reportCardHeight } });
  ingestCardPush(heightCard);
  const { container } = render(<StoredToolCard />);
  const frame = container.querySelector('iframe')!;
  const read = await measureCard(frame, () => parseFloat(frame.style.height) + 4);
  fireEvent.load(frame);
  expect(frame.style.height).toBe('84px');
  expect(reportCardHeight).not.toHaveBeenCalled();
  await act(async () => {});
  expect(read).toHaveBeenCalledTimes(1);
  expect(getGhostCardEntry(heightCard.callId)).toMatchObject({ height: 84 });
  expect(reportCardHeight).toHaveBeenCalledExactlyOnceWith(heightCard.callId, 84);
});

it('keeps different widths of the same spawned card from feeding heights back into each other', async () => {
  const reportCardHeight = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { ...hostReports, reportCardHeight } });
  const callId = heightCard.callId + GHOST_CARD_SPAWN_SEP + '1';
  ingestCardPush(heightCard);
  ingestCardPush({ ...heightCard, callId });
  const { container } = render(<>
    <div style={{ width: 240 }}><StoredToolCard /></div>
    <div style={{ width: 400 }}><StoredToolCard /></div>
  </>);
  const [, narrow, , wide] = container.querySelectorAll('iframe');
  const narrowRead = await measureCard(narrow, () => 180);
  const wideRead = await measureCard(wide, () => 120);
  act(() => { fireEvent.load(narrow); fireEvent.load(wide); });
  await act(async () => {});
  expect([narrow.style.height, wide.style.height]).toEqual(['180px', '120px']);
  expect(narrowRead).toHaveBeenCalledTimes(1);
  expect(wideRead).toHaveBeenCalledTimes(1);
  expect(reportCardHeight).toHaveBeenCalledTimes(1);
  const persisted = reportCardHeight.mock.calls[0][1];
  expect([180, 120]).toContain(persisted);
  expect(getGhostCardEntry(callId)).toMatchObject({ height: persisted });
});

it('coalesces busy updates and drops pending writes when a card is replaced or unmounted', async () => {
  const reportCardHeight = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { ...hostReports, reportCardHeight } });
  ingestCardPush(heightCard);
  const { container, unmount } = render(<StoredToolCard />);
  const frame = container.querySelector('iframe')!;
  let height = 110;
  await measureCard(frame, () => height);
  fireEvent.load(frame);
  height = 140;
  act(() => ingestCardPending(heightCard.callId, { clickId: 'busy', actionId: 'demo', phase: 'pending' }));
  expect(frame.style.height).toBe('140px');
  expect(reportCardHeight).not.toHaveBeenCalled();
  await act(async () => {});
  expect(reportCardHeight).toHaveBeenCalledExactlyOnceWith(heightCard.callId, 140);
  height = 180;
  fireEvent.load(frame);
  height = 100;
  act(() => ingestCardPush({ ...heightCard, html: '<div>Updated</div>', height }));
  await act(async () => {});
  expect(getGhostCardEntry(heightCard.callId)).toMatchObject({ height: 100 });
  height = 150;
  fireEvent.load(frame);
  unmount();
  await act(async () => {});
  expect(reportCardHeight).toHaveBeenCalledTimes(1);
  expect(getGhostCardEntry(heightCard.callId)).toMatchObject({ height: 100 });
});

it('keeps the send target and HTML preview alive across sync and send states', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  let finish!: (result: { ok: boolean }) => void;
  const dispatch = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finish = resolve; }));
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch, ...hostReports } });
  const mail: MailCardData = {
    accountId: 'account', draftId: 'draft', key: '30000000-0000-0000-0000-000000000000',
    from: 'sender', fields: [
      ...['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
      { name: 'bodyHtml', kind: 'mail-html', label: 'Body', value: '<p>Hello</p>' },
    ],
    attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', sendingLabel: 'Sending…', fromLabel: 'From',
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
  expect(send.getAttribute('aria-busy')).toBe('true');
  expect(send.textContent).toBe('Sending…');
  expect(send.style.pointerEvents).toBe('none');
  fireEvent.click(send);
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => finish({ ok: true }));
  expect(send.getAttribute('aria-busy')).toBe('true');
  const sendAction = `mail:send:${mail.key}`;
  act(() => ingestCardPending(props.callId, { clickId: 'stableclick1', actionId: sendAction, label: 'Sending…', phase: 'pending' }));
  act(() => ingestCardPending(props.callId, null));
  const changed = { ...mail, fields: mail.fields.map(f => f.name === 'subject' ? { ...f, value: 'Other view edit' } : f) };
  view.rerender(<MailCardEditor {...props} html={renderMailCard({ ...changed, state: 'syncing' })} />);
  expect((screen.getByLabelText('subject') as HTMLInputElement).disabled).toBe(false);
  expect(send.getAttribute('aria-disabled')).toBeNull();
  expect(send.textContent).toBe('Send');
  fireEvent.click(send);
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(2);
  await act(async () => finish({ ok: false }));
  expect(send.getAttribute('aria-busy')).toBeNull();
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
  expect(gear.getAttribute('aria-busy')).toBe('true');

  view.rerender(<MailCardEditor {...props} html={opened} />);
  expect(frame.srcdoc).toBe(initialSrcDoc);
  expect(frame.contentDocument!.querySelector('button[data-ghost-action="prui:settings"]')).toBe(gear);
  expect(gear.querySelector('[data-ghost-icon="settings"]')).toBe(iconSlot);
  expect(gear.getAttribute('aria-disabled')).toBeNull();
  expect(gear.getAttribute('aria-busy')).toBeNull();
  expect(gear.style.opacity).toBe('');
  expect(gear.getAttribute('aria-label')).toBe('收起 PR 设置');
  const repoTab = frame.contentDocument!.querySelector<HTMLButtonElement>('button[data-ghost-action="prset:scope:repo"]')!;
  expect(repoTab).not.toBeNull();
  fireEvent.click(repoTab);
  await act(async () => {});
  expect(dispatch).toHaveBeenLastCalledWith('pr-fast-card', 'prset:scope:repo');
});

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

it.each(['new error', 'same error after syncing'])('locks an error-card retry until the host reports %s', async (outcome) => {
  const dispatch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch, ...hostReports } });
  const mail: MailCardData = {
    accountId: 'account', draftId: 'draft', key: '60000000-0000-0000-0000-000000000000',
    from: 'sender@example.test',
    fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
    attachments: [], state: 'error', status: 'Send failed', sendLabel: 'Send', sendingLabel: 'Sending…', fromLabel: 'From',
  };
  const props = { callId: `retry-send-${outcome.length}`, sessionId: 'retry-session', height: 96 };
  const html = renderMailCard(mail);
  const view = render(<MailCardEditor {...props} html={html} />);
  const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);

  const status = () => frame.contentDocument!.querySelector('body > div:last-child > div:last-child > span')!.textContent;
  const send = () => frame.contentDocument!.querySelector<HTMLElement>(`[data-ghost-action="mail:send:${mail.key}"]`)!;
  const body = () => screen.getByLabelText('body') as HTMLInputElement;
  const sendContent = send().innerHTML;

  fireEvent.click(send());
  expect(send().getAttribute('aria-busy')).toBe('true');
  expect(send().textContent).toBe('Sending…');
  expect(body().disabled).toBe(true);
  fireEvent.click(send());
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledTimes(1);
  act(() => ingestCardPending(props.callId, { clickId: `retryclick${outcome.length}`, actionId: `mail:send:${mail.key}`, label: 'Sending…', phase: 'pending' }));

  view.rerender(<MailCardEditor {...props} html={html} />);
  expect(send().getAttribute('aria-busy')).toBe('true');
  expect(send().getAttribute('aria-disabled')).toBe('true');

  const resultStatus = outcome === 'new error' ? 'Retry failed' : mail.status;
  if (outcome === 'same error after syncing') {
    view.rerender(<MailCardEditor {...props} html={renderMailCard({ ...mail, state: 'syncing', status: 'Syncing…' })} />);
    expect(send().getAttribute('aria-busy')).toBe('true');
    expect(body().disabled).toBe(true);
  }
  view.rerender(<MailCardEditor {...props} html={renderMailCard({ ...mail, status: resultStatus })} />);
  act(() => ingestCardPending(props.callId, null));
  expect(status()).toBe(resultStatus);
  expect(send().getAttribute('aria-busy')).toBeNull();
  expect(send().getAttribute('aria-disabled')).toBeNull();
  expect(send().textContent).toBe('Send');
  expect(send().innerHTML).toBe(sendContent);
  expect(body().disabled).toBe(false);
});

it('keeps Send and Send now processing past the short lock until the host reports, and says when it is slow', async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch, ...hostReports } });
    const mail: MailCardData = {
      accountId: 'account', draftId: 'draft', key: '50000000-0000-0000-0000-000000000000',
      from: 'sender@example.test',
      fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name === 'body' ? 'Hello' : '' })),
      attachments: [], state: 'draft', status: 'Synced to Gmail', sendLabel: 'Send', sendingLabel: 'Sending…', deleteLabel: 'Delete draft', fromLabel: 'From',
    };
    const props = { callId: 'smooth-send', ghostId: 'xd-sites', toolName: 'gmail', toolInput: {}, height: 96, running: false, sessionId: 'smooth-session' };
    const view = render(<GhostToolCard {...props} html={renderMailCard(mail)} />);
    const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
    frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
    fireEvent.load(frame);

    const sendBtn = () => frame.contentDocument!.querySelector<HTMLElement>(`[data-ghost-action="mail:send:${mail.key}"]`)!;
    const deleteBtn = () => frame.contentDocument!.querySelector<HTMLElement>(`[data-ghost-action="mail:delete:${mail.key}"]`)!;
    const notice = () => screen.queryByRole('status')?.textContent ?? null;

    fireEvent.change(screen.getByLabelText('body'), { target: { value: 'Hello updated' } });
    fireEvent.click(sendBtn());
    expect(sendBtn().getAttribute('aria-busy')).toBe('true');
    expect(sendBtn().textContent).toBe('Sending…');
    expect(deleteBtn().getAttribute('aria-disabled')).toBe('true');
    expect(deleteBtn().style.opacity).toBe('0.5');
    expect((screen.getByLabelText('body') as HTMLInputElement).disabled).toBe(true);

    await act(async () => {});
    expect(dispatch).toHaveBeenCalledTimes(2);
    const sendAction = `mail:send:${mail.key}`;
    act(() => ingestCardPending(props.callId, { clickId: 'smoothsend1', actionId: sendAction, label: 'Sending…', phase: 'pending' }));
    view.rerender(<GhostToolCard {...props} html={renderMailCard({ ...mail, state: 'syncing', status: 'Syncing…' })} />);
    expect(sendBtn().getAttribute('aria-busy')).toBe('true');
    expect(sendBtn().textContent).toBe('Sending…');
    const ownEditEcho: MailCardData = {
      ...mail, state: 'draft', status: 'Waiting to sync',
      fields: mail.fields.map(f => f.name === 'body' ? { ...f, value: 'Hello updated' } : f),
    };
    view.rerender(<GhostToolCard {...props} html={renderMailCard(ownEditEcho)} />);
    expect(sendBtn().getAttribute('aria-busy')).toBe('true');
    await act(async () => { vi.advanceTimersByTime(9000); });
    expect(sendBtn().getAttribute('aria-busy')).toBe('true');
    expect(notice()).toBeNull();
    act(() => ingestCardPending(props.callId, { clickId: 'smoothsend1', actionId: sendAction, label: 'Sending…', phase: 'slow' }));
    expect(notice()).toBe('chat.ghostCall.actionSlow');
    expect(sendBtn().getAttribute('aria-busy')).toBe('true');

    const countdown: MailCardData = {
      ...mail,
      state: 'sending',
      status: '10 秒后发送',
      pendingSend: { deadline: Date.now() + 10000, label: '{seconds} 秒后发送', cancelLabel: '撤销', sendNowLabel: '立即发送' },
    };
    view.rerender(<GhostToolCard {...props} html={renderMailCard(countdown)} />);
    act(() => ingestCardPending(props.callId, null));
    const nowBtn = () => frame.contentDocument!.querySelector<HTMLElement>(`[data-ghost-action="mail:now:${mail.key}"]`)!;
    const cancelBtn = () => frame.contentDocument!.querySelector<HTMLElement>(`[data-ghost-action="mail:cancel:${mail.key}"]`)!;
    expect(notice()).toBeNull();
    expect(nowBtn().getAttribute('aria-disabled')).toBeNull();
    expect(cancelBtn().getAttribute('aria-disabled')).toBeNull();

    fireEvent.click(nowBtn());
    expect(nowBtn().getAttribute('aria-busy')).toBe('true');
    expect(nowBtn().textContent).toBe('Sending…');
    expect(cancelBtn().getAttribute('aria-disabled')).toBe('true');
    await act(async () => {});
    const nowAction = `mail:now:${mail.key}`;
    act(() => ingestCardPending(props.callId, { clickId: 'smoothnow1', actionId: nowAction, label: 'Sending…', phase: 'pending' }));
    await act(async () => { vi.advanceTimersByTime(9000); });
    expect(nowBtn().getAttribute('aria-busy')).toBe('true');

    act(() => ingestCardPending(props.callId, { clickId: 'smoothnow1', actionId: nowAction, label: 'Sending…', phase: 'unconfirmed' }));
    expect(nowBtn().getAttribute('aria-busy')).toBeNull();
    expect(nowBtn().textContent).toBe(countdown.pendingSend?.sendNowLabel);
    const progress = nowBtn().querySelector<HTMLElement>('[data-mail-progress] > span');
    expect(progress?.style.transform).toBe('scaleX(0.9)');
    expect(nowBtn().querySelector('[data-xdt-busy-spinner]')).toBeNull();
    expect(cancelBtn().getAttribute('aria-disabled')).toBeNull();
    expect(notice()).toBe('chat.ghostCall.actionUnconfirmed');
  } finally {
    vi.useRealTimers();
  }
});

it.each(['done', 'rejected', 'unconfirmed'] as const)(
  'restores a nested plugin button label in place after %s',
  async outcome => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch, ...hostReports } });
    const callId = `nested-card-${outcome}`;
    const actionId = 'demo:run';
    const label = 'Processing…';
    const contents = '<span><strong>Run demo</strong></span>';
    render(<GhostToolCard callId={callId} ghostId="xd-sites" toolName="demo" toolInput={{}}
      height={80} running={false} sessionId={callId}
      html={`<button data-ghost-action="${actionId}" data-ghost-pending-label="${label}">${contents}</button>` +
        '<button data-ghost-action="demo:other">Other action</button>'} />);
    const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
    const card = frame.contentDocument!;
    card.open();
    card.write(frame.srcdoc);
    card.close();
    fireEvent.load(frame);
    const button = () => card.querySelector<HTMLButtonElement>('[data-ghost-action="demo:run"]')!;
    const otherButton = card.querySelector<HTMLButtonElement>('[data-ghost-action="demo:other"]')!;
    const originalButton = button();

    await act(async () => { fireEvent.click(originalButton); });
    const pending = { clickId: 'nestedclick1', actionId, label };
    act(() => ingestCardPending(callId, { ...pending, phase: 'pending' }));
    expect(originalButton.textContent).toBe(label);
    expect(originalButton.querySelector('[data-xdt-busy-spinner]')).not.toBeNull();
    expect(otherButton.getAttribute('aria-disabled')).toBe('true');

    const note = 'Action declined';
    act(() => ingestCardPending(callId, outcome === 'done' ? null : { ...pending, phase: outcome, note }));
    expect(button()).toBe(originalButton);
    expect(originalButton.innerHTML).toBe(contents);
    expect(originalButton.hasAttribute('aria-busy')).toBe(false);
    expect(originalButton.hasAttribute('aria-disabled')).toBe(false);
    expect(otherButton.hasAttribute('aria-disabled')).toBe(false);
    const expectedNotice = { done: null, rejected: note, unconfirmed: 'chat.ghostCall.actionUnconfirmed' }[outcome];
    expect(screen.queryByRole('status')?.textContent ?? null).toBe(expectedNotice);

    await act(async () => { fireEvent.click(originalButton); });
    expect(dispatch).toHaveBeenCalledTimes(2);
  },
);

function renderSharedCard(form: boolean, prompt: boolean) {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const error = vi.spyOn(toast, 'error').mockReturnValue('');
  const callId = 'shared-card';
  const info = { ghostId: 'xd-sites', sessionId: 'shared-task' };
  const html = (form ? '<div data-ghost-form="[{&quot;name&quot;:&quot;value&quot;,&quot;label&quot;:&quot;Value&quot;,&quot;value&quot;:&quot;A&quot;}]"></div>' : '') +
    `<button data-ghost-action="save" data-ghost-pending-label="Saving…"${form ? ' data-ghost-submit="true"' : ''}>Save</button>` +
    `<button data-ghost-action="other" data-ghost-pending-label="Starting…"${prompt ? ' data-ghost-prompt="Details"' : ''}>Start</button>`;
  const sendToGhost = vi.fn();
  const host = { enabled: true, publish: false };
  let sequence = 0;
  const pending = new CardActionPendingTracker({
    now: Date.now, newClickId: () => `sharedclick${++sequence}`,
    setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
    onChange: change => { if (host.publish) ingestCardPending(change.callId, change.pending); },
  });
  const dispatcher = new GhostCardActionDispatcher({
    resolveLiveInfo: () => info, resolvePersistedCard: async () => ({ ...info, html }),
    reopenForAction: vi.fn(), getGhost: () => ({ enabled: host.enabled, manifest: { card: {} } } as InstalledGhost),
    isRunning: () => true, wake: async () => {}, sendToGhost, pending,
  });
  const dispatchCardAction = vi.fn(async (id: string, action: string, prompt?: string, fields?: Record<string, string>) =>
    localCardActionReply(await dispatcher.dispatch(id, action, prompt, undefined, fields)));
  const getCardPendingSnapshot = vi.fn(async () => pending.snapshot());
  vi.stubGlobal('electronAPI', { ghosts: { ...hostReports, dispatchCardAction, getCardPendingSnapshot } });
  onTestFinished(() => {
    pending.clear();
    error.mockRestore();
    vi.useRealTimers();
  });
  const rendered = render(<GhostToolCard {...info} callId={callId} toolName="demo" toolInput={{}} height={80} running={false} html={html} />);
  const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
  const doc = frame.contentDocument!;
  doc.open(); doc.write(frame.srcdoc); doc.close();
  fireEvent.load(frame);
  const button = (id: string) => doc.querySelector<HTMLButtonElement>(`[data-ghost-action="${id}"]`)!;
  return { host, info, callId, html, rendered, pending, dispatcher, dispatchCardAction, getCardPendingSnapshot, sendToGhost, button, error };
}

it.each(['done', 'rejected', 'unconfirmed', 'disabled-after-refusal'] as const)('handles a second view click with host state %s', async status => {
  const form = status === 'unconfirmed';
  const { host, info, callId, pending, dispatcher, dispatchCardAction, sendToGhost, button, error } = renderSharedCard(form, false);
  expect(await dispatcher.dispatch(callId, 'save')).toEqual({ ok: true });
  if (status === 'disabled-after-refusal') {
    pending.acknowledge(info.ghostId, { clickId: 'sharedclick1', status: 'rejected', note: 'Previous refusal' });
    host.enabled = false;
    await act(async () => { fireEvent.click(button('save')); });
    expect(sendToGhost).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledExactlyOnceWith('chat.ghostCall.actionNotSent');
    expect(screen.queryByRole('status')).toBeNull();
    expect(button('save').hasAttribute('aria-disabled')).toBe(false);
    return;
  }
  if (form) vi.advanceTimersByTime(4_000);
  host.publish = true;
  await act(async () => { fireEvent.click(button(status === 'rejected' ? 'other' : 'save')); });
  expect(dispatchCardAction).toHaveBeenCalledTimes(1);
  expect(sendToGhost).toHaveBeenCalledTimes(1);
  expect(error).not.toHaveBeenCalled();
  expect(button('save').textContent).toBe('Saving…');
  expect(button('other').textContent).toBe('Start');
  expect(button('other').getAttribute('aria-disabled')).toBe('true');
  if (form) {
    expect(screen.getByRole('status').textContent).toBe('chat.ghostCall.actionSlow');
    act(() => { vi.advanceTimersByTime(41_000); });
  } else {
    act(() => { pending.acknowledge(info.ghostId, { clickId: 'sharedclick1', status, note: 'Declined' }); });
  }
  expect(button('save').textContent).toBe('Save');
  expect(button('save').hasAttribute('aria-disabled')).toBe(false);
  expect(screen.queryByRole('status')?.textContent).toBe({ done: undefined, rejected: 'Declined', unconfirmed: 'chat.ghostCall.actionUnconfirmed' }[status]);
  sendToGhost.mockImplementationOnce(() => { throw new Error('offline'); });
  await act(async () => { fireEvent.click(button('save')); });
  expect(error).toHaveBeenCalledExactlyOnceWith('chat.ghostCall.actionNotSent');
  expect(button('save').hasAttribute('aria-disabled')).toBe(false);
});

it.each(['send', 'now'] as const)('restores a pending mail %s when another view clicks it', async action => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const error = vi.spyOn(toast, 'error').mockReturnValue('');
  const callId = 'shared-mail-card';
  const info = { ghostId: 'xd-sites', sessionId: 'shared-mail-task' };
  const mail: MailCardData = {
    accountId: 'account', draftId: 'draft', key: '70000000-0000-0000-0000-000000000000',
    from: 'sender@example.test',
    fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name === 'body' ? 'Hello' : '' })),
    attachments: [], state: action === 'now' ? 'sending' : 'draft', status: 'Synced to Gmail', sendLabel: 'Send', sendingLabel: 'Sending…', deleteLabel: 'Delete draft', fromLabel: 'From',
    ...(action === 'now' ? { pendingSend: { deadline: Date.now() + 60_000, label: '{seconds} 秒后发送', cancelLabel: '撤销', sendNowLabel: 'Send now' } } : {}),
  };
  const html = renderMailCard(mail);
  const sendToGhost = vi.fn();
  const pending = new CardActionPendingTracker({
    now: Date.now, newClickId: () => 'mailclick1',
    setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
    onChange: () => {},
  });
  const dispatcher = new GhostCardActionDispatcher({
    resolveLiveInfo: () => info, resolvePersistedCard: async () => ({ ...info, html }),
    reopenForAction: vi.fn(), getGhost: () => ({ enabled: true, manifest: { card: {}, mail: true } } as InstalledGhost),
    isRunning: () => true, wake: async () => {}, sendToGhost, pending,
  });
  const dispatchCardAction = vi.fn(async (id: string, actionId: string, prompt?: string, fields?: Record<string, string>) =>
    localCardActionReply(await dispatcher.dispatch(id, actionId, prompt, undefined, fields)));
  vi.stubGlobal('electronAPI', { ghosts: { ...hostReports, dispatchCardAction, getCardPendingSnapshot: async () => pending.snapshot() } });
  onTestFinished(() => { pending.clear(); error.mockRestore(); vi.useRealTimers(); });
  const mailAction = action === 'send' ? `mail:send:${mail.key}` : `mail:now:${mail.key}`;
  const fields = Object.fromEntries(mail.fields.map(f => [f.name, f.value]));
  expect(await dispatcher.dispatch(callId, mailAction, undefined, undefined, fields)).toEqual({ ok: true });
  render(<GhostToolCard {...info} callId={callId} toolName="demo" toolInput={{}} height={120} running={false} html={html} />);
  const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
  const doc = frame.contentDocument!;
  doc.open(); doc.write(frame.srcdoc); doc.close();
  fireEvent.load(frame);
  const button = () => doc.querySelector<HTMLButtonElement>(`[data-ghost-action="${mailAction}"]`)!;
  await act(async () => { fireEvent.click(button()); });
  expect(dispatchCardAction).toHaveBeenCalledTimes(1);
  expect(sendToGhost).toHaveBeenCalledTimes(1);
  expect(error).not.toHaveBeenCalled();
  expect(button().textContent).toBe('Sending…');
  expect(button().getAttribute('aria-disabled')).toBe('true');
});

it.each(['pending', 'slow', 'idle'] as const)('keeps an unsent prompt separate from a %s action in another window', async phase => {
  const { host, info, callId, pending, dispatcher, dispatchCardAction, sendToGhost, button, error } = renderSharedCard(false, true);
  const draft = '  details to keep  ';
  const input = () => screen.getByPlaceholderText<HTMLTextAreaElement>('Details');
  const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'chat.mivoAction.promptSend' });
  fireEvent.click(button('other'));
  fireEvent.change(input(), { target: { value: draft } });
  const locked = phase !== 'idle';
  host.publish = phase === 'pending';
  if (locked) {
    await act(async () => { expect(await dispatcher.dispatch(callId, 'save')).toEqual({ ok: true }); });
    if (phase === 'slow') vi.advanceTimersByTime(4_000);
  }
  host.publish = true;
  host.enabled = false;
  await act(async () => { fireEvent.click(submit()); });
  expect(error).toHaveBeenCalledExactlyOnceWith('chat.ghostCall.actionNotSent');
  expect(input().value).toBe(draft);
  expect(sendToGhost).toHaveBeenCalledTimes(locked ? 1 : 0);
  if (locked) {
    expect(pending.view(callId)).toMatchObject({ clickId: 'sharedclick1', phase });
    expect(button('save').textContent).toBe('Saving…');
    expect(button('other').textContent).toBe('Start');
    expect(button('other').hasAttribute('aria-busy')).toBe(false);
    expect(submit().disabled).toBe(true);
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(dispatchCardAction).toHaveBeenCalledTimes(1);
    if (phase === 'slow') expect(screen.getByRole('status').textContent).toBe('chat.ghostCall.actionSlow');
    act(() => { pending.acknowledge(info.ghostId, { clickId: 'sharedclick1', status: 'done' }); });
  }
  host.enabled = true;
  expect(button('save').hasAttribute('aria-disabled')).toBe(false);
  expect(input().value).toBe(draft);
  await act(async () => { fireEvent.click(submit()); });
  expect(dispatchCardAction).toHaveBeenCalledTimes(2);
  expect(sendToGhost).toHaveBeenCalledTimes(locked ? 2 : 1);
  expect(sendToGhost).toHaveBeenLastCalledWith(info.ghostId, expect.objectContaining({ actionId: 'other', prompt: draft.trim() }));
  expect(screen.queryByPlaceholderText('Details')).toBeNull();
});

it('keeps an unsent prompt while an enabled plugin has another action pending', async () => {
  const { host, info, callId, pending, dispatcher, dispatchCardAction, sendToGhost, button, error } = renderSharedCard(false, true);
  const draft = '  details to keep  ';
  const input = () => screen.getByPlaceholderText<HTMLTextAreaElement>('Details');
  const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'chat.mivoAction.promptSend' });
  fireEvent.click(button('other'));
  fireEvent.change(input(), { target: { value: draft } });
  host.publish = true;
  await act(async () => { expect(await dispatcher.dispatch(callId, 'save')).toEqual({ ok: true }); });
  expect(pending.view(callId)).toMatchObject({ clickId: 'sharedclick1', phase: 'pending' });
  await act(async () => { fireEvent.click(submit()); });
  expect(error).not.toHaveBeenCalled();
  expect(dispatchCardAction).toHaveBeenCalledTimes(1);
  expect(sendToGhost).toHaveBeenCalledTimes(1);
  expect(input().value).toBe(draft);
  expect(submit().disabled).toBe(true);
  expect(button('save').textContent).toBe('Saving…');
  expect(button('other').textContent).toBe('Start');
  act(() => { pending.acknowledge(info.ghostId, { clickId: 'sharedclick1', status: 'done' }); });
  expect(submit().disabled).toBe(false);
  await act(async () => { fireEvent.click(submit()); });
  expect(dispatchCardAction).toHaveBeenCalledTimes(2);
  expect(sendToGhost).toHaveBeenCalledTimes(2);
  expect(sendToGhost).toHaveBeenLastCalledWith(info.ghostId, expect.objectContaining({ actionId: 'other', prompt: draft.trim() }));
  expect(screen.queryByPlaceholderText('Details')).toBeNull();
});

it.each(['done', 'snapshot failure', 'delivery failure'] as const)('keeps a refused local prompt without a visible lock after %s', async scenario => {
  const { info, callId, pending, dispatcher, getCardPendingSnapshot, button, error, sendToGhost } = renderSharedCard(false, true);
  fireEvent.click(button('other'));
  const input = screen.getByPlaceholderText('Details');
  fireEvent.change(input, { target: { value: 'keep me' } });
  if (scenario === 'delivery failure') {
    sendToGhost.mockImplementationOnce(() => { throw new Error('delivery failed'); });
  } else {
    expect(await dispatcher.dispatch(callId, 'save')).toEqual({ ok: true });
    getCardPendingSnapshot.mockImplementationOnce(async () => {
      pending.acknowledge(info.ghostId, { clickId: 'sharedclick1', status: 'done' });
      if (scenario === 'snapshot failure') throw new Error('snapshot unavailable');
      return pending.snapshot();
    });
  }
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
  expect(error).toHaveBeenCalledExactlyOnceWith('chat.ghostCall.actionNotSent');
  expect(sendToGhost).toHaveBeenCalledTimes(1);
  expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Details').value).toBe('keep me');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.mivoAction.promptSend' })); });
  expect(sendToGhost).toHaveBeenCalledTimes(2);
  expect(sendToGhost).toHaveBeenLastCalledWith(info.ghostId, expect.objectContaining({ actionId: 'other', prompt: 'keep me' }));
  expect(screen.queryByPlaceholderText('Details')).toBeNull();
});

it.each(['pending', 'slow'] as const)('clears a stopped plugin’s %s action while the other window keeps its unsent prompt input', async phase => {
  const { host, info, callId, pending, dispatcher, dispatchCardAction, sendToGhost, button, error } = renderSharedCard(false, true);
  const draft = '  details to keep  ';
  const input = () => screen.getByPlaceholderText<HTMLTextAreaElement>('Details');
  const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'chat.mivoAction.promptSend' });
  fireEvent.click(button('other'));
  fireEvent.change(input(), { target: { value: draft } });
  expect(await dispatcher.dispatch(callId, 'save')).toEqual({ ok: true });
  await act(async () => { fireEvent.click(button('save')); });
  expect(dispatchCardAction).toHaveBeenCalledTimes(1);
  expect(sendToGhost).toHaveBeenCalledTimes(1);
  expect(error).not.toHaveBeenCalled();
  expect(pending.view(callId)).toMatchObject({ clickId: 'sharedclick1', phase: 'pending' });
  expect(button('save').textContent).toBe('Saving…');
  expect(button('other').getAttribute('aria-disabled')).toBe('true');
  host.publish = true;
  if (phase === 'slow') act(() => { vi.advanceTimersByTime(4_000); });
  expect(pending.view(callId)).toMatchObject({ clickId: 'sharedclick1', phase });
  if (phase === 'slow') expect(screen.getByRole('status').textContent).toBe('chat.ghostCall.actionSlow');

  host.enabled = false;
  act(() => { pending.cancelGhost(info.ghostId); });
  expect(pending.view(callId)).toBeNull();
  expect(button('save').textContent).toBe('Save');
  expect(button('save').hasAttribute('aria-busy')).toBe(false);
  expect(button('save').hasAttribute('aria-disabled')).toBe(false);
  expect(button('other').getAttribute('aria-disabled')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(input().value).toBe(draft);

  await act(async () => { fireEvent.click(submit()); });
  expect(error).toHaveBeenCalledExactlyOnceWith('chat.ghostCall.actionNotSent');
  expect(dispatchCardAction).toHaveBeenCalledTimes(2);
  expect(sendToGhost).toHaveBeenCalledTimes(1);
  expect(input().value).toBe(draft);

  host.enabled = true;
  await act(async () => { fireEvent.click(button('save')); });
  expect(dispatchCardAction).toHaveBeenCalledTimes(3);
  expect(sendToGhost).toHaveBeenCalledTimes(2);
  expect(sendToGhost).toHaveBeenLastCalledWith(info.ghostId, expect.objectContaining({ actionId: 'save' }));
  expect(button('save').textContent).toBe('Saving…');
  expect(input().value).toBe(draft);
});

it('reports refusal immediately but waits for a missed lock snapshot before allowing a prompt retry', async () => {
  const { host, callId, info, pending, dispatcher, dispatchCardAction, getCardPendingSnapshot, button, error, sendToGhost } = renderSharedCard(false, true);
  fireEvent.click(button('other'));
  const input = screen.getByPlaceholderText('Details');
  fireEvent.change(input, { target: { value: 'keep me' } });
  expect(await dispatcher.dispatch(callId, 'save')).toEqual({ ok: true });
  const snapshot = pending.snapshot();
  const read = Promise.withResolvers<typeof snapshot>();
  getCardPendingSnapshot.mockReturnValueOnce(read.promise);
  host.publish = true;
  host.enabled = false;
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
  expect(error).toHaveBeenCalledExactlyOnceWith('chat.ghostCall.actionNotSent');
  host.enabled = true;
  expect(screen.queryByRole('button', { name: 'chat.mivoAction.promptSend' })).toBeNull();
  expect(dispatchCardAction).toHaveBeenCalledTimes(1);
  act(() => { pending.acknowledge(info.ghostId, { clickId: 'sharedclick1', status: 'done' }); });
  await act(async () => { read.resolve(snapshot); });
  expect(button('save').hasAttribute('aria-busy')).toBe(false);
  expect(screen.getByPlaceholderText<HTMLTextAreaElement>('Details').value).toBe('keep me');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.mivoAction.promptSend' })); });
  expect(sendToGhost).toHaveBeenCalledTimes(2);
  expect(sendToGhost).toHaveBeenLastCalledWith(info.ghostId, expect.objectContaining({ actionId: 'other', prompt: 'keep me' }));
});

it.each(['owner', 'card', 'content'] as const)('discards a late prompt refusal across a change of %s', async boundary => {
  const { host, info, callId, html, rendered, dispatcher, dispatchCardAction, button, sendToGhost } = renderSharedCard(false, true);
  const owner = getDataOwnerGeneration();
  onTestFinished(() => setDataOwnerGeneration(owner.dataOwnerId, owner.generation));
  const gate = Promise.withResolvers<void>();
  host.enabled = false;
  dispatchCardAction.mockImplementationOnce(async (id, action, prompt) => {
    const result = await dispatcher.dispatch(id, action, prompt);
    await gate.promise;
    return localCardActionReply(result);
  });
  fireEvent.click(button('other'));
  const input = screen.getByPlaceholderText('Details');
  fireEvent.change(input, { target: { value: 'private draft' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(dispatchCardAction).toHaveBeenCalledTimes(1);
  if (boundary === 'owner') act(() => setDataOwnerGeneration('next'));
  else rendered.rerender(<GhostToolCard {...info} callId={boundary === 'card' ? 'another' : callId}
    html={boundary === 'content' ? html + '<p>Updated</p>' : html} toolName="demo" toolInput={{}} height={80} running={false} />);
  await act(async () => { gate.resolve(); });
  expect(screen.queryByPlaceholderText('Details')).toBeNull();
  expect(sendToGhost).not.toHaveBeenCalled();
});

it.each([
  ['same account', 'refused', 1], ['same account', 'rejected', 1],
  ['next account', 'refused', 0], ['next account', 'rejected', 0], ['next account', 'delivered', 0],
  ['next account after unmount', 'refused', 0], ['next account after unmount', 'rejected', 0], ['next account after unmount', 'delivered', 0],
  ['same account after a round trip', 'refused', 0], ['same account after a round trip', 'rejected', 0],
] as const)('settles a form submitted before: %s, %s', async (boundary, outcome, toasts) => {
  const { rendered, dispatchCardAction, button, error } = renderSharedCard(true, false);
  const initial = getDataOwnerGeneration();
  onTestFinished(() => setDataOwnerGeneration(initial.dataOwnerId, initial.generation));
  act(() => setDataOwnerGeneration('first'));
  const reply = Promise.withResolvers<{ ok: boolean }>();
  dispatchCardAction.mockImplementationOnce(() => reply.promise);
  await act(async () => { fireEvent.click(button('save')); });
  expect(dispatchCardAction).toHaveBeenCalledTimes(1);
  if (boundary !== 'same account') act(() => setDataOwnerGeneration('next'));
  if (boundary === 'same account after a round trip') act(() => setDataOwnerGeneration('first'));
  if (boundary === 'next account after unmount') rendered.unmount();
  await act(async () => {
    if (outcome === 'rejected') reply.reject(new Error('owner changed'));
    else reply.resolve({ ok: outcome === 'delivered' });
  });
  expect(error.mock.calls).toEqual(Array.from({ length: toasts }, () => ['chat.ghostCall.actionNotSent']));
  expect(dispatchCardAction).toHaveBeenCalledTimes(1);
  if (boundary !== 'next account after unmount' && outcome !== 'delivered')
    expect(button('save').hasAttribute('aria-disabled')).toBe(false);
});

it('keeps a click busy while it is still on its way, and counts the short lock from delivery', async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    let deliver!: (result: { ok: boolean }) => void;
    const dispatch = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { deliver = resolve; }));
    vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch } });
    render(<MailCardEditor callId="slow-link-card" sessionId="slow-link" height={80}
      html={'<button data-ghost-action="pr:publish" data-ghost-pending-label="Publishing…">Publish</button>'} />);
    const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
    frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
    fireEvent.load(frame);
    const button = frame.contentDocument!.querySelector<HTMLElement>('[data-ghost-action="pr:publish"]')!;
    fireEvent.click(button);
    expect(button.textContent).toBe('Publishing…');
    await act(async () => { vi.advanceTimersByTime(20000); });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.textContent).toBe('Publishing…');
    await act(async () => deliver({ ok: true }));
    await act(async () => { vi.advanceTimersByTime(7000); });
    expect(button.getAttribute('aria-busy')).toBe('true');
    await act(async () => { vi.advanceTimersByTime(1500); });
    expect(button.getAttribute('aria-busy')).toBeNull();
    expect(button.textContent).toBe('Publish');
  } finally {
    vi.useRealTimers();
  }
});

it('swaps a CSS-drawn button label for the processing text and restores it with the next card', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const dispatch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch, ...hostReports } });
  const card = (note: string) => `<style>button::before{content:attr(aria-label)}</style><p>${note}</p>` +
    '<button data-ghost-action="pr:publish" aria-label="Create PR" data-ghost-pending-label="Publishing…"></button>';
  const props = { callId: 'aria-label-card', sessionId: 'aria-label', height: 80 };
  const view = render(<MailCardEditor {...props} html={card('ready')} />);
  const frame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);
  const button = () => frame.contentDocument!.querySelector<HTMLElement>('[data-ghost-action="pr:publish"]')!;
  fireEvent.click(button());
  await act(async () => {});
  expect(button().getAttribute('aria-label')).toBe('Publishing…');
  expect(button().textContent).toBe('');
  expect(button().querySelector('[data-xdt-busy-spinner]')).not.toBeNull();
  act(() => ingestCardPending(props.callId, { clickId: 'arialabel01', actionId: 'pr:publish', label: 'Publishing…', phase: 'pending' }));
  view.rerender(<MailCardEditor {...props} html={card('checked')} />);
  expect(button().getAttribute('aria-label')).toBe('Publishing…');
  act(() => ingestCardPending(props.callId, null));
  expect(button().getAttribute('aria-label')).toBe('Create PR');
  expect(button().querySelector('[data-xdt-busy-spinner]')).toBeNull();
  expect(button().getAttribute('aria-busy')).toBeNull();
});

it('updates mail countdown on second boundaries, pauses while hidden, and stops at zero', async () => {
  vi.useFakeTimers();
  const setVisibility = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  try {
    vi.setSystemTime(1_000_000);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    let emitHidden: ((hidden: boolean) => void) | undefined;
    const cancelAnim = vi.fn();
    const animateCalls: Array<{ duration: number }> = [];
    vi.stubGlobal('electronAPI', {
      ghosts: { dispatchCardAction: vi.fn().mockResolvedValue({ ok: true }), ...hostReports },
      onWindowHiddenChange: (cb: (hidden: boolean) => void) => {
        emitHidden = cb;
        return () => { emitHidden = undefined; };
      },
    });
    const disposeGate = installHiddenAnimationGate();
    const mail: MailCardData = {
      accountId: 'account',
      draftId: 'draft',
      key: '60000000-0000-0000-0000-000000000000',
      from: 'sender@example.test',
      fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
      attachments: [],
      state: 'sending',
      status: '5 秒后发送',
      sendLabel: 'Send',
      fromLabel: 'From',
      pendingSend: {
        deadline: Date.now() + 4_300,
        label: '{seconds} 秒后发送',
        cancelLabel: '撤销',
        sendNowLabel: '立即发送',
      },
    };
    render(
      <GhostToolCard
        callId="countdown-card"
        ghostId="xd-sites"
        toolName="gmail"
        toolInput={{}}
        height={96}
        running={false}
        sessionId="countdown-session"
        html={renderMailCard(mail)}
      />,
    );
    const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
    frame.contentDocument!.open();
    frame.contentDocument!.write(frame.srcdoc);
    frame.contentDocument!.close();
    const fill = frame.contentDocument!.querySelector<HTMLElement>('[data-mail-progress]')!.firstElementChild as HTMLElement;
    fill.animate = vi.fn((_frames, options) => {
      const duration = typeof options === 'number' ? options : Number(options?.duration ?? 0);
      animateCalls.push({ duration });
      return { cancel: cancelAnim } as unknown as Animation;
    });
    const nowBtn = () => frame.contentDocument!.querySelector<HTMLElement>(`[data-ghost-action="mail:now:${mail.key}"]`)!;
    const setAttrSpy = vi.spyOn(nowBtn(), 'setAttribute');
    fireEvent.load(frame);

    const status = () => frame.contentDocument!.querySelector('body > div:last-child > div:last-child > span')!.textContent;

    expect(status()).toBe('5 秒后发送');
    expect(nowBtn().getAttribute('aria-label')).toBe('立即发送, 5 秒后发送');
    expect(animateCalls).toEqual([{ duration: 4_300 }]);
    await act(async () => { vi.advanceTimersByTime(1); });
    setAttrSpy.mockClear();

    await act(async () => { vi.advanceTimersByTime(298); });
    expect(status()).toBe('5 秒后发送');
    expect(setAttrSpy.mock.calls.filter(([name]) => name === 'aria-label')).toHaveLength(0);

    await act(async () => { vi.advanceTimersByTime(1); });
    expect(status()).toBe('4 秒后发送');
    expect(nowBtn().getAttribute('aria-label')).toBe('立即发送, 4 秒后发送');
    expect(setAttrSpy.mock.calls.filter(([name]) => name === 'aria-label')).toHaveLength(1);

    await act(async () => { vi.advanceTimersByTime(999); });
    expect(status()).toBe('4 秒后发送');
    expect(setAttrSpy.mock.calls.filter(([name]) => name === 'aria-label')).toHaveLength(1);

    await act(async () => { vi.advanceTimersByTime(1); });
    expect(status()).toBe('3 秒后发送');
    expect(setAttrSpy.mock.calls.filter(([name]) => name === 'aria-label')).toHaveLength(2);
    expect(animateCalls).toHaveLength(1);

    await act(async () => { emitHidden?.(true); });
    expect(cancelAnim).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(1_500); });
    expect(setAttrSpy.mock.calls.filter(([name]) => name === 'aria-label')).toHaveLength(2);

    await act(async () => { emitHidden?.(false); });
    expect(status()).toBe('2 秒后发送');
    expect(animateCalls).toHaveLength(2);
    expect(animateCalls[1].duration).toBe(1_500);

    await act(async () => { vi.advanceTimersByTime(500); });
    expect(status()).toBe('1 秒后发送');

    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(status()).toBe('0 秒后发送');
    const ariaWritesAtZero = setAttrSpy.mock.calls.filter(([name]) => name === 'aria-label').length;
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(setAttrSpy.mock.calls.filter(([name]) => name === 'aria-label')).toHaveLength(ariaWritesAtZero);
    expect(status()).toBe('0 秒后发送');
    disposeGate();
  } finally {
    setVisibility('visible');
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('preserves zero-second countdown text and aria-label when theme switches after reaching zero', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(2_000_000);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.stubGlobal('electronAPI', {
      ghosts: { dispatchCardAction: vi.fn().mockResolvedValue({ ok: true }), ...hostReports },
    });
    const mail: MailCardData = {
      accountId: 'account',
      draftId: 'draft',
      key: '70000000-0000-0000-0000-000000000000',
      from: 'sender@example.test',
      fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
      attachments: [],
      state: 'sending',
      status: '5 秒后发送',
      sendLabel: 'Send',
      fromLabel: 'From',
      pendingSend: {
        deadline: Date.now() + 5_000,
        label: '{seconds} 秒后发送',
        cancelLabel: '撤销',
        sendNowLabel: '立即发送',
      },
    };
    const cardHtml = renderMailCard(mail);
    const props = {
      callId: 'countdown-theme-card',
      ghostId: 'xd-sites',
      toolName: 'gmail',
      toolInput: {},
      height: 96,
      running: false,
      sessionId: 'countdown-theme-session',
      html: cardHtml,
    };
    const view = render(<GhostToolCard {...props} />);
    const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
    frame.contentDocument!.open();
    frame.contentDocument!.write(frame.srcdoc);
    frame.contentDocument!.close();
    fireEvent.load(frame);

    const status = () => frame.contentDocument!.querySelector('body > div:last-child > div:last-child > span')!;
    const nowBtn = () => frame.contentDocument!.querySelector<HTMLElement>(`[data-ghost-action="mail:now:${mail.key}"]`)!;
    const fill = () => frame.contentDocument!.querySelector<HTMLElement>('[data-mail-progress]')!.firstElementChild as HTMLElement;

    expect(status().textContent).toBe('5 秒后发送');
    expect(nowBtn().getAttribute('aria-label')).toBe('立即发送, 5 秒后发送');
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(status().textContent).toBe('0 秒后发送');
    expect(nowBtn().getAttribute('aria-label')).toBe('立即发送, 0 秒后发送');
    expect(fill().style.transform).toBe('scaleX(1)');
    expect(vi.getTimerCount()).toBe(0);

    const buttonBeforeTheme = nowBtn();
    themeVarsState.value = '--surface-bg:#111;';
    view.rerender(<GhostToolCard {...props} />);

    expect(nowBtn()).toBe(buttonBeforeTheme);
    expect(status().textContent).toBe('0 秒后发送');
    expect(nowBtn().getAttribute('aria-label')).toBe('立即发送, 0 秒后发送');
    expect(fill().style.transform).toBe('scaleX(1)');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('does not overwrite status with stale countdown text when transitioning from pendingSend to draft or sending', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(3_000_000);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.stubGlobal('electronAPI', {
      ghosts: { dispatchCardAction: vi.fn().mockResolvedValue({ ok: true }), ...hostReports },
    });
    const baseMail: MailCardData = {
      accountId: 'account',
      draftId: 'draft',
      key: '80000000-0000-0000-0000-000000000000',
      from: 'sender@example.test',
      fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
      attachments: [],
      state: 'draft',
      status: 'Synced to Gmail',
      sendLabel: 'Send',
      fromLabel: 'From',
    };
    const pendingMail: MailCardData = {
      ...baseMail,
      state: 'sending',
      status: '5 秒后发送',
      pendingSend: {
        deadline: Date.now() + 5_000,
        label: '{seconds} 秒后发送',
        cancelLabel: '撤销',
        sendNowLabel: '立即发送',
      },
    };
    const props = {
      callId: 'countdown-cancel-card',
      ghostId: 'xd-sites',
      toolName: 'gmail',
      toolInput: {},
      height: 96,
      running: false,
      sessionId: 'countdown-cancel-session',
    };
    const view = render(<GhostToolCard {...props} html={renderMailCard(pendingMail)} />);
    const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
    frame.contentDocument!.open();
    frame.contentDocument!.write(frame.srcdoc);
    frame.contentDocument!.close();
    fireEvent.load(frame);

    const status = () => frame.contentDocument!.querySelector('body > div:last-child > div:last-child > span')!;
    expect(status().textContent).toBe('5 秒后发送');

    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(status().textContent).toBe('3 秒后发送');

    view.rerender(<GhostToolCard {...props} html={renderMailCard(baseMail)} />);
    expect(status().textContent).toBe('Synced to Gmail');
    expect(vi.getTimerCount()).toBe(0);

    const secondPending: MailCardData = {
      ...baseMail,
      state: 'sending',
      status: '4 秒后发送',
      pendingSend: {
        deadline: Date.now() + 4_000,
        label: '{seconds} 秒后发送',
        cancelLabel: '撤销',
        sendNowLabel: '立即发送',
      },
    };
    view.rerender(<GhostToolCard {...props} html={renderMailCard(secondPending)} />);
    expect(status().textContent).toBe('4 秒后发送');
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(status().textContent).toBe('0 秒后发送');

    const sendingWithoutCountdown: MailCardData = {
      ...baseMail,
      state: 'sending',
      status: '正在发送…',
      cancelLabel: '撤销',
    };
    view.rerender(<GhostToolCard {...props} html={renderMailCard(sendingWithoutCountdown)} />);
    expect(status().textContent).toBe('正在发送…');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('forwards remote card deviceId and updated href to GhostCardSessionLink across in-place updates', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const firstHtml = '<button data-ghost-action="pr:open-task" data-ghost-session-link="cindy://session/follow-local">打开跟进任务 ↗</button>';
  const updatedHtml = '<button data-ghost-action="pr:open-task" data-ghost-session-link="cindy://session/follow-remote?device=studio-2">打开跟进任务 ↗</button>';
  vi.stubGlobal('electronAPI', {
    ghosts: {
      dispatchCardAction: vi.fn().mockResolvedValue({ ok: true }),
      getRemoteCard: vi.fn().mockResolvedValue({
        card: { ghostId: 'xd-sites', html: firstHtml, height: 80, revision: 'r1', externalLinks: true },
      }),
      ...hostReports,
    },
    deviceLink: {
      onRemotePush: () => () => {},
      invoke: vi.fn().mockResolvedValue({ ok: false }),
    },
  });
  ensureRemoteCard('remote-studio', 's-remote', 'remote-pr-card');
  await act(async () => {});
  const props = {
    callId: 'remote-pr-card',
    ghostId: 'xd-sites',
    toolName: 'pr_card',
    toolInput: {},
    height: 80,
    running: false,
    sessionId: 's-remote',
  };
  const view = render(<GhostToolCard {...props} html={firstHtml} />);
  const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  fireEvent.load(frame);
  await act(async () => {});
  const firstButton = frame.contentDocument!.querySelector('button[data-ghost-action="pr:open-task"]');
  expect(sessionLinkCalls.at(-1)).toMatchObject({
    element: firstButton,
    href: 'cindy://session/follow-local',
    defaultDeviceId: 'remote-studio',
  });
  view.rerender(<GhostToolCard {...props} html={updatedHtml} />);
  await act(async () => {});
  const updatedButton = frame.contentDocument!.querySelector('button[data-ghost-action="pr:open-task"]');
  expect(sessionLinkCalls.at(-1)).toMatchObject({
    element: updatedButton,
    href: 'cindy://session/follow-remote?device=studio-2',
    defaultDeviceId: 'remote-studio',
  });
});

function renderWaitingCard(kind: 'form' | 'mail', remote: boolean, upload?: () => Promise<{ ok: boolean; attachment: { url: string; name: string } | null }>) {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const error = vi.spyOn(toast, 'error').mockReturnValue('');
  const initial = getDataOwnerGeneration();
  onTestFinished(() => {
    __resetGhostCardActionsForTest();
    error.mockRestore();
    setDataOwnerGeneration(initial.dataOwnerId, initial.generation);
  });
  setDataOwnerGeneration('first');
  const callId = 'waiting-card', sessionId = 'waiting-task';
  const mail: MailCardData = { accountId: 'account', draftId: 'draft', key: '50000000-0000-0000-0000-000000000000',
    from: 'sender', fields: [
      ...['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '', multiline: name === 'body' })),
      ...(upload ? [{ name: 'attachmentItems', label: 'attachments', value: '[]', kind: 'mail-attachments' } satisfies MailCardData['fields'][number]] : []),
    ],
    attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From' };
  const html = kind === 'mail' ? renderMailCard(mail)
    : '<div data-ghost-form="[{&quot;name&quot;:&quot;body&quot;,&quot;label&quot;:&quot;body&quot;,&quot;value&quot;:&quot;&quot;}]" data-ghost-change="edit"></div>' +
      '<button data-ghost-action="save" data-ghost-submit="true">Save</button>';
  const editAction = kind === 'mail' ? `mail:change:${mail.key}` : 'edit';
  const submitAction = kind === 'mail' ? `mail:send:${mail.key}` : 'save';
  const saving = Promise.withResolvers<boolean>();
  const actions: Array<[string, string | undefined]> = [];
  const deliver = async (action: string, values?: Record<string, string>) => {
    actions.push([action, values?.body]);
    return actions.length === 1 ? saving.promise : true;
  };
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      onRemotePush: () => () => {},
      invoke: async (_device: string, _channel: string, [request]: Array<{ actionId: string; input: { formValues?: Record<string, string> } }>) => {
        if (request.actionId === 'open-interaction') return { result: { pageId: 'page' } };
        if (request.actionId === 'close') return { result: {} };
        if (!await deliver(request.actionId, request.input.formValues)) throw new Error('refused');
        return { result: {} };
      },
    },
    ghosts: {
      ...hostReports,
      dispatchCardAction: async (_id: string, action: string, _prompt?: string, values?: Record<string, string>) => ({ ok: await deliver(action, values) }),
      getRemoteCard: async () => ({ card: { ghostId: 'xd-sites', html, height: 80, revision: 'revision', externalLinks: false, ...(upload ? { mailUpload: true } : {}) } }),
      uploadRemoteMailAttachment: async () => { actions.push(['pick', undefined]); return upload!(); },
    },
  });
  return { callId, sessionId, html, editAction, submitAction, saving, actions, error, async open() {
    if (remote) await act(async () => { ensureRemoteCard('device', sessionId, callId); });
    const rendered = kind === 'mail' ? render(<MailCardEditor callId={callId} sessionId={sessionId} height={80} html={html} />)
      : render(<GhostToolCard callId={callId} sessionId={sessionId} ghostId="xd-sites" toolName="demo" toolInput={{}} height={80} running={false} html={html} />);
    const frame = document.querySelector('iframe')!;
    const doc = frame.contentDocument!;
    doc.open(); doc.write(frame.srcdoc); doc.close();
    fireEvent.load(frame);
    const edit = (value: string) => act(async () => { fireEvent.change(screen.getByLabelText('body'), { target: { value } }); });
    return { rendered, edit, submit: doc.querySelector<HTMLButtonElement>('[data-ghost-submit]')! };
  } };
}

function crossOwnerBoundary(boundary: 'same' | 'next' | 'unmounted' | 'round trip', unmount: () => void) {
  if (boundary === 'same') return;
  act(() => setDataOwnerGeneration('next'));
  if (boundary === 'round trip') act(() => setDataOwnerGeneration('first'));
  if (boundary === 'unmounted') unmount();
}

const waitingBoundaries = (['form', 'mail'] as const).flatMap(kind => [false, true].flatMap(remote =>
  (['same', 'next', 'unmounted', 'round trip'] as const).flatMap(boundary => [true, false].map(saved => ({ kind, remote, boundary, saved })))));

it.each(waitingBoundaries)('submits a $kind waiting on an edit only for the owner who clicked: remote=$remote, $boundary, saved=$saved', async ({ kind, remote, boundary, saved }) => {
  const card = renderWaitingCard(kind, remote);
  const { rendered, edit, submit } = await card.open();
  await edit('Draft');
  await act(async () => { fireEvent.click(submit); });
  expect(card.actions).toEqual([[card.editAction, 'Draft']]);
  crossOwnerBoundary(boundary, rendered.unmount);
  await act(async () => { card.saving.resolve(saved); await new Promise(resolve => setTimeout(resolve)); });
  const same = boundary === 'same';
  expect(card.actions.slice(1)).toEqual(same && (saved || kind === 'mail') ? [[card.submitAction, 'Draft']] : []);
  expect(card.error.mock.calls.flat()).toEqual(!same || saved ? []
    : ['chat.ghostCall.formSyncFailed', ...(kind === 'form' ? ['chat.ghostCall.actionNotSent'] : [])]);
  if (!same && boundary !== 'unmounted') {
    expect(submit.hasAttribute('aria-disabled')).toBe(false);
    expect(screen.getByLabelText<HTMLInputElement>('body').disabled).toBe(false);
  }
});

it.each((['form', 'mail'] as const).flatMap(kind => [false, true].flatMap(remote =>
  (['same', 'next', 'unmounted', 'round trip'] as const).map(boundary => ({ kind, remote, boundary })))))('sends a queued $kind edit only for the owner who typed it: remote=$remote, $boundary', async ({ kind, remote, boundary }) => {
  const card = renderWaitingCard(kind, remote);
  const { rendered, edit } = await card.open();
  await edit('First');
  await edit('Second');
  expect(card.actions).toEqual([[card.editAction, 'First']]);
  crossOwnerBoundary(boundary, rendered.unmount);
  await act(async () => { card.saving.resolve(true); await new Promise(resolve => setTimeout(resolve)); });
  expect(card.actions.slice(1)).toEqual(boundary === 'same' ? [[card.editAction, 'Second']] : []);
  expect(card.error).not.toHaveBeenCalled();
});

it.each(['same', 'next', 'round trip'] as const)('rechecks the owner after waiting on another view of the task: %s', async boundary => {
  const card = renderWaitingCard('mail', false);
  const { rendered, submit } = await card.open();
  const other = Promise.withResolvers<boolean>();
  trackGhostCardFormDelivery(card.sessionId, 'other-view', other.promise);
  card.saving.resolve(true);
  await act(async () => { fireEvent.click(submit); });
  expect(card.actions).toEqual([]);
  crossOwnerBoundary(boundary, rendered.unmount);
  await act(async () => { other.resolve(true); await new Promise(resolve => setTimeout(resolve)); });
  expect(card.actions.map(([action]) => action)).toEqual(boundary === 'same' ? [card.submitAction] : []);
  expect(card.error).not.toHaveBeenCalled();
});

const pickedAttachment = { ok: true, attachment: { url: 'synthetic', name: 'note.txt' } };
const attachAction = 'mail:attach:50000000-0000-0000-0000-000000000000';
const clickAttach = () => act(async () => { fireEvent.click(screen.getByLabelText('chat.ghostCall.mailAttach')); });
const settle = (run: () => void) => act(async () => { run(); await new Promise(resolve => setTimeout(resolve)); });

it.each([false, true].flatMap(remote => (['same', 'next', 'unmounted', 'round trip'] as const).flatMap(boundary =>
  [true, false].map(saved => ({ remote, boundary, saved })))))('adds an attachment waiting on an edit only for the owner who asked: remote=$remote, $boundary, saved=$saved', async ({ remote, boundary, saved }) => {
  const card = renderWaitingCard('mail', remote, async () => pickedAttachment);
  const { rendered, edit } = await card.open();
  await edit('Draft');
  await clickAttach();
  expect(card.actions).toEqual([[card.editAction, 'Draft']]);
  crossOwnerBoundary(boundary, rendered.unmount);
  await settle(() => card.saving.resolve(saved));
  const same = boundary === 'same';
  expect(card.actions.slice(1)).toEqual(same ? [...(remote ? [['pick', undefined]] : []), [attachAction, 'Draft']] : []);
  expect(card.error.mock.calls.flat()).toEqual(same && !saved ? ['chat.ghostCall.formSyncFailed'] : []);
  if (boundary !== 'unmounted') expect(screen.getByLabelText<HTMLInputElement>('body').disabled).toBe(false);
});

it.each((['same', 'next', 'unmounted', 'round trip'] as const).flatMap(boundary =>
  (['uploaded', 'cancelled', 'refused'] as const).map(outcome => ({ boundary, outcome }))))('rechecks the owner after a remote attachment is $outcome: $boundary', async ({ boundary, outcome }) => {
  const upload = Promise.withResolvers<{ ok: boolean; attachment: { url: string; name: string } | null }>();
  const card = renderWaitingCard('mail', true, () => upload.promise);
  card.saving.resolve(true);
  const { rendered } = await card.open();
  await clickAttach();
  expect(card.actions).toEqual([['pick', undefined]]);
  crossOwnerBoundary(boundary, rendered.unmount);
  await settle(() => upload.resolve(outcome === 'uploaded' ? pickedAttachment : { ok: outcome === 'cancelled', attachment: null }));
  const same = boundary === 'same';
  expect(card.actions.slice(1)).toEqual(same && outcome === 'uploaded' ? [[attachAction, '']] : []);
  expect(card.error.mock.calls.flat()).toEqual(same && outcome === 'refused' ? ['chat.ghostCall.attachmentNotAdded'] : []);
});

it('keeps a cancelled remote attachment during a renewal successful and unblocked', async () => {
  const upload = Promise.withResolvers<{ ok: boolean; attachment: { url: string; name: string } | null }>();
  const card = renderWaitingCard('mail', true, () => upload.promise);
  card.saving.resolve(true);
  const { rendered } = await card.open();
  await clickAttach();
  expect(card.actions).toEqual([['pick', undefined]]);
  act(() => setDataOwnerGeneration('first'));
  await settle(() => upload.resolve({ ok: true, attachment: null }));
  expect(rendered.getByLabelText('body')).toBeTruthy();
  expect(card.actions).toEqual([['pick', undefined]]);
  expect(card.error).not.toHaveBeenCalled();
  expect(pendingGhostCardFormDelivery(card.sessionId)).toBeUndefined();
});

it.each((['same', 'next', 'unmounted', 'round trip'] as const))('reports a refused attachment only to the owner who asked: %s', async boundary => {
  const card = renderWaitingCard('mail', false, async () => pickedAttachment);
  const { rendered } = await card.open();
  await clickAttach();
  expect(card.actions).toEqual([[attachAction, '']]);
  crossOwnerBoundary(boundary, rendered.unmount);
  await settle(() => card.saving.resolve(false));
  expect(card.error.mock.calls.flat()).toEqual(boundary === 'same' ? ['chat.ghostCall.attachmentNotAdded'] : []);
});

it.each([false, true].flatMap(remote => (['new generation', 'round trip'] as const).flatMap(boundary =>
  (['before the change', 'before the click', 'after the click'] as const).flatMap(settled => [true, false].map(saved => ({ remote, boundary, settled, saved }))))))('lets the same account save a form again: remote=$remote, $boundary, old edit settled $settled, saved=$saved', async ({ remote, boundary, settled, saved }) => {
  const card = renderWaitingCard('form', remote);
  const { edit, submit } = await card.open();
  await edit('First');
  if (settled === 'before the change') await settle(() => card.saving.resolve(saved));
  else await edit('Second');
  if (boundary === 'round trip') act(() => setDataOwnerGeneration('next'));
  act(() => setDataOwnerGeneration('first'));
  if (settled === 'before the click') await settle(() => card.saving.resolve(saved));
  expect(card.actions).toEqual([[card.editAction, 'First']]);
  card.error.mockClear();
  await act(async () => { fireEvent.click(submit); });
  if (settled === 'after the click') await settle(() => card.saving.resolve(saved));
  await settle(() => {});
  expect(card.actions.slice(1)).toEqual([[card.submitAction, settled === 'before the change' ? 'First' : 'Second']]);
  const reported = boundary === 'new generation' && settled === 'after the click' ? (saved ? 1 : 2) : 0;
  expect(card.error.mock.calls.flat()).toEqual(Array(reported).fill('chat.ghostCall.formSyncFailed'));
  expect(pendingGhostCardFormDelivery(card.sessionId)).toBeUndefined();
});

it('keeps a form left mounted from saving the previous account\'s dropped edit', async () => {
  const card = renderWaitingCard('form', false);
  const { edit, submit } = await card.open();
  await edit('First');
  await edit('Second');
  act(() => setDataOwnerGeneration('next'));
  await settle(() => card.saving.resolve(true));
  await act(async () => { fireEvent.click(submit); });
  await settle(() => {});
  expect(card.actions).toEqual([[card.editAction, 'First']]);
  expect(card.error.mock.calls.flat()).toEqual(['chat.ghostCall.actionNotSent']);
});

it.each((['form', 'mail'] as const).flatMap(kind => [false, true].flatMap(remote => [true, false].map(saved => ({ kind, remote, saved })))))('lets the next account submit the same $kind once the old edit settles: remote=$remote, saved=$saved', async ({ kind, remote, saved }) => {
  const card = renderWaitingCard(kind, remote);
  const previous = await card.open();
  await previous.edit('First');
  await previous.edit('Second');
  previous.rendered.unmount();
  act(() => setDataOwnerGeneration('next'));
  const { submit } = await card.open();
  await act(async () => { fireEvent.click(submit); });
  expect(card.actions).toEqual([[card.editAction, 'First']]);
  await settle(() => card.saving.resolve(saved));
  expect(card.actions.slice(1)).toEqual([[card.submitAction, '']]);
  expect(card.error).not.toHaveBeenCalled();
});

it.each(['form', 'mail'] as const)('refuses senders already waiting on a %s edit dropped by a round trip, but frees later ones', async kind => {
  const card = renderWaitingCard(kind, false);
  const { edit } = await card.open();
  await edit('First');
  await edit('Second');
  const waiting = pendingGhostCardFormDelivery(card.sessionId);
  act(() => setDataOwnerGeneration('next'));
  act(() => setDataOwnerGeneration('first'));
  await settle(() => card.saving.resolve(true));
  await expect(waiting).resolves.toBe(false);
  expect(await pendingGhostCardFormDelivery(card.sessionId) ?? true).toBe(true);
  expect(card.error).not.toHaveBeenCalled();
});

it('still blocks a form when an edit made after the change fails', async () => {
  const card = renderWaitingCard('form', false);
  const { edit, submit } = await card.open();
  act(() => setDataOwnerGeneration('first'));
  await edit('First');
  await settle(() => card.saving.resolve(false));
  await act(async () => { fireEvent.click(submit); });
  await settle(() => {});
  expect(card.actions).toEqual([[card.editAction, 'First']]);
  expect(card.error.mock.calls.flat()).toEqual(['chat.ghostCall.formSyncFailed', 'chat.ghostCall.actionNotSent']);
});

const renew = () => act(() => setDataOwnerGeneration('first'));

it.each((['form', 'mail'] as const).flatMap(kind => [false, true].flatMap(remote =>
  (['edit', 'submit'] as const).map(recovery => ({ kind, remote, recovery })))))('reports a queued $kind edit dropped by a renewal until the user recovers it: remote=$remote, $recovery', async ({ kind, remote, recovery }) => {
  const card = renderWaitingCard(kind, remote);
  const { edit, submit } = await card.open();
  await edit('First');
  await edit('Second');
  const waiting = pendingGhostCardFormDelivery(card.sessionId);
  renew();
  await settle(() => card.saving.resolve(true));
  expect(card.actions).toEqual([[card.editAction, 'First']]);
  expect(card.error.mock.calls.flat()).toEqual(['chat.ghostCall.formSyncFailed']);
  await expect(waiting).resolves.toBe(false);
  expect(await pendingGhostCardFormDelivery(card.sessionId)).toBe(false);
  expect(await pendingGhostCardFormDelivery(card.sessionId)).toBe(false);
  if (recovery === 'edit') await edit('Third');
  else await act(async () => { fireEvent.click(submit); });
  await settle(() => {});
  expect(card.actions.slice(1)).toEqual([recovery === 'edit' ? [card.editAction, 'Third'] : [card.submitAction, 'Second']]);
  expect(pendingGhostCardFormDelivery(card.sessionId)).toBeUndefined();
  expect(card.error).toHaveBeenCalledTimes(1);
});

it.each([false, true].flatMap(remote => (['queued', 'delivered'] as const).map(stage => ({ remote, stage }))))('reports an attachment lost to a renewal: remote=$remote, $stage', async ({ remote, stage }) => {
  const upload = Promise.withResolvers<typeof pickedAttachment>();
  const card = renderWaitingCard('mail', remote, () => upload.promise);
  const { edit } = await card.open();
  if (stage === 'queued') await edit('First');
  await clickAttach();
  renew();
  await settle(() => { card.saving.resolve(stage === 'queued'); upload.resolve(pickedAttachment); });
  expect(card.actions).toEqual([stage === 'queued' ? [card.editAction, 'First'] : remote ? ['pick', undefined] : [attachAction, '']]);
  expect(card.error.mock.calls.flat()).toEqual(['chat.ghostCall.attachmentNotAdded']);
  expect(await pendingGhostCardFormDelivery(card.sessionId)).toBe(false);
});

it.each(['form', 'mail'] as const)('reports a %s submission dropped by a renewal', async kind => {
  const card = renderWaitingCard(kind, false);
  const { edit, submit } = await card.open();
  await edit('First');
  await act(async () => { fireEvent.click(submit); });
  renew();
  await settle(() => card.saving.resolve(true));
  expect(card.actions).toEqual([[card.editAction, 'First']]);
  expect(card.error.mock.calls.flat()).toEqual([kind === 'mail' ? 'chat.ghostCall.formSyncFailed' : 'chat.ghostCall.actionNotSent']);
});

it.each((['form', 'mail'] as const).flatMap(kind => (['unmounted', 'signed out', 'signed in again'] as const).map(boundary => ({ kind, boundary }))))('stays quiet about a dropped $kind edit once its view or account is gone: $boundary', async ({ kind, boundary }) => {
  const card = renderWaitingCard(kind, false);
  const { rendered, edit } = await card.open();
  await edit('First');
  await edit('Second');
  if (boundary === 'unmounted') { renew(); rendered.unmount(); }
  else act(() => setDataOwnerGeneration(null));
  if (boundary === 'signed in again') renew();
  await settle(() => card.saving.resolve(false));
  expect(card.actions).toEqual([[card.editAction, 'First']]);
  expect(card.error).not.toHaveBeenCalled();
});

it.each((['form', 'mail'] as const).flatMap(kind => [true, false].map(saved => ({ kind, saved }))))('lets the next account edit then submit the same $kind while an old edit settles: saved=$saved', async ({ kind, saved }) => {
  const card = renderWaitingCard(kind, false);
  const previous = await card.open();
  await previous.edit('First');
  await previous.edit('Second');
  previous.rendered.unmount();
  act(() => setDataOwnerGeneration('next'));
  const { edit, submit } = await card.open();
  await edit('Mine');
  await act(async () => { fireEvent.click(submit); });
  await settle(() => card.saving.resolve(saved));
  expect(card.actions.slice(1)).toEqual([[card.editAction, 'Mine'], [card.submitAction, 'Mine']]);
  expect(card.error).not.toHaveBeenCalled();
});

it.each(['next', 'first'] as const)('counts another form\'s failed edit only for the account that made it: %s', async account => {
  const card = renderWaitingCard('form', false);
  const failed = await card.open();
  await failed.edit('First');
  await settle(() => card.saving.resolve(false));
  act(() => setDataOwnerGeneration(account));
  card.error.mockClear();
  const other = render(<GhostToolCard callId="other-card" sessionId={card.sessionId} ghostId="xd-sites" toolName="demo" toolInput={{}} height={80} running={false} html={card.html} />);
  const frame = other.container.querySelector('iframe')!;
  const doc = frame.contentDocument!;
  doc.open(); doc.write(frame.srcdoc); doc.close();
  fireEvent.load(frame);
  await act(async () => { fireEvent.change(other.container.querySelector('input, textarea')!, { target: { value: 'Mine' } }); });
  await act(async () => { fireEvent.click(doc.querySelector('[data-ghost-submit]')!); });
  await settle(() => {});
  expect(card.actions.slice(1)).toEqual([[card.editAction, 'Mine'], ...(account === 'next' ? [[card.submitAction, 'Mine']] : [])]);
  expect(card.error.mock.calls.flat()).toEqual(account === 'next' ? [] : ['chat.ghostCall.actionNotSent']);
});

it('rebinds iframe audio after a retained GhostToolCard returns from a non-retained session', async () => {
  const url = 'cindy-media://fixture/retained-audio.wav';
  const created: Array<{ src: string; play: ReturnType<typeof vi.fn> }> = [];
  class FakeAudio extends EventTarget {
    src = '';
    paused = true;
    currentTime = 0;
    duration = 0;
    preload = '';
    play = vi.fn(() => {
      this.paused = false;
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });
    pause = vi.fn(() => {
      this.paused = true;
      this.dispatchEvent(new Event('pause'));
    });
    load = vi.fn();
    removeAttribute = vi.fn((name: string) => {
      if (name === 'src') this.src = '';
    });

    constructor() {
      super();
      created.push(this);
    }
  }
  vi.stubGlobal('Audio', FakeAudio);

  const props = {
    callId: 'retained-audio-card',
    sessionId: 'session-a',
    ghostId: 'xd-sites',
    toolName: 'demo',
    toolInput: {},
    height: 80,
    running: false,
    html: `<div data-ghost-audio="${url}"></div><div data-ghost-audio="${url}"></div>`,
  };
  const view = render(
    <>
      <Activity mode="visible"><GhostToolCard {...props} /></Activity>
      <Activity mode="hidden"><div data-testid="remote-session" /></Activity>
    </>,
  );
  const frame = view.container.querySelector('iframe')!;
  const doc = frame.contentDocument!;
  await measureCard(frame, () => 80);
  await act(async () => { fireEvent.load(frame); });
  expect(created).toHaveLength(1);
  expect(created[0].src).toBe(url);

  await act(async () => {
    view.rerender(
      <>
        <Activity mode="hidden"><GhostToolCard {...props} /></Activity>
        <Activity mode="visible"><div data-testid="remote-session" /></Activity>
      </>,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  expect(frame.isConnected).toBe(true);
  expect(created[0].src).toBe('');
  expect([...doc.querySelectorAll<HTMLElement>('[data-ghost-audio]')]
    .map((slot) => slot.dataset.xdtAudioBridged)).toEqual([undefined, undefined]);

  view.rerender(
    <>
      <Activity mode="visible"><GhostToolCard {...props} /></Activity>
      <Activity mode="hidden"><div data-testid="remote-session" /></Activity>
    </>,
  );
  expect(view.container.querySelector('iframe')).toBe(frame);
  expect(frame.contentDocument).toBe(doc);
  expect(created).toHaveLength(2);
  expect(created[1].src).toBe(url);
  const play = doc.querySelector<HTMLButtonElement>('[data-x-play]');
  expect(play).not.toBeNull();
  await act(async () => { play!.click(); });
  expect(created).toHaveLength(2);
  expect(created[1].play).toHaveBeenCalledTimes(1);
});

async function openRemoteCard(html: string, invoke = vi.fn().mockResolvedValue({ ok: false })) {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const api = {
    ghosts: {
      getRemoteCard: vi.fn().mockResolvedValue({
        card: { ghostId: 'xd-sites', html, height: 80, revision: 'r1', externalLinks: true },
      }),
      ...hostReports,
    },
    deviceLink: { onRemotePush: () => () => {}, invoke },
    logToMain: vi.fn(),
    copyMediaToClipboard: vi.fn(),
    readImageBytes: vi.fn().mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline')),
  };
  vi.stubGlobal('electronAPI', api);
  ensureRemoteCard('remote-studio', 's-remote', 'remote-media-card');
  await act(async () => {});
  render(<GhostToolCard callId="remote-media-card" sessionId="s-remote" ghostId="xd-sites" toolName="demo"
    toolInput={{}} height={80} running={false} html={html} />);
  const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
  frame.contentDocument!.open(); frame.contentDocument!.write(frame.srcdoc); frame.contentDocument!.close();
  const doc = frame.contentDocument!;
  doc.querySelectorAll('img').forEach(img => { Object.defineProperty(img, 'complete', { value: true }); });
  await act(async () => { fireEvent.load(frame); });
  return { doc, api };
}

it('tells why a remote card sound failed and reads it again on retry', async () => {
  const created: HTMLAudioElement[] = [];
  vi.stubGlobal('Audio', function FakeAudio() {
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'play').mockReturnValue(new Promise(() => undefined));
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    created.push(audio);
    return audio;
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const original = `cindy-media://blobs/${'e'.repeat(64)}.mp3`;
  const url = buildRemoteMediaUrl({ kind: 'device', deviceId: 'remote-studio' }, original);
  const invoke = vi.fn().mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
  const { doc } = await openRemoteCard(`<div data-ghost-audio="${url}" data-ghost-audio-duration="12"></div>`, invoke);
  const [audio] = created;
  const button = () => doc.querySelector<HTMLButtonElement>('[data-x-play]')!;
  expect(doc.querySelector('[data-x-dur]')!.textContent).toBe('0:12');

  await act(async () => { button().click(); });
  expect(button().getAttribute('aria-label')).toBe('chat.media.audioLoading');
  invoke.mockClear();
  Object.defineProperty(audio, 'error', { configurable: true, value: { code: 4 } });
  await act(async () => { audio.dispatchEvent(new Event('error')); });
  expect(invoke.mock.calls.map(([deviceId, channel, [request]]) => [deviceId, channel, request.url]))
    .toEqual([['remote-studio', 'device-link:media:fetch', original]]);
  expect(doc.querySelector('[role="status"]')!.textContent).toContain('chat.media.audioUnreachable');

  await act(async () => { doc.querySelector<HTMLButtonElement>('[data-x-retry]')!.click(); });
  expect(doc.querySelector('[role="status"]')).toBeNull();
  expect(audio.src).not.toBe(url);
  expect(parseRemoteMediaUrl(audio.src)?.origUrl).toBe(original);
  await act(async () => { audio.dispatchEvent(new Event('playing')); });
  expect(button().getAttribute('aria-label')).toBe('chat.media.audioPause');
  created.length = 0;
});

it('opens the cover of a remote 3D model and says where it can be rotated', async () => {
  const info = vi.spyOn(toast, 'info').mockReturnValue('info');
  const cover = buildRemoteMediaUrl({ kind: 'device', deviceId: 'remote-studio' }, `cindy-media://blobs/${'f'.repeat(64)}.png`);
  const { doc } = await openRemoteCard(`<img src="${cover}" data-ghost-model="cindy-media://blobs/${'f'.repeat(64)}.glb">`);
  await act(async () => { doc.querySelector('img')!.click(); });
  expect(info).toHaveBeenCalledWith('chat.media.modelRemoteOnly');
  expect(document.querySelector('[data-lightbox-layer] img')?.getAttribute('src')).toBe(toRequestedRemoteMediaUrl(cover));
});

it('copies a remote card image through the remote reader instead of a local path', async () => {
  const image = buildRemoteMediaUrl({ kind: 'device', deviceId: 'remote-studio' }, `cindy-media://blobs/${'f'.repeat(64)}.png`);
  const { doc, api } = await openRemoteCard(`<img src="${image}">`);
  await act(async () => { fireEvent.contextMenu(doc.querySelector('img')!); });
  expect(screen.queryByText('chat.media.revealImage')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByText('chat.media.copyImage')); });
  expect(api.copyMediaToClipboard).not.toHaveBeenCalled();
  expect(api.readImageBytes).toHaveBeenCalled();
});

it('shows an error, blocks sending stale body on oversized or NUL mail edits, and recovers when shortened', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const dispatch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch, ...hostReports } });
  const key = '30000000-0000-0000-0000-000000000138';
  const mail: MailCardData = {
    accountId: 'account', draftId: 'draft', key,
    from: 'sender@example.test', fields: [
      ...['to', 'cc', 'bcc', 'subject'].map(name => ({ name, label: name, value: name === 'to' ? 'to@example.test' : '' })),
      { name: 'body', label: 'body', value: 'Original body', kind: 'hidden' },
      { name: 'bodyHtml', kind: 'mail-html', label: 'Body', value: '<p>Original body</p>' },
    ],
    attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', deleteLabel: 'Delete draft', fromLabel: 'From',
  };
  render(<GhostToolCard callId="mail-limit-card" sessionId="mail-limit-session" ghostId="xd-sites"
    toolName="mail" toolInput={{}} height={80} running={false} html={renderMailCard(mail)} />);
  const cardFrame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
  cardFrame.contentDocument!.open(); cardFrame.contentDocument!.write(cardFrame.srcdoc); cardFrame.contentDocument!.close();
  fireEvent.load(cardFrame);
  const bodyFrame = screen.getByTitle('chat.ghostCall.mailPreview') as HTMLIFrameElement;
  bodyFrame.contentDocument!.open(); bodyFrame.contentDocument!.write(bodyFrame.srcdoc); bodyFrame.contentDocument!.close();
  fireEvent.load(bodyFrame);

  const sendButton = cardFrame.contentDocument!.querySelector<HTMLButtonElement>(`[data-ghost-action="mail:send:${key}"]`)!;
  const deleteButton = cardFrame.contentDocument!.querySelector<HTMLButtonElement>(`[data-ghost-action="mail:delete:${key}"]`)!;
  const run = bodyFrame.contentDocument!.querySelector<HTMLElement>('[data-cindy-mail-run]')!;

  const atLimit = 'a'.repeat(16000);
  run.textContent = atLimit;
  await act(async () => { fireEvent.input(run); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sendButton.disabled).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][3]).toMatchObject({ body: atLimit });

  dispatch.mockClear();
  run.textContent = 'a'.repeat(16001);
  await act(async () => { fireEvent.input(run); });
  expect(screen.getByRole('alert').textContent).toBe('chat.ghostCall.mailBodyTooLong');
  expect(sendButton.disabled).toBe(true);
  expect(sendButton.getAttribute('aria-disabled')).toBe('true');
  expect(deleteButton.disabled).toBe(false);
  sendButton.disabled = false;
  sendButton.removeAttribute('aria-disabled');
  await act(async () => { sendButton.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  expect(dispatch).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.change(screen.getByLabelText('subject'), { target: { value: 'Draft subject while body too long' } });
  });
  const barrier = pendingGhostCardFormDelivery('mail-limit-session');
  expect(barrier === undefined ? true : await barrier).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][1]).toBe(`mail:change:${key}`);
  expect(dispatch.mock.calls[0][3]).toMatchObject({ subject: 'Draft subject while body too long' });
  expect(screen.getByRole('alert').textContent).toBe('chat.ghostCall.mailBodyTooLong');
  dispatch.mockClear();

  run.textContent = 'Shortened body';
  await act(async () => { fireEvent.input(run); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sendButton.disabled).toBe(false);
  expect(sendButton.getAttribute('aria-disabled')).toBeNull();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][3]).toMatchObject({ body: 'Shortened body' });

  dispatch.mockClear();
  run.textContent = 'bad\0char';
  await act(async () => { fireEvent.input(run); });
  expect(screen.getByRole('alert').textContent).toBe('chat.ghostCall.mailBodyInvalidCharacter');
  expect(sendButton.disabled).toBe(true);
  expect(sendButton.getAttribute('aria-disabled')).toBe('true');
  sendButton.disabled = false;
  sendButton.removeAttribute('aria-disabled');
  await act(async () => { sendButton.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  expect(dispatch).not.toHaveBeenCalled();

  run.textContent = 'Clean body';
  await act(async () => { fireEvent.input(run); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sendButton.disabled).toBe(false);
  expect(sendButton.getAttribute('aria-disabled')).toBeNull();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][3]).toMatchObject({ body: 'Clean body' });

  dispatch.mockClear();
  await act(async () => { fireEvent.click(sendButton); });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][1]).toBe(`mail:send:${key}`);
  expect(dispatch.mock.calls[0][3]).toMatchObject({ body: 'Clean body' });
});

it('blocks sending when serialized mail HTML exceeds 64,000 characters even if plain text is short', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const dispatch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('electronAPI', { ghosts: { dispatchCardAction: dispatch, ...hostReports } });
  const key = '30000000-0000-0000-0000-000000000139';
  const basePrefix = '<html><head><style>';
  const baseMiddle = '</style></head><body><p>';
  const baseSuffix = '</p></body></html>';
  const styleText = 'p{color:#111}'.repeat(4800);
  const initialHtml = `${basePrefix}${styleText}${baseMiddle}Hi${baseSuffix}`;
  const mail: MailCardData = {
    accountId: 'account', draftId: 'draft', key,
    from: 'sender@example.test', fields: [
      ...['to', 'cc', 'bcc', 'subject'].map(name => ({ name, label: name, value: '' })),
      { name: 'body', label: 'body', value: 'Hi', kind: 'hidden' },
      { name: 'bodyHtml', kind: 'mail-html', label: 'Body', value: initialHtml },
    ],
    attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From',
  };
  render(<MailCardEditor callId="mail-html-limit" sessionId="mail-html-limit-session" height={80} html={renderMailCard(mail)} />);
  const cardFrame = screen.getByTitle('mailReader.title') as HTMLIFrameElement;
  cardFrame.contentDocument!.open(); cardFrame.contentDocument!.write(cardFrame.srcdoc); cardFrame.contentDocument!.close();
  fireEvent.load(cardFrame);
  const bodyFrame = screen.getByTitle('chat.ghostCall.mailPreview') as HTMLIFrameElement;
  bodyFrame.contentDocument!.open(); bodyFrame.contentDocument!.write(bodyFrame.srcdoc); bodyFrame.contentDocument!.close();
  fireEvent.load(bodyFrame);

  const sendButton = cardFrame.contentDocument!.querySelector<HTMLButtonElement>(`[data-ghost-action="mail:send:${key}"]`)!;
  const run = bodyFrame.contentDocument!.querySelector<HTMLElement>('[data-cindy-mail-run]')!;
  const overhead = initialHtml.length - 'Hi'.length;
  const exactHtmlLimitText = 'b'.repeat(64000 - overhead);
  expect(exactHtmlLimitText.length).toBeLessThan(16000);

  run.textContent = exactHtmlLimitText;
  await act(async () => { fireEvent.input(run); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sendButton.disabled).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((dispatch.mock.calls[0][3] as Record<string, string>).bodyHtml.length).toBe(64000);

  dispatch.mockClear();
  run.textContent = exactHtmlLimitText + 'x';
  await act(async () => { fireEvent.input(run); });
  expect(screen.getByRole('alert').textContent).toBe('chat.ghostCall.mailBodyTooLong');
  expect(sendButton.disabled).toBe(true);
  await act(async () => { fireEvent.click(sendButton); });
  expect(dispatch).not.toHaveBeenCalled();

  run.textContent = exactHtmlLimitText;
  await act(async () => { fireEvent.input(run); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sendButton.disabled).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
});
