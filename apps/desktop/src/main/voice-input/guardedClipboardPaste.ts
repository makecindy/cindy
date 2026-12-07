export type GuardedClipboardPort = {
  writeText(text: string): void;
  readText(): string;
  clear(): void;
};

export type GuardedPasteVerificationOutcome =
  | 'command_issued'
  | 'target_changed'
  | 'modifiers_held'
  | 'password_field'
  | 'failed';

export type GuardedPasteVerificationResult = {
  ok: boolean;
  outcome: GuardedPasteVerificationOutcome;
  reason?: string;
  commandIssued: boolean;
  currentProcessName?: string;
  shortcut?: 'ctrl+v' | 'ctrl+shift+v';
};

export type GuardedPasteResult =
  | { ok: true; currentProcessName?: string; shortcut?: 'ctrl+v' | 'ctrl+shift+v' }
  | { ok: false; code: 'unavailable' | 'failed'; message: string; detail: string };

/**
 * Execute a guarded clipboard-paste critical section shared by Windows and Linux X11:
 * 1. Snapshot the current clipboard.
 * 2. Write temporary dictated text to clipboard and verify read-back matches.
 * 3. Invoke the platform helper to verify foreground target focus and emit the
 *    paste keystroke.
 * 4. On any failure, focus mismatch, or held modifiers, synchronously restore
 *    the prior clipboard snapshot (or clear the temporary text if no snapshot
 *    was captured and the clipboard still holds our temporary text).
 * 5. On success, schedule delayed clipboard restoration off the UI-critical path.
 */
export async function executeGuardedClipboardPaste<TTarget, TSnapshot>(params: {
  text: string;
  target: TTarget | null;
  pasteVerified: (target: TTarget | null) => Promise<GuardedPasteVerificationResult>;
  clipboard: GuardedClipboardPort;
  captureSnapshot: () => TSnapshot | null;
  restoreSnapshotSync: (snapshot: TSnapshot, expectedTemporaryText: string) => void;
  scheduleSnapshotRestore: (snapshot: TSnapshot | null, expectedTemporaryText: string) => void;
  defaultFailureDetail?: string;
}): Promise<GuardedPasteResult> {
  const {
    text,
    target,
    pasteVerified,
    clipboard,
    captureSnapshot,
    restoreSnapshotSync,
    scheduleSnapshotRestore,
    defaultFailureDetail = 'paste_failed',
  } = params;

  if (!text) {
    return {
      ok: false,
      code: 'failed',
      message: 'There is no text to paste.',
      detail: 'empty_text',
    };
  }

  const snapshot = captureSnapshot();
  const rollbackClipboard = (): void => {
    if (snapshot) {
      restoreSnapshotSync(snapshot, text);
      return;
    }
    try {
      if (clipboard.readText() === text) {
        clipboard.clear();
      }
    } catch {
      // ignore rollback errors
    }
  };

  try {
    clipboard.writeText(text);
    if (clipboard.readText() !== text) {
      rollbackClipboard();
      return {
        ok: false,
        code: 'unavailable',
        message: 'Could not prepare clipboard for automatic input.',
        detail: 'clipboard_readback_mismatch',
      };
    }
  } catch (error) {
    rollbackClipboard();
    return {
      ok: false,
      code: 'failed',
      message: 'Could not write dictated text to clipboard.',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  let result: GuardedPasteVerificationResult;
  try {
    result = await pasteVerified(target);
  } catch (error) {
    rollbackClipboard();
    return {
      ok: false,
      code: 'failed',
      message: 'Could not paste into the current app.',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  if (!result.ok || result.outcome !== 'command_issued') {
    rollbackClipboard();
    switch (result.outcome) {
      case 'target_changed':
        return {
          ok: false,
          code: 'unavailable',
          message: 'The target window changed before automatic input completed.',
          detail: result.reason || 'target_changed',
        };
      case 'modifiers_held':
        return {
          ok: false,
          code: 'unavailable',
          message: 'Release held modifier keys before automatic input.',
          detail: result.reason || 'physical_modifiers_held',
        };
      case 'password_field':
        return {
          ok: false,
          code: 'unavailable',
          message: 'Automatic input is disabled in password fields.',
          detail: result.reason || 'password_field_focused',
        };
      default:
        return {
          ok: false,
          code: 'failed',
          message: 'Could not paste into the current app.',
          detail: result.reason || defaultFailureDetail,
        };
    }
  }

  scheduleSnapshotRestore(snapshot, text);
  return {
    ok: true,
    currentProcessName: result.currentProcessName,
    ...(result.shortcut ? { shortcut: result.shortcut } : {}),
  };
}
