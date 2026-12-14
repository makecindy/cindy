const SUPPORTED = new Set([
  '$schema',
  '$id',
  '$ref',
  'title',
  'description',
  'type',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'enum',
  'pattern',
  'minItems',
  'minLength',
  'oneOf',
  'definitions',
]);

const KEYWORD_SHAPE = {
  type: 'string',
  pattern: 'string',
  $ref: 'string',
  $schema: 'string',
  $id: 'string',
  title: 'string',
  description: 'string',
  minItems: 'number',
  minLength: 'number',
  required: 'array',
  enum: 'array',
  oneOf: 'array',
  properties: 'object',
  definitions: 'object',
};

const SCHEMA_VALUED = new Set(['items', 'additionalProperties']);

function shapeOf(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function assertSupported(node, path = '#') {
  if (node === true || node === false) return;
  if (typeof node !== 'object' || node === null) {
    throw new Error(`schema ${path} 不是对象`);
  }
  for (const [key, value] of Object.entries(node)) {
    if (!SUPPORTED.has(key)) {
      throw new Error(
        `schema ${path} 使用了未实现的关键字 "${key}"——请在 scripts/shared/json-schema-lite.mjs 里补上实现,` +
          '不要让它被静默忽略',
      );
    }
    if (SCHEMA_VALUED.has(key)) {
      if (typeof value !== 'boolean' && shapeOf(value) !== 'object') {
        throw new Error(
          `schema ${path}/${key} 只支持 boolean 或 schema 对象,实际是 ${shapeOf(value)}`,
        );
      }
      continue;
    }
    const expected = KEYWORD_SHAPE[key];
    if (expected && shapeOf(value) !== expected) {
      throw new Error(
        `schema ${path} 的 "${key}" 应是 ${expected},实际是 ${shapeOf(value)}——` +
          '本模块只实现了 JSON Schema 的一个子集,形状不符时约束会被错误解释而非报错',
      );
    }
  }
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    assertSupported(child, `${path}/properties/${key}`);
  }
  for (const [key, child] of Object.entries(node.definitions ?? {})) {
    assertSupported(child, `${path}/definitions/${key}`);
  }
  if (typeof node.additionalProperties === 'object') {
    assertSupported(node.additionalProperties, `${path}/additionalProperties`);
  }
  if (node.items !== undefined) assertSupported(node.items, `${path}/items`);
  for (const [i, child] of (node.oneOf ?? []).entries()) {
    assertSupported(child, `${path}/oneOf/${i}`);
  }
}

function typeOf(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value, expected) {
  if (expected === 'integer') return Number.isInteger(value);
  if (expected === 'number') return typeof value === 'number';
  return typeOf(value) === expected;
}

function validateNode(value, schema, root, path, errors) {
  if (schema === true) return;
  if (schema === false) {
    errors.push(`${path}: schema 为 false,此处不允许任何值`);
    return;
  }

  if (schema.$ref) {
    const m = /^#\/definitions\/([^/]+)$/.exec(schema.$ref);
    if (!m) throw new Error(`只支持 #/definitions/X 形式的 $ref,收到 ${schema.$ref}`);
    const target = root.definitions?.[m[1]];
    if (!target) throw new Error(`$ref 指向不存在的定义:${schema.$ref}`);
    validateNode(value, target, root, path, errors);
    return;
  }

  if (schema.type && !matchesType(value, schema.type)) {
    errors.push(`${path}: 期望 ${schema.type},实际 ${typeOf(value)}`);
    return;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: 取值必须是 ${schema.enum.join(' / ')} 之一,实际 ${JSON.stringify(value)}`);
  }

  if (typeof value === 'string') {
    if (schema.pattern) {
      let re;
      try {
        re = new RegExp(schema.pattern);
      } catch (err) {
        errors.push(`${path}: schema 的 pattern 不是合法正则(${schema.pattern}):${err.message}`);
        re = null;
      }
      if (re && !re.test(value)) {
        errors.push(`${path}: "${value}" 不匹配 ${schema.pattern}`);
      }
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: 长度需 ≥ ${schema.minLength}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: 至少需要 ${schema.minItems} 项`);
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => validateNode(item, schema.items, root, `${path}[${i}]`, errors));
    }
  }

  if (schema.oneOf) {
    const passed = schema.oneOf.filter((branch) => {
      const sub = [];
      validateNode(value, branch, root, path, sub);
      return sub.length === 0;
    });
    if (passed.length !== 1) {
      errors.push(`${path}: 需恰好匹配 oneOf 的一个分支,实际匹配 ${passed.length} 个`);
    }
  }

  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}: 缺少必填字段 "${key}"`);
    }
    const known = new Set(Object.keys(schema.properties ?? {}));
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${path}.${key}`;
      if (known.has(key)) {
        validateNode(child, schema.properties[key], root, childPath, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(
          `${childPath}: 未知字段 "${key}"——拼错的字段名(如 forbiden)会让整条规则静默失效`,
        );
      } else if (typeof schema.additionalProperties === 'object') {
        validateNode(child, schema.additionalProperties, root, childPath, errors);
      }
    }
  }
}

export function validateAgainstSchema(data, schema) {
  assertSupported(schema);
  const errors = [];
  validateNode(data, schema, schema, '$', errors);
  return errors;
}
