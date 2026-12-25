import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({ on: vi.fn(), removeListener: vi.fn() }));
vi.mock('electron', () => ({ ipcRenderer: ipc }));

import { createIpcFanOut } from '../ipcFanOut';

const source = fs.readFileSync(new URL('../preload.ts', import.meta.url), 'utf8');

describe('SkillHub local-state IPC subscriptions', () => {
  it('shares one IPC listener and removes it after HMR-style disposal', () => {
    const subscribe = createIpcFanOut('skillhub:local-state-changed');
    const oldStore = vi.fn();
    const composer = vi.fn();
    const disposeStore = subscribe(oldStore);
    const disposeComposer = subscribe(composer);
    expect(ipc.on).toHaveBeenCalledTimes(1);
    ipc.on.mock.calls[0][1]({});
    expect(oldStore).toHaveBeenCalledOnce();
    expect(composer).toHaveBeenCalledOnce();
    disposeStore();
    const newStore = vi.fn();
    const disposeNew = subscribe(newStore);
    ipc.on.mock.calls[0][1]({});
    expect(oldStore).toHaveBeenCalledOnce();
    expect(newStore).toHaveBeenCalledOnce();
    disposeComposer();
    disposeNew();
    expect(ipc.removeListener).toHaveBeenCalledWith('skillhub:local-state-changed', ipc.on.mock.calls[0][1]);
    expect(source).toContain("const fanOutSkillhubLocalStateChanged = createIpcFanOut('skillhub:local-state-changed')");
    expect(source).toContain('onLocalStateChanged: fanOutSkillhubLocalStateChanged');
  });
});
