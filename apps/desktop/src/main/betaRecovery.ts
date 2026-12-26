import fs from 'node:fs';
import path from 'node:path';
import { app, dialog, ipcMain, safeStorage } from 'electron';
import { betaRecoveryActions, type BetaRecoveryAction, type BetaRecoveryResult } from '../shared/betaRecovery';
import { supportsBetaUpdateChannel } from '../shared/updateChannelCapability';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion';
import { readState as canaryState } from './canaryFlagStore';
import { sameBetaBuild, noteBetaBuild } from './betaBuildState';
import { isCindyPersonalRuntime } from './cindy-make/versionRuntimeIdentity';
import { isHostClientMode } from './host-client-mode';
import { t } from './i18n.desktop';
import { configureBetaBackupPin, releaseBetaBackupPin } from './localDb/betaBackupPin';
import { exportBetaHistory } from './localDb/betaHistory';
import { planBetaRecovery, type BetaOwnerPlan } from './localDb/betaPlan';
import { BetaRestore } from './localDb/betaRestore';
import { createLogger } from './logger';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';
import { isBetaChannelEnabled, writeEnableBeta } from './updateChannelStore';
import { installBetaRelease, prepareBetaRelease } from './updateService';
import { throwIpcError } from './utils/ipcValidate';

const log = createLogger('beta-recovery');
const restore = new BetaRestore({
  seal(value) {
    if (!safeStorage.isEncryptionAvailable() ||
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
      throw new Error('BETA_RECOVERY_PROTECTION_UNAVAILABLE');
    }
    return safeStorage.encryptString(value).toString('base64');
  },
  open: value => safeStorage.decryptString(Buffer.from(value, 'base64')),
});

function embeddedRelease() {
  return app.isPackaged && CURRENT_CINDY_REGION !== 'dev' && !isCindyPersonalRuntime() && !isHostClientMode();
}

let startedOnBeta = false;

export function isBetaRecoveryAvailable() {
  try {
    return embeddedRelease() && supportsBetaUpdateChannel(process.platform, process.arch) &&
      canaryState() === false && (startedOnBeta || /-beta(?:\.|$)/i.test(app.getVersion()) || isBetaChannelEnabled());
  } catch {
    return false;
  }
}

export function configureBetaRecovery(hostClient: boolean) {
  if (hostClient || !embeddedRelease()) return {};
  startedOnBeta = isBetaRecoveryAvailable();
  try {
    if (startedOnBeta) noteBetaBuild(rootPath(), app.getVersion());
    else startedOnBeta = sameBetaBuild(rootPath(), app.getVersion());
  } catch {
    log.warn('beta_build_state_unavailable');
  }
  configureBetaBackupPin(isBetaRecoveryAvailable);
  return {
    prepareBetaRecovery: (file: string, writer: boolean) => restore.apply(file, app.getVersion(), writer, !startedOnBeta),
    ownerDatabaseReady(file: string) {
      try {
        if (canaryState() === false && !isBetaRecoveryAvailable()) releaseBetaBackupPin(file);
      } catch {
        log.warn('beta_backup_release_deferred');
      }
    },
  };
}

interface Preview {
  sender: number;
  owner: string | null;
  version: string;
  schema: number;
  root: string;
  plans: BetaOwnerPlan[];
  expires: number;
}
let preview: Preview | undefined;
let busy = false;

async function exclusive<T>(work: () => Promise<T>) {
  if (busy) throw new Error('BETA_RECOVERY_BUSY');
  busy = true;
  try {
    return await work();
  } finally {
    busy = false;
  }
}

function rootPath() {
  return fs.realpathSync.native(app.getPath('userData'));
}

async function prepare(sender: number, owner: string | null): Promise<NonNullable<BetaRecoveryResult['plan']>> {
  preview = undefined;
  if (!isBetaRecoveryAvailable()) throw new Error('BETA_RECOVERY_UNAVAILABLE');
  const root = rootPath();
  const { version, schema } = await prepareBetaRelease();
  const plans = await planBetaRecovery(root, schema);
  const backups = plans.flatMap(plan => plan.restoredAt === null ? [] : [plan.restoredAt]);
  const mode = plans.some(plan => plan.mode === 'empty') ? 'empty' : backups.length ? 'backup' : 'current';
  preview = { sender, owner, root, version, schema, plans, expires: Date.now() + 10 * 60_000 };
  return {
    version, mode, multiple: plans.length > 1,
    restoredAt: mode === 'backup' ? Math.min(...backups) : null,
  };
}

