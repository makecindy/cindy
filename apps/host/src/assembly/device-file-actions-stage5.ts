import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { createAndroidSettingsActions, type AndroidAutomationHandlerDeps } from '../../../desktop/src/main/maker-ipc/androidSettingsActionsCore.js';
import { openCindyFile, type CindyFileOpenPorts } from '../../../desktop/src/main/cindy-files/cindyFilesCore.js';
import { createProjectFromTaskHandlers } from '../../../desktop/src/main/createProjectFromTask.js';
import { createTaskExportDirectoryHandlers } from '../../../desktop/src/main/task-export-settings.js';
import { createSetupMigrationActions, type SetupActionScope } from '../../../desktop/src/main/setup-migration/setupMigrationActionsCore.js';
import type { SetupMigrationService } from '../../../desktop/src/main/setup-migration/service.js';
import type { SetupMigrationDismissRequest, SetupMigrationFirstRunGuideOptions } from '../../../desktop/src/shared/setupMigration.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface DeviceFileCaller {
  senderId: number;
  document: object;
  registerReplyCheck(check: () => boolean): void;
}
export interface DeviceFileAuthority {
  owner: string;
  ownerGeneration: number;
  profile: string;
  device: string;
  profileHoldGeneration: number;
  document: object;
  lease: DomainAdmissionLease | null;
}

export function assembleDeviceFileActions(ports: {
  current(senderId: number): DeviceFileAuthority | null;
  android: AndroidAutomationHandlerDeps;
  files: CindyFileOpenPorts;
  project: Parameters<typeof createProjectFromTaskHandlers>[0];
  migration: SetupMigrationService;
}) {
  const android = createAndroidSettingsActions(ports.android);
  const project = createProjectFromTaskHandlers(ports.project);
  const migration = createSetupMigrationActions(ports.migration);
  const directory = createTaskExportDirectoryHandlers({ chooseDirectory: async () => null });
  const capture = (caller: DeviceFileCaller): SetupActionScope => {
    const { senderId, document } = caller;
    const start = ports.current(senderId);
    if (!start?.owner || start.document !== document || !start.device)
      throwIpcError('PERMISSION_DENIED', 'Original local document required');
    const { owner, ownerGeneration, profile, device, profileHoldGeneration: generation, lease } = start;
    const checkLease = captureDomainAdmission(profile, lease);
    const recipient = () => {
      const next = ports.current(senderId);
      if (!next || next.owner !== owner || next.ownerGeneration !== ownerGeneration || next.document !== document
        || next.profile !== profile || next.device !== device) throwIpcError('PRECONDITION_FAILED', 'File action recipient changed');
      return next;
    };
    const assertDelivery = () => { recipient(); };
    const assertCurrent = () => {
      const next = recipient();
      if (next.profileHoldGeneration !== generation || next.lease !== lease)
        throwIpcError('PRECONDITION_FAILED', 'File action admission expired');
      checkLease();
    };
    assertCurrent();
    let committed = false;
    caller.registerReplyCheck(() => { try { (committed ? assertDelivery : assertCurrent)(); return true; } catch { return false; } });
    return { document, senderId, generation, assertCurrent, assertDelivery, committed() { committed = true; } };
  };
  return {
    status: (caller: DeviceFileCaller) => android.status(capture(caller)),
    prepareAdb: (caller: DeviceFileCaller) => android.prepare(capture(caller)),
    setAdbPath: (caller: DeviceFileCaller, value: unknown) => android.configure(() => capture(caller), 'adbPathOverride', value),
    setDefaultDevice: (caller: DeviceFileCaller, value: unknown) => android.configure(() => capture(caller), 'defaultDeviceSerial', value),
    async open(caller: DeviceFileCaller, request: { pendingInstallId: string }) {
      const scope = capture(caller);
      if (!request || typeof request.pendingInstallId !== 'string' || !request.pendingInstallId)
        throwIpcError('INVALID_PARAMS', 'A selected file is required');
      const answer = await openCindyFile({ pendingInstallId: request.pendingInstallId }, scope.senderId, ports.files,
        scope.assertDelivery, scope.assertCurrent);
      if (answer.type === 'theme') { scope.committed?.(); scope.assertDelivery(); }
      else scope.assertCurrent();
      return answer;
    },
    chooseProjectParent: (caller: DeviceFileCaller) => project.chooseParentForDocument(capture(caller)),
    async createProject(caller: DeviceFileCaller, input: unknown) {
      const scope = capture(caller);
      const answer = await project.create(input, undefined, scope);
      scope.committed?.();
      scope.assertDelivery();
      return answer;
    },
    async resetExportDirectory(caller: DeviceFileCaller) {
      const scope = capture(caller);
      const answer = await directory.reset(scope);
      scope.committed?.();
      scope.assertDelivery();
      return answer;
    },
    sources: (caller: DeviceFileCaller) => migration.sources(capture(caller)),
    preview: (caller: DeviceFileCaller, device: string, options?: { forceRefresh?: boolean }) => migration.preview(capture(caller), device, options),
    guide: (caller: DeviceFileCaller, options?: SetupMigrationFirstRunGuideOptions) => migration.guide(capture(caller), options),
    dismiss: (caller: DeviceFileCaller, request: SetupMigrationDismissRequest) => migration.dismiss(capture(caller), request),
  };
}
