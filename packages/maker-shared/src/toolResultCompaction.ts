export interface ToolResultCompactionMarker {
  type: 'tool_result_compacted';
  version: 1;
  originalBytes: number;
  compactedAt: number;
  diagnostics?: ToolResultDiagnostics;
}

export function projectToolResultPresentation(outer: Record<string, unknown>): Record<string, unknown> {
  const result = outer.result;
  if (outer.ok !== true || result === null || typeof result !== 'object' || Array.isArray(result)) return outer;
  const inner = result as Record<string, unknown>;
  const projected: Record<string, unknown> = { ...inner, ...outer, ...(inner._xdt_render_image === false ? { _xdt_render_image: false } : {}) };
  for (const key of ['xdt_delivered_files', 'xdt_saved_files']) {
    if (!Object.hasOwn(outer, key)) delete projected[key];
  }
  if (inner.xdt_media_inline === true) {
    if (!Object.hasOwn(outer, 'xdt_image_url')) delete projected.xdt_image_url;
    if (!Object.hasOwn(outer, 'xdt_video_url')) delete projected.xdt_video_url;
  }
  return projected;
}

export interface ToolResultDiagnostics {
  previousFailure?: { errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED'; firedAt: number; laterRunSucceeded: boolean };
  ok?: boolean;
  isError?: boolean;
  errorCode?: string;
  outcome?: 'confirmed' | 'unknown' | 'failed';
  outcomeUnknown?: boolean;
  effect?: 'confirmed' | 'unverifiable' | 'refused';
  deliveryMode?: 'background' | 'foreground';
  verificationStatus?: 'satisfied' | 'unsatisfied' | 'unknown';
  observationOk?: boolean;
  observationErrorCode?: string;
  afterSnapshotOk?: boolean;
  afterSnapshotErrorCode?: string;
  browserError?: string;
  browserCause?: string;
  browserReason?: string;
  failedStep?: number;
  completed?: number;
  total?: number;
  reservedMediaUrls?: string[];
}

export const COMPUTER_TOOL_ERROR_CODES = [
  'INVALID_ARGS', 'UNKNOWN_TOOL', 'COMPUTER_DRIVER_ERROR', 'CUA_UNAVAILABLE',
  'COMPUTER_DRIVER_INCOMPATIBLE', 'STALE_SNAPSHOT', 'SECURE_FIELD',
  'PATH_NOT_ALLOWED', 'REQUEST_CANCELLED', 'ACTION_OUTCOME_UNKNOWN',
  'POSTCONDITION_NOT_SATISFIED', 'POSTCONDITION_UNVERIFIABLE', 'DESKTOP_INPUT_BUSY', 'DESKTOP_INPUT_YIELDED',
  'APP_NOT_INSTALLED', 'USER_INPUT_ACTIVE', 'HOTKEY_BLOCKED', 'COMPUTER_USE_DISABLED',
  'SECURE_FIELD_CHECK_UNAVAILABLE', 'COMPUTER_DRIVER_UPDATING', 'DRIVER_OUTPUT_SCHEMA_MISMATCH',
  'RECOVERY_FAILED', 'RECOVERY_TIMEOUT', 'REPLAY_BUDGET_EXCEEDED', 'TRAJECTORY_VALIDATION_FAILED',
  'SCREEN_SHARING_REQUIRES_FOREGROUND_HID', 'SYSTEM_DIALOG_REQUIRES_PERSON',
  'window_id_not_found', 'window_not_found', 'ELEMENT_NOT_FOUND', 'stale_element_token',
  'screenshot_context_missing', 'zoom_context_missing', 'capture_expired', 'typed_output_mismatch',
  'ambiguous_window_target', 'bring_to_front_exact_window_unverified', 'window_owner_pid_mismatch',
  'invalid_arguments', 'element_bounds_unavailable', 'element_not_visible', 'px_capture_unavailable', 'ax_app_launching', 'user_busy',
  'background_unavailable', 'foreground_unavailable', 'browser_consent_required',
  'minimized_or_hidden_window', 'target_focus_unconfirmed', 'off_space_or_ax_unresolved', 'tool_invocation_failed',
  'element_outside_target_window', 'type_text_incomplete', 'select_menu_would_raise_window',
  'window_not_key', 'no_focused_text_input', 'delivery_failed', 'target_occluded', 'target_changed',
  'px_frame_mismatch', 'app_unresponsive', 'ax_window_unresolved', 'popup_keyboard_grab', 'write_not_applied',
  'screen_locked', 'internal_error',
] as const;

export type ComputerToolErrorCode = typeof COMPUTER_TOOL_ERROR_CODES[number];

export function sanitizeToolResultDiagnostics(value: unknown): ToolResultDiagnostics | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of ['ok', 'isError', 'outcomeUnknown', 'observationOk', 'afterSnapshotOk']) {
    if (typeof source[key] === 'boolean') result[key] = source[key];
  }
  const previous = source.previousFailure as Partial<NonNullable<ToolResultDiagnostics['previousFailure']>> | undefined;
  if (previous?.errorCode === 'TASK_ACTION_AUTHORIZATION_EXPIRED' && typeof previous.firedAt === 'number'
    && Number.isSafeInteger(previous.firedAt) && previous.firedAt > 0 && typeof previous.laterRunSucceeded === 'boolean') {
    result.previousFailure = { errorCode: previous.errorCode, firedAt: previous.firedAt, laterRunSucceeded: previous.laterRunSucceeded };
  }
  for (const key of ['failedStep', 'completed', 'total']) {
    const count = source[key];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 && count <= 1000) result[key] = count;
  }
  const enums: Record<string, readonly string[]> = {
    outcome: ['confirmed', 'unknown', 'failed'],
    effect: ['confirmed', 'unverifiable', 'refused'],
    deliveryMode: ['background', 'foreground'],
    verificationStatus: ['satisfied', 'unsatisfied', 'unknown'],
    errorCode: [
      'TASK_ACTION_AUTHORIZATION_EXPIRED', 'INVALID_ARGS', 'UNKNOWN_TOOL', 'COMPUTER_DRIVER_ERROR', 'CUA_UNAVAILABLE',
      'COMPUTER_DRIVER_INCOMPATIBLE', 'STALE_SNAPSHOT', 'SECURE_FIELD',
      'PATH_NOT_ALLOWED', 'REQUEST_CANCELLED', 'ACTION_OUTCOME_UNKNOWN',
      'POSTCONDITION_NOT_SATISFIED', 'POSTCONDITION_UNVERIFIABLE', 'DESKTOP_INPUT_BUSY', 'DESKTOP_INPUT_YIELDED',
      'APP_NOT_INSTALLED', 'USER_INPUT_ACTIVE', 'HOTKEY_BLOCKED', 'COMPUTER_USE_DISABLED',
      'SECURE_FIELD_CHECK_UNAVAILABLE', 'COMPUTER_DRIVER_UPDATING', 'DRIVER_OUTPUT_SCHEMA_MISMATCH',
      'RECOVERY_FAILED', 'RECOVERY_TIMEOUT', 'REPLAY_BUDGET_EXCEEDED', 'TRAJECTORY_VALIDATION_FAILED',
      'SCREEN_SHARING_REQUIRES_FOREGROUND_HID', 'SYSTEM_DIALOG_REQUIRES_PERSON',
      'window_id_not_found', 'window_not_found', 'ELEMENT_NOT_FOUND', 'stale_element_token',
      'screenshot_context_missing', 'zoom_context_missing', 'capture_expired', 'typed_output_mismatch',
      'ambiguous_window_target', 'bring_to_front_exact_window_unverified', 'window_owner_pid_mismatch',
      'invalid_arguments', 'element_bounds_unavailable', 'element_not_visible', 'px_capture_unavailable', 'ax_app_launching', 'user_busy',
      'background_unavailable', 'foreground_unavailable', 'browser_consent_required',
      'minimized_or_hidden_window', 'target_focus_unconfirmed', 'off_space_or_ax_unresolved', 'tool_invocation_failed',
      'element_outside_target_window', 'type_text_incomplete', 'select_menu_would_raise_window',
      'window_not_key', 'no_focused_text_input', 'delivery_failed', 'target_occluded', 'target_changed',
      'px_frame_mismatch', 'app_unresponsive', 'ax_window_unresolved', 'popup_keyboard_grab', 'write_not_applied',
      'screen_locked', 'internal_error',
      'ACT_INVALID_REQUEST', 'BROWSER_UNAVAILABLE', 'BROWSER_NOT_CONNECTED',
      'BROWSER_RUNTIME_ACTION_FAILED', 'BROWSER_RUNTIME_INVALID_REQUEST', 'TIMEOUT',
      'BROWSER_RUNTIME_NOT_CONFIGURED', 'BROWSER_RUNTIME_UNAVAILABLE', 'BROWSER_SCREENSHOT_INVALID',
      'BROWSER_SCREENSHOT_TOO_LARGE', 'BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE',
      'BROWSER_RENDER_UNAVAILABLE', 'BROWSER_RENDER_FAILED', 'BROWSER_RENDER_TIMEOUT',
      'INVALID_EXTENSION', 'NO_SESSION_CONTEXT', 'FILE_TOO_LARGE', 'FILE_EXISTS', 'NOT_A_FILE',
      'REMOTE_SESSION_UNSUPPORTED', 'ATOMIC_PUBLISH_UNSUPPORTED', 'UNSUPPORTED_ENCODING', 'READ_TIMEOUT',
    ],
    browserError: [
      'STALE_REF', 'WAIT_TIMEOUT', 'EVAL_BLOCKED_BY_PAGE', 'CONTENT_NOT_READY', 'ACT_TARGET_ID_MISMATCH',
      'CHROME_OPERATION_FAILED', 'ADDRESS_UNVERIFIED', 'PAGE_CHANGED', 'TAB_NOT_VISIBLE', 'SCREENSHOT_TIMEOUT',
      'TAB_CLOSED', 'TAB_ACCESS_FAILED', 'SCREENSHOT_FRAME_UNVERIFIED', 'EVAL_FAILED',
      'EXTENSION_TIMEOUT', 'EXTENSION_DISCONNECTED', 'BRIDGE_PORTS_BUSY', 'BROWSER_EXTENSION_FAILED',
      'DEBUGGER_NOT_ALLOWED', 'DEBUGGER_UNAVAILABLE', 'UPLOAD_EXPIRED', 'UPLOAD_PATH_NOT_ALLOWED',
      'UPLOAD_TARGET_UNSUPPORTED',
    ],
    browserCause: [
      'FRAME_NOT_READY', 'PERMISSION_DENIED', 'TAB_OR_WINDOW_GONE', 'PAGE_UNAVAILABLE',
      'CAPTURE_RATE_LIMITED', 'BROWSER_BUSY', 'SCRIPT_CONNECTION_LOST', 'UNKNOWN',
    ],
    browserReason: ['DOCUMENT_UNAVAILABLE'],
  };
  enums.observationErrorCode = enums.errorCode;
  enums.afterSnapshotErrorCode = enums.errorCode;
  for (const [key, allowed] of Object.entries(enums)) {
    if (typeof source[key] === 'string' && allowed.includes(source[key])) result[key] = source[key];
  }
  if (result.isError !== true && result.ok !== false && Array.isArray(source.reservedMediaUrls)) {
    const reservedUrlRe = /^(?:xdt-image:\/\/(?:feishu-media-images|feishu-media-files|lizi-art-media-images|lizi-confluence-attachments|lizi-jira-attachments)|xdt-video:\/\/lizi-art-media-videos)\/[A-Za-z0-9._%+-]+$/;
    const urls: string[] = [];
    const seen = new Set<string>();
    let totalChars = 0;
    for (const entry of source.reservedMediaUrls) {
      if (typeof entry !== 'string' || entry.length > 160 || entry.includes('..') || entry.endsWith('.xdt-meta.json')) continue;
      if (!reservedUrlRe.test(entry) || seen.has(entry)) continue;
      if (urls.length >= 8 || totalChars + entry.length + 3 > 600) break;
      seen.add(entry);
      urls.push(entry);
      totalChars += entry.length + 3;
    }
    if (urls.length > 0) result.reservedMediaUrls = urls;
  }
  return Object.keys(result).length ? result as ToolResultDiagnostics : undefined;
}

