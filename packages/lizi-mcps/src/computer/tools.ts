import { z } from 'zod';
import type { ComputerMcpCallContext, ComputerMcpDeps, ComputerMcpToolName } from '../types.js';
import { RUN_STEPS_MAX_STEPS } from './steps.js';

export { RUN_STEPS_ALLOWED_TOOLS } from './steps.js';

export interface ComputerToolDef {
  name: ComputerMcpToolName;
  description: string;
  inputShape: z.ZodRawShape;
  readOnly?: boolean;
}

const SNAPSHOT_ID_ARG = z
  .string()
  .optional()
  .describe(
    'Top-level snapshot_id returned by the get_window_state call this element_index comes from. Pass it with element_index and window_id: once the session has observed a window, an element_index action without window_id and snapshot_id is rejected with STALE_SNAPSHOT, and an action whose snapshot is no longer the latest observation of the window is rejected so you can re-observe instead of acting on the wrong element.',
  );

const ELEMENT_TOKEN_ARG = z.string().min(1).optional().describe(
  'element_token from the latest get_window_state: `<data.snapshot_id>:<row>` for a tree_markdown row [row], or elements[].element_token when listed. Never invent or reuse it after another observation.',
);

const DESKTOP_TARGET_ARG = z.object({
  kind: z.literal('desktop'),
  display_id: z.literal('primary'),
}).strict().optional().describe('Explicit full-display pointer target for menu-bar/status items. Requires user-authorized foreground control and a fresh get_desktop_state capture_id. Never inferred from a window action failure.');

export function isDesktopComputerTarget(args: Record<string, unknown>): boolean {
  return (args.target as { kind?: unknown } | undefined)?.kind === 'desktop';
}

export function computerPointerTargetError(name: string, args: Record<string, unknown>): string | undefined {
  if (name !== 'click' && name !== 'drag') return;
  if (!isDesktopComputerTarget(args)) {
    if (typeof args.pid !== 'number') return 'Window input requires pid; use an explicit desktop target for the menu bar.';
    if (args.capture_id !== undefined) return 'capture_id is only accepted with an explicit desktop target.';
    return;
  }
  if ((args.target as { display_id?: unknown }).display_id !== 'primary')
    return 'Desktop input requires display_id:"primary".';
  const windowFields = ['pid', 'window_id', 'element_index', 'element_token', 'snapshot_id', 'from_zoom', 'action', 'debug_image_out', 'observe', 'postcondition'];
  if (windowFields.some((key) => args[key] !== undefined))
    return 'Desktop input cannot mix window/element targets or window observations. Read get_desktop_state afterwards.';
  if (args.delivery_mode !== 'foreground' || typeof args.capture_id !== 'string' || !args.capture_id)
    return 'Desktop input requires explicit delivery_mode:"foreground" and the capture_id from a fresh get_desktop_state.';
  const coordinates = name === 'drag' ? ['from_x', 'from_y', 'to_x', 'to_y'] : ['x', 'y'];
  if (coordinates.some((key) => typeof args[key] !== 'number' || !Number.isFinite(args[key]) || (args[key] as number) < 0))
    return 'Desktop pointer coordinates must be nonnegative pixels from the matching desktop screenshot.';
}

