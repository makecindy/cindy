// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SendDeliveryTip, type SendDeliveryTipProps } from '@/components/new-chat/SendDeliveryTip';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/components/ui/popover', async () => {
  const React = await import('react');
  const OpenContext = React.createContext<{ open: boolean }>({ open: false });
  return {
    Popover: ({ children, open }: { children: React.ReactNode; open?: boolean }) =>
      React.createElement(OpenContext.Provider, { value: { open: open === true } }, children),
    PopoverAnchor: React.forwardRef<
      HTMLDivElement,
      React.HTMLAttributes<HTMLDivElement> & { asChild?: boolean; children?: React.ReactNode }
    >(function PopoverAnchor({ asChild: _asChild, children, ...props }, ref) {
      return React.createElement('div', { ...props, ref }, children);
    }),
    PopoverContent: React.forwardRef<
      HTMLDivElement,
      React.HTMLAttributes<HTMLDivElement> & {
        children?: React.ReactNode;
        side?: string;
        align?: string;
        sideOffset?: number;
        alignOffset?: number;
        collisionPadding?: number;
        onOpenAutoFocus?: unknown;
        onCloseAutoFocus?: unknown;
        onEscapeKeyDown?: unknown;
      }
    >(function PopoverContent(
      {
        children,
        side: _side,
        align: _align,
        sideOffset: _sideOffset,
        alignOffset: _alignOffset,
        collisionPadding: _collisionPadding,
        onOpenAutoFocus: _onOpenAutoFocus,
        onCloseAutoFocus: _onCloseAutoFocus,
        onEscapeKeyDown: _onEscapeKeyDown,
        ...props
      },
      ref,
    ) {
      const state = React.useContext(OpenContext);
      return state.open ? React.createElement('div', { ...props, ref }, children) : null;
    }),
  };
});

afterEach(() => {
  cleanup();
});

function renderTip(overrides: Partial<SendDeliveryTipProps> = {}) {
  const onSend = vi.fn();
  const onDefaultChange = vi.fn();
  const onAlternatePreviewChange = vi.fn();
  render(
    <SendDeliveryTip
      enabled
      defaultMode="auto"
      modifierSendsAlternate
      defaultSendsWithEnter
      platform="linux"
      onSend={onSend}
      onDefaultChange={onDefaultChange}
      onAlternatePreviewChange={onAlternatePreviewChange}
      {...overrides}
    >
      <button type="button">send</button>
    </SendDeliveryTip>,
  );
  fireEvent.contextMenu(screen.getByRole('button', { name: 'send' }));
  return { onSend, onDefaultChange, onAlternatePreviewChange };
}

function renderedRows(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>('.send-delivery-row')];
}

function glide(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.send-delivery-glide');
  expect(element).not.toBeNull();
  return element!;
}

describe('SendDeliveryTip delivery highlight', () => {
  it.each([
    ['auto', ['queue', 'steer', 'auto'], ['alternate', 'third', 'default']],
    ['queue', ['auto', 'steer', 'queue'], ['third', 'alternate', 'default']],
    ['steer', ['auto', 'queue', 'steer'], ['third', 'alternate', 'default']],
  ] as const)(
    'positions the glide on the hovered row in the rendered order for %s default',
    (defaultMode, expectedModes, expectedRows) => {
      renderTip({ defaultMode });
      const rows = renderedRows();
      expect(rows.map((row) => row.dataset.mode)).toEqual(expectedModes);
      expect(rows.map((row) => row.dataset.row)).toEqual(expectedRows);

      for (const [index, row] of rows.entries()) {
        fireEvent.pointerMove(row, { pointerType: 'mouse' });
        expect(glide().dataset.on).toBe(row.dataset.row);
        expect(glide().style.getPropertyValue('--send-delivery-glide-index')).toBe(String(index));
      }
    },
  );

  it('previews the alternate row at its rendered position while the modifier is held', () => {
    const { onAlternatePreviewChange } = renderTip({ defaultMode: 'auto' });
    const rows = renderedRows();
    const alternateRow = rows.find((row) => row.dataset.row === 'alternate')!;
    const defaultRow = rows.find((row) => row.dataset.row === 'default')!;
    expect(alternateRow.dataset.mode).toBe('queue');

    fireEvent.keyDown(window, { key: 'Control', ctrlKey: true });
    expect(glide().dataset.on).toBe('alternate');
    expect(glide().style.getPropertyValue('--send-delivery-glide-index')).toBe(String(rows.indexOf(alternateRow)));
    expect(onAlternatePreviewChange).toHaveBeenLastCalledWith(true);

    fireEvent.keyUp(window, { key: 'Control', ctrlKey: false });
    expect(glide().dataset.on).toBe('default');
    expect(glide().style.getPropertyValue('--send-delivery-glide-index')).toBe(String(rows.indexOf(defaultRow)));
    expect(onAlternatePreviewChange).toHaveBeenLastCalledWith(false);
  });

  it('sends the clicked delivery mode unchanged', () => {
    const { onSend } = renderTip({ defaultMode: 'auto' });
    const steerRow = renderedRows().find((row) => row.dataset.mode === 'steer')!;
    fireEvent.click(steerRow);
    expect(onSend).toHaveBeenCalledWith('steer');
  });

  it.each([
    ['auto', 'queue', 'newChat.sendDelivery.switchToQueue'],
    ['queue', 'steer', 'newChat.sendDelivery.switchToSteer'],
    ['steer', 'auto', 'newChat.sendDelivery.switchToAuto'],
  ] as const)(
    'previews and switches to the actual next default from %s',
    (defaultMode, nextDefault, switchLabel) => {
      const { onDefaultChange } = renderTip({ defaultMode });
      const swap = screen.getByRole('menuitem', { name: switchLabel });
      fireEvent.pointerEnter(swap, { pointerType: 'mouse' });

      const noted = renderedRows().filter((row) => row.dataset.note !== undefined);
      expect(noted.map((row) => row.dataset.mode)).toEqual([nextDefault]);
      expect(noted[0]!.querySelector('[data-layer="note"]')?.textContent)
        .toBe('newChat.sendDelivery.setDefault');

      fireEvent.click(swap);
      expect(onDefaultChange).toHaveBeenCalledWith(nextDefault);
    },
  );
});