async function install(sender: number, getOwner: () => string | null) {
  const target = preview;
  preview = undefined;
  if (!target || target.sender !== sender || target.expires < Date.now() ||
      target.owner !== getOwner() || !isBetaRecoveryAvailable()) throw new Error('BETA_RECOVERY_STALE');
  let cancel: (() => void) | undefined;
  const wasBeta = isBetaChannelEnabled();
  try {
    await installBetaRelease(target.version, target.schema, async () => {
      const plans = await planBetaRecovery(target.root, target.schema);
      if (target.root !== rootPath() || target.owner !== getOwner() || !isBetaRecoveryAvailable() ||
          JSON.stringify(plans) !== JSON.stringify(target.plans)) throw new Error('BETA_RECOVERY_CHANGED');
      cancel = restore.arm(target.root, target.version, target.schema, plans);
      await writeEnableBeta(false);
    });
  } catch (error) {
    if (cancel) {
      cancel();
      if (wasBeta) await writeEnableBeta(true);
    }
    throw error;
  }
}

export async function launchStartupBetaRecovery(): Promise<boolean> {
  const copy = (key: string) => t('settings.betaChannel.recovery.' + key);
  try {
    return await exclusive(async () => {
      const plan = await prepare(-1, null);
      const detail = [
        copy(plan.mode).replace('{{date}}', plan.restoredAt === null ? '' : new Date(plan.restoredAt).toLocaleString()),
        plan.multiple ? copy('multiple') : '', copy('restart'),
      ].filter(Boolean).join('\n');
      const choice = dialog.showMessageBoxSync({
        type: 'warning', message: copy('title').replace('{{version}}', plan.version), detail,
        buttons: [t('taskMigration.cancel'), copy('install')], cancelId: 0, defaultId: 0,
      });
      if (choice !== 1) {
        preview = undefined;
        return false;
      }
      await install(-1, () => null);
      return true;
    });
  } catch {
    log.warn('beta_startup_recovery_failed');
    dialog.showErrorBox(app.getName(), copy('installFailed'));
    return false;
  }
}

export function registerBetaRecovery(getOwner: () => string | null, ownerFile: () => string | null) {
  const histories = new WeakMap<Electron.WebContents, { owner: string; saved: string }>();
  ipcMain.handle('update-beta-recovery', async (event, action: BetaRecoveryAction): Promise<BetaRecoveryResult> => {
    assertTrustedAppRendererEvent(event);
    if (!betaRecoveryActions.includes(action)) throwIpcError('INVALID_PARAMS', 'Invalid recovery action');
    try {
      const available = isBetaRecoveryAvailable();
      const owner = getOwner();
      const file = owner && embeddedRelease() ? ownerFile() : null;
      if (action === 'status') {
        const info = file ? restore.history(file) : undefined;
        histories.delete(event.sender);
        if (!info || !owner) return { available };
        histories.set(event.sender, { owner, saved: info.saved });
        return { available, history: { prompt: info.prompt, restoredAt: info.restoredAt } };
      }
      return await exclusive(async () => {
        if (action === 'preview') return { available, plan: await prepare(event.sender.id, owner) };
        if (action === 'install') {
          await install(event.sender.id, getOwner);
          return { available: false };
        }
        if (!file) throw new Error('BETA_OWNER_UNAVAILABLE');
        const displayed = histories.get(event.sender);
        if (!displayed || displayed.owner !== owner || displayed.saved !== restore.history(file)?.saved) {
          throw new Error('BETA_HISTORY_UNAVAILABLE');
        }
        if (action === 'export') {
          const current = () => owner === getOwner() && file === ownerFile();
          const report = await exportBetaHistory(displayed.saved, file, path.join(app.getPath('downloads'), 'Cindy'), current);
          if (!current()) throw new Error('BETA_OWNER_CHANGED');
          return { available, report };
        }
        if (action === 'dismiss') restore.dismiss(file);
        if (action === 'discard') {
          restore.discard(file);
          histories.delete(event.sender);
        }
        return { available };
      });
    } catch {
      log.warn('beta_recovery_failed', { action });
      throwIpcError('PRECONDITION_FAILED', 'Beta recovery unavailable');
    }
  });
}
