// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ProjectDirectoriesEditor } from '../ProjectDirectoriesEditor';

afterEach(cleanup);

it('adds a typed directory only after the input method has committed its text', () => {
  const onChange = vi.fn();
  render(
    <ProjectDirectoriesEditor mainDirectory="/srv/main" copied={false} onCopy={vi.fn()} value={[]}
      onChange={onChange} disabled={false} local={false} projectGrantScope="project" />,
  );
  fireEvent.click(screen.getByRole('button', { name: /addDirectory/ }));
  const input = screen.getByLabelText('projectSettings.directoryPath') as HTMLInputElement;

  fireEvent.change(input, { target: { value: '/srv/xiang mu' } });
  expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
  expect(input.value).toBe('/srv/xiang mu');

  fireEvent.change(input, { target: { value: '/srv/项目' } });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
  expect(onChange).toHaveBeenCalledOnce();
  expect(onChange.mock.calls[0][0]).toEqual([expect.objectContaining({ path: '/srv/项目' })]);
});
