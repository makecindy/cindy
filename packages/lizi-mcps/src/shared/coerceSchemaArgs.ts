import { z } from 'zod';

const MAX_DEPTH = 32;
const STRICT_NUMBER_RE = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const STRICT_INT_RE = /^-?\d+$/;

export interface CoerceSchemaArgsOptions {
  booleans?: boolean;
}

interface CoerceResult {
  value: unknown;
  changed: boolean;
}

type JsonSchemaNode = Record<string, unknown>;

interface ZodDefLike {
  type?: string;
  innerType?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  catchall?: z.ZodType;
  element?: z.ZodType;
  items?: readonly z.ZodType[];
  rest?: z.ZodType | null;
  valueType?: z.ZodType;
  options?: readonly z.ZodType[];
  discriminator?: string;
  left?: z.ZodType;
  right?: z.ZodType;
  in?: z.ZodType;
  out?: z.ZodType;
  values?: readonly unknown[];
  entries?: Record<string, unknown>;
  getter?: () => z.ZodType;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function zodDefOf(schema: unknown): ZodDefLike | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  const internal = (schema as { _zod?: { def?: ZodDefLike } })._zod;
  return internal?.def;
}

export function parseStrictNumberString(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !STRICT_NUMBER_RE.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  if (STRICT_INT_RE.test(trimmed) && !Number.isSafeInteger(parsed)) return undefined;
  return Object.is(parsed, -0) ? 0 : parsed;
}

export function parseStrictBooleanString(raw: string): boolean | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return undefined;
}

function zodAcceptsString(schema: z.ZodType, depth = 0, seen = new Set<unknown>()): boolean {
  if (depth > MAX_DEPTH || seen.has(schema)) return false;
  const def = zodDefOf(schema);
  if (!def) return true;
  switch (def.type) {
    case 'string':
    case 'any':
    case 'unknown':
    case 'custom':
      return true;
    case 'literal':
      return Array.isArray(def.values) && def.values.some((v) => typeof v === 'string');
    case 'enum':
      return !!def.entries && Object.values(def.entries).some((v) => typeof v === 'string');
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'catch':
    case 'readonly':
      return def.innerType ? zodAcceptsString(def.innerType, depth + 1, seen) : false;
    case 'lazy':
      if (!def.getter) return false;
      seen.add(schema);
      try {
        return zodAcceptsString(def.getter(), depth + 1, seen);
      } finally {
        seen.delete(schema);
      }
    case 'pipe':
      if (!def.in) return false;
      if (zodDefOf(def.in)?.type === 'transform') return true;
      return zodAcceptsString(def.in, depth + 1, seen);
    case 'union':
      return Array.isArray(def.options) && def.options.some((opt) => zodAcceptsString(opt, depth + 1, seen));
    case 'intersection':
      return !!def.left && !!def.right
        && zodAcceptsString(def.left, depth + 1, seen)
        && zodAcceptsString(def.right, depth + 1, seen);
    default:
      return false;
  }
}

function zodAcceptsPrimitive(
  schema: z.ZodType,
  kind: 'number' | 'boolean',
  depth = 0,
  seen = new Set<unknown>(),
): boolean {
  if (depth > MAX_DEPTH || seen.has(schema)) return false;
  const def = zodDefOf(schema);
  if (!def) return false;
  switch (def.type) {
    case 'number':
      return kind === 'number';
    case 'boolean':
      return kind === 'boolean';
    case 'literal':
      return Array.isArray(def.values) && def.values.some((v) => typeof v === kind);
    case 'enum':
      return kind === 'number' && !!def.entries && Object.values(def.entries).some((v) => typeof v === 'number');
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'catch':
    case 'readonly':
      return def.innerType ? zodAcceptsPrimitive(def.innerType, kind, depth + 1, seen) : false;
    case 'lazy':
      if (!def.getter) return false;
      seen.add(schema);
      try {
        return zodAcceptsPrimitive(def.getter(), kind, depth + 1, seen);
      } finally {
        seen.delete(schema);
      }
    case 'pipe':
      if (!def.in || zodDefOf(def.in)?.type === 'transform') return false;
      return zodAcceptsPrimitive(def.in, kind, depth + 1, seen);
    case 'union':
      return Array.isArray(def.options) && def.options.some((opt) => zodAcceptsPrimitive(opt, kind, depth + 1, seen));
    case 'intersection':
      return !!def.left && !!def.right
        && zodAcceptsPrimitive(def.left, kind, depth + 1, seen)
        && zodAcceptsPrimitive(def.right, kind, depth + 1, seen);
    default:
      return false;
  }
}

