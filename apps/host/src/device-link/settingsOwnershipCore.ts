import type { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { refuseDesktopOwnedSetting } from './desktop-owned-settings.ts';

type SettingsStore = ReturnType<typeof createDeviceLinkSettingsStore>;

export type DesktopSettingsWitness = Readonly<{ pid: number }>;
export type SettingsOwnershipState = 'host' | 'handing-over' | 'desktop' | 'fenced';
export type SettingsRelease = 'normal' | 'abnormal';

export interface SettingsOwnershipPorts {
  reread(): void;
  desktopGone(witness: DesktopSettingsWitness): boolean;
}

export interface SettingsHandover {
  readonly drained: Promise<void>;
  confirm(): void;
  release(how: SettingsRelease): void;
}

function busy(): never {
  return refuseDesktopOwnedSetting();
}

export function createSettingsOwnership(ports: SettingsOwnershipPorts) {
  let state: SettingsOwnershipState = 'host';
  let witness: DesktopSettingsWitness | undefined;
  let holder: symbol | undefined;
  let released = false;
  let writes = 0;
  let idle: PromiseWithResolvers<void> | undefined;

  function restore() {
    holder = undefined;
    try {
      ports.reread();
    } catch {
      state = 'fenced';
      released = true;
      return;
    }
    state = 'host';
    witness = undefined;
    released = false;
  }

  function restoreWhenIdle() {
    if (!writes) return restore();
    state = 'fenced';
    holder = undefined;
    released = true;
  }

  function settle(): SettingsOwnershipState {
    if (state !== 'fenced') return state;
    let gone = released;
    if (!gone && witness) {
      try { gone = ports.desktopGone(witness); } catch {}
    }
    if (gone) restoreWhenIdle();
    return state;
  }

  function assertHostWritable() {
    if (settle() !== 'host') busy();
  }

  async function hostWrite<T>(run: (assertWritable: () => void) => Promise<T>): Promise<T> {
    assertHostWritable();
    writes++;
    try {
      return await run(assertHostWritable);
    } finally {
      if (--writes === 0) {
        idle?.resolve();
        idle = undefined;
      }
    }
  }

  function begin(next: DesktopSettingsWitness): SettingsHandover {
    const prior = settle();
    if (prior === 'handing-over' || !Number.isSafeInteger(next.pid) || next.pid < 2) busy();
    const priorWitness = witness;
    const priorReleased = released;
    const token = Symbol('settings-handover');
    let confirmed = false;
    state = 'handing-over';
    holder = token;
    released = false;
    witness = Object.freeze({ pid: next.pid });
    const drained = writes === 0 ? Promise.resolve() : (idle ??= Promise.withResolvers<void>()).promise;
    return {
      drained,
      confirm() {
        if (holder !== token || state !== 'handing-over' || writes) busy();
        state = 'desktop';
        confirmed = true;
      },
      release(how) {
        if (holder !== token) return;
        if (how === 'normal' && (confirmed || prior === 'host')) restoreWhenIdle();
        else {
          if (!confirmed) {
            witness = priorWitness ?? witness;
            released = priorReleased;
          }
          state = 'fenced';
          holder = undefined;
        }
      },
    };
  }

  function handback(from: DesktopSettingsWitness) {
    if (settle() === 'fenced' && !holder && witness?.pid === from.pid) restoreWhenIdle();
  }

  return {
    state: settle,
    assertHostWritable,
    hostWrite,
    begin,
    handback,
  };
}

export type SettingsOwnership = ReturnType<typeof createSettingsOwnership>;

export function guardHostSettingWrites(store: SettingsStore, ownership: Pick<SettingsOwnership, 'hostWrite'>): SettingsStore {
  function wrap<A extends unknown[], R>(write: (...args: A) => Promise<R>) {
    return (...args: A) => ownership.hostWrite(() => write(...args));
  }
  return {
    ...store,
    activateRemoteControlAccount: assertCurrent => ownership.hostWrite(assertWritable =>
      store.activateRemoteControlAccount(() => {
        assertWritable();
        assertCurrent?.();
      })),
    updateDeviceLinkSetting: (key, updater, peer, publish) => ownership.hostWrite(assertWritable =>
      store.updateDeviceLinkSetting(key, current => {
        assertWritable();
        return updater(current);
      }, peer, publish)),
    writeDeviceLinkSetting: (key, value) => ownership.hostWrite(assertWritable =>
      store.updateDeviceLinkSetting(key, () => {
        assertWritable();
        return value;
      }).then(() => undefined)),
    writeLastKnownDeviceNames: wrap(store.writeLastKnownDeviceNames),
    setDeviceControlEnabled: wrap(store.setDeviceControlEnabled),
    setPeerPathPreference: wrap(store.setPeerPathPreference),
    rememberLastKnownDeviceName: wrap(store.rememberLastKnownDeviceName),
    forgetLastKnownDeviceName: wrap(store.forgetLastKnownDeviceName),
  };
}
