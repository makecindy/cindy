// @vitest-environment jsdom
// Basis: Newly mounted GhostGrantConfirmCard must answer unclaimed Cmd/Ctrl+Enter and Escape in the focused split pane, yield to foreign controls, isolate inactive split panes, and bind decisions to pending.requestId.
// Coverage gap: GhostGrantConfirmCard had no component test for split-pane window shortcut isolation, unclaimed body-focus shortcuts, foreign-control yield, or requestId binding.
// Minimal failing input: Two mounted GhostGrantConfirmCard components across focused/unfocused SplitPaneFocusContext receiving window Cmd+Enter on document.body must only invoke the focused pane's onRespond with its bound requestId.
// Tier: unit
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

    // Newly mounted card replaces composer; unclaimed body keydown acts on the focused pane only.
    fireEvent.keyDown(document.body, { key: 'Enter', metaKey: true });
    expect(onRespondA).toHaveBeenCalledExactlyOnceWith('ghost-grant-a', { confirmed: true });
    expect(onRespondB).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onRespondA).toHaveBeenNthCalledWith(2, 'ghost-grant-a', { confirmed: false });
    expect(onRespondB).not.toHaveBeenCalled();

    // Shortcuts must yield when focus is inside an external editable control.
    const externalInput = screen.getByLabelText('external-search');
    fireEvent.keyDown(externalInput, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(externalInput, { key: 'Escape' });
    expect(onRespondA).toHaveBeenCalledTimes(2);
    expect(onRespondB).not.toHaveBeenCalled();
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
