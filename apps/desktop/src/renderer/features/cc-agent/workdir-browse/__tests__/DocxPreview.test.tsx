// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { parse } = vi.hoisted(() => ({ parse: vi.fn() }));
vi.mock('@/lib/docxPreview', async (load) => ({
  ...(await load<typeof import('@/lib/docxPreview')>()),
  parseDocxDocument: parse,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { DocxPreview } from '../DocxPreview';

afterEach(() => {
  cleanup();
  parse.mockReset();
});

describe('DocxPreview', () => {
  it('discards a result that resolves after the file changed', async () => {
    let resolveOld!: (doc: { html: string; size: number }) => void;
    parse.mockReturnValueOnce(
      new Promise<{ html: string; size: number }>((resolve) => {
        resolveOld = resolve;
      }),
    );
    const view = render(<DocxPreview filePath="/first.docx" size={20} mtimeMs={1} />);
    parse.mockResolvedValueOnce({ html: '<p>Second document</p>', size: 20 });
    view.rerender(<DocxPreview filePath="/second.docx" size={20} mtimeMs={1} />);
    expect(await screen.findByText('Second document')).toBeTruthy();
    await act(async () => {
      resolveOld({ html: '<p>Old document</p>', size: 20 });
    });
    expect(screen.queryByText('Old document')).toBeNull();
    expect(screen.getByText('Second document')).toBeTruthy();
  });

  it('does not read oversized files and shows a localized decoding error without parser details', async () => {
    const view = render(<DocxPreview filePath="/big.docx" size={11 * 1024 * 1024} mtimeMs={1} />);
    expect(screen.getByText('chat.textLightbox.oversizeBody')).toBeTruthy();
    expect(parse).not.toHaveBeenCalled();
    parse.mockRejectedValueOnce(new Error('private parser detail'));
    view.rerender(<DocxPreview filePath="/bad.docx" size={20} mtimeMs={1} />);
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'chat.textLightbox.unreadable',
    );
    expect(screen.queryByText('private parser detail')).toBeNull();
    parse.mockResolvedValueOnce({ html: '<p>Recovered document</p>', size: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.retry' }));
    expect(await screen.findByText('Recovered document')).toBeTruthy();
  });
});