function unwrapZodToObjectShape(
  schema: z.ZodType,
  depth = 0,
  seen = new Set<unknown>(),
): Record<string, z.ZodType> | undefined {
  if (depth > MAX_DEPTH || seen.has(schema)) return undefined;
  const def = zodDefOf(schema);
  if (!def) return undefined;
  if (def.type === 'object') return def.shape;
  if (
    def.type === 'optional'
    || def.type === 'nullable'
    || def.type === 'default'
    || def.type === 'prefault'
    || def.type === 'catch'
    || def.type === 'readonly'
  ) {
    return def.innerType ? unwrapZodToObjectShape(def.innerType, depth + 1, seen) : undefined;
  }
  if (def.type === 'pipe' && def.in && zodDefOf(def.in)?.type !== 'transform') {
    return unwrapZodToObjectShape(def.in, depth + 1, seen);
  }
  if (def.type === 'lazy' && def.getter) {
    seen.add(schema);
    try {
      return unwrapZodToObjectShape(def.getter(), depth + 1, seen);
    } finally {
      seen.delete(schema);
    }
  }
  return undefined;
}

function zodLiteralValues(schema: z.ZodType, depth = 0, seen = new Set<unknown>()): unknown[] | undefined {
  if (depth > MAX_DEPTH || seen.has(schema)) return undefined;
  const def = zodDefOf(schema);
  if (!def) return undefined;
  if (def.type === 'literal' && Array.isArray(def.values)) return [...def.values];
  if (def.type === 'enum' && def.entries) return Object.values(def.entries);
  if (def.type === 'readonly' && def.innerType) return zodLiteralValues(def.innerType, depth + 1, seen);
  return undefined;
}

function matchingZodUnionOptions(
  value: Record<string, unknown>,
  options: readonly z.ZodType[],
  discriminator?: string,
): z.ZodType[] {
  if (discriminator && Object.hasOwn(value, discriminator)) {
    const raw = value[discriminator];
    const matched = options.filter((opt) => {
      const shape = unwrapZodToObjectShape(opt);
      const field = shape?.[discriminator];
      if (!field) return false;
      const values = zodLiteralValues(field);
      return !!values && values.includes(raw);
    });
    if (matched.length > 0) return matched;
  }
  const byLiteral = options.filter((opt) => {
    const shape = unwrapZodToObjectShape(opt);
    if (!shape) return false;
    let sawLiteral = false;
    for (const [key, field] of Object.entries(shape)) {
      const values = zodLiteralValues(field);
      if (!values || values.length === 0) continue;
      sawLiteral = true;
      if (!Object.hasOwn(value, key) || !values.includes(value[key])) return false;
    }
    return sawLiteral;
  });
  return byLiteral;
}

