// @vitest-environment jsdom
import { render, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DeviceShareView } from '../../../../shared/deviceShare';
import { DeviceShareDraft, prepareSharedDraft, sharedRequest } from '../DeviceShareDraft';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const share: DeviceShareView = {
  shareId: 'grant', hostDeviceId: 'remote', deviceName: 'Remote', online: true,
  policy: { directories: ['/repo'], worktree: 'optional', maxPermissionMode: 'ask' },
};
const draft = { generation: 3, shareId: 'grant', deviceName: 'Remote', workingDir: '/alternate', useWorktree: true };
const clientId = '5dae147a-fd24-468d-b9ab-e38ad5169064';
const request = { shareId: 'grant', workingDir: '/alternate', useWorktree: true, permissionMode: 'ask' } as const;

describe('shared workspace preparation for native sessions', () => {
  it('keeps the selected root for nested plan tasks only after capability negotiation', () => {
    const current = { ...draft, projectRoot: '/repo', workingDir: '/repo/sub' };
    const server = { ...share, policy: { ...share.policy!, directories: ['/repo', '/other'] } };
    expect(sharedRequest(current, server, 'plan', true)).toBeNull();
    expect(sharedRequest(current, { ...server, projectContext: true }, 'plan', true))
      .toMatchObject({ projectRoot: '/repo', workingDir: '/repo/sub', permissionMode: 'plan' });
  });

  it.each([['linux', '/', '/sub'], ['win32', 'D:\\', 'D:\\sub']] as const)(
    'keeps the root separator and rejects traversal on %s', (platform, projectRoot, workingDir) => {
      const server: DeviceShareView = { ...share, platform, projectContext: true, policy: { ...share.policy!, directories: [projectRoot] } };
      const selected = { ...draft, projectRoot, workingDir };
      const onChange = vi.fn();
      const view = render(<DeviceShareDraft draft={selected} share={server} plan disabled={false} onChange={onChange} />);
      expect(view.getByRole('combobox').textContent).toContain(projectRoot);
      const field = view.getByRole('textbox') as HTMLInputElement;
      expect(field.value).toBe('sub');
      fireEvent.change(field, { target: { value: 'tools' } });
      expect(onChange).toHaveBeenLastCalledWith({ ...selected, workingDir: projectRoot + 'tools' });
      view.unmount();
      expect(sharedRequest(selected, server, 'plan', true)).toMatchObject({ projectRoot, workingDir });
      expect(sharedRequest({ ...selected, workingDir: workingDir + '/../secret' }, server, 'ask', false)).toBeNull();
    },
  );

  it('checks the guest grant, caps permissions and leaves remote directory validation to the host', () => {
    expect(sharedRequest(draft, share, 'bypassPermissions', false)).toEqual(request);
    expect(sharedRequest(draft, { ...share, platform: 'linux' }, 'ask', false)).toBeNull();
    expect(sharedRequest({ ...draft, workingDir: '/repo' }, { ...share, platform: 'linux' }, 'ask', false)?.workingDir).toBe('/repo');
    expect(sharedRequest(draft, { ...share, platform: 'win32' }, 'ask', false)).toEqual(request);
    expect(sharedRequest(draft, share, 'auto', false)).toEqual(request);
    expect(sharedRequest(draft, share, 'ask', true)).toBeNull();
    expect(sharedRequest({ ...draft, workingDir: '/repo' }, share, 'ask', true)).toEqual({
      ...request, workingDir: '/repo', useWorktree: false, permissionMode: 'plan',
    });
    expect(sharedRequest(draft, { ...share, shareId: 'other' }, 'ask', false)).toBeNull();
    expect(sharedRequest(draft, { ...share, online: false }, 'ask', false)).toBeNull();
    expect(sharedRequest(draft, undefined, 'ask', false)).toBeNull();
    expect(sharedRequest(draft, { ...share, policy: { ...share.policy!, worktree: 'required' } }, 'plan', false)).toBeNull();
  });

  it('binds the native session ID to the local staging directory without using a remote path locally', async () => {
    const localDir = 'C:/Cindy/device-share-workspaces/' + clientId;
    const api = { prepare: vi.fn().mockResolvedValue({
      workspaceId: 'a'.repeat(64), workingDir: '/repo/worktree', platform: 'linux', localDir,
    }) };
    expect(await prepareSharedDraft(api, request, clientId)).toBe(localDir);
    expect(api.prepare).toHaveBeenCalledWith({ ...request, clientId });
  });

  it.each([undefined, '/repo', '/device-share-workspaces/other', './device-share-workspaces/' + clientId])(
    'rejects a missing or mismatched native binding %s', async localDir => {
      const api = { prepare: vi.fn().mockResolvedValue({
        workspaceId: 'b'.repeat(64), workingDir: '/repo', platform: 'linux', localDir,
      }) };
      await expect(prepareSharedDraft(api, request, clientId)).rejects.toThrow('SHARED_WORKSPACE_UNAVAILABLE');
    });
});
