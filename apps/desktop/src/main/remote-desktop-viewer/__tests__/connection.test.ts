import { afterEach, describe, it, expect, vi } from 'vitest';
import { RemoteViewerConnection } from '../connection';
import * as fileTransport from '../../remote-desktop/desktopFilesTransportCore';
import { ViewerSafety, type ViewerClipboard } from '../safety';
import {
  ClipboardSync,
  remoteDesktopVideoSettingsWire,
  type RemoteDesktopRequest,
} from '@cindy/device-link';
import { DEFAULT_VIEWER_PREFERENCES } from '../../../shared/remoteDesktopViewer';

vi.mock('../../remote-desktop/fileClipboardCore', () => ({
  fileClipboardSupported: true,
  fileClipboard: async () => ({ version: '1', paths: [] }),
}));

function fixture() {
  let owner = 'account-a:1';
  const request = vi.fn(
    async (_target: string, request: RemoteDesktopRequest, check: () => void, _cancelWait?: AbortSignal): Promise<unknown> => {
      check();
      return request.op === 'start'
        ? { lease: 'lease-a', controlling: false, display: { id: 'screen' } }
        : { ok: true };
    },
  );
  const readClipboard = vi.fn(() => 'local text'),
    writeClipboard = vi.fn();
  const connection = new RemoteViewerConnection({
    owner: () => owner,
    request,
    readClipboard,
    writeClipboard,
  });
  connection.bind({ deviceId: 'computer-a', name: 'Computer' });
  connection.setActive(true);
  return {
    connection,
    request,
    readClipboard,
    writeClipboard,
    owner: (value: string) => {
      owner = value;
    },
  };
}
describe('standalone remote viewer authority', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  function syncFixture(focused: () => boolean, viewers: RemoteViewerConnection[] = [], lease = 'lease') {
    const stop = vi.fn();
    const clipboard: ViewerClipboard = {
      stop,
      version: async () => '1',
      read: async () => '',
      write: async () => '1',
    };
    const request = vi.fn(async (_target, message, check): Promise<unknown> => {
      check();
      if (message.op === 'capabilities') return { clipboardSync: true };
      if (message.op === 'start') return { lease, controlling: false };
      if (message.op === 'control') return { controlling: true };
      return { enabled: message.enabled };
    });
    const connection: RemoteViewerConnection = new RemoteViewerConnection({
      owner: () => 'owner',
      request,
      focused,
      siblingDesktops: device => viewers.filter(c => c !== connection && c.active && c.target?.deviceId === device),
      readClipboard: () => '',
      writeClipboard: () => {},
      preferences: () => ({ ...DEFAULT_VIEWER_PREFERENCES, clipboardSync: true }),
      clipboard,
    });
    viewers.push(connection);
    const enables = () =>
      request.mock.calls.filter(([, m]) => m.op === 'clipboardSync').map(([, m]) => m.enabled);
    const control = async (deviceId = 'target') => {
      connection.bind({ deviceId, name: 'Target' });
      connection.setActive(true);
      const generation = connection.generation;
      await connection.request(generation, { op: 'capabilities' });
      await connection.request(generation, { op: 'start', displayId: '1' });
      await connection.request(generation, { op: 'control', lease, enabled: true });
      return generation;
    };
    return { connection, request, enables, control, stop, clipboard };
  }
  it('blocks renderer-supplied file protocol requests even when the peer advertises transfers', async () => {
    const { connection, request } = fixture();
    const generation = connection.generation;
    request.mockResolvedValueOnce({ desktopFiles: true });
    await connection.request(generation, { op: 'capabilities' });
    await connection.request(generation, { op: 'start', displayId: '1' });
    const begin = { op: 'desktopFiles', action: 'begin', lease: 'lease-a',
      entries: [{ path: 'file', size: 1 }] } as const;
    expect(await connection.request(generation, { ...begin, entries: [...begin.entries] }))
      .toEqual({ ok: false, code: 'DESKTOP_UNAVAILABLE' });
    expect(request.mock.calls.some(([, req]) => req.op === 'desktopFiles')).toBe(false);
    await expect(connection.files(generation, 'paste')).rejects.toThrow();
    expect(await connection.files(generation, 'cancel')).toBe(false);
  });

  it('runs Mac clipboard sync under control and still sends a single manual paste', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    const tick = vi.spyOn(ClipboardSync.prototype, 'tick').mockResolvedValue(undefined);
    try {
      const { connection, request, enables, control, clipboard } = syncFixture(() => true);
      const read = vi.spyOn(clipboard, 'read').mockResolvedValue(JSON.stringify({ text: 'manual' }));
      request.mockResolvedValueOnce({ platform: 'darwin', clipboardSync: true, clipboardContent: true });
      const generation = await control();
      await connection.safety(generation);
      await connection.focusChanged();
      await connection.syncClipboard(generation);
      expect(enables()).toEqual([true]);
      expect(tick).toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      request.mockResolvedValueOnce({ id: 'test' });
      expect(await connection.clipboard(generation, 'paste')).toMatchObject({ ok: true });
      expect(read).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledWith(expect.any(Function), true);
      expect(request.mock.calls.map(([, m]) => m).filter(m => m.op === 'clipboardContent')
        .map(m => m.action)).toEqual(['begin', 'write', 'commit', 'cancel']);
      connection.deactivate();
    } finally {
      tick.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  const pasteScenarios = ['echo', 'large', 'rich echo', 'cleared local', 'new local', 'new remote', 'failed'];
  const recopyScenarios = [
    'recopy local', 'recopy remote', 'recopy on both', 'recopy before both polls',
    'version unavailable', 'early copy shortcut', 'early paste shortcut',
  ];
  const firstPollScenarios = ['first poll', 'before both polls', 'late window', ...recopyScenarios];
  it.each([
    ...pasteScenarios.map(scenario => ({ scenario, switchWindow: false })),
    ...[...pasteScenarios, 'during commit', 'in-flight sync', ...firstPollScenarios, 'other device']
      .map(scenario => ({ scenario, switchWindow: true })),
  ])(
    'keeps a manual Mac paste distinct from a real copy on the next sync: $scenario (switch: $switchWindow)',
    async ({ scenario, switchWindow }) => {
      const viewers: RemoteViewerConnection[] = [];
      const { connection, request, clipboard, control } = syncFixture(() => true, viewers);
      const sibling = syncFixture(() => true, viewers);
      const text = '格式🙂';
      let local = JSON.stringify({
        text, html: '<b>' + text + '</b>', rtf: 'x'.repeat(scenario === 'large' ? 70_000 : 1),
      });
      let localVersion = '1', remoteVersion = '1';
      let remote = scenario === 'rich echo' ? local : JSON.stringify({ text });
      const write = vi.fn(async () => '3');
      clipboard.read = async () => {
        if (scenario === 'cleared local' && localVersion === '2') throw new Error('CLIPBOARD_EMPTY');
        return local;
      };
      clipboard.version = async () => localVersion;
      clipboard.write = write;
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (target, message, check) => {
        check();
        if (message.op === 'capabilities')
          return { platform: 'darwin', clipboardSync: true, clipboardContent: true, clipboardInline: true };
        if (message.op === 'clipboardVersion') return { version: remoteVersion };
        if (message.op === 'clipboardContent') {
          if (message.action === 'begin') return { id: 'paste' };
          if (message.action === 'commit') {
            if (scenario === 'failed') throw new Error('DESKTOP_CLIPBOARD_CHANGED');
            if (scenario === 'cleared local') localVersion = '2';
            remoteVersion = '2';
            if (scenario === 'during commit') await sibling.connection.focusChanged();
          }
          if (message.action === 'copy') return { length: remote.length, data: remote };
          if (message.action === 'paste') return { version: '3' };
        }
        return original(target, message, check);
      });
      const generation = await control();
      if (!scenario.endsWith('before both polls')) await connection.safety(generation);
      if (switchWindow) {
        Object.assign(sibling.clipboard, clipboard);
        sibling.request.mockImplementation(request.getMockImplementation()!);
        if (scenario !== 'late window') {
          const siblingGeneration = await sibling.control(scenario === 'other device' ? 'other' : 'target');
          if (!firstPollScenarios.includes(scenario))
            await sibling.connection.safety(siblingGeneration);
        }
      }
      if (scenario === 'new remote') localVersion = '2';
      if (scenario === 'version unavailable')
        vi.spyOn(clipboard, 'version').mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'));
      const paste = vi.fn(() => connection.clipboard(generation, 'paste'));
      if (scenario === 'in-flight sync') {
        vi.spyOn(sibling.clipboard, 'version').mockImplementationOnce(async () => {
          void paste();
          return localVersion;
        });
        await sibling.connection.focusChanged();
      } else await paste();
      expect(paste).toHaveBeenCalledOnce();
      expect(await paste.mock.results[0].value).toMatchObject({ ok: scenario !== 'failed' });
      if (recopyScenarios.includes(scenario)) {
        const originalLocal = local;
        const next = JSON.stringify({ text: 'B' });
        const fromRemote = scenario === 'recopy remote' || scenario === 'early copy shortcut';
        if (!fromRemote) {
          remote = next;
          remoteVersion = '3';
        }
        if (fromRemote || scenario === 'recopy on both') {
          local = next;
          localVersion = '2';
        }
        if (scenario.endsWith('shortcut')) {
          await sibling.connection.syncClipboard(sibling.connection.generation, fromRemote ? 'copy' : 'paste');
        } else {
          await sibling.connection.focusChanged();
          expect(write).not.toHaveBeenCalled();
          if (fromRemote) remoteVersion = '4';
          else {
            local = originalLocal;
            localVersion = '3';
          }
          await sibling.connection.focusChanged();
        }
        const sends = sibling.request.mock.calls.map(([, m]) => m).filter(m => m.action === 'paste');
        if (fromRemote) {
          expect(write.mock.calls).toEqual([[remote, '2', expect.any(Function)]]);
          expect(sends).toEqual([]);
        } else {
          expect(sends).toMatchObject([{ sync: true, version: '3', data: originalLocal }]);
          expect(write).not.toHaveBeenCalled();
        }
        sibling.connection.deactivate();
        connection.deactivate();
        return;
      }
      if (scenario === 'new remote') remote = JSON.stringify({ text: 'new on Mac' });
      if (scenario === 'new remote' || scenario === 'failed') remoteVersion = '3';
      if (scenario === 'new local' || scenario === 'rich echo') {
        local = JSON.stringify({ text: 'new on Windows' });
        localVersion = '2';
      }
      if (scenario === 'late window') await sibling.control();
      if (switchWindow) await sibling.connection.focusChanged();
      else await connection.syncClipboard(generation);
      if (firstPollScenarios.includes(scenario)) {
        await connection.focusChanged();
        remoteVersion = '4';
        await sibling.connection.focusChanged();
        expect(write).not.toHaveBeenCalled();
        await connection.focusChanged();
      }
      const pastes = [...request.mock.calls, ...sibling.request.mock.calls]
        .map(([, m]) => m).filter(m => m.action === 'paste');
      if (scenario === 'new local' || scenario === 'rich echo') expect(pastes).toMatchObject([{ sync: true, data: local }]);
      else expect(pastes).toEqual([]);
      if (scenario === 'new remote' || scenario === 'failed' || scenario === 'other device')
        expect(write.mock.calls).toEqual([[remote, localVersion, expect.any(Function)]]);
      else expect(write).not.toHaveBeenCalled();
      if (scenario === 'cleared local') {
        remoteVersion = '3';
        await connection.focusChanged();
        expect(write.mock.calls).toEqual([[remote, '2', expect.any(Function)]]);
      }
      if (firstPollScenarios.includes(scenario)) {
        remote = JSON.stringify({ text: 'new on Mac' });
        remoteVersion = '5';
        await sibling.connection.focusChanged();
        expect(write.mock.calls).toEqual([[remote, localVersion, expect.any(Function)]]);
      }
      sibling.connection.deactivate();
      connection.deactivate();
    },
  );
  it.each(['enable', 'paste', 'failed write', 'revoked', 'handshake', 'chunked', 'same window', 'shortcut', 'file copy', 'file revoked'])(
    'orders Mac clipboard operations across monitors during %s',
    async scenario => {
      const viewers: RemoteViewerConnection[] = [];
      const first = syncFixture(() => true, viewers);
      const second = syncFixture(() => true, viewers);
      const events: string[] = [];
      let local = '1', remote = '1';
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      for (const viewer of [first, second]) {
        const original = viewer.request.getMockImplementation()!;
        viewer.clipboard.version = async () => local;
        viewer.clipboard.read = async () => '{"text":"new"}';
        viewer.request.mockImplementation(async (target, message, check) => {
          check();
          if (message.op === 'capabilities')
            return { platform: 'darwin', clipboardSync: true, clipboardContent: true, desktopFiles: true, clipboardInline: scenario !== 'chunked' };
          if (message.op === 'desktopFiles') {
            events.push(message.action);
            return { files: false };
          }
          if (message.op === 'clipboardVersion') return { version: remote };
          if (message.op === 'clipboardSync' && viewer === second) events.push('enable');
          if (viewer === first && (scenario === 'handshake' ? message.op === 'clipboardSync'
            : message.sync && (message.action === 'paste' || message.action === 'write'))) {
            events.push('busy');
            await pending;
            events.push('settled');
            if (scenario === 'failed write') throw new Error('DESKTOP_CLIPBOARD_CHANGED');
          }
          if (message.op === 'clipboardContent') {
            if (!message.sync) events.push(message.action);
            if (message.action === 'begin') return { id: 'transfer' };
            if (message.action === 'paste' || message.action === 'commit') {
              if (message.sync) events.push('synced');
              remote = '2';
              return { version: remote };
            }
          }
          return original(target, message, check);
        });
      }
      const a = await first.control(), b = await second.control();
      if (scenario !== 'handshake') {
        await first.connection.safety(a);
        local = '2';
      }
      const sync = first.connection.safety(a);
      await vi.waitFor(() => expect(events).toEqual(['busy']));
      const poll = ['enable', 'handshake', 'shortcut'].includes(scenario);
      const files = scenario.startsWith('file') ? second.connection.files(b, 'copy') : undefined;
      const paste = poll || files ? undefined : scenario === 'same window'
        ? first.connection.clipboard(a, 'paste') : second.connection.clipboard(b, 'paste');
      const shortcut = scenario === 'shortcut' ? second.connection.syncClipboard(b, 'copy') : undefined;
      if (!shortcut) await second.connection.focusChanged();
      if (scenario.endsWith('revoked')) await second.connection.deactivate();
      release();
      await sync;
      if (paste) expect(await paste).toMatchObject({ ok: scenario !== 'revoked' });
      if (files) {
        if (scenario === 'file revoked') await expect(files).rejects.toThrow('DESKTOP_STOPPED');
        else expect(await files).toBe(false);
      }
      if (shortcut) await shortcut;
      else if (poll) await second.connection.focusChanged();
      expect(events).toEqual([
        'busy', 'settled',
        ...(['failed write', 'handshake'].includes(scenario) ? [] : ['synced']),
        ...(poll ? ['enable'] : scenario.endsWith('revoked') ? [] : files ? ['offer'] : ['begin', 'write', 'commit', 'cancel']),
      ]);
      first.connection.deactivate();
      second.connection.deactivate();
    },
  );
  it.each(['copy', 'download'] as const)('excludes sibling Mac operations until a file %s probe settles', async action => {
    const viewers: RemoteViewerConnection[] = [];
    const first = syncFixture(() => true, viewers);
    const second = syncFixture(() => true, viewers);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const offer = vi.fn(async () => {
      await pending;
      return { files: false };
    });
    for (const viewer of [first, second]) {
      const original = viewer.request.getMockImplementation()!;
      viewer.request.mockImplementation(async (target, message, check) => {
        check();
        if (message.op === 'capabilities')
          return { platform: 'darwin', clipboardSync: true, clipboardContent: true, desktopFiles: true };
        if (message.op === 'desktopFiles') return offer();
        if (message.op === 'clipboardVersion') return { version: '1' };
        return original(target, message, check);
      });
    }
    const a = await first.control(), b = await second.control();
    const files = first.connection.files(a, action);
    try {
      await vi.waitFor(() => expect(offer).toHaveBeenCalledOnce());
      await second.connection.safety(b);
      expect(second.enables()).toEqual([]);
      await expect(second.connection.files(b, 'paste')).rejects.toThrow('DESKTOP_CLIPBOARD_BUSY');
      expect(await second.connection.clipboard(b, 'paste')).toMatchObject({ ok: false, code: 'DESKTOP_CLIPBOARD_BUSY' });
    } finally {
      release();
      await files;
    }
    await second.connection.safety(b);
    expect(second.enables()).toEqual([true]);
    first.connection.deactivate();
    second.connection.deactivate();
  });
  const versionScenarios = [
    { name: 'converged', changed: 'both', poll: true, copy: 'local' },
    { name: 'converged reverse', changed: 'both', poll: true, copy: 'remote' },
    { name: 'before poll', changed: 'both', poll: false, copy: 'local' },
    { name: 'background viewer', changed: 'both', poll: true, copy: 'local' },
    { name: 'matching versions', changed: 'none', poll: false, copy: 'echo' },
    { name: 'only local changed', changed: 'local', poll: false, copy: 'remote' },
    { name: 'only remote changed', changed: 'remote', poll: false, copy: 'local' },
  ];
  it.each([
    'inline', 'chunked', 'large', 'remove formatting', 'during write', 'reverse', 'failed', 'other device',
    'file paste', 'file copy', 'file download', 'file miss',
    ...versionScenarios.map(item => item.name),
  ])(
    'keeps an automatic Mac sync distinct from a new copy across monitor windows: %s',
    async scenario => {
      const viewers: RemoteViewerConnection[] = [];
      const first = syncFixture(() => true, viewers);
      const second = syncFixture(() => true, viewers);
      const text = scenario === 'large' ? 'a'.repeat(40 * 1024) : 'one';
      const rich = JSON.stringify({ text, html: '<b>' + text + '</b>', rtf: 'one' });
      const plain = JSON.stringify({ text });
      let local = scenario === 'reverse' ? plain : rich;
      let localVersion = '1', remoteVersion = '1', remote = scenario === 'reverse' ? rich : plain;
      const write = vi.fn(async () => (localVersion = '3'));
      const send = vi.fn(async () => {
        if (scenario === 'failed') throw new Error('DESKTOP_CLIPBOARD_CHANGED');
        remoteVersion = '3';
        if (scenario === 'during write') await second.connection.focusChanged();
        return { version: remoteVersion };
      });
      for (const viewer of [first, second]) {
        viewer.clipboard.version = async () => localVersion;
        viewer.clipboard.read = async () => local;
        viewer.clipboard.write = write;
        const original = viewer.request.getMockImplementation()!;
        viewer.request.mockImplementation(async (target, message, check) => {
          check();
          if (message.op === 'capabilities')
            return { platform: 'darwin', clipboardSync: true, clipboardInline: scenario !== 'chunked', desktopFiles: true };
          if (message.op === 'clipboardVersion') return { version: remoteVersion };
          if (message.op === 'clipboardContent') {
            if (message.action === 'begin') return { id: 'sync' };
            if (message.action === 'paste' || message.action === 'commit') return send();
            if (message.action === 'copy') return message.inline
              ? { length: remote.length, data: remote } : { length: remote.length, id: 'copy' };
            if (message.action === 'read') return { data: remote };
          }
          return original(target, message, check);
        });
      }
      await first.connection.safety(await first.control());
      if (scenario === 'reverse') remoteVersion = '2';
      else localVersion = '2';
      await second.connection.safety(await second.control(scenario === 'other device' ? 'other' : 'target'));
      await first.connection.focusChanged();
      if (scenario === 'large')
        expect(first.request.mock.calls.filter(([, m]) => m.action === 'write')).toHaveLength(2);
      if (scenario === 'failed') remoteVersion = '3';
      const writes = ['reverse', 'other device', 'failed'].includes(scenario) ? 1 : 0;
      const expectNoExtraWrite = async (viewer: RemoteViewerConnection) => {
        await viewer.focusChanged();
        expect(send).toHaveBeenCalledTimes(scenario === 'reverse' ? 0 : 1);
        expect(write).toHaveBeenCalledTimes(writes);
      };
      await expectNoExtraWrite(second.connection);
      const versions = versionScenarios.find(item => item.name === scenario);
      if (versions) {
        const next = JSON.stringify({ text: 'two' });
        if (versions.changed === 'both' || versions.changed === 'local') {
          local = next;
          localVersion = '4';
        }
        if (versions.changed === 'both' || versions.changed === 'remote') {
          remote = next;
          remoteVersion = '4';
        }
        if (versions.poll) await expectNoExtraWrite(second.connection);
        const active = scenario === 'background viewer' ? first : syncFixture(() => true, viewers);
        if (active !== first) {
          Object.assign(active.clipboard, first.clipboard);
          active.request.mockImplementation(first.request.getMockImplementation()!);
          await active.connection.safety(await active.control());
        }
        if (versions.copy === 'local') {
          local = rich;
          localVersion = '5';
        } else {
          remote = versions.changed === 'local' ? rich : plain;
          remoteVersion = '5';
        }
        await active.connection.focusChanged();
        expect(send).toHaveBeenCalledTimes(versions.copy === 'local' ? 2 : 1);
        expect(write).toHaveBeenCalledTimes(versions.copy === 'remote' ? 1 : 0);
        if (versions.copy === 'remote') expect(write).toHaveBeenCalledWith(remote, '4', expect.any(Function));
        if (active !== first) active.connection.deactivate();
        first.connection.deactivate();
        second.connection.deactivate();
        return;
      }
      if (scenario.startsWith('file ')) {
        const action = scenario === 'file copy' ? 'copy' : scenario === 'file download' ? 'download' : 'paste';
        const success = scenario !== 'file miss';
        const transfer = vi.spyOn(fileTransport, 'transferViewerFiles').mockResolvedValueOnce(success);
        try {
          expect(await first.connection.files(first.connection.generation, action)).toBe(success);
        } finally {
          transfer.mockRestore();
        }
        const changed = success && action !== 'download';
        if (changed) {
          localVersion = '4';
          remoteVersion = '4';
        }
        await expectNoExtraWrite(first.connection);
        await expectNoExtraWrite(second.connection);
        localVersion = '5';
        const copyingViewer = action === 'copy' ? second : first;
        await copyingViewer.connection.focusChanged();
        expect(send).toHaveBeenCalledTimes(changed ? 2 : 1);
        expect(write).not.toHaveBeenCalled();
      } else if (scenario === 'remove formatting') {
        local = plain;
        localVersion = '4';
        await second.connection.focusChanged();
        await first.connection.focusChanged();
        expect(second.request.mock.calls.map(([, m]) => m).filter(m => m.action === 'paste'))
          .toMatchObject([{ sync: true, version: '3', data: plain }]);
        expect(send).toHaveBeenCalledTimes(2);
        expect(write).not.toHaveBeenCalled();
      } else if (scenario !== 'failed' && scenario !== 'other device') {
        if (scenario === 'reverse') localVersion = '4';
        else remoteVersion = '4';
        await expectNoExtraWrite(second.connection);
        await expectNoExtraWrite(first.connection);
      }
      remote = JSON.stringify({ text: 'a real new copy' });
      remoteVersion = '5';
      await second.connection.focusChanged();
      expect(write).toHaveBeenCalledTimes(writes + 1);
      expect(write).toHaveBeenLastCalledWith(remote, expect.any(String), expect.any(Function));
      first.connection.deactivate();
      second.connection.deactivate();
    },
  );
  it.each((['local', 'remote'] as const).flatMap(source =>
    ['unchanged', 'target changed', 'view only'].map(state => ({ source, state })),
  ))('clears only the unchanged copy after switching Mac leases ($source source, $state)', async ({ source, state }) => {
    const viewers: RemoteViewerConnection[] = [];
    const first = syncFixture(() => true, viewers, 'first');
    const second = syncFixture(() => true, viewers, 'second');
    const target = source === 'local' ? 'remote' : 'local';
    const versions = { local: 1, remote: 1 };
    const cleared: string[] = [];
    let empty = false;
    const read = (side: keyof typeof versions) => {
      if (empty && side === source) throw new Error('CLIPBOARD_EMPTY');
      return JSON.stringify({ text: String(versions[side]) });
    };
    for (const viewer of [first, second]) {
      viewer.clipboard.version = async () => String(versions.local);
      viewer.clipboard.read = async () => read('local');
      viewer.clipboard.write = async () => String(++versions.local);
      viewer.clipboard.emptyIsCleared = () => true;
      viewer.clipboard.clear = async version => {
        cleared.push('local-' + version);
        return String(++versions.local);
      };
      const original = viewer.request.getMockImplementation()!;
      viewer.request.mockImplementation(async (device, message, check) => {
        check();
        if (message.op === 'capabilities')
          return { platform: 'darwin', clipboardSync: true, clipboardInline: true, clipboardClear: true, clipboardEmptyIsCleared: true };
        if (message.op === 'clipboardVersion') return { version: String(versions.remote) };
        if (message.op === 'clipboardContent') {
          if (message.action === 'copy') {
            const data = read('remote');
            return { data, length: data.length };
          }
          if (message.action === 'clear') cleared.push(message.lease + '-' + message.version);
          return { version: String(++versions.remote) };
        }
        return original(device, message, check);
      });
      await viewer.connection.safety(await viewer.control());
    }
    const controlFirst = (enabled: boolean) =>
      first.connection.request(first.connection.generation, { op: 'control', lease: 'first', enabled });
    for (const viewer of [first, second]) {
      if (viewer === second && state === 'view only') await controlFirst(false);
      versions[source]++;
      await viewer.connection.focusChanged();
      expect(versions[target]).toBe(versions[source]);
    }
    if (state === 'view only') await controlFirst(true);
    await first.connection.focusChanged();
    empty = true;
    versions[source]++;
    if (state === 'target changed') versions[target]++;
    await first.connection.focusChanged();
    const expected = target === 'local' ? 'local-3' : state === 'view only' ? 'second-3' : 'first-3';
    expect(cleared).toEqual(state === 'unchanged' ? [expected] : []);
    await second.connection.focusChanged();
    expect(cleared).toEqual(state === 'target changed' ? [] : [expected]);
    first.connection.deactivate();
    second.connection.deactivate();
  });
  it('keeps the computer sync on across focus changes: one last pass on blur, an immediate one on focus', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let focused = true;
    const tick = vi.spyOn(ClipboardSync.prototype, 'tick').mockResolvedValue(undefined);
    const { connection, enables, control, stop } = syncFixture(() => focused);
    try {
      const generation = await control();
      await connection.safety(generation);
      expect(tick).toHaveBeenCalledOnce();
      focused = false;
      await connection.focusChanged();
      expect(tick).toHaveBeenCalledTimes(2);
      expect(stop).not.toHaveBeenCalled();
      await connection.syncClipboard(generation);
      expect(tick).toHaveBeenCalledTimes(3);
      vi.setSystemTime(Date.now() + 1000);
      await connection.safety(generation);
      await connection.syncClipboard(generation);
      expect(tick).toHaveBeenCalledTimes(3);
      expect(enables()).toEqual([true]);
      focused = true;
      await connection.focusChanged();
      expect(tick).toHaveBeenCalledTimes(4);
      expect(enables()).toEqual([true]);
      connection.deactivate();
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      tick.mockRestore();
    }
  });
  it('a shortcut sync runs a fresh pass once the in-flight one settles, even if that one fails', async () => {
    let finish!: (error: Error) => void;
    const tick = vi
      .spyOn(ClipboardSync.prototype, 'tick')
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            finish = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const { connection, control } = syncFixture(() => true);
    try {
      const generation = await control();
      const pending = connection.safety(generation);
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      let synced = false;
      const sync = connection.syncClipboard(generation).then(() => {
        synced = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(synced).toBe(false);
      expect(tick).toHaveBeenCalledOnce();
      finish(new Error('DESKTOP_UNAVAILABLE'));
      await Promise.all([pending, sync]);
      expect(tick).toHaveBeenCalledTimes(2);
      await expect(connection.syncClipboard(generation + 1)).rejects.toThrow('DESKTOP_STOPPED');
    } finally {
      tick.mockRestore();
    }
  });
  it.each([true, false])(
    'a pass admitted with focused=%s survives blur and grace expiry',
    async (startFocused) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const snapshot = { privacyActive: false, notice: null, clipboardProgress: null };
      const captured: Array<Parameters<ViewerSafety['tick']>[0]> = [];
      let finish!: () => void;
      const tick = vi
        .spyOn(ViewerSafety.prototype, 'tick')
        .mockImplementationOnce(async (value) => {
          captured.push(value);
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return snapshot;
        })
        .mockImplementation(async (value) => {
          captured.push(value);
          return snapshot;
        });
      let focused = true;
      const { connection, control } = syncFixture(() => focused);
      try {
        const generation = await control();
        focused = startFocused;
        const pass = startFocused ? connection.safety(generation) : connection.focusChanged();
        await vi.waitFor(() => expect(captured).toHaveLength(1));
        expect(captured[0].clipboardCurrent()).toBe(true);
        focused = false;
        vi.setSystemTime(Date.now() + 1000);
        expect(captured[0].clipboardCurrent()).toBe(true);
        finish();
        await pass;
        await connection.safety(generation);
        expect(captured).toHaveLength(2);
        expect(captured[1].clipboardCurrent()).toBe(false);
      } finally {
        tick.mockRestore();
      }
    },
  );
  it('a paste racing a focus wakeup for the same idle pass waits for the fresh pass the focus started', async () => {
    let finishFirst!: () => void, finishSecond!: () => void;
    const tick = vi
      .spyOn(ClipboardSync.prototype, 'tick')
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishSecond = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    const { connection, control } = syncFixture(() => true);
    try {
      const generation = await control();
      const first = connection.safety(generation);
      await vi.waitFor(() => expect(finishFirst).toBeTypeOf('function'));
      const focus = connection.focusChanged();
      let synced = false;
      const sync = connection.syncClipboard(generation).then(() => {
        synced = true;
      });
      finishFirst();
      await first;
      await vi.waitFor(() => expect(finishSecond).toBeTypeOf('function'));
      await Promise.resolve();
      await Promise.resolve();
      expect(tick).toHaveBeenCalledTimes(2);
      expect(synced).toBe(false);
      finishSecond();
      await Promise.all([focus, sync]);
      expect(synced).toBe(true);
      expect(tick).toHaveBeenCalledTimes(2);
    } finally {
      tick.mockRestore();
    }
  });
  it.each(['finish', 'release', 'close'] as const)(
    'a delayed copy queued behind blur survives blur cleanup but respects %s',
    async (ending) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      let focused = true;
      const { connection, request, clipboard, control } = syncFixture(() => focused);
      let local = JSON.stringify({ text: 'before copy' });
      let remote = local;
      let remoteVersion = '1';
      clipboard.read = async () => local;
      const write = vi.fn(async (json: string) => {
        local = json;
        return '1';
      });
      clipboard.write = write;
      let blockVersion = false;
      let finishBlur!: (value: { version: string }) => void;
      const originalRequest = request.getMockImplementation()!;
      request.mockImplementation(async (target, message, check) => {
        check();
        if (message.op === 'capabilities') return { clipboardSync: true, clipboardInline: true };
        if (message.op === 'clipboardVersion') {
          if (blockVersion) {
            blockVersion = false;
            return new Promise((resolve) => {
              finishBlur = resolve;
            });
          }
          return { version: remoteVersion };
        }
        if (message.op === 'clipboardContent' && message.action === 'copy')
          return { length: remote.length, data: remote };
        return originalRequest(target, message, check);
      });
      const generation = await control();
      await connection.safety(generation);
      blockVersion = true;
      focused = false;
      const blur = connection.focusChanged();
      await vi.waitFor(() => expect(finishBlur).toBeTypeOf('function'));
      const sync = connection.syncClipboard(generation);
      await Promise.resolve();
      remoteVersion = '2';
      remote = JSON.stringify({ text: 'new remote copy' });
      let secondCurrent!: () => boolean;
      let finishCopy!: (version: string) => void;
      clipboard.version = (current) =>
        new Promise((resolve) => {
          secondCurrent = current;
          finishCopy = resolve;
        });
      finishBlur({ version: '1' });
      await vi.waitFor(() => expect(secondCurrent).toBeTypeOf('function'));
      try {
        expect(secondCurrent()).toBe(true);
        vi.setSystemTime(Date.now() + 1000);
        expect(secondCurrent()).toBe(true);
        if (ending === 'release')
          await connection.request(generation, { op: 'control', lease: 'lease', enabled: false });
        if (ending === 'close') connection.deactivate();
        expect(secondCurrent()).toBe(ending === 'finish');
      } finally {
        clipboard.version = async () => '1';
        finishCopy('1');
        await Promise.allSettled([blur, sync]);
      }
      if (ending === 'finish')
        expect(write).toHaveBeenCalledWith(remote, '1', expect.any(Function));
      else expect(write).not.toHaveBeenCalled();
    },
  );
  it.each(['target', 'owner'])(
    'does not block a new %s behind the old scope cleanup',
    async (changed) => {
      const current = fixture();
      let resolve!: (value: unknown) => void;
      let starts = 0;
      current.request.mockImplementation(async (_target, request, check) => {
        check();
        if (request.op === 'start' && ++starts === 1)
          return new Promise((done) => {
            resolve = done;
          });
        return request.op === 'start'
          ? { lease: 'new-lease', display: { id: 'screen' }, controlling: false }
          : {};
      });
      const old = current.connection.request(current.connection.generation, {
        op: 'start',
        displayId: 'screen',
      });
      if (changed === 'owner') current.owner('account-b:2');
      current.connection.bind({
        deviceId: changed === 'target' ? 'computer-b' : 'computer-a',
        name: 'New scope',
      });
      current.connection.setActive(true);
      const latest = await current.connection.request(current.connection.generation, {
        op: 'start',
        displayId: 'screen',
      });
      expect(latest).toMatchObject({ ok: true, result: { lease: 'new-lease' } });
      resolve({ lease: 'old-lease', display: { id: 'screen' }, controlling: false });
      expect(await old).toEqual({ ok: false, code: 'DESKTOP_STOPPED' });
      expect(current.connection.snapshot().active).toBe(true);
      const stops = current.request.mock.calls.filter(([, request]) => request.op === 'stop');
      if (changed === 'owner') expect(stops).toHaveLength(0);
      else
        expect(stops.map(([target, request]) => ({ target, request }))).toEqual([
          { target: 'computer-a', request: { op: 'stop', lease: 'old-lease' } },
        ]);
    },
  );
  it('view-only cannot read or write the local clipboard even when the renderer asks', async () => {
    const f = fixture();
    await f.connection.request(f.connection.generation, { op: 'start', displayId: 'screen' });
    for (const action of ['copy', 'paste'])
      expect(await f.connection.clipboard(f.connection.generation, action)).toEqual({
        ok: false,
        code: 'DESKTOP_VIEW_ONLY',
      });
    expect(f.readClipboard).not.toHaveBeenCalled();
    expect(f.writeClipboard).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('a control release discards a pending copy and a stale heartbeat cannot restore clipboard access', async () => {
    const f = fixture(),
      generation = f.connection.generation;
    await f.connection.request(generation, { op: 'start', displayId: 'screen' });
    f.request.mockResolvedValueOnce({ controlling: true });
    await f.connection.request(generation, { op: 'control', lease: 'lease-a', enabled: true });
    let copied!: (value: unknown) => void, heartbeat!: (value: unknown) => void;
    f.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          copied = resolve;
        }),
    );
    const copy = f.connection.clipboard(generation, 'copy');
    f.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          heartbeat = resolve;
        }),
    );
    const renewal = f.connection.request(generation, { op: 'heartbeat', lease: 'lease-a' });
    f.request.mockResolvedValueOnce({ controlling: false });
    await f.connection.request(generation, { op: 'control', lease: 'lease-a', enabled: false });
    heartbeat({ controlling: true });
    await renewal;
    copied({ text: 'stale remote text' });
    expect(await copy).toEqual({ ok: false, code: 'DESKTOP_VIEW_ONLY' });
    expect(f.writeClipboard).not.toHaveBeenCalled();
    expect(await f.connection.clipboard(generation, 'paste')).toEqual({
      ok: false,
      code: 'DESKTOP_VIEW_ONLY',
    });
    expect(f.readClipboard).not.toHaveBeenCalled();
  });
  it('keeps the legacy bitrate on forwarded offers so older hosts accept video settings', async () => {
    const f = fixture();
    await f.connection.request(f.connection.generation, { op: 'start', displayId: 'screen' });
    const generation = f.connection.generation;
    f.connection.beginMedia(generation, '1');
    f.request.mockImplementationOnce(async () => ({ sdp: 'answer' }));
    await f.connection.request(
      generation,
      {
        op: 'offer',
        lease: 'lease-a',
        sdp: 'offer',
        settings: remoteDesktopVideoSettingsWire({ fps: 60, quality: 'hd', audio: false }),
      },
      '1',
    );
    expect(f.request.mock.calls.at(-1)?.[1]).toMatchObject({
      op: 'offer',
      settings: { fps: 60, quality: 'hd', audio: false, bitrate: 20_000_000 },
    });
  });
  it('retires only the old offer on a media restart, then all outstanding reads on close', async () => {
    const { connection, request } = fixture();
    const generation = connection.generation;
    await connection.request(generation, { op: 'start', displayId: 'screen' });
    const lease = 'lease-a';
    const pending: AbortSignal[] = [];
    request.mockImplementation(async (_device, message, check, signal) => {
      check();
      if (message.op === 'stop') {
        expect(signal).toBeUndefined();
        return {};
      }
      if (!signal) throw new Error('NO_SIGNAL');
      pending.push(signal);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    connection.beginMedia(generation, '1');
    const offer = connection.request(generation, { op: 'offer', lease, sdp: 'offer' }, '1');
    const frame = connection.request(generation, { op: 'frame', lease });
    const heartbeat = connection.request(generation, { op: 'heartbeat', lease });
    connection.beginMedia(generation, '2');
    expect(pending.map((s) => s.aborted)).toEqual([true, false, false]);
    expect(await offer).toEqual({ ok: false, code: 'DESKTOP_VIDEO_STOPPED' });
    const next = connection.request(generation, { op: 'offer', lease, sdp: 'new' }, '2');
    connection.deactivate();
    expect(pending.map((s) => s.aborted)).toEqual([true, true, true, true]);
    expect(await Promise.all([frame, heartbeat, next])).toEqual(
      Array(3).fill({ ok: false, code: 'DESKTOP_STOPPED' }),
    );
    expect(request.mock.calls.at(-1)?.[1]).toEqual({ op: 'stop', lease });
  });
  it('ignores a late reply even when the underlying transport cannot cancel the old wait', async () => {
    const { connection, request } = fixture();
    const generation = connection.generation;
    await connection.request(generation, { op: 'start', displayId: 'screen' });
    connection.beginMedia(generation, '1');
    let finish!: (result: unknown) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const offer = connection.request(generation, { op: 'offer', lease: 'lease-a', sdp: 'offer' }, '1');
    connection.beginMedia(generation, '2');
    finish({ sdp: 'late' });
    expect(await offer).toEqual({ ok: false, code: 'DESKTOP_VIDEO_STOPPED' });
    expect(connection.peer(generation)).toBe('computer-a');
  });
  it('invalidates queued signaling after a newer media attempt without closing the lease', async () => {
    const f = fixture();
    await f.connection.request(f.connection.generation, { op: 'start', displayId: 'screen' });
    const generation = f.connection.generation;
    f.connection.beginMedia(generation, '1');
    let beforeSend!: () => void;
    f.request.mockImplementationOnce(async (_peer, _body, check) => {
      beforeSend = check;
      return { sdp: 'answer' };
    });
    await f.connection.request(generation, { op: 'offer', lease: 'lease-a', sdp: 'offer' }, '1');
    f.connection.beginMedia(generation, '2');
    expect(() => beforeSend()).toThrow('DESKTOP_VIDEO_STOPPED');
    expect(f.connection.snapshot().active).toBe(true);
    const count = f.request.mock.calls.length;
    expect(
      await f.connection.request(generation, { op: 'offer', lease: 'lease-a', sdp: 'old' }, '1'),
    ).toEqual({ ok: false, code: 'DESKTOP_VIDEO_STOPPED' });
    expect(f.request).toHaveBeenCalledTimes(count);
  });
  it('releases only its lease while another desktop link remains usable', async () => {
    const { connection, request } = fixture();
    await connection.request(connection.generation, { op: 'start', displayId: 'screen' });
    connection.setActive(false);
    expect(request.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      'computer-a',
      { op: 'stop', lease: 'lease-a' },
    ]);
    expect(
      (
        await connection.request(connection.generation, {
          op: 'input',
          lease: 'lease-a',
          sequence: 1,
          events: [{ kind: 'release' }],
        })
      ).ok,
    ).toBe(false);
    expect(connection.snapshot().resume).toBe(true);
  });
  it('retires a late successful start after the viewer closes', async () => {
    const { connection, request } = fixture();
    let finish!: (result: unknown) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = connection.request(connection.generation, { op: 'start', displayId: 'screen' });
    connection.setActive(false);
    finish({ lease: 'late-lease' });
    expect(await pending).toEqual({ ok: false, code: 'DESKTOP_STOPPED' });
    expect(request.mock.calls.at(-1)?.[1]).toEqual({ op: 'stop', lease: 'late-lease' });
  });
  it('cannot send a stale queued input or cleanup through a new account', async () => {
    const f = fixture();
    await f.connection.request(f.connection.generation, { op: 'start', displayId: 'screen' });
    const generation = f.connection.generation;
    let check!: () => void;
    f.request.mockImplementationOnce(async (_peer, _body, preSend) => {
      check = preSend;
      return null;
    });
    await f.connection.request(generation, { op: 'frame', lease: 'lease-a' });
    f.owner('account-b:2');
    expect(() => check()).toThrow('DESKTOP_STOPPED');
    const count = f.request.mock.calls.length;
    f.connection.deactivate();
    expect(f.request).toHaveBeenCalledTimes(count);
  });
  it('rejects other leases, password operations and arbitrary clipboard access', async () => {
    const { connection, request } = fixture();
    for (const message of [
      { op: 'input', lease: 'someone-else', sequence: 1, events: [] },
      { op: 'credential', version: 1, kind: 'prepare' },
      { op: 'clipboard', lease: 'someone-else', action: 'copy' },
    ])
      expect((await connection.request(connection.generation, message)).ok).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
  it('keeps native clipboard text out of the renderer and never replays uncertain pastes', async () => {
    const f = fixture();
    await f.connection.request(f.connection.generation, { op: 'start', displayId: 'screen' });
    f.request.mockResolvedValueOnce({ controlling: true });
    await f.connection.request(f.connection.generation, {
      op: 'control',
      lease: 'lease-a',
      enabled: true,
    });
    f.request.mockResolvedValueOnce({ text: 'remote text' });
    expect(await f.connection.clipboard(f.connection.generation, 'copy')).toEqual({
      ok: true,
      result: null,
    });
    expect(f.writeClipboard).toHaveBeenCalledWith('remote text');
    f.request.mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'));
    expect(await f.connection.clipboard(f.connection.generation, 'paste')).toEqual({
      ok: false,
      code: 'INVOKE_TIMEOUT',
    });
    expect(
      f.request.mock.calls.filter(([, r]) => r.op === 'clipboard' && r.action === 'paste'),
    ).toHaveLength(1);
  });
  it('tells an empty text-only clipboard apart from an oversized one', async () => {
    const f = fixture();
    await f.connection.request(f.connection.generation, { op: 'start', displayId: 'screen' });
    f.request.mockResolvedValueOnce({ controlling: true });
    await f.connection.request(f.connection.generation, {
      op: 'control',
      lease: 'lease-a',
      enabled: true,
    });
    const clipboard = (action: 'copy' | 'paste') =>
      f.connection.clipboard(f.connection.generation, action);
    f.request.mockResolvedValueOnce({ text: '' });
    expect(await clipboard('copy')).toEqual({ ok: false, code: 'CLIPBOARD_EMPTY' });
    f.request.mockResolvedValueOnce({ text: 'x'.repeat(16_385) });
    expect(await clipboard('copy')).toEqual({ ok: false, code: 'CLIPBOARD_TOO_LONG' });
    f.readClipboard.mockReturnValueOnce('');
    expect(await clipboard('paste')).toEqual({ ok: false, code: 'CLIPBOARD_EMPTY' });
    expect(f.writeClipboard).not.toHaveBeenCalled();
  });
});

it.each([true, false])(
  'explicit close honors lock-on-exit capability %s and cancels authentication before stopping',
  async (supported) => {
    const dispose = vi.fn();
    let finish!: () => void;
    const request = vi.fn(
      async (
        _target: string,
        message: RemoteDesktopRequest,
        check: () => void,
      ): Promise<unknown> => {
        check();
        if (message.op === 'capabilities') return { platform: 'darwin', lockOnExit: supported };
        if (message.op === 'start') return { lease: 'lease', controlling: false };
        if (message.op === 'stop') {
          expect(dispose).toHaveBeenCalledOnce();
          return new Promise<void>((resolve) => {
            finish = resolve;
          });
        }
        return {};
      },
    );
    const connection = new RemoteViewerConnection({
      owner: () => 'owner',
      request,
      readClipboard: () => '',
      writeClipboard: () => {},
      preferences: () => ({
        audio: true,
        idleTimeoutMinutes: 5,
        privacyScreen: false,
        hostMute: false,
        clipboardSync: false,
        lockOnExit: true,
        connectionRoute: 'auto',
        localIme: false,
        smartKeyMapping: true,
        captureSystemShortcuts: true,
      }),
      credentials: { dispose, run: vi.fn() },
    });
    connection.bind({ deviceId: 'target', name: 'Target' });
    connection.setActive(true);
    dispose.mockClear();
    const generation = connection.generation;
    await connection.request(generation, { op: 'capabilities' });
    await connection.request(generation, { op: 'start', displayId: 'screen' });
    const closed = connection.close(generation);
    expect(closed).toBeUndefined();
    expect(connection.active).toBe(false);
    expect(() => connection.check(generation)).toThrow('DESKTOP_STOPPED');
    expect(dispose).toHaveBeenCalledOnce();
    expect(request.mock.calls.at(-1)?.[1]).toEqual({
      op: 'stop',
      lease: 'lease',
      ...(supported ? { lockScreen: true } : {}),
    });
    finish();
    await closed;
  },
);

it('keeps explicit exit locking on a start reply that arrives after close and rebind', async () => {
  let finish!: (value: unknown) => void;
  const request = vi.fn(async (_device, message, check) => {
    check();
    if (message.op === 'capabilities') return { lockOnExit: true };
    if (message.op === 'start')
      return new Promise((resolve) => {
        finish = resolve;
      });
    return {};
  });
  const connection = new RemoteViewerConnection({
    owner: () => 'owner',
    request,
    readClipboard: () => '',
    writeClipboard: () => {},
    preferences: () => ({ ...DEFAULT_VIEWER_PREFERENCES, lockOnExit: true }),
  });
  connection.bind({ deviceId: 'old', name: 'Old' });
  connection.setActive(true);
  const generation = connection.generation;
  await connection.request(generation, { op: 'capabilities' });
  const pending = connection.request(generation, { op: 'start', displayId: 'screen' });
  connection.close(generation);
  connection.bind({ deviceId: 'new', name: 'New' });
  connection.setActive(true);
  finish({ lease: 'late-lease' });
  expect(await pending).toEqual({ ok: false, code: 'DESKTOP_STOPPED' });
  expect(request.mock.calls.at(-1)?.slice(0, 2)).toEqual([
    'old',
    { op: 'stop', lease: 'late-lease', lockScreen: true },
  ]);
  expect(connection.active).toBe(true);
});

it.each([false, true])(
  'returns the saved preference before a failed remote sync, enabled=%s',
  async (enabled) => {
    let fail!: (error: Error) => void;
    const sync = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    const request = vi.fn(async (_target, message, check) => {
      check();
      if (message.op === 'heartbeat') return sync;
      return message.op === 'start' ? { lease: 'lease' } : {};
    });
    const connection = new RemoteViewerConnection({
      owner: () => 'owner',
      request,
      readClipboard: () => '',
      writeClipboard: () => {},
      preferences: () => ({ ...DEFAULT_VIEWER_PREFERENCES, lockOnExit: !enabled }),
      savePreferences: async (_device, patch) => ({ ...DEFAULT_VIEWER_PREFERENCES, ...patch }),
    });
    connection.bind({ deviceId: 'target', name: 'Target' });
    connection.setActive(true);
    const generation = connection.generation;
    await connection.request(generation, { op: 'start', displayId: 'screen' });
    await expect(
      connection.preferences(generation, { lockOnExit: enabled }),
    ).resolves.toMatchObject({ lockOnExit: enabled });
    expect(request.mock.calls.at(-1)?.[1]).toMatchObject({ op: 'heartbeat', lockOnExit: enabled });
    fail(new Error('INVOKE_TIMEOUT'));
    await connection.request(generation, { op: 'heartbeat', lease: 'lease' });
    await expect(connection.preferences(generation)).resolves.toMatchObject({
      lockOnExit: enabled,
    });
    expect(request.mock.calls.at(-1)?.[1]).toMatchObject({ lockOnExit: enabled });
  },
);

it('sends the lock policy before a lease starts and immediately after changing the preference', async () => {
  const request = vi.fn(async (_target, message, check) => {
    check();
    return message.op === 'start' ? { lease: 'lease', controlling: false } : {};
  });
  const connection = new RemoteViewerConnection({
    owner: () => 'owner',
    request,
    readClipboard: () => '',
    writeClipboard: () => {},
    preferences: () => ({ ...DEFAULT_VIEWER_PREFERENCES, lockOnExit: true }),
    savePreferences: async (_device, patch) => ({ ...DEFAULT_VIEWER_PREFERENCES, ...patch }),
  });
  connection.bind({ deviceId: 'target', name: 'Target' });
  connection.setActive(true);
  const generation = connection.generation;
  await connection.request(generation, { op: 'start', displayId: 'screen' });
  expect(request.mock.calls.at(-1)?.[1]).toMatchObject({ op: 'start', lockOnExit: true });
  await connection.preferences(generation, { lockOnExit: false });
  expect(request.mock.calls.at(-1)?.[1]).toEqual({
    op: 'heartbeat',
    lease: 'lease',
    lockOnExit: false,
  });
  await connection.request(generation, { op: 'heartbeat', lease: 'lease' });
  expect(request.mock.calls.at(-1)?.[1]).toMatchObject({ lockOnExit: false });
});

it.each([false, true])(
  'keeps rich clipboard payloads in Main and cancels writes after control release %s',
  async (release) => {
    const content = JSON.stringify({ text: 'synthetic text', html: '<b>synthetic text</b>' });
    let finish!: (value: unknown) => void;
    const write = vi.fn(
      async (_json: string, _version: string | undefined, current: () => boolean) => {
        if (!current()) throw new Error('DESKTOP_STOPPED');
        return 'new-version';
      },
    );
    const request = vi.fn(
      async (
        _target: string,
        message: RemoteDesktopRequest,
        check: () => void,
      ): Promise<unknown> => {
        check();
        if (message.op === 'capabilities') return { clipboardContent: true };
        if (message.op === 'start') return { lease: 'lease', controlling: false };
        if (message.op === 'control') return { controlling: message.enabled };
        if (message.op === 'clipboardContent' && message.action === 'copy')
          return { id: 'transfer', length: content.length };
        if (message.op === 'clipboardContent' && message.action === 'read')
          return new Promise((resolve) => {
            finish = resolve;
          });
        return {};
      },
    );
    const connection = new RemoteViewerConnection({
      owner: () => 'owner',
      request,
      readClipboard: () => '',
      writeClipboard: vi.fn(),
      clipboard: { version: async () => 'version', read: async () => content, write },
    });
    connection.bind({ deviceId: 'target', name: 'Target' });
    connection.setActive(true);
    const generation = connection.generation;
    await connection.request(generation, { op: 'capabilities' });
    await connection.request(generation, { op: 'start', displayId: 'screen' });
    await connection.request(generation, { op: 'control', lease: 'lease', enabled: true });
    const copy = connection.clipboard(generation, 'copy');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    if (release)
      await connection.request(generation, { op: 'control', lease: 'lease', enabled: false });
    finish({ data: content });
    expect(await copy).toEqual(
      release ? { ok: false, code: 'DESKTOP_VIEW_ONLY' } : { ok: true, result: null },
    );
    if (release) expect(write).not.toHaveBeenCalled();
    else expect(write).toHaveBeenCalledWith(content, undefined, expect.any(Function));
  },
);

describe('remembered viewer resolution', () => {
  function memoryFixture() {
    const stored = new Map<string, unknown>();
    const saveResolution = vi.fn(async (device: string, display: string, value: unknown) => {
      stored.set(`${device}/${display}`, value);
    });
    const connection = new RemoteViewerConnection({
      owner: () => 'owner',
      request: async (_target, message, check) => {
        check();
        return message.op === 'capabilities'
          ? { displays: [{ id: 'screen', width: 1280, height: 720 }] }
          : {};
      },
      readClipboard: () => '',
      writeClipboard: () => {},
      resolution: (device, display) =>
        (stored.get(`${device}/${display}`) as ReturnType<
          NonNullable<ConstructorParameters<typeof RemoteViewerConnection>[0]['resolution']>
        >) ?? null,
      saveResolution,
    });
    connection.bind({ deviceId: 'computer-a', name: 'Computer' });
    connection.setActive(true);
    return { connection, saveResolution, stored };
  }

  it('binds the device in Main and only accepts monitors the target reported', async () => {
    const { connection, saveResolution } = memoryFixture();
    const generation = connection.generation;
    await expect(connection.resolution(generation, 'screen')).rejects.toThrow('INVALID_REQUEST');
    await connection.request(generation, { op: 'capabilities' });
    const fit = { kind: 'fit', width: 1920, height: 960 };
    await expect(connection.resolution(generation, 'screen', fit)).resolves.toEqual(fit);
    expect(saveResolution).toHaveBeenCalledWith('computer-a', 'screen', fit);
    await expect(connection.resolution(generation, 'screen')).resolves.toEqual(fit);
    await expect(connection.resolution(generation, 'other', fit)).rejects.toThrow(
      'INVALID_REQUEST',
    );
    const fixed = { kind: 'fixed', width: 1920, height: 1080 };
    await connection.resolution(generation, 'screen', fixed);
    await expect(connection.resolution(generation, 'screen')).resolves.toEqual(fixed);
    await connection.resolution(generation, 'screen', null);
    await expect(connection.resolution(generation, 'screen')).resolves.toBeNull();
  });

  it.each([
    { kind: 'fit', width: 4000, height: 2000 },
    { kind: 'fixed', width: 1200, height: 2561 },
    { kind: 'mode', modeId: '', width: 1920, height: 1080 },
    { kind: 'mode', modeId: 'hd', width: 1.5, height: 1080 },
    { kind: 'other', width: 1920, height: 1080 },
    'fit',
  ])('rejects a malformed remembered value %#', async (value) => {
    const { connection, saveResolution } = memoryFixture();
    await connection.request(connection.generation, { op: 'capabilities' });
    await expect(connection.resolution(connection.generation, 'screen', value)).rejects.toThrow(
      'INVALID_REQUEST',
    );
    expect(saveResolution).not.toHaveBeenCalled();
  });

  it('rejects a retired generation', async () => {
    const { connection } = memoryFixture();
    const generation = connection.generation;
    await connection.request(generation, { op: 'capabilities' });
    connection.setActive(false);
    await expect(connection.resolution(generation, 'screen')).rejects.toThrow();
  });
});

describe('requests carried by the viewer window’s media data channel', () => {
  function channelFixture(
    channelRequests = true,
    signalingContinuity = false,
    multiDisplay = false,
  ) {
    const relay = vi.fn(
      async (_target: string, message: RemoteDesktopRequest, check: () => void) => {
        check();
        if (message.op === 'capabilities')
          return { channelRequests, signalingContinuity, multiDisplay, clipboardText: true };
        if (message.op === 'start') return { lease: 'lease', controlling: false };
        if (message.op === 'control') return { controlling: message.enabled };
        if (message.op === 'switchDisplay')
          return { lease: 'lease', controlling: false, display: { id: message.displayId } };
        return { ok: true };
      },
    );
    const carried: { generation: number; id: string; request: RemoteDesktopRequest }[] = [];
    let accept = true;
    const connection = new RemoteViewerConnection({
      owner: () => 'owner',
      request: relay,
      readClipboard: () => 'local text',
      writeClipboard: () => {},
      channel: (generation, id, request) => {
        if (accept) carried.push({ generation, id, request });
        return accept;
      },
    });
    connection.bind({ deviceId: 'target', name: 'Target' });
    connection.setActive(true);
    const generation = connection.generation;
    const start = async () => {
      await connection.request(generation, { op: 'capabilities' });
      await connection.request(generation, { op: 'start', displayId: 'screen' });
    };
    const reply = (index: number, outcome: unknown) =>
      connection.channelReply(generation, carried[index].id, outcome);
    return {
      connection,
      relay,
      carried,
      generation,
      start,
      reply,
      refuse: () => {
        accept = false;
      },
    };
  }
  const relayed = (relay: ReturnType<typeof vi.fn>, op: string) =>
    relay.mock.calls.filter(([, message]) => (message as RemoteDesktopRequest).op === op).length;

  it('keeps Main’s control state and clipboard gate when control rides the channel', async () => {
    const f = channelFixture();
    await f.start();
    expect(f.carried).toEqual([]);
    const control = f.connection.request(f.generation, {
      op: 'control',
      lease: 'lease',
      enabled: true,
    });
    await vi.waitFor(() => expect(f.carried).toHaveLength(1));
    expect(f.carried[0].request).toEqual({ op: 'control', lease: 'lease', enabled: true });
    f.reply(0, { kind: 'result', value: { controlling: true } });
    await expect(control).resolves.toEqual({ ok: true, result: { controlling: true } });
    expect(relayed(f.relay, 'control')).toBe(0);
    await expect(f.connection.clipboard(f.generation, 'paste')).resolves.toEqual({
      ok: true,
      result: null,
    });
  });

  it('uses the relay only for requests the window did not send', async () => {
    const f = channelFixture();
    await f.start();
    const unsent = f.connection.request(f.generation, { op: 'displayModes', lease: 'lease' });
    await vi.waitFor(() => expect(f.carried).toHaveLength(1));
    f.reply(0, { kind: 'relay' });
    await expect(unsent).resolves.toMatchObject({ ok: true });
    expect(relayed(f.relay, 'displayModes')).toBe(1);
    const failed = f.connection.request(f.generation, {
      op: 'control',
      lease: 'lease',
      enabled: true,
    });
    await vi.waitFor(() => expect(f.carried).toHaveLength(2));
    f.reply(1, { kind: 'error', code: 'DESKTOP_INPUT_BUSY' });
    await expect(failed).resolves.toEqual({ ok: false, code: 'DESKTOP_INPUT_BUSY' });
    expect(relayed(f.relay, 'control')).toBe(0);
    f.refuse();
    await f.connection.request(f.generation, { op: 'displayModes', lease: 'lease' });
    expect(relayed(f.relay, 'displayModes')).toBe(2);
  });

  it('carries heartbeats only after the host advertises signaling continuity', async () => {
    const f = channelFixture(true, true);
    await f.start();
    const heartbeat = f.connection.request(f.generation, { op: 'heartbeat', lease: 'lease' });
    await vi.waitFor(() => expect(f.carried).toHaveLength(1));
    expect(f.carried[0].request).toMatchObject({ op: 'heartbeat', lease: 'lease' });
    f.reply(0, { kind: 'result', value: { controlling: false } });
    await expect(heartbeat).resolves.toMatchObject({ ok: true });
    expect(relayed(f.relay, 'heartbeat')).toBe(0);
  });

  it('never routes requests outside the channel list or to a host without support', async () => {
    const f = channelFixture();
    await f.start();
    await f.connection.request(f.generation, { op: 'heartbeat', lease: 'lease' });
    await f.connection.request(f.generation, {
      op: 'windowAction',
      lease: 'lease',
      action: 'list',
    });
    expect(f.carried).toEqual([]);
    const old = channelFixture(false);
    await old.start();
    await old.connection.request(old.generation, { op: 'displayModes', lease: 'lease' });
    expect(old.carried).toEqual([]);
  });

  it('settles carried requests as unknown when the viewer retires, and ignores late replies', async () => {
    const f = channelFixture();
    await f.start();
    const pending = f.connection.request(f.generation, { op: 'displayModes', lease: 'lease' });
    await vi.waitFor(() => expect(f.carried).toHaveLength(1));
    f.connection.setActive(false);
    await expect(pending).resolves.toMatchObject({ ok: false });
    expect(relayed(f.relay, 'displayModes')).toBe(0);
    expect(() => f.reply(0, { kind: 'result', value: [] })).toThrow();
  });

  it('falls back to signaling relay when channel switchDisplay returns INVALID_REQUEST or DESKTOP_CHANNEL_UNSUPPORTED', async () => {
    const f = channelFixture(true, false, true);
    await f.start();
    const invalid = f.connection.request(f.generation, {
      op: 'switchDisplay',
      lease: 'lease',
      displayId: 'second',
    });
    await vi.waitFor(() => expect(f.carried).toHaveLength(1));
    f.reply(0, { kind: 'error', code: 'INVALID_REQUEST' });
    await expect(invalid).resolves.toEqual({
      ok: true,
      result: { lease: 'lease', controlling: false, display: { id: 'second' } },
    });
    expect(relayed(f.relay, 'switchDisplay')).toBe(1);

    const unsupported = f.connection.request(f.generation, {
      op: 'switchDisplay',
      lease: 'lease',
      displayId: 'third',
    });
    await vi.waitFor(() => expect(f.carried).toHaveLength(2));
    f.reply(1, { kind: 'error', code: 'DESKTOP_CHANNEL_UNSUPPORTED' });
    await expect(unsupported).resolves.toEqual({
      ok: true,
      result: { lease: 'lease', controlling: false, display: { id: 'third' } },
    });
    expect(relayed(f.relay, 'switchDisplay')).toBe(2);
  });

  it('rejects malformed replies from the window', async () => {
    const f = channelFixture();
    await f.start();
    void f.connection.request(f.generation, { op: 'displayModes', lease: 'lease' });
    await vi.waitFor(() => expect(f.carried).toHaveLength(1));
    expect(() => f.reply(0, { kind: 'error', code: 'lowercase' })).toThrow('INVALID_REQUEST');
    expect(() => f.reply(0, { kind: 'other' })).toThrow('INVALID_REQUEST');
    expect(() => f.connection.channelReply(f.generation, 7, { kind: 'relay' })).toThrow(
      'INVALID_REQUEST',
    );
    expect(f.reply(0, { kind: 'relay' })).toBe(true);
    expect(f.reply(0, { kind: 'relay' })).toBe(false);
  });
});

describe('control granted with the lease (autoControl)', () => {
  it('records a grant from start or a display change like a control reply', async () => {
    const relay = vi.fn(
      async (_target: string, message: RemoteDesktopRequest, check: () => void) => {
        check();
        if (message.op === 'capabilities') return { autoControl: true, clipboardText: true };
        if (message.op === 'start')
          return { lease: 'lease', controlling: message.control === true, display: { id: 's' } };
        if (message.op === 'viewerDisplay')
          return { lease: 'lease', controlling: message.control === true, display: { id: 'v' } };
        return { ok: true };
      },
    );
    const connection = new RemoteViewerConnection({
      owner: () => 'owner',
      request: relay,
      readClipboard: () => 'local text',
      writeClipboard: () => {},
    });
    connection.bind({ deviceId: 'target', name: 'Target' });
    connection.setActive(true);
    const generation = connection.generation;
    await connection.request(generation, { op: 'capabilities' });
    await connection.request(generation, { op: 'start', displayId: 's', control: true });
    await expect(connection.clipboard(generation, 'paste')).resolves.toEqual({
      ok: true,
      result: null,
    });
    await connection.request(generation, {
      op: 'viewerDisplay',
      lease: 'lease',
      width: 1280,
      height: 640,
      control: true,
    });
    await expect(connection.clipboard(generation, 'paste')).resolves.toMatchObject({ ok: true });
    await connection.request(generation, { op: 'stop', lease: 'lease' });
    await connection.request(generation, { op: 'start', displayId: 's' });
    await expect(connection.clipboard(generation, 'paste')).resolves.toEqual({
      ok: false,
      code: 'DESKTOP_VIEW_ONLY',
    });
  });
});

describe('代输入 window view', () => {
  it('starts only the window view it was opened for, and keeps whole-desktop features off', async () => {
    const request = vi.fn(async (_target: string, message: RemoteDesktopRequest) => {
      if (message.op === 'capabilities')
        return {
          version: 1,
          enabled: true,
          canControl: true,
          platform: 'darwin',
          displays: [],
          handoffWindow: true,
          clipboardSync: true,
          privacyScreen: true,
          lockOnExit: true,
        };
      return { lease: 'lease-w', controlling: true, display: { id: '1', width: 800, height: 600 } };
    });
    const connection = new RemoteViewerConnection({
      owner: () => 'account-a:1',
      request,
      readClipboard: () => '',
      writeClipboard: () => {},
    });
    connection.bind({ deviceId: 'computer-a', name: 'Computer', handoff: 'req1' });
    connection.setActive(true);
    const { generation } = connection.snapshot();
    const caps = await connection.request(generation, { op: 'capabilities' });
    expect(caps.ok).toBe(true);
    for (const start of [
      { op: 'start', displayId: '1' },
      { op: 'start', displayId: '1', handoff: 'req2' },
    ])
      expect(await connection.request(generation, start)).toEqual({
        ok: false,
        code: 'DESKTOP_UNAVAILABLE',
      });
    expect(
      (await connection.request(generation, { op: 'start', displayId: '1', handoff: 'req1' })).ok,
    ).toBe(true);
    expect(request).toHaveBeenLastCalledWith(
      'computer-a',
      expect.objectContaining({ op: 'start', handoff: 'req1' }),
      expect.any(Function),
    );
    const safety = await connection.safety(generation);
    expect(safety.privacyActive).toBe(false);
    expect(request.mock.calls.map(([, message]) => message.op)).not.toContain('clipboardSync');
  });

  it('tracks isControlling and notifies onControlChanged across view-only, grant, heartbeat loss, and deactivate', async () => {
    let heartbeatControlling = true;
    const onControlChanged = vi.fn();
    const request = vi.fn(async (_target: string, message: RemoteDesktopRequest) => {
      if (message.op === 'start') return { lease: 'lease-1', controlling: false };
      if (message.op === 'control') return { lease: 'lease-1', controlling: message.enabled };
      if (message.op === 'heartbeat') return { lease: 'lease-1', controlling: heartbeatControlling };
      return {};
    });
    const connection = new RemoteViewerConnection({
      owner: () => 'account-a:1',
      request,
      readClipboard: () => '',
      writeClipboard: () => {},
      onControlChanged,
    });
    connection.bind({ deviceId: 'computer-a', name: 'Computer' });
    connection.setActive(true);
    const { generation } = connection.snapshot();

    await connection.request(generation, { op: 'start', displayId: '1' });
    expect(connection.isControlling).toBe(false);
    expect(onControlChanged).not.toHaveBeenCalled();

    await connection.request(generation, { op: 'control', lease: 'lease-1', enabled: true });
    expect(connection.isControlling).toBe(true);
    expect(onControlChanged).toHaveBeenCalledTimes(1);

    heartbeatControlling = false;
    await connection.request(generation, { op: 'heartbeat', lease: 'lease-1' });
    expect(connection.isControlling).toBe(false);
    expect(onControlChanged).toHaveBeenCalledTimes(2);

    await connection.request(generation, { op: 'control', lease: 'lease-1', enabled: true });
    expect(connection.isControlling).toBe(true);
    expect(onControlChanged).toHaveBeenCalledTimes(3);

    await connection.deactivate();
    expect(connection.isControlling).toBe(false);
    expect(onControlChanged).toHaveBeenCalledTimes(4);
  });
});

describe('device screen view', () => {
  it('starts only the device screen it was opened for and never acts on the computer', async () => {
    const request = vi.fn(async (_target: string, message: RemoteDesktopRequest) => {
      if (message.op === 'capabilities')
        return {
          version: 1,
          enabled: true,
          canControl: false,
          platform: 'darwin',
          displays: [{ id: '1', name: 'Display', width: 800, height: 600 }],
          liveScreens: true,
          clipboardSync: true,
          privacyScreen: true,
          lockOnExit: true,
          idleLock: true,
        };
      return { lease: 'lease-s', controlling: true, display: { id: 'live-screen:sim' } };
    });
    const credentials = { run: vi.fn(async () => ({})), dispose: vi.fn() };
    const connection = new RemoteViewerConnection({
      owner: () => 'account-a:1',
      request,
      readClipboard: () => '',
      writeClipboard: () => {},
      credentials: credentials as never,
    });
    const screen = { plugin: 'cindy-simulator', id: 'sim', pluginIdentity: 'cindy-simulator' };
    connection.bind({ deviceId: 'computer-a', name: 'Computer', screen });
    connection.setActive(true);
    const { generation } = connection.snapshot();
    expect((await connection.request(generation, { op: 'capabilities' })).ok).toBe(true);
    for (const start of [
      { op: 'start', displayId: '1' },
      { op: 'start', displayId: 'live-screen', screen: { ...screen, id: 'other' } },
      { op: 'start', displayId: 'live-screen', screen: { ...screen, pluginIdentity: undefined } },
      { op: 'start', displayId: 'live-screen', screen: { ...screen, pluginIdentity: '_ns__acme__cindy-simulator' } },
    ])
      expect(await connection.request(generation, start)).toEqual({
        ok: false,
        code: 'DESKTOP_UNAVAILABLE',
      });
    const start = { op: 'start', displayId: 'live-screen', screen };
    expect((await connection.request(generation, start)).ok).toBe(true);
    expect(request).toHaveBeenLastCalledWith('computer-a', start, expect.any(Function));
    await connection.safety(generation);
    expect(request.mock.calls.map(([, message]) => message.op)).not.toContain('clipboardSync');
    await expect(connection.credential(generation, 'unlock', undefined)).rejects.toThrow(
      'CREDENTIAL_UNAVAILABLE',
    );
    expect(credentials.run).not.toHaveBeenCalled();
    connection.close(generation);
    await vi.waitFor(() =>
      expect(request).toHaveBeenLastCalledWith(
        'computer-a',
        { op: 'stop', lease: 'lease-s' },
        expect.any(Function),
      ),
    );
  });
});

it.each([true, false])('negotiates idle protection only for capable hosts: %s', async (supported) => {
  let preferences = { ...DEFAULT_VIEWER_PREFERENCES };
  const request = vi.fn(async (_target, message, check): Promise<unknown> => {
    check();
    if (message.op === 'capabilities') return { idleLock: supported };
    if (message.op === 'start') return { lease: 'lease', controlling: false };
    return {};
  });
  const connection = new RemoteViewerConnection({
    owner: () => 'owner', request, readClipboard: () => '', writeClipboard: () => {},
    preferences: () => preferences,
    savePreferences: async (_device, patch) => (preferences = { ...preferences, ...patch }),
  });
  connection.bind({ deviceId: 'host', name: 'Computer' });
  connection.setActive(true);
  const generation = connection.generation;
  await connection.request(generation, { op: 'capabilities' });
  await connection.request(generation, { op: 'start', displayId: '1' });
  expect(request.mock.calls.at(-1)?.[1].idleTimeoutMinutes).toBe(supported ? 5 : undefined);
  await connection.preferences(generation, { idleTimeoutMinutes: 1 });
  expect(request.mock.calls.at(-1)?.[1].idleTimeoutMinutes).toBe(supported ? 1 : undefined);
  connection.deactivate();
});

it('preserves active safety state when switching connectionRoute', async () => {
  let preferences = { ...DEFAULT_VIEWER_PREFERENCES, privacyScreen: true };
  const request = vi.fn(async (_target, message, check): Promise<unknown> => {
    check();
    if (message.op === 'capabilities') return { privacyScreen: true };
    if (message.op === 'start') return { lease: 'lease', controlling: true };
    if (message.op === 'privacyScreen') return { enabled: true };
    return { controlling: true };
  });
  const connection = new RemoteViewerConnection({
    owner: () => 'owner',
    request,
    readClipboard: () => '',
    writeClipboard: () => {},
    preferences: () => preferences,
    savePreferences: async (_device, patch) => (preferences = { ...preferences, ...patch }),
  });
  connection.bind({ deviceId: 'host', name: 'Computer' });
  connection.setActive(true);
  const generation = connection.generation;
  await connection.request(generation, { op: 'capabilities' });
  await connection.request(generation, { op: 'start', displayId: '1', control: true });
  expect(await connection.safety(generation)).toMatchObject({ privacyActive: true });
  expect(request.mock.calls.filter(([, m]) => m.op === 'privacyScreen')).toHaveLength(1);

  await connection.preferences(generation, { connectionRoute: 'direct' });
  expect(await connection.safety(generation)).toMatchObject({ privacyActive: true });
  expect(request.mock.calls.filter(([, m]) => m.op === 'privacyScreen')).toHaveLength(1);
  connection.deactivate();
});
