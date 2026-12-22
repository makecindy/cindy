const ALLOWED_KEYS = new Set([
  'type',
  'description',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'anyOf',
]);

const ALLOWED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

const MAX_DEPTH = 16;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isStrictCompatibleSchema(schema: unknown): boolean {
  if (!isPlainObject(schema)) return false;
  if (schema.type !== 'object') return false;
  return nodeOk(schema, MAX_DEPTH);
}

function nodeOk(node: Record<string, unknown>, depth: number): boolean {
  if (depth <= 0) return false;
  for (const key of Object.keys(node)) {
    if (!ALLOWED_KEYS.has(key)) return false;
  }

  if (node.anyOf !== undefined) {
    for (const key of Object.keys(node)) {
      if (key !== 'anyOf' && key !== 'description') return false;
    }
    if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) return false;
    return node.anyOf.every((branch) => isPlainObject(branch) && nodeOk(branch, depth - 1));
  }

  const types = typeList(node.type);
  if (!types) return false;

  if (types.includes('object')) {
    if (node.additionalProperties !== false) return false;
    if (!isPlainObject(node.properties)) return false;
    const propertyKeys = Object.keys(node.properties).sort();
    if (!Array.isArray(node.required)) return false;
    const required = node.required.filter((item): item is string => typeof item === 'string');
    if (required.length !== node.required.length) return false;
    const sortedRequired = [...required].sort();
    if (
      sortedRequired.length !== propertyKeys.length
      || sortedRequired.some((key, index) => key !== propertyKeys[index])
    ) {
      return false;
    }
    for (const value of Object.values(node.properties)) {
      if (!isPlainObject(value) || !nodeOk(value, depth - 1)) return false;
    }
  } else if (
    node.properties !== undefined
    || node.required !== undefined
    || node.additionalProperties !== undefined
  ) {
    return false;
  }

  if (types.includes('array')) {
    if (!isPlainObject(node.items) || !nodeOk(node.items, depth - 1)) return false;
  } else if (node.items !== undefined) {
    return false;
  }

  if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0)) return false;
  return true;
}

function typeList(type: unknown): string[] | null {
  const raw = typeof type === 'string' ? [type] : Array.isArray(type) ? type : null;
  if (!raw || raw.length === 0) return null;
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !ALLOWED_TYPES.has(entry)) return null;
    out.push(entry);
  }
  return out;
}