function coerceZodValue(
  value: unknown,
  schema: z.ZodType,
  depth: number,
  seen: Set<unknown>,
  coerceBooleans: boolean,
): CoerceResult {
  if (depth > MAX_DEPTH || value === undefined || value === null) {
    return { value, changed: false };
  }
  const def = zodDefOf(schema);
  if (!def) return { value, changed: false };

  switch (def.type) {
    case 'number': {
      if (typeof value !== 'string') return { value, changed: false };
      const parsed = parseStrictNumberString(value);
      return parsed === undefined ? { value, changed: false } : { value: parsed, changed: true };
    }
    case 'boolean': {
      if (!coerceBooleans || typeof value !== 'string') return { value, changed: false };
      const parsed = parseStrictBooleanString(value);
      return parsed === undefined ? { value, changed: false } : { value: parsed, changed: true };
    }
    case 'literal': {
      if (typeof value !== 'string' || !Array.isArray(def.values)) return { value, changed: false };
      if (def.values.some((v) => typeof v === 'string')) return { value, changed: false };
      if (def.values.some((v) => typeof v === 'number')) {
        const parsed = parseStrictNumberString(value);
        if (parsed !== undefined) return { value: parsed, changed: true };
      }
      if (coerceBooleans && def.values.some((v) => typeof v === 'boolean')) {
        const parsed = parseStrictBooleanString(value);
        if (parsed !== undefined) return { value: parsed, changed: true };
      }
      return { value, changed: false };
    }
    case 'enum': {
      if (typeof value !== 'string' || !def.entries) return { value, changed: false };
      const values = Object.values(def.entries);
      if (values.some((v) => typeof v === 'string')) return { value, changed: false };
      if (values.some((v) => typeof v === 'number')) {
        const parsed = parseStrictNumberString(value);
        if (parsed !== undefined) return { value: parsed, changed: true };
      }
      return { value, changed: false };
    }
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'catch':
    case 'readonly':
      return def.innerType
        ? coerceZodValue(value, def.innerType, depth + 1, seen, coerceBooleans)
        : { value, changed: false };
    case 'lazy': {
      if (!def.getter || seen.has(schema)) return { value, changed: false };
      seen.add(schema);
      try {
        return coerceZodValue(value, def.getter(), depth + 1, seen, coerceBooleans);
      } finally {
        seen.delete(schema);
      }
    }
    case 'pipe': {
      if (!def.in || zodDefOf(def.in)?.type === 'transform') return { value, changed: false };
      return coerceZodValue(value, def.in, depth + 1, seen, coerceBooleans);
    }
    case 'object': {
      if (!isPlainObject(value)) return { value, changed: false };
      const shape = def.shape ?? {};
      const catchall = def.catchall && zodDefOf(def.catchall)?.type !== 'never' ? def.catchall : undefined;
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const fieldSchema = Object.hasOwn(shape, key) ? shape[key] : catchall;
        if (!fieldSchema) {
          setOwnProperty(next, key, entry);
          continue;
        }
        const coerced = coerceZodValue(entry, fieldSchema, depth + 1, new Set(), coerceBooleans);
        if (coerced.changed) changed = true;
        setOwnProperty(next, key, coerced.value);
      }
      return changed ? { value: next, changed: true } : { value, changed: false };
    }
    case 'record': {
      if (!isPlainObject(value) || !def.valueType) return { value, changed: false };
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const coerced = coerceZodValue(entry, def.valueType, depth + 1, new Set(), coerceBooleans);
        if (coerced.changed) changed = true;
        setOwnProperty(next, key, coerced.value);
      }
      return changed ? { value: next, changed: true } : { value, changed: false };
    }
    case 'array': {
      if (!Array.isArray(value) || !def.element) return { value, changed: false };
      let changed = false;
      const next = value.map((entry) => {
        const coerced = coerceZodValue(entry, def.element!, depth + 1, new Set(), coerceBooleans);
        if (coerced.changed) changed = true;
        return coerced.value;
      });
      return changed ? { value: next, changed: true } : { value, changed: false };
    }
    case 'tuple': {
      if (!Array.isArray(value)) return { value, changed: false };
      const items = def.items ?? [];
      const rest = def.rest ?? undefined;
      let changed = false;
      const next = value.map((entry, index) => {
        const itemSchema = index < items.length ? items[index] : rest;
        if (!itemSchema) return entry;
        const coerced = coerceZodValue(entry, itemSchema, depth + 1, new Set(), coerceBooleans);
        if (coerced.changed) changed = true;
        return coerced.value;
      });
      return changed ? { value: next, changed: true } : { value, changed: false };
    }
    case 'union': {
      const options = def.options ?? [];
      if (options.length === 0) return { value, changed: false };
      if (typeof value === 'string') {
        if (options.some((opt) => zodAcceptsString(opt))) return { value, changed: false };
        if (options.some((opt) => zodAcceptsPrimitive(opt, 'number'))) {
          const parsed = parseStrictNumberString(value);
          if (parsed !== undefined) return { value: parsed, changed: true };
        }
        if (coerceBooleans && options.some((opt) => zodAcceptsPrimitive(opt, 'boolean'))) {
          const parsed = parseStrictBooleanString(value);
          if (parsed !== undefined) return { value: parsed, changed: true };
        }
        return { value, changed: false };
      }
      if (schema.safeParse(value).success) return { value, changed: false };
      const matched = isPlainObject(value)
        ? matchingZodUnionOptions(value, options, def.discriminator)
        : [];
      const ordered = matched.length > 0 ? matched : options;
      for (const opt of ordered) {
        const coerced = coerceZodValue(value, opt, depth + 1, seen, coerceBooleans);
        if (coerced.changed && opt.safeParse(coerced.value).success) return coerced;
      }
      if (matched.length === 1) {
        return coerceZodValue(value, matched[0]!, depth + 1, seen, coerceBooleans);
      }
      return { value, changed: false };
    }
    case 'intersection': {
      if (!def.left || !def.right) return { value, changed: false };
      if (typeof value === 'string' && zodAcceptsString(def.left) && zodAcceptsString(def.right)) {
        return { value, changed: false };
      }
      const left = coerceZodValue(value, def.left, depth + 1, seen, coerceBooleans);
      const right = coerceZodValue(left.value, def.right, depth + 1, seen, coerceBooleans);
      return left.changed || right.changed
        ? { value: right.value, changed: true }
        : { value, changed: false };
    }
    default:
      return { value, changed: false };
  }
}

