import type { ComputerToolErrorCode } from '@cindy/maker-shared/tool-result-compaction';

export function isUnavailableDesktopObservation(data: unknown): boolean {
  if (!data || typeof data !== 'object') return true;
  const state = data as Record<string, unknown>;
  return !computerResultOutcome('get_desktop_state', data).ok
    || typeof state.capture_id !== 'string' || !state.capture_id
    || state.screenshot_frame_valid === false
    || (state.screenshot_error !== undefined && state.screenshot_error !== null);
}

export function isUnavailableWindowObservation(
  data: unknown,
  args: Record<string, unknown>,
): boolean {
  const captureMode = typeof args.screenshot_out_file === 'string' || args.include_screenshot === true
    ? 'vision'
    : args.include_screenshot === false ? 'ax' : args.capture_mode;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return args.include_accessibility_tree === false;
  const state = data as Record<string, unknown>;
  if (state.ok === false || state.isError === true) return true;
  if (args.include_accessibility_tree === false &&
      !(typeof state.screenshot_file_path === 'string' && state.screenshot_file_path.trim())) return true;
  const screenshotFailed =
    state.screenshot_frame_valid === false ||
    (state.screenshot_error !== undefined && state.screenshot_error !== null);
  const hasElements =
    Array.isArray(state.elements) && state.elements.length > 0;
  const hasTree =
    typeof state.tree_markdown === 'string' &&
    state.tree_markdown.trim().length > 0;
  const axUnavailable = state.degraded === true && !hasElements && !hasTree;
  if (captureMode === 'vision' || captureMode === 'som')
    return screenshotFailed;
  if (captureMode === 'ax') return axUnavailable;
  return screenshotFailed && axUnavailable;
}

export function computerResultOutcome(
  name: string,
  data: unknown,
): {
  ok: boolean;
  errorCode?: ComputerToolErrorCode;
  outcome?: {
    status: 'confirmed' | 'unknown' | 'failed';
    next_step: 'verify_state' | 'fresh_state' | 'done';
  };
} {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return name === 'verify_state'
      ? {
          ok: false,
          errorCode: 'POSTCONDITION_UNVERIFIABLE',
          outcome: { status: 'unknown', next_step: 'fresh_state' },
        }
      : { ok: true };
  }
  const result = data as Record<string, unknown>;
  const failure = result.ok === false || result.isError === true || result.effect === 'refused';
  if (failure) {
    return {
      ok: false,
      errorCode: typeof result.code === 'string' ? result.code as ComputerToolErrorCode : 'COMPUTER_DRIVER_ERROR',
      outcome: { status: 'failed', next_step: 'fresh_state' },
    };
  }
  if (name === 'verify_state') {
    const satisfied = result.status === 'satisfied' && result.stable !== false;
    const unsatisfied = result.status === 'unsatisfied';
    return {
      ok: satisfied,
      ...(satisfied ? {} : { errorCode: unsatisfied ? 'POSTCONDITION_NOT_SATISFIED' : 'POSTCONDITION_UNVERIFIABLE' }),
      outcome: {
        status: satisfied ? 'confirmed' : unsatisfied ? 'failed' : 'unknown',
        next_step: satisfied ? 'done' : 'fresh_state',
      },
    };
  }
  if (typeof result.effect === 'string') {
    return {
      ok: true,
      outcome: {
        status: result.effect === 'confirmed' && !isSelectionOnlyClick(name, result) ? 'confirmed' : 'unknown',
        next_step: 'verify_state',
      },
    };
  }
  return { ok: true };
}

function isSelectionOnlyClick(name: string, result: Record<string, unknown>): boolean {
  return name === 'click'
    && typeof result.summary === 'string'
    && result.summary.includes('Selected nearest ')
    && /confirmed AXSelected=true\.?$/.test(result.summary.trimEnd());
}

const POINTER_TOOLS: ReadonlySet<string> = new Set(['click', 'double_click', 'right_click', 'drag']);
const FOREGROUND_RETRY_PHRASE = 'retry with delivery_mode:"foreground" if nothing changed';

function withoutForegroundRetryAdvice(text: string): string {
  const parts = text.split(FOREGROUND_RETRY_PHRASE);
  return parts.map((part, index) =>
    index < parts.length - 1 ? part.trimEnd().replace(/ (?:and|or)$/, '') : part).join('');
}

const BACKGROUND_FIRST_HINT = 'If the expected change is missing, first try another background route: the element\'s window-local coordinates, double_click, a menu bar item, a keyboard shortcut or set_value. Foreground delivery moves the person\'s pointer and is refused while they use this computer; use it only when no background route works.';
const SELECTION_ONLY_HINT = 'Only the accessibility selection was written; the app may not have run its click action (Xcode\'s project navigator does not). If the expected change is missing, click the row\'s window-local coordinates or double_click it in the background.';

