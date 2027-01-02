type UnknownRecord = Record<string, unknown>;

const CREATE_OPTS_ARG_INDEX: ReadonlyMap<string, number> = new Map([
  ['maker:send', 2],
  ['maker:input:compact', 1],
  ['maker:session:prewarm', 1],
]);

const QUEUED_ITEM_ARG_INDEX: ReadonlyMap<string, number> = new Map([
  ['maker:input:enqueue', 1],
  ['maker:input:steer', 1],
  ['maker:input:update-content', 2],
]);

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withArg(args: readonly unknown[], index: number, value: unknown): unknown[] {
  const next = [...args];
  next[index] = value;
  return next;
}

export function toRemoteInputCreateOpts<T>(createOpts: T): T {
  if (!isRecord(createOpts) || createOpts.agentKind !== 'acp') return createOpts;
  return { ...createOpts, agentKind: 'claude-code' } as T;
}

export function toRemoteInputInvokeArgs<T extends readonly unknown[]>(channel: string, args: T): T {
  const createOptsIndex = CREATE_OPTS_ARG_INDEX.get(channel);
  if (createOptsIndex !== undefined) {
    const createOpts = args[createOptsIndex];
    const wire = toRemoteInputCreateOpts(createOpts);
    return wire === createOpts ? args : withArg(args, createOptsIndex, wire) as unknown as T;
  }
  const itemIndex = QUEUED_ITEM_ARG_INDEX.get(channel);
  if (itemIndex === undefined) return args;
  const item = args[itemIndex];
  if (!isRecord(item)) return args;
  const wire = toRemoteInputCreateOpts(item.createOpts);
  return wire === item.createOpts ? args : withArg(args, itemIndex, { ...item, createOpts: wire }) as unknown as T;
}
