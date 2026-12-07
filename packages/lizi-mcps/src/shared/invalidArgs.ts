import { createHash } from 'node:crypto';
import { z } from 'zod';

import { getLiziMcpSessionContext } from '../session-context.js';
import type { LiziMcpSessionContext } from '../types.js';

type Context = Pick<LiziMcpSessionContext, 'sessionId' | 'sessionInstanceId' | 'hostCaller'>;

/** Registry-local for dedicated MCP connections; shared bridges additionally scope by caller. */
export class InvalidArgsFeedback {
  private readonly recent = new Set<string>();

  constructor(private readonly getContext?: () => Context | undefined) {}

  describe(
    name: string,
    args: unknown,
    issues: z.ZodError['issues'],
    schema: z.ZodType,
    projection?: { fields: string[]; hint: string },
  ) {
    const context = this.getContext ? this.getContext() : getLiziMcpSessionContext();
    const omitted = args === undefined;
    // Retain only bounded digests. Issues (including unknown property names) can contain user text.
    const key = createHash('sha256').update(JSON.stringify([
      context?.sessionId, context?.sessionInstanceId, context?.hostCaller, name, omitted, issues, projection?.fields,
    ])).digest('hex');
    // An unresolved shared request must see the same first response as a fresh session.
    const scoped = !!(context?.sessionId || context?.sessionInstanceId || context?.hostCaller)
      || (!context && !this.getContext);
    const repeated = scoped && this.recent.has(key);
    if (scoped && !repeated) {
      this.recent.add(key);
      if (this.recent.size > 128) this.recent.delete(this.recent.values().next().value!);
    }

    let jsonSchema: unknown;
    if (!repeated) {
      try {
        jsonSchema = z.toJSONSchema(schema, { io: 'input' });
      } catch {
        jsonSchema = '<schema serialization failed>';
      }
    }

    let hint = repeated ? '相同参数错误已说明，请根据之前的 schema 更改调用。' : projection?.hint ?? '请按 schema 修正参数后重试';
    if (omitted) {
      const fields = issues.flatMap(issue => typeof issue.path[0] === 'string' ? [issue.path[0]] : []);
      const example = Object.fromEntries(fields.map(field => [field, '<按 schema 填写实际值>']));
      const reason = repeated ? '仍缺少外层 args，请更改调用。' : '缺少外层 args。';
      hint = `${reason}请按此结构填写参数：${JSON.stringify({ name, args: example })}`;
    }
    return {
      tool: name,
      received: args && typeof args === 'object' ? Object.keys(args) : [],
      validation_errors: issues,
      ...(omitted ? { missing: ['args'] } : {}),
      ...(!repeated ? { schema: jsonSchema } : {}),
      hint,
    };
  }
}
