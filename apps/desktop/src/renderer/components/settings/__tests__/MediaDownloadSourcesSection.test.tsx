// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { host?: string }) => (values?.host ? `${key}:${values.host}` : key),
}) }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));

import { MediaDownloadSourcesSection } from '../MediaDownloadSourcesSection';

const P = 'settings.mediaDownloadSources';
const api = {
  mediaDownloadSourcesGet: vi.fn(),
  mediaDownloadSourcesAdd: vi.fn(),
  mediaDownloadSourcesRemove: vi.fn(),
};
const field = () => screen.getByLabelText<HTMLInputElement>(`${P}.inputLabel`);
const submit = (value: string) => {
  fireEvent.change(field(), { target: { value } });
  fireEvent.click(screen.getByText(`${P}.add`));
};

describe('MediaDownloadSourcesSection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.mediaDownloadSourcesGet.mockResolvedValue({ hosts: ['saved.example.com'] });
    vi.stubGlobal('electronAPI', { maker: api });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('adds the domain of a pasted link and clears the field', async () => {
    api.mediaDownloadSourcesAdd.mockResolvedValue({ hosts: ['saved.example.com', 'img.example.com'] });
    render(<MediaDownloadSourcesSection />);
    await screen.findByText('saved.example.com');
    submit('https://img.example.com/a.png?sig=1');
    await screen.findByText('img.example.com');
    expect(api.mediaDownloadSourcesAdd).toHaveBeenCalledWith('img.example.com');
    expect(field().value).toBe('');
  });

  it.each([['127.0.0.1', 'invalid'], ['SAVED.example.com', 'duplicate']])(
    'explains why %s is not added', async (value, reason) => {
      render(<MediaDownloadSourcesSection />);
      await screen.findByText('saved.example.com');
      submit(value);
      expect(screen.getByRole('alert').textContent).toBe(`${P}.errors.${reason}`);
      expect(api.mediaDownloadSourcesAdd).not.toHaveBeenCalled();
    });

  it('removes a domain', async () => {
    api.mediaDownloadSourcesRemove.mockResolvedValue({ hosts: [] });
    render(<MediaDownloadSourcesSection />);
    fireEvent.click(await screen.findByLabelText(`${P}.removeHost:saved.example.com`));
    await waitFor(() => expect(screen.queryByText('saved.example.com')).toBeNull());
  });

  it('keeps the draft when saving fails', async () => {
    api.mediaDownloadSourcesAdd.mockRejectedValue(new Error('disk'));
    render(<MediaDownloadSourcesSection />);
    await screen.findByText('saved.example.com');
    submit('img.example.com');
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(`${P}.saveFailed`));
    expect(field().value).toBe('img.example.com');
  });

  it('offers a retry when the list cannot be loaded', async () => {
    api.mediaDownloadSourcesGet.mockRejectedValueOnce(new Error('unavailable'));
    render(<MediaDownloadSourcesSection />);
    fireEvent.click(await screen.findByText(`${P}.retry`));
    await screen.findByText('saved.example.com');
  });
});
