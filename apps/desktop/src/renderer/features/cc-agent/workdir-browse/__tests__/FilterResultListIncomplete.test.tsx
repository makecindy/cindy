// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { FilterResultList } from '../FilterResultList';

afterEach(cleanup);

it.each([[[]], [['visible.txt']]])('warns about skipped paths with files %j', (files) => {
  render(<FilterResultList files={files} truncated={false} skippedPaths isLoading={false} selectedPath={null} onSelectFile={() => {}} />);
  expect(screen.getByText('rightSidebar.fileBrowser.skippedPaths')).toBeTruthy();
});

it('does not warn when all paths were read', () => {
  render(<FilterResultList files={[]} truncated={false} isLoading={false} selectedPath={null} onSelectFile={() => {}} />);
  expect(screen.queryByText('rightSidebar.fileBrowser.skippedPaths')).toBeNull();
});
