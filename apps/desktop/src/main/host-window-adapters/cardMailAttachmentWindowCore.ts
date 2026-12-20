import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createIpcError } from '../../shared/ipc-errors.js';
import {
  pickCardMailAttachmentFile,
  type CardMailAttachmentDialog,
  type CardMailFileSelection,
} from './cardMailAttachmentPickerCore.js';

type Document = { id: string; signal: AbortSignal };

export interface CardMailPickerWindowServices {
  window(event: IpcMainInvokeEvent): BrowserWindow | null;
  owner(): string | null;
  dialog: CardMailAttachmentDialog;
}

export type CardActionHostEnvelope =
  | {
      readonly phase: 'dispatch';
      readonly callId: string;
      readonly actionId: string;
      readonly prompt?: string;
      readonly formValues?: Record<string, string>;
      readonly formChange?: boolean;
      readonly modelSelection?: unknown;
    }
  | {
      readonly phase: 'begin-mail-pick';
      readonly callId: string;
      readonly actionId: string;
      readonly formValues?: Record<string, string>;
    }
  | {
      readonly phase: 'cancel-mail-pick';
      readonly ticket: string;
    }
  | {
      readonly phase: 'commit-mail-pick';
      readonly ticket: string;
      readonly selection: CardMailFileSelection;
      readonly callId: string;
      readonly actionId: string;
      readonly prompt?: string;
      readonly formValues?: Record<string, string>;
      readonly modelSelection?: unknown;
    };

let services: CardMailPickerWindowServices | undefined;

export function installCardMailAttachmentPickerWindow(input: CardMailPickerWindowServices | undefined): void {
  services = input;
}

function deny(): never {
  throw createIpcError('PERMISSION_DENIED', 'Original mail attachment window required');
}

function captureCardPickerWindow(event: IpcMainInvokeEvent, document: Document) {
  const native = services ?? deny();
  const frame = event.senderFrame;
  const owner = native.owner();
  const window = native.window(event) ?? deny();
  const check = () => {
    if (
      !owner
      || native.owner() !== owner
      || !frame
      || frame.detached
      || frame.isDestroyed()
      || frame.parent
      || document.signal.aborted
      || window.isDestroyed()
      || window.webContents !== event.sender
      || event.sender.isDestroyed()
      || frame !== event.sender.mainFrame
      || window !== native.window(event)
    ) {
      deny();
    }
  };
  check();
  return { native, window, check };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isMailPickAction(actionId: string, formChange: unknown): boolean {
  return formChange !== true && (actionId.startsWith('mail:attach:') || actionId.startsWith('mail:image:'));
}

export async function invokeCardActionWithMailPicker(
  event: IpcMainInvokeEvent,
  document: Document,
  args: readonly unknown[],
  call: (envelope: CardActionHostEnvelope) => Promise<unknown>,
): Promise<{ ok: boolean }> {
  if (args.length < 2 || args.length > 6) {
    throw createIpcError('INVALID_PARAMS', 'Invalid card action arguments');
  }
  const [callId, actionId, prompt, formValues, formChange, modelSelection] = args;
  if (
    typeof callId !== 'string'
    || callId.length === 0
    || callId.length > 128
    || typeof actionId !== 'string'
    || actionId.length === 0
    || actionId.length > 128
  ) {
    throw createIpcError('INVALID_PARAMS', 'Invalid card action identifiers');
  }
  if (prompt !== undefined && prompt !== null && typeof prompt !== 'string') {
    throw createIpcError('INVALID_PARAMS', 'Invalid card action prompt');
  }
  if (formValues !== undefined && formValues !== null && !isPlainRecord(formValues)) {
    throw createIpcError('INVALID_PARAMS', 'Invalid card action form values');
  }
  if (formChange !== undefined && typeof formChange !== 'boolean') {
    throw createIpcError('INVALID_PARAMS', 'Invalid card action form change flag');
  }
  if (modelSelection !== undefined && modelSelection !== null && !isPlainRecord(modelSelection)) {
    throw createIpcError('INVALID_PARAMS', 'Invalid card action model selection');
  }

  const normalizedPrompt = typeof prompt === 'string' && prompt.length > 0 ? prompt : undefined;
  const normalizedFormValues = isPlainRecord(formValues) ? formValues as Record<string, string> : undefined;
  const normalizedModel = isPlainRecord(modelSelection) ? modelSelection : undefined;

  if (!isMailPickAction(actionId, formChange)) {
    const response = await call({
      phase: 'dispatch',
      callId,
      actionId,
      ...(normalizedPrompt !== undefined ? { prompt: normalizedPrompt } : {}),
      ...(normalizedFormValues !== undefined ? { formValues: normalizedFormValues } : {}),
      ...(formChange === true ? { formChange: true } : {}),
      ...(normalizedModel !== undefined ? { modelSelection: normalizedModel } : {}),
    }) as { ok?: unknown } | null;
    return { ok: response?.ok === true };
  }

  const { native, window, check } = captureCardPickerWindow(event, document);
  const started = await call({
    phase: 'begin-mail-pick',
    callId,
    actionId,
    ...(normalizedFormValues !== undefined ? { formValues: normalizedFormValues } : {}),
  }) as { ok?: unknown; ticket?: unknown; inline?: unknown } | null;
  if (!started || typeof started.ticket !== 'string' || typeof started.inline !== 'boolean') {
    check();
    return { ok: false };
  }

  let selected: CardMailFileSelection | null;
  try {
    check();
    selected = await pickCardMailAttachmentFile(
      document.id,
      window,
      started.inline,
      check,
      native.dialog,
    );
    check();
  } catch (error) {
    if (!document.signal.aborted) {
      await call({ phase: 'cancel-mail-pick', ticket: started.ticket }).catch(() => undefined);
    }
    throw error;
  }

  if (!selected) {
    await call({ phase: 'cancel-mail-pick', ticket: started.ticket });
    check();
    return { ok: true };
  }

  const committed = await call({
    phase: 'commit-mail-pick',
    ticket: started.ticket,
    selection: selected,
    callId,
    actionId,
    ...(normalizedPrompt !== undefined ? { prompt: normalizedPrompt } : {}),
    ...(normalizedFormValues !== undefined ? { formValues: normalizedFormValues } : {}),
    ...(normalizedModel !== undefined ? { modelSelection: normalizedModel } : {}),
  }) as { ok?: unknown } | null;
  check();
  return { ok: committed?.ok === true };
}
