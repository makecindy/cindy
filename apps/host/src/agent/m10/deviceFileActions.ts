import fs from 'node:fs';
import path from 'node:path';
import { captureDomainAdmission } from '../../assembly/domain-admission.js';
import type { DeviceFileAuthority, DeviceFileCaller } from '../../assembly/device-file-actions-stage5.js';
import { createAndroidRuntime, type AndroidRuntimePorts } from '../../../../desktop/src/main/mcp-integrations/androidRuntimeCore.js';
import { assertAndroidDispatch, createAndroidSettingsActions, type AndroidAutomationHandlerDeps } from '../../../../desktop/src/main/maker-ipc/androidSettingsActionsCore.js';
import { captureDirectory, selectLocalFile, type SelectedLocalFile } from '../../../../desktop/src/main/cindy-files/localFileActionsCore.js';
import { ANDROID_DEFAULTS, normalizeAndroidSettings, type AndroidAutomationSettings } from '../../../../desktop/src/main/savedSettingsProjections.js';
import { createOverrideSettingsFile, type OverrideSettingsState } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { openCindyFile, type CindyFileOpenPorts } from '../../../../desktop/src/main/cindy-files/cindyFilesCore.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

type Caller = Pick<DeviceFileCaller, 'document' | 'senderId'>;
type Settings = OverrideSettingsState<AndroidAutomationSettings>;
const log = createLogger('host-device-file-actions');

interface Ports {
  current(senderId: number): DeviceFileAuthority | null;
  android: Pick<AndroidRuntimePorts, 'probe' | 'outboundFetch' | 'resourcesPath' | 'getAppPath'> & {
    getPath(name: 'home' | 'temp'): string;
  };
  installThemePackage: CindyFileOpenPorts['installTheme'] | null;
  broadcastThemes: CindyFileOpenPorts['broadcastThemes'];
}