const POSTCONDITION = z
  .array(
    z
      .object({
        element: z
          .object({
            selector: z
              .object({
                role: z.string().min(1).optional(),
                label_contains: z.string().min(1).optional(),
              })
              .strict(),
            exists: z.literal(true).optional(),
            enabled: z.boolean().optional(),
            selected: z.boolean().optional(),
            value_equals: z.string().optional(),
          })
          .strict()
          .optional(),
        window: z
          .object({
            exists: z.boolean().optional(),
            bounds: z
              .object({
                x: z.number(),
                y: z.number(),
                width: z.number(),
                height: z.number(),
                tolerance_px: z.number().min(0).max(100).optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .refine(
        (value) => Boolean(value.element) !== Boolean(value.window),
        "Specify one element or window predicate",
      ),
  )
  .min(1)
  .max(8);

export const POSTCHECK_ACTION_TOOLS = new Set<ComputerMcpToolName>([
  "click",
  "double_click",
  "right_click",
  "drag",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
  "invoke_menu",
  "bring_to_front",
  "set_window_frame",
]);

export const RUN_STEPS_LOCATOR_INPUT_SHAPE = {
  role: z.string().min(1).optional().describe(
    'Role of the element to locate, for example AXButton. Use with name and optional nth instead of element_index/element_token.',
  ),
  name: z.string().min(1).optional().describe(
    'Label, name or title text of the element to locate. Use with role and optional nth instead of element_index/element_token.',
  ),
  nth: z.number().int().min(0).optional().describe(
    'Zero-based index among elements matching role/name. Omit when exactly one element matches.',
  ),
};

const POST_ACTION_WAIT_ARG = z.enum(['none']).optional().describe(
  'Optional wait override after the action. "none" skips the driver default post-action wait; omit to keep the default.',
);

const CLICK_ACTION_VALUES = [
  'press',
  'show_menu',
  'pick',
  'confirm',
  'cancel',
  'open',
  'show_alternate_ui',
  'show_default_ui',
] as const;

const DESKTOP_CAPTURE_ID_ARG = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Fresh capture_id from get_desktop_state. Only valid with target:{kind:"desktop",display_id:"primary"}; never pass a get_window_state capture_id or snapshot_id here.',
  );

export const WINDOW_READ_SCOPE = {
  query: z.string().optional(),
  max_elements: z.number().int().positive().max(2000).optional().describe('Maximum AX nodes to walk (host default 200). Keep this and query/max_depth stable across rereads; increase only when truncated.'),
  max_depth: z.number().int().positive().optional().describe('Maximum AX tree depth (host default 15).'),
};

const WINDOW_CAPTURE_OPTIONS = {
  include_screenshot: z.boolean().optional(),
  include_accessibility_tree: z.boolean().optional().describe(
    'Set false for screenshot-only window reads on supported drivers. This implies include_screenshot:true and invalidates previous element references. Omit for normal element inspection.',
  ),
};

const COMPUTER_TOOL_DEFINITIONS: readonly ComputerToolDef[] = [
  {
    name: 'status',
    description: 'Check whether the local computer-use driver is installed and callable.',
    readOnly: true,
    inputShape: {},
  },
  {
    name: 'check_permissions',
    description:
      'Check OS-level permissions required by cua-driver without opening system permission prompts.',
    readOnly: true,
    inputShape: {
      prompt: z.literal(false).optional(),
    },
  },
  {
    name: 'get_accessibility_tree',
    description:
      'Return a lightweight desktop snapshot of running apps and visible windows. Use this for fast discovery before heavier per-window inspection.',
    readOnly: true,
    inputShape: {},
  },
  {
    name: 'launch_app',
    description:
      'Launch or locate an application without stealing focus. Prefer bundle_id when known. On an explicit name-resolution failure, Cindy tries a unique exact-name bundle from list_apps once; for a plain name it can also locate a unique running process through list_windows (e.g. {"process_name":"Simulator"}). Located is not newly launched; URL, launch-option and new-instance requests are never replaced by locating.',
    inputShape: {
      name: z.string().optional(),
      bundle_id: z.string().optional(),
      urls: z.array(z.string()).optional(),
      electron_debugging_port: z
        .number()
        .int()
        .optional()
        .describe(
          'Legacy drivers only. On newer cua-driver versions (0.45+), pass ["--remote-debugging-port=<port>"] via additional_arguments instead.',
        ),
      webkit_inspector_port: z.number().int().optional(),
      creates_new_application_instance: z.boolean().optional(),
      additional_arguments: z.array(z.string()).optional(),
    },
  },
  {
    name: 'list_apps',
    description: 'List installed and running desktop applications. Takes no filters; do not pass running_only. Reuse a known pid from list_windows rather than guessing an app bundle ID.',
    readOnly: true,
    inputShape: {},
  },
  {
    name: 'list_windows',
    description:
      'List known top-level windows. Use before choosing a target window; for example, {"process_name":"Simulator"}. Hosts may enrich results with process provenance and generic identity hints.',
    readOnly: true,
    inputShape: {
      on_screen_only: z.boolean().optional(),
      pid: z.number().int().positive().optional(),
      query: z.string().optional(),
      workspace_root: z.string().optional(),
      process_name: z.string().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'get_window_state',
    description:
      'Inspect one exact window before acting. A tree_markdown row [N] is element_index N: act on it with the top-level snapshot_id plus element_index, or with its element_token. When the driver supplies them, data.ui_tree_revision identifies the observed tree and data.links pairs a Markdown row index with its destination URL. include_screenshot:false returns only the accessibility tree; request an image when visual grounding is needed. query, max_elements and max_depth bound the observation. Use include_screenshot:true without screenshot_out_file for an inline PNG when available (up to 140000 bytes), otherwise use the returned path.',
    readOnly: true,
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative(),
      capture_mode: z.enum(['som', 'vision', 'ax']).optional(),
      ...WINDOW_CAPTURE_OPTIONS,
      ...WINDOW_READ_SCOPE,
      screenshot_out_file: z.string().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'get_desktop_state',
    description: 'Capture the primary display for explicitly authorized desktop control (menu bar/status items). Use the returned image pixels and capture_id with click/drag target:{kind:"desktop",display_id:"primary"}. Read again after each action; a window screenshot cannot authorize desktop input.',
    readOnly: true,
    inputShape: {
      max_image_dimension: z.number().int().min(0).max(8192).optional(),
      screenshot_out_file: z.string().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'verify_state',
    description: 'Verify a bounded postcondition against an exact window after an action. Only status:satisfied proves the condition; unknown is not success, and it is not failure either (POSTCONDITION_UNVERIFIABLE). Text predicates such as label_contains on web, Electron or other web-content windows stay unknown until timeout_ms; check those with get_window_state and query instead. This observation invalidates previous element references: get_window_state again before the next element action.',
    readOnly: true,
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative(),
      expect: POSTCONDITION,
      stable_samples: z.number().int().min(1).max(5).optional(),
      timeout_ms: z.number().int().min(0).max(10000).optional(),
      include_screenshot: z
        .literal(false)
        .optional()
        .describe("Use get_window_state for a host-managed screenshot."),
      session: z.string().optional(),
    },
  },
  {
    name: 'click',
    description:
      'Click a window by element or window-local coordinates. Always include pid for window input. For closed web <select> or native AXPopUpButton dropdowns, prefer set_value with the fresh element_token and exact option text instead of background clicking the popup (which can be refused with select_menu_would_raise_window). To select a run of rows in a list or table (Finder, Mail, a file dialog), click the first row, then press_key down/up with modifiers:["shift"] once per extra row, in the background; shift/cmd-click needs foreground delivery. Text observations do not show selection: confirm it with observe:{include_screenshot:true}. For menu-bar/status items outside a window, use explicit target:{kind:"desktop",display_id:"primary"}, capture_id and screenshot pixels from get_desktop_state, with delivery_mode:"foreground" after user authorization. Do not reuse window elements for desktop input.',
    inputShape: {
      pid: z.number().int().positive().optional(),
      target: DESKTOP_TARGET_ARG,
      capture_id: DESKTOP_CAPTURE_ID_ARG,
      window_id: z.number().int().nonnegative().optional(),
      element_index: z.number().int().nonnegative().optional(),
      x: z.number().optional(),
      element_token: ELEMENT_TOKEN_ARG,
      delivery_mode: z.enum(['background', 'foreground']).optional(),
      y: z.number().optional(),
      action: z
        .enum(CLICK_ACTION_VALUES)
        .optional()
        .describe(
          'Accessibility action to perform on the target element (default: "press"). Do not pass "raise"; use bring_to_front to raise a window.',
        ),
      count: z.number().int().positive().optional(),
      modifier: z.array(z.string()).optional(),
      from_zoom: z.boolean().optional(),
      debug_image_out: z.string().optional(),
      snapshot_id: SNAPSHOT_ID_ARG,
      post_action_wait: POST_ACTION_WAIT_ARG,
      session: z.string().optional(),
    },
  },
  {
    name: 'double_click',
    description:
      'Double-click a target element or window-local coordinate. Always include pid and include window_id for coordinates.',
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative().optional(),
      element_index: z.number().int().nonnegative().optional(),
      element_token: ELEMENT_TOKEN_ARG,
      delivery_mode: z.enum(['background', 'foreground']).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      snapshot_id: SNAPSHOT_ID_ARG,
      post_action_wait: POST_ACTION_WAIT_ARG,
      session: z.string().optional(),
    },
  },
  {
    name: 'right_click',
    description:
      'Right-click a target element or window-local coordinate. Always include pid and include window_id for coordinates.',
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative().optional(),
      element_index: z.number().int().nonnegative().optional(),
      element_token: ELEMENT_TOKEN_ARG,
      delivery_mode: z.enum(['background', 'foreground']).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      modifier: z.array(z.string()).optional(),
      snapshot_id: SNAPSHOT_ID_ARG,
      post_action_wait: POST_ACTION_WAIT_ARG,
      session: z.string().optional(),
    },
  },
  {
    name: "drag",
    description:
      'Drag within a window after get_window_state/zoom (pid required). For visual loops use observe:{include_accessibility_tree:false} and locate the next target in observation.data.screenshot_file_path. Read again only if that frame is missing, stale, unreadable or inconclusive. For menu-bar rearrangement, explicitly use target:{kind:"desktop",display_id:"primary"}, a fresh get_desktop_state capture_id, its screenshot pixels and delivery_mode:"foreground" after user authorization. Window failures never automatically escalate to desktop input.',
    inputShape: {
      pid: z.number().int().positive().optional(),
      target: DESKTOP_TARGET_ARG,
      capture_id: DESKTOP_CAPTURE_ID_ARG,
      window_id: z.number().int().nonnegative().optional(),
      delivery_mode: z.enum(['background', 'foreground']).optional(),
      from_x: z.number(),
      from_y: z.number(),
      to_x: z.number(),
      to_y: z.number(),
      duration_ms: z.number().int().min(0).max(10000).optional(),
      steps: z.number().int().min(1).max(200).optional(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      modifier: z.array(z.string()).optional(),
      from_zoom: z.boolean().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'type_text',
    description:
      'Type text into the focused element of the target app by keystrokes. Always include pid and include window_id when targeting a specific window. Not for Electron/browser/web-content fields: background delivery is refused there and foreground keystrokes are unreliable; use set_value with the field\'s element_token instead. A refusal (background_unavailable, type_text_incomplete, USER_INPUT_ACTIVE) is a result to report, never to replace with shell-simulated keys.',
    inputShape: {
      pid: z.number().int().positive(),
      text: z.string(),
      literal: z.boolean().optional().describe('Preserve trailing unbalanced agent-protocol closing tags in the text. The driver normally strips them.'),
      delivery_mode: z.enum(['background', 'foreground']).optional(),
      element_index: z.number().int().nonnegative().optional(),
      element_token: ELEMENT_TOKEN_ARG,
      window_id: z.number().int().nonnegative().optional(),
      delay_ms: z.number().int().min(0).max(200).optional(),
      snapshot_id: SNAPSHOT_ID_ARG,
      session: z.string().optional(),
    },
  },
  {
    name: 'set_value',
    description:
      'Set a field or dropdown value through accessibility, without focus or keystrokes. Preferred for Electron/browser/web-content text fields (verified on Cindy\'s own composer: the field updates and its send button enables), for minimized/background fields, and for selecting an option on closed web <select> / AXPopUpButton controls by passing the exact option text (custom ARIA/Radix menu buttons without native <option> children may expose no options and need foreground click or keyboard navigation instead). Requires element_token from the latest get_window_state (query:"AXTextArea", "AXTextField", or "AXPopUpButton" finds it). Reuse exact option text from the observation or a previous mismatch instead of probing with invented values. Replaces the whole value; confirm with observe:{}.',
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative(),
      element_index: z.number().int().nonnegative().optional(),
      element_token: ELEMENT_TOKEN_ARG,
      value: z.string(),
      snapshot_id: SNAPSHOT_ID_ARG,
      session: z.string().optional(),
    },
  },
  {
    name: 'press_key',
    description: 'Press one physical key by name in the target app: return, tab, escape, space, delete, up/down/left/right, pageup/pagedown, home/end, f1-f12, a letter, a digit or unshifted punctuation; modifiers adds held keys such as shift, cmd, option or ctrl. A shifted character (*, ?, +) is hotkey with shift and its base key; text goes through type_text or set_value.',
    inputShape: {
      pid: z.number().int().positive(),
      key: z.string(),
      modifiers: z.array(z.string()).optional(),
      element_index: z.number().int().nonnegative().optional(),
      element_token: ELEMENT_TOKEN_ARG,
      delivery_mode: z.enum(['background', 'foreground']).optional(),
      window_id: z.number().int().nonnegative().optional(),
      snapshot_id: SNAPSHOT_ID_ARG,
      session: z.string().optional(),
    },
  },
  {
    name: 'hotkey',
    description: 'Press a keyboard shortcut in the target app, e.g. ["cmd","c"]. In the background a shortcut only reaches the window that is key in its app; when it is refused (window_not_key) or nothing changes, run the same command through invoke_menu if the app has a menu item for it, instead of repeating the shortcut. Paste shortcuts are checked like typed text and refused into password fields. Session-level chords (lock screen, log out, sleep) are refused with HOTKEY_BLOCKED.',
    inputShape: {
      pid: z.number().int().positive(),
      keys: z.array(z.string()).min(2),
      delivery_mode: z.enum(['background', 'foreground']).optional(),
      window_id: z.number().int().nonnegative().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'scroll',
    description:
      'Scroll a target element or a point from the latest window screenshot. For nested Windows web scrollers, use x/y: an element without a UIA scroll action can fall back to the window center. Supply both x and y with an exact window_id, without element_index/element_token. Coordinates use the returned screenshot pixels, not screen coordinates. Inspect the result with observe:{}; delivery alone does not confirm scrolling.',
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative().optional(),
      element_index: z.number().int().nonnegative().optional(),
      element_token: ELEMENT_TOKEN_ARG,
      x: z.number().optional(),
      y: z.number().optional(),
      delivery_mode: z.enum(['background', 'foreground']).optional(),
      direction: z.enum(['up', 'down', 'left', 'right']),
      amount: z.number().int().min(1).max(50).optional(),
      by: z.enum(['line', 'page']).optional(),
      snapshot_id: SNAPSHOT_ID_ARG,
      session: z.string().optional(),
    },
  },
  {
    name: 'invoke_menu',
    description:
      'Invoke an application menu bar item by exact path (e.g. ["File", "Save"] or ["Edit", "Find", "Find..."]) without moving the real pointer. For an app in the background the menu runs without raising it; when the app is already frontmost, macOS brings this window to the front and opens the menus visibly. Always include pid and window_id.',
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative(),
      path: z
        .array(z.string().min(1))
        .min(1)
        .max(16)
        .describe('Ordered menu titles from top-level menu bar item to target item, e.g. ["File", "New Window"].'),
      session: z.string().optional(),
    },
  },
  {
    name: 'bring_to_front',
    description:
      'Activate an application and bring its window to the foreground. Steals foreground focus and is refused while the person is actively using this computer (USER_INPUT_ACTIVE). Foreground pointer/keyboard actions already activate their target; call bring_to_front only when a window must become visible or stay frontmost.',
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'set_window_frame',
    description:
      'Move and/or resize a window to explicit screen coordinates (x, y, width, height) without moving the real pointer. Always include pid and window_id.',
    inputShape: {
      pid: z.number().int().positive(),
      window_id: z.number().int().nonnegative(),
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
      session: z.string().optional(),
    },
  },
  {
    name: 'run_steps',
    description:
      'Execute 1 to 16 sequential window-scoped actions against one exact window through Cindy\'s normal per-step safety guards (snapshot freshness, password-field refusal, hotkey blocklist, user-input yield), with one optional final observe read. Locate the window with pid and window_id, or with app (case-insensitive exact process_name/app_name match) and an optional window title substring. Element actions in steps can use role, name and optional nth instead of element_index/element_token; they are resolved against a fresh window read before dispatch. Steps accept {tool,args}, flattened {tool,...args} and single-key {click:{...}} forms. A step delivered without confirmed effect (most background keys and clicks) does not stop the batch; it is listed in unverified_steps and the batch outcome is unknown until the final read shows the result. Stops immediately on the first refusal, error, partial or suspected no-op input. Cannot target the whole desktop or nest run_steps/replay_trajectory. Example call_tool arguments (replace IDs and tokens with fresh ones): {"name":"run_steps","args":{"pid":42,"window_id":7,"steps":[{"tool":"click","args":{"element_token":"calc1:0"}},{"tool":"click","args":{"element_token":"calc1:1"}}],"observe":{"include_screenshot":true}}}.',
    inputShape: {
      pid: z.number().int().positive().optional(),
      window_id: z.number().int().nonnegative().optional(),
      app: z.string().min(1).optional().describe(
        'Running application process_name or app_name to locate the target window when pid/window_id are unknown. Matches the full app name case-insensitively; use with optional window title substring. The match must be unique or nothing is dispatched.',
      ),
      window: z.string().min(1).optional().describe(
        'Optional case-insensitive window title substring used with app to select one window.',
      ),
      steps: z
        .array(z.unknown())
        .min(1)
        .max(RUN_STEPS_MAX_STEPS)
        .describe(
          'Ordered window-scoped actions (max 16). Each step uses {tool,args}, flattened {tool,...args}, or single-key {click:{...}}; each inherits the top-level pid and window_id when omitted. Element actions accept role/name/nth instead of element_index/element_token. Do not pass per-step observe, postcondition, or desktop target.',
        ),
      delay_ms: z
        .number()
        .int()
        .min(0)
        .max(2000)
        .optional()
        .describe('Optional delay in milliseconds between consecutive steps (0-2000, default 0).'),
      observe: z
        .object({
          ...WINDOW_READ_SCOPE,
          ...WINDOW_CAPTURE_OPTIONS,
        })
        .strict()
        .optional()
        .describe(
          'Read the target window once after the final step completes (or after an uncertain failure), returning observation with a fresh usable snapshot.',
        ),
      session: z.string().optional(),
    },
  },
  {
    name: 'zoom',
    description:
      'First call get_window_state with include_screenshot:true on this window. Zoom a region of that screenshot using pixel bounds x1,y1,x2,y2; the enlarged image comes back inline with 20% padding on each side. To act on a point in it, pass that image\'s pixels with from_zoom:true to click or drag. Refresh the screenshot if the window or session changes.',
    readOnly: true,
    inputShape: {
      pid: z.number().int().positive().optional(),
      window_id: z.number().int().nonnegative(),
      x1: z.number(),
      y1: z.number(),
      x2: z.number(),
      y2: z.number(),
      session: z.string().optional(),
    },
  },
  {
    name: 'get_screen_size',
    description: 'Return screen dimensions for the current desktop.',
    readOnly: true,
    inputShape: {},
  },
  {
    name: 'get_cursor_position',
    description: 'Return the current pointer position. Read-only; does not move the cursor.',
    readOnly: true,
    inputShape: {},
  },
  {
    name: 'move_cursor',
    description:
      'Move the managed cursor overlay to screen coordinates without moving the real pointer. Omit cursor_id.',
    inputShape: {
      x: z.number(),
      y: z.number(),
      cursor_id: z.string().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'get_agent_cursor_state',
    description: 'Return the cursor overlay state for this managed session. Omit cursor_id.',
    readOnly: true,
    inputShape: {
      cursor_id: z.string().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'start_recording',
    description:
      'Start trajectory recording to an explicit output directory. Records subsequent computer-use action turns for debugging or replay.',
    inputShape: {
      output_dir: z.string(),
      record_video: z.boolean().optional(),
      session: z.string().optional(),
    },
  },
  {
    name: 'stop_recording',
    description:
      'Stop trajectory recording and finalize video output when video recording was enabled.',
    inputShape: {},
  },
  {
    name: 'replay_trajectory',
    description:
      'Replay a previously recorded trajectory directory. Use only when the user explicitly asks to replay/debug a recording.',
    inputShape: {
      dir: z.string(),
      delay_ms: z.number().int().min(0).max(10000).optional(),
      stop_on_error: z.boolean().optional(),
    },
  },
];

export const COMPUTER_TOOLS: readonly ComputerToolDef[] =
  COMPUTER_TOOL_DEFINITIONS.map((tool) => ({
    ...tool,
    inputShape: !["status", "check_permissions", "replay_trajectory"].includes(
      tool.name,
    )
      ? {
          ...tool.inputShape,
          ...(POSTCHECK_ACTION_TOOLS.has(tool.name)
            ? {
                postcondition: POSTCONDITION.optional().describe(
                  "Optional expected final state, using verify_state predicates. Cindy checks it once after delivery (requires an exact window). Without it, unknown delivery gets one fresh observation but is never declared successful. Actions are never replayed automatically.",
                ),
                observe: z.object({
                  ...WINDOW_READ_SCOPE,
                  ...WINDOW_CAPTURE_OPTIONS,
                }).strict().optional().describe(
                  'Read the same window once after delivery, returning observation with a fresh usable snapshot. Use {} for text; include_screenshot:true for visual evidence. Omitted query/max_elements/max_depth inherit the last explicit read. Mutually exclusive with postcondition. Does not replay actions or prove the goal succeeded.',
                ),
              }
            : {}),
          session_goal: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .optional()
            .describe(
              'After status and check_permissions, give the overall goal on the first call that accepts session_goal. Use English for the cursor label, up to 80 characters (e.g. "Submit expense report"). Omit on later calls. Never include credentials or internal IDs.',
            ),
        }
      : tool.inputShape,
  }));

export const COMPUTER_TOOL_NAMES = COMPUTER_TOOLS.map((tool) => tool.name) as [
  ComputerMcpToolName,
  ...ComputerMcpToolName[],
];

export function getComputerTool(name: string): ComputerToolDef | undefined {
  return COMPUTER_TOOLS.find((tool) => tool.name === name);
}

export async function callComputerTool(
  deps: ComputerMcpDeps,
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  context?: ComputerMcpCallContext,
): Promise<unknown> {
  if (name === 'status') {
    return deps.getStatus();
  }
  if (name === 'check_permissions') {
    const status = await deps.getStatus();
    return {
      ok: true,
      permissionState: status.permissionState,
      permissions: status.permissions,
      daemonRunning: status.daemonRunning,
    };
  }
  return context ? deps.callTool(name, args, context) : deps.callTool(name, args);
}
