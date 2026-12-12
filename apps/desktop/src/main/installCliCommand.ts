import { app, BrowserWindow, dialog } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { brandExecutableName } from '@cindy/maker-shared/brand-identity';

import { createLogger, maskPath } from './logger';
import {
  APPLICATION_MENU_LABELS,
  type ApplicationMenuLabels,
  type ApplicationMenuLocale,
} from './applicationMenuLabels.js';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';

const execFileAsync = promisify(execFile);
const log = createLogger('installCliCommand');

export const CLI_COMMAND_NAME = brandExecutableName(CURRENT_CINDY_REGION).toLowerCase();

export const CLI_LINK_PATH = `/usr/local/bin/${CLI_COMMAND_NAME}`;

const INSTALL_TIMEOUT_MS = 60_000;

export function resolveBundledCliPath(resourcesPath: string): string {
  return path.join(resourcesPath, 'cli', 'cindy');
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildInstallShellCommand(target: string, source: string): string {
  const q = shellSingleQuote;
  const dir = path.dirname(source);
  return (
    `mkdir -p ${q(dir)} && ` +
    `if [ -d ${q(source)} ] && [ ! -L ${q(source)} ]; then echo ${q(`${source} is a directory`)} >&2; exit 1; fi && ` +
    `ln -sfn ${q(target)} ${q(source)}`
  );
}

export function buildUninstallShellCommand(source: string): string {
  const quoted = shellSingleQuote(source);
  return `if [ -L ${quoted} ]; then rm -f ${quoted}; fi`;
}

function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS';
}

function isUserCancelledAdmin(err: unknown): boolean {
  const e = err as { stderr?: unknown; message?: unknown } | undefined;
  const text = `${typeof e?.stderr === 'string' ? e.stderr : ''} ${
    typeof e?.message === 'string' ? e.message : ''
  }`;
  return text.includes('-128') || /User can(?:c|)elled|User canceled/i.test(text);
}

function escapeForAppleScriptString(command: string): string {
  return command.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function runWithAdmin(shellCommand: string): Promise<void> {
  const appleScript = `do shell script "${escapeForAppleScriptString(
    shellCommand,
  )}" with administrator privileges`;
  await execFileAsync('osascript', ['-e', appleScript], {
    timeout: INSTALL_TIMEOUT_MS,
  });
}

async function isAlreadyLinked(source: string, target: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(source);
    if (!stat.isSymbolicLink()) return false;
    const [sourceReal, targetReal] = await Promise.all([
      fs.promises.realpath(source),
      fs.promises.realpath(target),
    ]);
    return sourceReal === targetReal;
  } catch {
    return false;
  }
}

function labelsFor(locale: ApplicationMenuLocale): ApplicationMenuLabels {
  return APPLICATION_MENU_LABELS[locale];
}

function fmt(template: string, linkPath: string): string {
  return template.split('{{path}}').join(linkPath).split('{{cmd}}').join(CLI_COMMAND_NAME);
}

async function showMessage(
  window: BrowserWindow | null,
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
  if (window && !window.isDestroyed()) {
    return dialog.showMessageBox(window, options);
  }
  return dialog.showMessageBox(options);
}

export async function installCindyCliCommand(
  window: BrowserWindow | null,
  locale: ApplicationMenuLocale,
): Promise<void> {
  const labels = labelsFor(locale);

  if (process.platform !== 'darwin') {
    await showMessage(window, {
      type: 'info',
      message: labels.installCliUnsupportedTitle,
      detail: labels.installCliUnsupportedDetail,
    });
    return;
  }

  if (!app.isPackaged) {
    await showMessage(window, {
      type: 'info',
      message: labels.installCliDevOnlyTitle,
      detail: labels.installCliDevOnlyDetail,
    });
    return;
  }

  if (!app.isInApplicationsFolder()) {
    const choice = await showMessage(window, {
      type: 'warning',
      buttons: [labels.installCliMoveToApplications, labels.installCliCancel],
      defaultId: 0,
      cancelId: 1,
      message: labels.installCliNotInApplicationsTitle,
      detail: labels.installCliNotInApplicationsDetail,
    });
    if (choice.response === 0) {
      try {
        app.moveToApplicationsFolder();
      } catch (err) {
        log.warn('failed to move Cindy to Applications before CLI install', err);
      }
    }
    return;
  }

  const source = CLI_LINK_PATH;
  const target = resolveBundledCliPath(process.resourcesPath);

  if (!fs.existsSync(target)) {
    log.warn('bundled cindy launcher missing; cannot install', { target: maskPath(target) });
    await showMessage(window, {
      type: 'error',
      message: labels.installCliErrorTitle,
      detail: `${fmt(labels.installCliErrorDetail, source)}\n\n${target}`,
    });
    return;
  }

  if (await isAlreadyLinked(source, target)) {
    log.info('cindy CLI command already installed', { source: maskPath(source), target: maskPath(target) });
    await showMessage(window, {
      type: 'info',
      message: fmt(labels.installCliSuccessTitle, source),
      detail: fmt(labels.installCliSuccessDetail, source),
    });
    return;
  }

  const confirm = await showMessage(window, {
    type: 'question',
    buttons: [labels.installCliConfirmOk, labels.installCliCancel],
    defaultId: 0,
    cancelId: 1,
    message: fmt(labels.installCliConfirmTitle, source),
    detail: fmt(labels.installCliConfirmDetail, source),
  });
  if (confirm.response !== 0) return;

  try {
    await runWithAdmin(buildInstallShellCommand(target, source));
    log.info('cindy CLI command installed', { source: maskPath(source), target: maskPath(target) });
    await showMessage(window, {
      type: 'info',
      message: fmt(labels.installCliSuccessTitle, source),
      detail: fmt(labels.installCliSuccessDetail, source),
    });
  } catch (err) {
    if (isUserCancelledAdmin(err)) {
      log.info('cindy CLI install cancelled by user at admin prompt');
      return;
    }
    log.warn('failed to install cindy CLI command', err);
    await showMessage(window, {
      type: 'error',
      message: labels.installCliErrorTitle,
      detail: `${fmt(labels.installCliErrorDetail, source)}\n\n${(err as Error)?.message ?? String(err)}`,
    });
  }
}

export async function uninstallCindyCliCommand(): Promise<void> {
  if (process.platform !== 'darwin') return;
  const source = CLI_LINK_PATH;

  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(source);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    log.warn('failed to stat cindy CLI command for uninstall (non-fatal)', err);
    return;
  }
  if (!stat.isSymbolicLink()) {
    log.warn('refusing to uninstall: path is not a symlink', { source: maskPath(source) });
    return;
  }

  try {
    await fs.promises.unlink(source);
    log.info('cindy CLI command uninstalled', { source: maskPath(source) });
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    if (!isPermissionError(err)) {
      log.warn('failed to uninstall cindy CLI command (non-fatal)', err);
      return;
    }
  }
  try {
    await runWithAdmin(buildUninstallShellCommand(source));
    log.info('cindy CLI command uninstalled (elevated)', { source: maskPath(source) });
  } catch (err) {
    log.warn('failed to uninstall cindy CLI command with privileges (non-fatal)', err);
  }
}

export const __testing = {
  shellSingleQuote,
  escapeForAppleScriptString,
  isPermissionError,
  isUserCancelledAdmin,
};
