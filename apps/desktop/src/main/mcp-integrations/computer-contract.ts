export interface ComputerDriverToolSchema {
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export class ComputerContractError extends Error {
  readonly code = 'COMPUTER_DRIVER_INCOMPATIBLE';
  readonly missingTool?: string;

  constructor(message: string, missingTool?: string) {
    super(message);
    this.missingTool = missingTool;
  }
}

const WINDOW_NOT_KEY = 'COMPUTER_WINDOW_NOT_KEY';
const WINDOW_NOT_FOUND = 'COMPUTER_WINDOW_ID_NOT_FOUND';
const HOST_WINDOW_REFUSAL = 'COMPUTER_HOST_WINDOW_INPUT_REFUSED';

export class HostWindowInputRefusal extends Error {
  readonly code = 'background_unavailable';
  readonly outcomeUnknown = false;

  constructor() {
    super('This background gesture on the app’s own window can terminate the app via SIGUSR1. No input was sent. Ask the user to perform this gesture manually.');
  }
}

export function encodeComputerRpcError(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === 'window_not_key' && !('outcomeUnknown' in error && error.outcomeUnknown)) {
    throw Object.assign(new Error(WINDOW_NOT_KEY), { code: WINDOW_NOT_KEY });
  }
  if (error instanceof Error && 'code' in error && error.code === 'window_id_not_found') {
    throw Object.assign(new Error(WINDOW_NOT_FOUND), { code: WINDOW_NOT_FOUND });
  }
  if (error instanceof HostWindowInputRefusal) {
    throw Object.assign(new Error(HOST_WINDOW_REFUSAL), { code: HOST_WINDOW_REFUSAL });
  }
  throw error;
}

export function decodeComputerRpcError(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === WINDOW_NOT_KEY) {
    throw Object.assign(new Error('The target window is not the key window of its app.'), { code: 'window_not_key' });
  }
  if (error instanceof Error && 'code' in error && error.code === WINDOW_NOT_FOUND) {
    throw Object.assign(new Error('Window no longer exists.'), { code: 'window_id_not_found' });
  }
  if (error instanceof Error && 'code' in error && error.code === HOST_WINDOW_REFUSAL) {
    throw new HostWindowInputRefusal();
  }
  throw error;
}

export class ComputerSnapshotRequiredError extends Error {
  readonly code = 'STALE_SNAPSHOT';
}

export function selectAdvertisedComputerDriverArgs(
  name: string,
  input: Record<string, unknown>,
  schemas: ReadonlyMap<string, ComputerDriverToolSchema>,
): Record<string, unknown> | null {
  const schema = schemas.get(name);
  if (!schema) return null;
  if (schema.additionalProperties !== false) return { ...input };
  const properties = schema.properties ?? {};
  const args = Object.fromEntries(
    Object.entries(input).filter(([key, value]) => value !== undefined && Object.hasOwn(properties, key)),
  );
  return Object.keys(args).length > 0 ? args : null;
}

const DRIVER_COMPAT_OPTIONAL_FIELDS = new Set(['delivery_mode']);

export function adaptComputerDriverArgs(
  name: string,
  input: Record<string, unknown>,
  schemas: ReadonlyMap<string, ComputerDriverToolSchema>,
  options: { desktopCaptureValidated?: boolean } = {},
): Record<string, unknown> {
  const schema = schemas.get(name);
  if (!schema)
    throw new ComputerContractError(
      name === 'list_windows'
        ? 'Installed driver does not advertise list_windows. Request the window list again to re-probe the driver; if it is still missing, check for an update or reinstall a compatible driver.'
        : `Installed driver does not advertise ${name}. Check the driver installation/version.`,
      name,
    );
  const props = schema.properties ?? {};
  const args = { ...input };
  if (args.post_action_wait !== undefined && !('post_action_wait' in props)) {
    delete args.post_action_wait;
  }
  if ((args.target as { kind?: unknown } | undefined)?.kind === 'desktop') {
    if (!('target' in props))
      throw new ComputerContractError('Installed driver does not advertise capture-bound desktop input; no action was dispatched.');
    if (!('capture_id' in props)) {
      if (name !== 'drag' || !options.desktopCaptureValidated || !('session' in props)
        || !schemas.has('get_desktop_state'))
        throw new ComputerContractError('Installed driver does not advertise capture-bound desktop input; no action was dispatched.');
      delete args.capture_id;
    }
  }
  if (name === 'get_window_state') {
    if (!('include_accessibility_tree' in props)) delete args.include_accessibility_tree;
    const screenshot =
      typeof args.include_screenshot === 'boolean'
        ? args.include_screenshot
        : args.capture_mode !== 'ax';
    if ('include_screenshot' in props) {
      args.include_screenshot = screenshot;
      delete args.capture_mode;
    } else {
      delete args.include_screenshot;
      args.capture_mode =
        typeof input.include_screenshot === 'boolean'
          ? screenshot
            ? 'vision'
            : 'ax'
          : (input.capture_mode ?? 'vision');
    }
    if ('max_elements' in props) args.max_elements ??= 200;
    if ('max_depth' in props) args.max_depth ??= 15;
    if ('tree_format' in props) args.tree_format ??= 'both';
    else delete args.tree_format;
    if (!('since' in props)) delete args.since;
  }
  if (args.element_index !== undefined && !('element_index' in props) && 'element_token' in props) {
    if (args.element_token === undefined) {
      if (typeof args.snapshot_id !== 'string')
        throw new ComputerSnapshotRequiredError(
          'Element actions require a fresh snapshot_id or element_token. Call get_window_state first.',
        );
      args.element_token = `${args.snapshot_id}:${args.element_index}`;
    }
    delete args.element_index;
  }
  if (!('snapshot_id' in props)) delete args.snapshot_id;
  for (const key of Object.keys(args)) {
    if (args[key] === undefined) delete args[key];
    else if (schema.additionalProperties === false && !(key in props)) {
      if (DRIVER_COMPAT_OPTIONAL_FIELDS.has(key)) {
        delete args[key];
        continue;
      }
      throw new ComputerContractError(
        `Installed driver ${name} does not accept ${key}; no action was dispatched.`,
      );
    }
  }
  for (const key of schema.required ?? []) {
    if (!(key in args))
      throw new ComputerContractError(
        `Installed driver ${name} requires ${key}; no action was dispatched.`,
      );
  }
  if (
    'snapshot_id' in props &&
    args.element_index !== undefined &&
    !args.snapshot_id &&
    !args.element_token
  ) {
    throw new ComputerSnapshotRequiredError(
      'Element actions require a fresh driver snapshot_id or element_token. Call get_window_state first.',
    );
  }
  return args;
}