const PEN_DRAG = /\bsynthetic-pen injection\b/;
const PEN_DRAG_HINT = 'This drag was delivered as touch, so text stays unselected and mouse-only controls may not move. If the expected change is missing, try set_value or a keyboard selection; if neither fits, observe again and repeat the drag with delivery_mode:"foreground". Foreground delivery moves the person\'s pointer and is refused while they use this computer.';

export function normalizePointerAdvice(name: string, data: unknown): unknown {
  if (!POINTER_TOOLS.has(name) || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  const result = data as Record<string, unknown>;
  if (!computerResultOutcome(name, result).ok) return data;
  const stripped = (value: unknown) => typeof value === 'string' ? withoutForegroundRetryAdvice(value) : value;
  const summary = stripped(result.summary);
  const hint = stripped(result.hint);
  const selectionOnly = isSelectionOnlyClick(name, result);
  const penDrag = name === 'drag' && result.effect !== 'confirmed'
    && typeof result.summary === 'string' && PEN_DRAG.test(result.summary);
  if (!selectionOnly && !penDrag && summary === result.summary && hint === result.hint) return data;
  const advice = penDrag ? PEN_DRAG_HINT : selectionOnly ? SELECTION_ONLY_HINT : BACKGROUND_FIRST_HINT;
  return {
    ...result,
    ...(summary === undefined ? {} : { summary }),
    hint: typeof hint === 'string' && hint.trim() ? `${hint.trim()} ${advice}` : advice,
  };
}

const DRIVER_BATCH_NUDGE = /Send known next actions in one run_steps call|Batch known actions with run_steps/;

export function normalizeBatchAdvice(
  data: unknown,
  target: { pid?: unknown; window_id?: unknown } | 'in_batch',
): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const result = data as Record<string, unknown>;
  const hint = result.hint;
  if (typeof hint !== 'string') return data;
  const at = hint.search(DRIVER_BATCH_NUDGE);
  if (at < 0) return data;
  const before = hint.slice(0, at).trimEnd();
  let advice = '';
  if (target !== 'in_batch') {
    const ready = Number.isInteger(target.pid) && Number.isInteger(target.window_id)
      ? ` Ready: run_steps({pid:${target.pid},window_id:${target.window_id},steps:[{tool:"click",args:{element_token:"…"}},{tool:"press_key",args:{key:"…"}}],observe:{}})`
      : '';
    advice = `Send the known next actions on this window in one run_steps call with a final observe:{} instead of one call each: steps run in order, a delivered step whose effect cannot be confirmed does not stop the batch, and the first error or refusal does.${ready}`;
  }
  const next = [before, advice].filter(Boolean).join(' ');
  if (next) return { ...result, hint: next };
  const { hint: _hint, ...rest } = result;
  return rest;
}