function changed(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function selectExecutable(file: string) {
  let target: string;
  try { target = fs.realpathSync.native(file); } catch { return null; }
  const selection = selectLocalFile(target);
  if (!selection) return null;
  const current = () => {
    try { return path.relative(target, fs.realpathSync.native(file)) === '' && selection.current(); }
    catch { return false; }
  };
  return { ...selection, current };
}

function executable(file: string) {
  if (!path.isAbsolute(file)) changed('Select an absolute adb path');
  const selection = selectExecutable(file);
  if (!selection) changed('Select an adb executable');
  return () => {
    if (!selection.current()) changed('Android executable changed');
    fs.accessSync(selection.physical, fs.constants.X_OK);
  };
}

function fileVersion(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) changed('Invalid Android settings file');
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

function androidActions(profile: string, ports: Ports['android']) {
  const file = path.join(profile, 'android-automation-settings.json');
  const store = createOverrideSettingsFile({
    filePath: () => file, label: 'android-automation', defaults: ANDROID_DEFAULTS,
    normalize: normalizeAndroidSettings, log, preserveUnreadableFile: true,
  });
  let discovered: { version: string | null; devices: Map<string, string>; checkCommand?: () => void } | undefined;
  let scan = 0;
  function snapshot() {
    assertAndroidDispatch();
    const version = fileVersion(file);
    const before = store.inspect();
    if (before.status !== 'ready') changed('Unreadable Android settings');
    const check = () => {
      assertAndroidDispatch();
      if (fileVersion(file) !== version) changed('Android settings changed');
    };
    check();
    return { version, before, check };
  }

  function runtime(state: ReturnType<typeof snapshot>) {
    const toolsPath = path.join(profile, 'android-platform-tools');
    const tools = captureDirectory(toolsPath);
    if (path.relative(toolsPath, tools.physical)) changed('Android tools directory changed');
    const override = state.before.value.adbPathOverride;
    const pinned = override && path.isAbsolute(override) ? selectExecutable(override) : null;
    const checkExecution = () => {
      state.check();
      tools.check();
      if (pinned && !pinned.current()) changed('Android executable changed');
    };
    const driver = createAndroidRuntime({
      getPath: name => name === 'userData' ? profile : ports.getPath(name),
      resourcesPath: () => ports.resourcesPath(),
      getAppPath: () => ports.getAppPath(),
      readSettings: () => state.before.value,
      probe: ports.probe,
      outboundFetch: (url, init, check) => ports.outboundFetch(url, init, check),
      assertDispatch: checkExecution,
    });
    return {
      prepareAndroidAdb: () => driver.prepareAndroidAdb(),
      async getAndroidStatusSummary() {
        const result = await driver.getAndroidStatusSummary();
        checkExecution();
        return result;
      },
    };
  }

  const deviceKey = (device: { transport_id?: string; model?: string; device?: string; usb?: string; state: string }) =>
    JSON.stringify([device.transport_id, device.model, device.device, device.usb, device.state]);
  async function update(field: keyof AndroidAutomationSettings, value: string | null, save: (receipt: Settings) => void) {
    const state = snapshot();
    const selected = field === 'adbPathOverride' && value ? executable(value) : undefined;
    const devices = field === 'defaultDeviceSerial' ? discovered : undefined;
    const verifyDevice = async () => {
      if (field !== 'defaultDeviceSerial') return;
      if (!devices || devices.version !== state.version || (value !== null && !devices.devices.has(value)))
        changed('Refresh the Android device list');
      if (value === null) return;
      devices.checkCommand?.();
      const result = await runtime(state).getAndroidStatusSummary();
      const device = result.ok && result.data.devices.find(item => item.device_serial === value);
      if (!device || devices.devices.get(value) !== deviceKey(device)) changed('Android device changed');
    };
    const assertWritable = () => {
      state.check();
      selected?.();
      if (devices && discovered !== devices) changed('Android device list changed');
      devices?.checkCommand?.();
    };
    const { value: settings, isCustomized, customizedKeys, defaults } = await store.commitAtomic(
      value === null ? { clear: [field] } : { set: { [field]: value } },
      { assertWritable, expectedRevision: state.before.revision, beforePublish: verifyDevice },
    );
    save({ value: settings, isCustomized, customizedKeys, defaults });
    return settings;
  }

  return (): AndroidAutomationHandlerDeps => {
    let receipt: Settings | undefined;
    const save = (state: Settings) => { receipt = state; };
    return {
      async getStatusSummary() {
        const state = snapshot();
        const id = ++scan;
        discovered = undefined;
        const result = await runtime(state).getAndroidStatusSummary();
        if (result.ok && id === scan) {
          const command = result.data.adb_path;
          discovered = {
            version: state.version,
            devices: new Map(result.data.devices.map(device => [device.device_serial, deviceKey(device)])),
            checkCommand: command && path.isAbsolute(command) ? executable(command) : undefined,
          };
        }
        return result;
      },
      prepareAdb: () => runtime(snapshot()).prepareAndroidAdb(),
      setDefaultDeviceSerial: value => update('defaultDeviceSerial', value, save),
      setAdbPathOverride: value => update('adbPathOverride', value, save),
      getSettingsState() {
        if (!receipt) changed('Missing Android settings receipt');
        return receipt;
      },
    };
  };
}

export function bindDeviceFileActions(target: Caller, ports: Ports) {
  const { senderId, document } = target;
  const start = ports.current(senderId);
  if (!start?.owner || start.document !== document || !start.device || !start.lease)
    changed('Original file document required');
  const { profile, owner, ownerGeneration, device, lease, profileHoldGeneration } = start;
  const admitted = captureDomainAdmission(profile, lease);
  const directory = captureDirectory(profile);
  const current: Ports['current'] = id => {
    if (id !== senderId) return null;
    const live = ports.current(id);
    if (!live || live.document !== document || live.owner !== owner || live.ownerGeneration !== ownerGeneration
      || live.device !== device || live.profile !== profile) return null;
    directory.check();
    return live;
  };
  function check() {
    const live = current(senderId);
    if (!live || live.lease !== lease || live.profileHoldGeneration !== profileHoldGeneration)
      changed('File document expired');
    admitted();
  }
  const android = androidActions(directory.physical, ports.android);
  let pending: { id: string; filePath: string; selection: SelectedLocalFile } | undefined;
  const files: CindyFileOpenPorts = {
    claimPendingInstall(id, token) {
      check();
      if (id !== senderId || !pending || pending.id !== token) changed('File selection unavailable');
      const claim = pending;
      pending = undefined;
      if (!claim.selection.current()) changed('File selection changed');
      return claim;
    },
    readOwnerScope: () => current(senderId)?.owner ?? null,
    installTheme(inspected, assertCurrent) {
      assertCurrent();
      if (!ports.installThemePackage) changed('Theme installation unavailable');
      return ports.installThemePackage(inspected, assertCurrent);
    },
    broadcastThemes: guard => ports.broadcastThemes(guard),
    reportFailure: () => log.warn('Cindy file import did not complete.'),
  };

  function capture(caller: DeviceFileCaller) {
    if (caller.senderId !== senderId || caller.document !== document)
      throwIpcError('PERMISSION_DENIED', 'Original file document required');
    check();
    let committed = false;
    const assertDelivery = () => {
      if (!current(senderId)) changed('File action recipient changed');
    };
    caller.registerReplyCheck(() => {
      try { (committed ? assertDelivery : check)(); return true; }
      catch { return false; }
    });
    return { assertCurrent: check, assertDelivery, committed() { committed = true; } };
  }

  return {
    acceptSelection(claim: { id: string; filePath: string; selection: SelectedLocalFile; target: Caller; owner: string; ownerGeneration: number }) {
      check();
      if (claim.owner !== owner || claim.ownerGeneration !== ownerGeneration
        || claim.target.senderId !== senderId || claim.target.document !== document || !claim.id
        || !claim.selection.current() || path.relative(fs.realpathSync.native(claim.filePath), claim.selection.physical))
        changed('File selection recipient changed');
      pending = { id: claim.id, filePath: claim.filePath, selection: claim.selection };
    },
    async open(caller: DeviceFileCaller, input: { pendingInstallId: string }) {
      const scope = capture(caller);
      const token = input?.pendingInstallId;
      if (!token || typeof token !== 'string') throwIpcError('INVALID_PARAMS', 'A selected file is required');
      const answer = await openCindyFile({ pendingInstallId: token }, senderId, files, scope.assertDelivery, check);
      if (answer.type === 'theme') {
        scope.committed();
        scope.assertDelivery();
      } else check();
      return answer;
    },
    async status(caller: DeviceFileCaller) {
      return createAndroidSettingsActions(android()).status(capture(caller));
    },
    async prepareAdb(caller: DeviceFileCaller) {
      return createAndroidSettingsActions(android()).prepare(capture(caller));
    },
    async setAdbPath(caller: DeviceFileCaller, input: unknown) {
      return createAndroidSettingsActions(android()).configure(() => capture(caller), 'adbPathOverride', input);
    },
    async setDefaultDevice(caller: DeviceFileCaller, input: unknown) {
      return createAndroidSettingsActions(android()).configure(() => capture(caller), 'defaultDeviceSerial', input);
    },
  };
}
