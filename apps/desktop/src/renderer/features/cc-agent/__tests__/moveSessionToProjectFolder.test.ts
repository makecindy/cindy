// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { pickMoveProjectFolder, registerProjectFolderForMove } from '../lib/moveSessionToProjectFolder';

const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 4 };
const FOLDER = '/Users/me/Unregistered';

interface HostOptions {
  hidden?: string[];
  platform?: string;
  picked?: string | null;
}

function installHost({
  hidden = [],
  platform = 'darwin',
  picked = FOLDER,
}: HostOptions = {}) {
  const grants = new Map<string, string>();
  const snapshot = {
    ...OWNER,
    pinnedOrderIsAuthoritative: false,
    pinnedOrder: [],
    hiddenProjectKeys: [...hidden],
    hiddenMainViewGhostIds: [],
  };
  const showOpenDirectory = vi.fn(async (params?: { projectGrantScope?: string }) => {
    if (picked === null) return { success: true, path: null };
    if (params?.projectGrantScope) grants.set(params.projectGrantScope, picked);
    return { success: true, path: picked };
  });
  const updateInfo = vi.fn(async (input: Record<string, unknown>) => {
    const path = String(input.projectKey).slice('local:'.length);
    const scope = typeof input.projectGrantScope === 'string' ? input.projectGrantScope : '';
    if (input.create !== true || grants.get(scope) !== path) {
      throw new Error('[WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED] Writable directory was not authorized by the system picker');
    }
    grants.delete(scope);
    return { ...snapshot, createdProjectKey: `local:${path}` };
  });
  Object.assign(window, {
    electronAPI: {
      platform,
      dialog: { showOpenDirectory },
      localDb: { projectAliases: { updateInfo } },
      sidebarSettings: {
        loadSnapshot: vi.fn(() => ({
          ...snapshot,
          hiddenProjectKeys: [...hidden],
        })),
      },
    },
  });
  return { grants, snapshot, showOpenDirectory, updateInfo };
}

beforeEach(() => {
  setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
});

afterEach(() => {
  vi.clearAllMocks();
  ownerTesting.reset();
});

it('registers an unregistered folder with the picker grant', async () => {
  const host = installHost();
  const picked = await pickMoveProjectFolder();
  expect(picked).toEqual({ workingDir: FOLDER, projectGrantScope: expect.any(String) });

  await expect(registerProjectFolderForMove(picked!)).resolves.toBe(true);
  expect(host.updateInfo).toHaveBeenCalledWith(expect.objectContaining({
    create: true,
    projectKey: `local:${FOLDER}`,
    field: 'profile',
    value: {},
    projectGrantScope: picked!.projectGrantScope,
    ...OWNER,
  }));
});

it('keeps a hidden project hidden and does not register it again', async () => {
  const host = installHost({ hidden: [`local:${FOLDER}`] });
  const picked = await pickMoveProjectFolder();

  await expect(registerProjectFolderForMove(picked!)).resolves.toBe(true);
  expect(host.updateInfo).not.toHaveBeenCalled();
  expect(host.snapshot.hiddenProjectKeys).toEqual([`local:${FOLDER}`]);
});

it('[platform: win32] normalizes separators before checking hidden projects', async () => {
  const host = installHost({
    platform: 'win32',
    picked: 'D:\\Work\\Project',
    hidden: ['local:d:/work/project'],
  });
  const picked = await pickMoveProjectFolder();
  expect(picked?.workingDir).toBe('D:/Work/Project');

  await expect(registerProjectFolderForMove(picked!)).resolves.toBe(true);
  expect(host.updateInfo).not.toHaveBeenCalled();
  expect(host.snapshot.hiddenProjectKeys).toEqual(['local:d:/work/project']);
});

it('returns null when the user cancels the folder picker', async () => {
  const host = installHost({ picked: null });
  await expect(pickMoveProjectFolder()).resolves.toBeNull();
  expect(host.updateInfo).not.toHaveBeenCalled();
});

it('returns false when the account changes during registration', async () => {
  const host = installHost();
  host.updateInfo.mockImplementationOnce(async () => {
    setDataOwnerGeneration('owner-2', 9);
    return { ...host.snapshot, createdProjectKey: `local:${FOLDER}` };
  });
  const picked = await pickMoveProjectFolder();

  await expect(registerProjectFolderForMove(picked!)).resolves.toBe(false);
});