export function coerceArgsForZodSchema<T>(
  value: T,
  schema: z.ZodType,
  options?: CoerceSchemaArgsOptions,
): T {
  return coerceZodValue(value, schema, 0, new Set(), options?.booleans !== false).value as T;
}

function asJsonSchema(value: unknown): JsonSchemaNode | undefined {
  return isPlainObject(value) ? value : undefined;
}

function resolveJsonSchemaRef(
  schema: JsonSchemaNode,
  root: JsonSchemaNode,
  seen: Set<string>,
): JsonSchemaNode | undefined {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return schema;
  if (seen.has(ref)) return undefined;
  seen.add(ref);
  let node: unknown = root;
  for (const segment of ref.slice(2).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    const current = asJsonSchema(node);
    if (!current || !Object.hasOwn(current, key)) return undefined;
    node = current[key];
  }
  const resolved = asJsonSchema(node);
  return resolved ? resolveJsonSchemaRef(resolved, root, seen) : undefined;
}

function jsonSchemaTypes(schema: JsonSchemaNode): readonly string[] {
  if (typeof schema.type === 'string') return [schema.type];
  if (Array.isArray(schema.type)) return schema.type.filter((item): item is string => typeof item === 'string');
  return [];
}

function jsonSchemaBranches(schema: JsonSchemaNode): JsonSchemaNode[] {
  const branches: JsonSchemaNode[] = [];
  for (const key of ['anyOf', 'oneOf'] as const) {
    const raw = schema[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      const node = asJsonSchema(item);
      if (node) branches.push(node);
    }
  }
  return branches;
}

