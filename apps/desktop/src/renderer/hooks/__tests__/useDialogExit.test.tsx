// @vitest-environment jsdom
import * as Dialog from '@radix-ui/react-dialog';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { useDialogExit } from '../useDialogExit';

afterEach(cleanup);

function ReceiptLike() {
  const dialog = useDialogExit();
  const [preview, setPreview] = useState(false);
  return (
    <Dialog.Root modal={!preview} open={dialog.open} onOpenChange={(open) => { if (!open) dialog.close(() => undefined); }}>
      <Dialog.Portal>
        <Dialog.Overlay />
        <Dialog.Content
          onOpenAutoFocus={dialog.onOpenAutoFocus}
          onCloseAutoFocus={dialog.onCloseAutoFocus}
          onPointerDownOutside={(event) => event.preventDefault()}
          onFocusOutside={(event) => event.preventDefault()}
        >
          <Dialog.Title>This result</Dialog.Title>
          <button type="button" onClick={() => setPreview(true)}>file</button>
          {preview ? <button type="button" onClick={() => setPreview(false)}>close preview</button> : null}
          <button type="button" onClick={() => dialog.close(() => undefined)}>close</button>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>result</button>
      {open ? <ReceiptLike /> : null}
    </>
  );
}

describe('useDialogExit', () => {
  it('returns focus to the opener after a preview changes the dialog modality', async () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'result' });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(await screen.findByRole('button', { name: 'file' }));
    fireEvent.click(await screen.findByRole('button', { name: 'close preview' }));
    fireEvent.click(screen.getByRole('button', { name: 'close' }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'result' }));
    });
  });
});
