import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { createBotReadStateStorage } from './botReadStateStorage.js';

export function captureBotResourceRoot(root: string) {
  return captureRoot(root, false);
}

export function captureBotUserDataRoot(root: string) {
  return captureRoot(root, true);
}

function captureRoot(root: string, allowRootLink: boolean) {
  if (!path.isAbsolute(root)) throwIpcError('PRECONDITION_FAILED', 'Invalid resource root');
  const physical = realpathSync.native(root);
  const initial = lstatSync(root, { bigint: true });
  const linked = allowRootLink && initial.isSymbolicLink();
  const directoryId = linked ? statSync(root, { bigint: true }) : initial;
  const directories = new Map<string, string>();
  return (target: string, file = false, lockRecord = false) => {
    const current = lstatSync(root, { bigint: true });
    const resolved = linked ? statSync(root, { bigint: true }) : current;
    const relative = path.relative(root, target);
    if (linked !== current.isSymbolicLink() || initial.dev !== current.dev || initial.ino !== current.ino
      || !directoryId.isDirectory() || !resolved.isDirectory() || directoryId.dev !== resolved.dev || directoryId.ino !== resolved.ino
      || realpathSync.native(root) !== physical || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throwIpcError('PRECONDITION_FAILED', 'Resource root changed');
    let directory = root;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      directory = path.join(directory, part);
      const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      if (!stat && !directories.has(directory)) return;
      if (file && directory === target && stat?.isFile() && (lockRecord || stat.nlink === 1n)) return;
      if (!stat?.isDirectory() || (file && directory === target) || (directories.has(directory) && directories.get(directory) !== `${stat.dev}:${stat.ino}`))
        throwIpcError('PRECONDITION_FAILED', 'Unsafe resource path');
      directories.set(directory, `${stat.dev}:${stat.ino}`);
    }
  };
}

export function createBotWindowAccess<W, E extends { sender: S }, S>(deps: {
  mainWindow(): W | null;
  isSecondary(window: W): boolean;
  isTrustedWindow(window: W): boolean;
  assertTrustedSender(event: E): void;
  windowFromSender(sender: S): W | null;
}) {
  const accepts = (window: W | null): window is W => Boolean(window
    && (window === deps.mainWindow() || deps.isSecondary(window)) && deps.isTrustedWindow(window));
  return { accepts, assertSender(event: E) {
    deps.assertTrustedSender(event);
    if (!accepts(deps.windowFromSender(event.sender))) throwIpcError('PERMISSION_DENIED', '此操作仅限 Cindy 完整应用窗口');
  } };
}

export function runBotReadState(
  storage: ReturnType<typeof createBotReadStateStorage>, input: unknown, assertWindow: () => void,
  assertAdmission: () => void, assertPath?: (target: string, file?: boolean) => void,
  assertDelivery?: () => void,
) {
  assertWindow();
  const check = () => { assertWindow(); assertAdmission(); };
  const merging = !!input && typeof input === 'object' && 'action' in input && input.action === 'merge';
  const deliver = () => { assertWindow(); assertDelivery?.(); };
  return storage.access(input, check, assertPath, deliver).then(result => {
    if (merging) deliver();
    else check();
    storage.assertCurrentOwner(result.owner);
    return result;
  });
}