function jsonSchemaAcceptsString(
  schema: JsonSchemaNode,
  root: JsonSchemaNode,
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH) return true;
  const resolved = resolveJsonSchemaRef(schema, root, new Set());
  if (!resolved) return true;
  const types = jsonSchemaTypes(resolved);
  if (types.includes('string')) return true;
  if (typeof resolved.const === 'string') return true;
  if (Array.isArray(resolved.enum) && resolved.enum.some((v) => typeof v === 'string')) return true;
  const branches = jsonSchemaBranches(resolved);
  if (branches.length > 0 && branches.some((branch) => jsonSchemaAcceptsString(branch, root, depth + 1))) {
    return true;
  }
  const allOf = Array.isArray(resolved.allOf) ? resolved.allOf.map(asJsonSchema).filter((n): n is JsonSchemaNode => !!n) : [];
  if (allOf.length > 0 && allOf.every((branch) => jsonSchemaAcceptsString(branch, root, depth + 1))) {
    return true;
  }
  const hasTypeConstraint = types.length > 0
    || 'const' in resolved
    || Array.isArray(resolved.enum)
    || branches.length > 0
    || allOf.length > 0
    || isPlainObject(resolved.properties)
    || isPlainObject(resolved.items)
    || Array.isArray(resolved.prefixItems);
  return !hasTypeConstraint;
}

function jsonSchemaAcceptsPrimitive(
  schema: JsonSchemaNode,
  root: JsonSchemaNode,
  kind: 'number' | 'boolean',
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH) return false;
  const resolved = resolveJsonSchemaRef(schema, root, new Set());
  if (!resolved) return false;
  const types = jsonSchemaTypes(resolved);
  if (kind === 'number' && (types.includes('number') || types.includes('integer'))) return true;
  if (kind === 'boolean' && types.includes('boolean')) return true;
  if (typeof resolved.const === kind) return true;
  if (Array.isArray(resolved.enum) && resolved.enum.some((v) => typeof v === kind)) return true;
  const branches = jsonSchemaBranches(resolved);
  if (branches.some((branch) => jsonSchemaAcceptsPrimitive(branch, root, kind, depth + 1))) return true;
  const allOf = Array.isArray(resolved.allOf) ? resolved.allOf.map(asJsonSchema).filter((n): n is JsonSchemaNode => !!n) : [];
  if (allOf.some((branch) => jsonSchemaAcceptsPrimitive(branch, root, kind, depth + 1))) return true;
  return false;
}

function matchingJsonSchemaBranches(
  value: Record<string, unknown>,
  branches: readonly JsonSchemaNode[],
  root: JsonSchemaNode,
): JsonSchemaNode[] {
  return branches.filter((rawBranch) => {
    const branch = resolveJsonSchemaRef(rawBranch, root, new Set());
    const props = branch ? asJsonSchema(branch.properties) : undefined;
    if (!props) return false;
    let sawLiteral = false;
    for (const [key, rawProp] of Object.entries(props)) {
      const prop = asJsonSchema(rawProp);
      if (!prop) continue;
      if ('const' in prop) {
        sawLiteral = true;
        if (!Object.hasOwn(value, key) || value[key] !== prop.const) return false;
      } else if (Array.isArray(prop.enum) && prop.enum.length === 1) {
        sawLiteral = true;
        if (!Object.hasOwn(value, key) || value[key] !== prop.enum[0]) return false;
      }
    }
    return sawLiteral;
  });
}

