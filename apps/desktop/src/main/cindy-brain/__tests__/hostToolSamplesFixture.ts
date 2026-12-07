type JsonSchema = { type?: string | string[]; properties?: Record<string, JsonSchema>; required?: string[]; default?: unknown;
  enum?: unknown[]; const?: unknown; pattern?: string; minLength?: number; maxLength?: number; format?: string;
  minimum?: number; exclusiveMinimum?: number; minItems?: number; items?: JsonSchema; anyOf?: JsonSchema[]; oneOf?: JsonSchema[] };
export const UUID = '11111111-1111-4111-8111-111111111111';
const PR_LINK = 'https://github.com/o/r/pull/1';
const STRINGS = ['x', UUID, 'o/r', PR_LINK, `handoff:${UUID}`, 'local', 'abc', '1.0.0', 'x.cindy', 'whk_fixture'];

/** Plugins have no current task, so they name the target task explicitly. */
const TARGETS: Record<string, unknown> = { session_id: UUID, session_ids: [UUID] };
/** Minimal valid input from the schema the registry reports; optional fields are omitted. */
function sample(schema: JsonSchema): unknown {
  const options = schema.anyOf ?? schema.oneOf;
  if (options) return sample(options.find(option => option.type !== 'null') ?? options[0]);
  if ('default' in schema) return schema.default;
  if ('const' in schema) return schema.const;
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type.find(item => item !== 'null') : schema.type;
  if (type === 'object') return Object.fromEntries([
    ...(schema.required ?? []).map(key => [key, sample(schema.properties![key])]),
    ...Object.keys(schema.properties ?? {}).filter(key => Object.hasOwn(TARGETS, key)).map(key => [key, TARGETS[key]]),
  ]);
  if (type === 'array') return Array.from({ length: schema.minItems ?? 0 }, (_, index) => {
    const item = sample(schema.items ?? {});
    return typeof item === 'string' && index ? `${item}${index}` : item;
  });
  if (type === 'integer' || type === 'number') return schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + 1 : schema.minimum ?? 1;
  if (type === 'boolean') return false;
  if (type === 'null') return null;
  if (schema.format === 'uri') return PR_LINK;
  return STRINGS.find(value => (!schema.pattern || new RegExp(schema.pattern, 'u').test(value)) &&
    value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? Infinity)) ?? 'x'.repeat(schema.minLength ?? 1);
}

/** Sample from the real registry schema; overrides supply cross-field or stateful inputs. */
export function sampleToolArgs(schema: JsonSchema, overrides?: Record<string, unknown>): Record<string, unknown> {
  return { ...sample(schema) as Record<string, unknown>, ...overrides };
}

export const payload = (result: { content: Array<{ type: string; text?: string }> }) =>
  JSON.parse(result.content.find(item => item.type === 'text')?.text ?? '{}') as {
    ok?: boolean; errorCode?: string; code?: string; message?: string; confirmation_token?: string;
    data?: { schema?: JsonSchema; hint?: string; message?: string; validation_errors?: unknown };
  };
