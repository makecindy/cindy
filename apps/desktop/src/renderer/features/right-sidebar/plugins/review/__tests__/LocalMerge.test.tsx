// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LocalMerge } from '../LocalMerge';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

it('requires selection and confirmation, lets users cancel and retry stale previews', async () => {
  const preview = vi.fn().mockResolvedValue({ kind: 'ready', target: 'main', source: 'task',
    sourceOid: 'abcdef12', targetOid: '12345678', commits: 1, files: 1, lease: 'lease' });
  const merge = vi.fn().mockResolvedValueOnce({ kind: 'stale' }).mockResolvedValue({ kind: 'merged' });
  const refresh = vi.fn();
  render(<LocalMerge sessionId="s" targets={['main']} preview={preview} merge={merge} refresh={refresh} />);
  const button = (name: string) => screen.findByRole('button', { name: new RegExp(name + '$') });
  expect(preview).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'main' } });
  fireEvent.click(await button('preview'));
  await screen.findByText(/abcdef12/);
  fireEvent.click(await button('forceCancel'));
  expect(merge).not.toHaveBeenCalled();
  fireEvent.click(await button('preview'));
  fireEvent.click(await button('confirm'));
  await screen.findByText(/\.stale$/);
  expect(merge).toHaveBeenCalledWith({ sessionId: 's', target: 'main', lease: 'lease' });
  fireEvent.click(await button('preview'));
  fireEvent.click(await button('confirm'));
  await screen.findByText(/\.merged$/);
  expect(refresh).toHaveBeenCalledTimes(1);
});