function coerceJsonSchemaValue(
  value: unknown,
  schema: JsonSchemaNode | undefined,
  root: JsonSchemaNode,
  depth: number,
): CoerceResult {
  if (depth > MAX_DEPTH || value === undefined || value === null || !schema) {
    return { value, changed: false };
  }
  const resolved = resolveJsonSchemaRef(schema, root, new Set());
  if (!resolved) return { value, changed: false };

  if (typeof value === 'string') {
    if (jsonSchemaAcceptsString(resolved, root, depth)) return { value, changed: false };
    if (jsonSchemaAcceptsPrimitive(resolved, root, 'number', depth)) {
      const parsed = parseStrictNumberString(value);
      if (parsed !== undefined) return { value: parsed, changed: true };
    }
    if (jsonSchemaAcceptsPrimitive(resolved, root, 'boolean', depth)) {
      const parsed = parseStrictBooleanString(value);
      if (parsed !== undefined) return { value: parsed, changed: true };
    }
    return { value, changed: false };
  }

  let current: unknown = value;
  let changed = false;

  if (Array.isArray(resolved.allOf)) {
    for (const part of resolved.allOf) {
      const partNode = asJsonSchema(part);
      if (!partNode) continue;
      const coerced = coerceJsonSchemaValue(current, partNode, root, depth + 1);
      if (coerced.changed) {
        changed = true;
        current = coerced.value;
      }
    }
  }

  const branches = jsonSchemaBranches(resolved);
  if (branches.length > 0 && isPlainObject(current)) {
    const matched = matchingJsonSchemaBranches(current, branches, root);
    let targetBranch = matched.length === 1 ? matched[0] : undefined;
    if (!targetBranch && matched.length === 0) {
      const objectBranches = branches
        .map((branch) => resolveJsonSchemaRef(branch, root, new Set()))
        .filter((branch): branch is JsonSchemaNode => !!branch && (
          jsonSchemaTypes(branch).includes('object')
          || isPlainObject(branch.properties)
          || isPlainObject(branch.additionalProperties)
        ));
      if (objectBranches.length === 1) targetBranch = objectBranches[0];
    }
    if (targetBranch) {
      const coerced = coerceJsonSchemaValue(current, targetBranch, root, depth + 1);
      if (coerced.changed) {
        changed = true;
        current = coerced.value;
      }
    }
  } else if (branches.length > 0 && Array.isArray(current)) {
    const arrayBranches = branches
      .map((branch) => resolveJsonSchemaRef(branch, root, new Set()))
      .filter((branch): branch is JsonSchemaNode => !!branch && (
        jsonSchemaTypes(branch).includes('array')
        || isPlainObject(branch.items)
        || Array.isArray(branch.prefixItems)
      ));
    if (arrayBranches.length === 1) {
      const coerced = coerceJsonSchemaValue(current, arrayBranches[0], root, depth + 1);
      if (coerced.changed) {
        changed = true;
        current = coerced.value;
      }
    }
  }

  if (Array.isArray(current)) {
    const prefixItems = Array.isArray(resolved.prefixItems) ? resolved.prefixItems : undefined;
    const itemSchema = asJsonSchema(resolved.items);
    if (!prefixItems && !itemSchema) return changed ? { value: current, changed: true } : { value, changed: false };
    let arrayChanged = false;
    const next = current.map((entry, index) => {
      const targetSchema = prefixItems && index < prefixItems.length
        ? asJsonSchema(prefixItems[index])
        : itemSchema;
      const coerced = coerceJsonSchemaValue(entry, targetSchema, root, depth + 1);
      if (coerced.changed) arrayChanged = true;
      return coerced.value;
    });
    if (arrayChanged) return { value: next, changed: true };
    return changed ? { value: current, changed: true } : { value, changed: false };
  }

  if (isPlainObject(current)) {
    const properties = asJsonSchema(resolved.properties);
    const additional = asJsonSchema(resolved.additionalProperties);
    if (!properties && !additional) return changed ? { value: current, changed: true } : { value, changed: false };
    let objChanged = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(current)) {
      const childSchema = (properties && Object.hasOwn(properties, key) ? asJsonSchema(properties[key]) : undefined)
        ?? additional;
      if (!childSchema) {
        setOwnProperty(next, key, entry);
        continue;
      }
      const coerced = coerceJsonSchemaValue(entry, childSchema, root, depth + 1);
      if (coerced.changed) objChanged = true;
      setOwnProperty(next, key, coerced.value);
    }
    if (objChanged) return { value: next, changed: true };
    return changed ? { value: current, changed: true } : { value, changed: false };
  }

  return changed ? { value: current, changed: true } : { value, changed: false };
}

export function coerceArgsForJsonSchema<T>(
  value: T,
  schema: Record<string, unknown> | undefined,
): T {
  if (!schema || !isPlainObject(schema)) return value;
  return coerceJsonSchemaValue(value, schema, schema, 0).value as T;
}
