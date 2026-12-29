// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SplitPaneFocusContext } from '../splitPaneFocus';
import { GhostGrantConfirmCard } from '../GhostGrantConfirmCard';
import type { PendingGhostGrantConfirm } from '@/lib/makerChatStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function makeGrant(requestId: string): PendingGhostGrantConfirm {
  return {
    requestId,
    ghostId: 'cindy-github',
    ghostName: 'GitHub',
    lane: 'attachments',
    items: [{ name: `${requestId}.png`, absPath: `/Users/me/${requestId}.png`, size: 1024 }],
  };
}

afterEach(() => {
  cleanup();
});

describe('GhostGrantConfirmCard', () => {
  it('lets the card shrink and actions wrap while preserving full paths and both responses', () => {
    const pending = makeGrant('narrow');
    const name = 'report.pdf';
    pending.items = ['drafts', 'final'].map((folder) => ({
      name,
      absPath: `/Demo/${'collection/'.repeat(12)}${folder}/${name}`,
      size: 1024,
    }));
    const onRespond = vi.fn();
    render(<GhostGrantConfirmCard pending={pending} onRespond={onRespond} />);

    expect(screen.getByRole('group').classList.contains('min-w-0')).toBe(true);
    for (const item of pending.items) {
      expect(screen.getByTitle(item.absPath).textContent).toBe(item.absPath);
    }
    const deny = screen.getByRole('button', { name: /ghostGrant\.confirm\.deny/ });
    const allow = screen.getByRole('button', { name: /ghostGrant\.confirm\.allow/ });
    expect(allow.parentElement?.classList.contains('flex-wrap')).toBe(true);
    fireEvent.click(deny);
    fireEvent.click(allow);
    expect(onRespond.mock.calls).toEqual([
      ['narrow', { confirmed: false }],
      ['narrow', { confirmed: true }],
    ]);
  });

  it('handles unclaimed shortcuts on the newly mounted focused pane only and binds pending.requestId', () => {
    const onRespondA = vi.fn();
    const onRespondB = vi.fn();
    render(
      <div>
        <SplitPaneFocusContext.Provider value={true}>
          <GhostGrantConfirmCard pending={makeGrant('ghost-grant-a')} onRespond={onRespondA} />
        </SplitPaneFocusContext.Provider>
        <SplitPaneFocusContext.Provider value={false}>
          <GhostGrantConfirmCard pending={makeGrant('ghost-grant-b')} onRespond={onRespondB} />
        </SplitPaneFocusContext.Provider>
        <input aria-label="external-search" />
      </div>,
    );

    fireEvent.keyDown(document.body, { key: 'Enter', metaKey: true });
    expect(onRespondA).toHaveBeenCalledExactlyOnceWith('ghost-grant-a', { confirmed: true });
    expect(onRespondB).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onRespondA).toHaveBeenNthCalledWith(2, 'ghost-grant-a', { confirmed: false });
    expect(onRespondB).not.toHaveBeenCalled();

    const externalInput = screen.getByLabelText('external-search');
    fireEvent.keyDown(externalInput, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(externalInput, { key: 'Escape' });
    expect(onRespondA).toHaveBeenCalledTimes(2);
    expect(onRespondB).not.toHaveBeenCalled();
  });

  it('says the files are on the controller only for SSH tasks', () => {
    const pending = makeGrant('ssh');
    const { rerender } = render(<GhostGrantConfirmCard pending={pending} onRespond={vi.fn()} sshTask />);
    expect(screen.getByText('ghostGrant.confirm.sshLocalFiles')).toBeTruthy();
    rerender(<GhostGrantConfirmCard pending={pending} onRespond={vi.fn()} />);
    expect(screen.queryByText('ghostGrant.confirm.sshLocalFiles')).toBeNull();
  });

  it('ignores shortcuts while submitting', () => {
    const onRespond = vi.fn();
    render(
      <SplitPaneFocusContext.Provider value={true}>
        <GhostGrantConfirmCard
          pending={{ ...makeGrant('ghost-grant-busy'), submitting: true }}
          onRespond={onRespond}
        />
      </SplitPaneFocusContext.Provider>,
    );

    fireEvent.keyDown(document.body, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('ignores window shortcuts and hides shortcut hint when shortcutsEnabled is false or readOnly is true', () => {
    const onRespond = vi.fn();
    const { rerender } = render(
      <GhostGrantConfirmCard
        pending={makeGrant('ghost-grant-inactive')}
        onRespond={onRespond}
        shortcutsEnabled={false}
      />,
    );

    expect(screen.queryByText(/⌘↵|Ctrl\+Enter/)).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onRespond).not.toHaveBeenCalled();

    rerender(
      <GhostGrantConfirmCard
        pending={makeGrant('ghost-grant-readonly')}
        onRespond={onRespond}
        readOnly
      />,
    );
    expect(screen.queryByText(/⌘↵|Ctrl\+Enter/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /ghostGrant\.confirm\.allow/ }));
    fireEvent.keyDown(document.body, { key: 'Enter', metaKey: true });
    expect(onRespond).not.toHaveBeenCalled();
  });
});