export function extractToolResultDiagnostics(content: unknown, unwrapMcp = true): ToolResultDiagnostics | undefined {
  const maxDiagnosticTextLength = 1024 * 1024;
  const collectReservedMediaUrls = (source: unknown): string[] | undefined => {
    let raw = '';
    if (typeof source === 'string') {
      raw = source;
    } else if (source && typeof source === 'object') {
      try { raw = JSON.stringify(source); } catch { return undefined; }
    }
    if (!raw || raw.length > maxDiagnosticTextLength || (!raw.includes('xdt-image://') && !raw.includes('xdt-video://'))) {
      return undefined;
    }
    const tokenRe = /xdt-(?:image|video):\/\/[^\s"'<>\x60\\)\]}]+/g;
    const validRe = /^(?:xdt-image:\/\/(?:feishu-media-images|feishu-media-files|lizi-art-media-images|lizi-confluence-attachments|lizi-jira-attachments)|xdt-video:\/\/lizi-art-media-videos)\/[A-Za-z0-9._%+-]+$/;
    const urls: string[] = [];
    const seen = new Set<string>();
    let totalChars = 0;
    for (const match of raw.matchAll(tokenRe)) {
      const candidate = match[0];
      if (!candidate || candidate.length > 160 || candidate.includes('..') || candidate.endsWith('.xdt-meta.json')) continue;
      if (!validRe.test(candidate) || seen.has(candidate)) continue;
      if (urls.length >= 8 || totalChars + candidate.length + 3 > 600) break;
      seen.add(candidate);
      urls.push(candidate);
      totalChars += candidate.length + 3;
    }
    return urls.length > 0 ? urls : undefined;
  };
  let value = content;
  let isError = false;
  for (let layer = 0; layer < 2 && typeof value === 'string'; layer += 1) {
    let text = value;
    const footer = '\n\n[tool result diagnostics: ';
    const suffix = ']\n\n[tool result truncated: stored first 8KB]';
    const position = text.lastIndexOf(footer);
    if (position >= 0 && text.endsWith(suffix) && text.length - position <= 1024) {
      try {
        return sanitizeToolResultDiagnostics(JSON.parse(text.slice(position + footer.length, -suffix.length)));
      } catch { return undefined; }
    }
    text = text.trim();
    if (text.startsWith('<tool_use_error>') && text.endsWith('</tool_use_error>')) {
      text = text.slice(16, -17).trim();
      isError = true;
    }
    if (text.length > maxDiagnosticTextLength) return isError ? { isError: true } : undefined;
    if (!text.startsWith('{') && !text.startsWith('"')) {
      if (isError) return { isError: true };
      const reservedMediaUrls = collectReservedMediaUrls(text);
      return reservedMediaUrls ? sanitizeToolResultDiagnostics({ reservedMediaUrls }) : undefined;
    }
    if (isError && text.startsWith('{')) {
      const marker = "\n\nThis tool's input schema was not in your prompt when you called it. The input schema is: ";
      const at = text.indexOf(marker);
      if (at > 0) {
        const tail = text.slice(at + marker.length);
        const hint = /\nIf your input does not match this schema, correct it and call the tool again\. If it matches, the error above has another cause\. If the corrected call fails the same way, call ToolSearch with query "select:[\w.-]+" to load the tool, then call it again\.$/.exec(tail);
        if (!hint) return { isError: true };
        try {
          const schema = JSON.parse(tail.slice(0, hint.index));
          const refusal = JSON.parse(text.slice(0, at));
          if (schema?.type === 'object' && schema.properties && typeof schema.properties === 'object'
            && !Array.isArray(schema.properties) && refusal?.ok === false && typeof refusal.errorCode === 'string') {
            return sanitizeToolResultDiagnostics({ isError: true, ok: false, errorCode: refusal.errorCode });
          }
        } catch { return { isError: true }; }
        return { isError: true };
      }
    }
    try { value = JSON.parse(text); } catch {
      if (isError) return { isError: true };
      const reservedMediaUrls = collectReservedMediaUrls(text);
      return reservedMediaUrls ? sanitizeToolResultDiagnostics({ reservedMediaUrls }) : undefined;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (isError) return { isError: true };
    const reservedMediaUrls = collectReservedMediaUrls(value);
    return reservedMediaUrls ? sanitizeToolResultDiagnostics({ reservedMediaUrls }) : undefined;
  }
  const root = value as Record<string, unknown>;
  if (root.type === 'tool_result_redacted' && root.ok === false && root.isError === true) {
    return sanitizeToolResultDiagnostics(root);
  }
  const object = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const isFailureObject = (obj: Record<string, unknown>): boolean =>
    isError
    || obj.isError === true
    || obj.ok === false
    || obj.success === false
    || (typeof obj.status === 'string' && ['error', 'failed', 'failure'].includes(obj.status.toLowerCase()));
  if (unwrapMcp && Array.isArray(root.content)) {
    const [first, ...rest] = root.content;
    const block = object(first);
    let payload: unknown;
    if (block.type === 'text' && typeof block.text === 'string') {
      if (rest.length === 0) payload = block.text;
      else if (block.text.length <= maxDiagnosticTextLength && rest.every(item => object(item).type === 'image')) {
        try {
          const batch = object(JSON.parse(block.text));
          if (batch.action === 'batch' && batch.ok === false && batch.tool === undefined && Array.isArray(batch.steps)) payload = batch;
        } catch { }
      }
    }
    if (payload !== undefined) {
      return sanitizeToolResultDiagnostics({
        ...extractToolResultDiagnostics(payload, false),
        ...(typeof root.isError === 'boolean' ? { isError: root.isError } : {}),
        ...(isError ? { isError: true } : {}),
      });
    }
  }
  if (
    root.truncated === true &&
    (typeof root.xdt_card_id === 'string' ||
      typeof root.xdt_anchor_card_id === 'string' ||
      typeof root.xdt_image_url === 'string' ||
      typeof root.xdt_video_url === 'string' ||
      typeof root.xdt_audio_url === 'string' ||
      Array.isArray(root.xdt_image_urls) ||
      Array.isArray(root.xdt_video_urls) ||
      Array.isArray(root.xdt_audio_urls) ||
      Array.isArray(root.xdt_audio_tracks) ||
      Array.isArray(root._xdt_audio_tracks) ||
      Array.isArray(root.xdt_media_produced) ||
      Array.isArray(root.xdt_delivered_files) ||
      Array.isArray(root.xdt_saved_files) ||
      Array.isArray(root._xdt_model_files) ||
      Array.isArray(object(root._xdt_actions).buttons))
  ) {
    const base = sanitizeToolResultDiagnostics(root.diagnostics) ?? sanitizeToolResultDiagnostics({ ok: root.ok });
    const reservedMediaUrls = !isFailureObject(root) ? collectReservedMediaUrls(root) : undefined;
    return reservedMediaUrls
      ? sanitizeToolResultDiagnostics({ ...(base ?? {}), reservedMediaUrls: [...(base?.reservedMediaUrls ?? []), ...reservedMediaUrls] })
      : base;
  }
  const data = root.tool !== undefined || root.errorCode !== undefined ? object(root.data) : root;
  const steps = Array.isArray(root.steps) ? root.steps : [];
  const failedStep = root.action === 'batch' && root.ok === false && typeof root.failedStep === 'number'
    && Number.isSafeInteger(root.failedStep) && root.failedStep >= 0 && root.failedStep < steps.length
    ? object(steps[root.failedStep]) : undefined;
  const browserFailure = root.ok === false && root.tool === undefined && typeof root.action === 'string'
    && (root.action === 'act' || root.action === 'read'
      || (root.action !== 'batch' && typeof root.errorCode === 'string' && root.errorCode.startsWith('BROWSER_')));
  const failure = failedStep ?? (browserFailure ? root : {});
  const failureData = object(failure.data);
  const failedPage = failure.action === 'read' && Array.isArray(failure.pages)
    ? object(failure.pages.find(page => object(page).ok === false)) : {};
  const reservedMediaUrls = !isFailureObject(root) ? collectReservedMediaUrls(root) : undefined;
  return sanitizeToolResultDiagnostics({
    ok: root.ok,
    previousFailure: root.ok === true && typeof object(root.data).deleted === 'string'
      ? object(root.data).previousFailure : undefined,
    isError: isError ? true : root.isError,
    errorCode: root.errorCode ?? root.code ?? object(root.refusal).code ?? failure.errorCode ?? failedPage.errorCode,
    browserError: failureData.error ?? failedPage.error,
    browserCause: failureData.cause ?? failedPage.cause,
    browserReason: failureData.reason ?? failedPage.reason,
    ...(failedStep ? { failedStep: root.failedStep, completed: root.completed, total: root.total } : {}),
    outcome: object(root.outcome).status,
    outcomeUnknown: data.outcome_unknown,
    effect: data.effect,
    deliveryMode: object(data.delivery).mode,
    verificationStatus: object(object(root.postcheck).data).status ?? data.status,
    observationOk: object(root.observation).ok,
    observationErrorCode: object(root.observation).errorCode,
    afterSnapshotOk: object(root.afterSnapshot).ok,
    afterSnapshotErrorCode: object(root.afterSnapshot).errorCode,
    ...(reservedMediaUrls ? { reservedMediaUrls } : {}),
  });
}

export function parseToolResultCompactionMarker(
  content: unknown,
): ToolResultCompactionMarker | null {
  let parsed = content;
  if (typeof parsed === 'string') {
    if (!parsed.includes('tool_result_compacted')) return null;
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    record.type !== 'tool_result_compacted' ||
    record.version !== 1 ||
    typeof record.originalBytes !== 'number' ||
    !Number.isFinite(record.originalBytes) ||
    record.originalBytes < 0 ||
    typeof record.compactedAt !== 'number' ||
    !Number.isFinite(record.compactedAt) ||
    record.compactedAt < 0
  ) {
    return null;
  }
  const diagnostics = sanitizeToolResultDiagnostics(record.diagnostics);
  return {
    type: 'tool_result_compacted',
    version: 1,
    originalBytes: record.originalBytes,
    compactedAt: record.compactedAt,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

const COMPACTED_BYTE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;

export function formatToolResultCompactionBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  let value = Math.round(bytes);
  let unit = 0;
  while (value >= 1024 && unit < COMPACTED_BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  for (;;) {
    const text =
      unit === 0
        ? `${value}`
        : unit === 1
          ? value < 10
            ? value.toFixed(1)
            : `${Math.round(value)}`
          : value.toFixed(1);
    if (Number(text) < 1024 || unit === COMPACTED_BYTE_UNITS.length - 1) {
      return `${text} ${COMPACTED_BYTE_UNITS[unit]}`;
    }
    value = Number(text) / 1024;
    unit += 1;
  }
}