export function refusalAdvice(
  name: string,
  args: Record<string, unknown>,
  code: string | undefined,
  message: string,
): string | undefined {
  const target = typeof args.element_token === 'string'
    ? `element_token:${JSON.stringify(args.element_token)}`
    : typeof args.element_index === 'number' ? `element_index:${args.element_index}` : 'element_token:"…"';
  if (code === 'select_menu_would_raise_window') {
    return `Opening this dropdown in the background would raise the window. Choose the option without opening it: set_value({pid:${String(args.pid)},window_id:${String(args.window_id ?? '…')},${target},value:"<exact option text>"}). If the option texts are unknown, read them with get_window_state first. Do not click the dropdown again.`;
  }
  if (code === 'SYSTEM_DIALOG_REQUIRES_PERSON') {
    return 'This is a system permission or security prompt that only the person may answer. Tell them which prompt is waiting and what it asks, then stop until they have answered it. Do not try another tool, delivery mode or the shell.';
  }
  if (code === 'screenshot_context_missing' && args.target === undefined) {
    if (name === 'zoom') {
      return 'Read this window with get_window_state and include_screenshot:true before zooming. If a fresh screenshot still fails, use the full screenshot or element tokens instead of repeating zoom.';
    }
    return 'Call get_window_state with the same pid and window_id and include_screenshot:true. Wait for the result, check what already happened and locate the target on that fresh screenshot. Do not reuse old coordinates or replay earlier steps. Cindy manages the session.';
  }
  if (name === 'set_value' && /No option matching/i.test(message)) {
    return 'Use the exact option text from the available choices and a current element_token. If the choice is missing, inspect the dropdown with get_window_state instead of guessing more values.';
  }
  if (name === 'set_value' && /Allow JavaScript from Apple Events/i.test(message)) {
    return `Safari lets set_value choose a web dropdown option only through its "Allow JavaScript from Apple Events" developer setting, which is off. Do not change browser settings yourself, and do not retry set_value. Pick the option in the background by typing its first characters into the closed dropdown, which selects the first option that starts with them: type_text({pid:${String(args.pid)},window_id:${String(args.window_id ?? '…')},${target},text:"<start of the option text>"}), then confirm with observe:{include_screenshot:true}. Clicking an option in the opened menu is refused (the menu is its own window) and arrow keys do not reach it. If typing does not pick it, ask the person to turn that setting on, or to allow foreground clicks.`;
  }
  if (name === 'hotkey' && code === 'window_not_key') {
    return 'The shortcut was not sent because this window is not the key window of its app, and a background shortcut only reaches the key window. Do not repeat the same shortcut. If the app has a menu item for this command, run it with invoke_menu; in a file dialog, set the path or name field with set_value instead of opening Go to Folder.';
  }
  if (code === 'POSTCONDITION_UNVERIFIABLE') {
    return 'The driver could not judge this condition, so this is not evidence that the action failed. Text predicates on web, Electron or other web-content windows stay unknown (unknown_reason: untrusted_source) until timeout_ms. Do not repeat the same check: read the window with get_window_state (narrow it with query) and judge from its elements or screenshot. Use a role-only selector if it can prove the condition without text.';
  }
  if (name === 'press_key' && /Unknown key name/i.test(message)) {
    return 'press_key sends one physical key by name: return, tab, escape, space, delete, left/right/up/down, pageup/pagedown, home/end, f1-f12, a letter, a digit or unshifted punctuation. A character typed with Shift has no key of its own: use hotkey with shift and the key that types it on this keyboard (keys:["shift","8"] types * on a US layout), type_text when a text field has focus, or click the app\'s on-screen control for it.';
  }
  return undefined;
}

const CLI_SESSION_ADVICE_PREFIX = /Snapshots belong to the session that read them, and an unnamed one-shot CLI call/gi;

export function withoutCliSessionAdvice(text: string): string {
  // Literal prefix match plus indexOf, instead of a `[^.]*` regex, so repeated prefixes cannot cause polynomial backtracking.
  const prefix = new RegExp(CLI_SESSION_ADVICE_PREFIX.source, 'gi');
  let out = '';
  let from = 0;
  for (;;) {
    prefix.lastIndex = from;
    const match = prefix.exec(text);
    if (!match) break;
    const end = text.indexOf('.', match.index + match[0].length);
    if (end < 0) break;
    out += text.slice(from, match.index);
    from = end + 1;
  }
  return (out + text.slice(from)).trimEnd();
}

export function normalizeScreenshotFailure(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const result = { ...data as Record<string, unknown> };
  for (const field of ['message', 'hint', 'error', 'summary']) {
    const text = result[field];
    if (typeof text === 'string') result[field] = withoutCliSessionAdvice(text);
  }
  return result;
}

export function normalizeInputFailureAdvice(name: string, code: string | undefined, data: unknown): unknown {
  if (code === 'screenshot_context_missing') return normalizeScreenshotFailure(data);
  if (name !== 'type_text' || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  let message: string;
  if (code === 'background_unavailable') {
    message = 'Background text input was refused. Stop and report the refusal; do not switch to foreground or shell-simulated input to bypass it. For Electron/browser/web-content fields, use get_window_state to inspect the target; set_value with a fresh element_token is the supported text route when continuing is appropriate. Cindy type_text does not accept x/y.';
  } else if (code === 'type_text_incomplete') {
    message = 'Text input did not complete; some characters may already have been delivered. Do not resend the text or its suffix, switch delivery modes, or use shell-simulated input. Stop and report the incomplete input. Inspect the current field with get_window_state. Check what actually arrived before any further edit, even when the delivered count is zero. Never overwrite the field automatically.';
  } else {
    return data;
  }
  const { lastResult, ...evidence } = withoutRecoveryAdvice(data as Record<string, unknown>);
  const nested = lastResult && typeof lastResult === 'object' && !Array.isArray(lastResult)
    ? { lastResult: withoutRecoveryAdvice(lastResult as Record<string, unknown>) }
    : lastResult === undefined ? {} : { lastResult };
  return { ...evidence, ...nested, message };
}

function withoutRecoveryAdvice(value: Record<string, unknown>): Record<string, unknown> {
  const { message: _message, hint: _hint, next_call: _nextCall, summary: _summary, escalation: _escalation, ...rest } = value;
  return rest;
}
