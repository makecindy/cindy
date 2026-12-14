// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { GlobalDropImportListener } from '../GlobalDropImportListener';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/cindy-brain/importCindyFile', () => ({ importCindyFile: vi.fn() }));

function View() {
  const location = useLocation();
  return <>
    <Link to="/settings">Settings</Link>
    <output>{location.pathname}:{location.state?.workspaceTargetRequest?.workingDir}</output>
  </>;
}

function setup() {
  const classifyPath = vi.fn();
  const onOpenShareImport = vi.fn();
  vi.stubGlobal('electronAPI', {
    ghosts: { onInstallRequested: () => () => {}, peekPendingInstall: async () => null },
    getFilePath: (file: File) => '/drop/' + file.name,
    localDb: { sessionShare: { classifyPath } },
  });
  const view = render(
    <MemoryRouter>
      <GlobalDropImportListener onOpenShareImport={onOpenShareImport} />
      <View />
    </MemoryRouter>,
  );
  const drop = (name: string) => {
    const gate = Promise.withResolvers<{ kind: 'directory' | 'share' }>();
    classifyPath.mockReturnValueOnce(gate.promise);
    fireEvent.drop(document.body, { dataTransfer: { types: ['Files'], files: [new File([], name)] } });
    expect(classifyPath).toHaveBeenLastCalledWith({ path: '/drop/' + name });
    return (kind: 'directory' | 'share') => act(async () => gate.resolve({ kind }));
  };
  return { ...view, classifyPath, drop, onOpenShareImport };
}

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
});

it('keeps the newer directory when two classifications finish in reverse order', async () => {
  const { drop, classifyPath } = setup();
  const first = drop('first');
  const second = drop('second');
  await second('directory');
  expect(screen.getByRole('status').textContent).toBe('/cc-agent/new:/drop/second');
  await first('directory');
  expect(screen.getByRole('status').textContent).toBe('/cc-agent/new:/drop/second');
  expect(classifyPath).toHaveBeenCalledTimes(2);
});

it('does not take over a page the user opened while the folder was checked', async () => {
  const { drop } = setup();
  const finish = drop('project');
  fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
  await finish('directory');
  expect(screen.getByRole('status').textContent).toBe('/settings:');
});

it.each(['newer share', 'different account', 'unmount'] as const)(
  'ignores the old share import after %s',
  async action => {
    const { drop, onOpenShareImport, unmount } = setup();
    const finish = drop('first.cshare');
    if (action === 'newer share') {
      const next = drop('next.xdtshare');
      await next('share');
      expect(onOpenShareImport).toHaveBeenCalledExactlyOnceWith('/drop/next.xdtshare');
    }
    if (action === 'different account') setDataOwnerGeneration('second-account');
    if (action === 'unmount') unmount();
    await finish('share');
    expect(onOpenShareImport).not.toHaveBeenCalledWith('/drop/first.cshare');
  },
);
