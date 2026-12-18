import { InvalidArgsFeedback } from '../shared/invalidArgs.js';
import { z } from 'zod';
import { coerceArgsForZodSchema } from '../shared/coerceSchemaArgs.js';
import { ensureZodDefaultLocale } from '../shared/zodLocale.js';

export type SshToolCategory = 'ssh';

export type SshToolContentBlock = { type: 'text'; text: string };

export interface SshToolResult {
  content: SshToolContentBlock[];
  isError?: boolean;
  [k: string]: unknown;
}

export type SshToolHandler<T = Record<string, unknown>> = (
  args: T,
) => Promise<SshToolResult>;

export interface SshToolDef {
  name: string;
  category: SshToolCategory;
  description: string;
  inputShape: z.ZodRawShape;
  handler: SshToolHandler;
}

export interface SshToolSummary {
  name: string;
  category: SshToolCategory;
  description: string;
}

export class SshToolRegistry {
  constructor(private readonly invalidArgs = new InvalidArgsFeedback()) {}

  private readonly tools = new Map<string, SshToolDef>();
  private readonly compiledSchemas = new Map<string, z.ZodObject<z.ZodRawShape>>();

  register<T extends z.ZodRawShape>(def: {
    name: string;
    category: SshToolCategory;
    description: string;
    inputShape: T;
    handler: SshToolHandler<{ [K in keyof T]: z.infer<T[K]> }>;
  }): void {
    if (this.tools.has(def.name)) {
      throw new Error(`[cindy_ssh registry] duplicate tool name: ${def.name}`);
    }
    this.compiledSchemas.delete(def.name);
    this.tools.set(def.name, def as unknown as SshToolDef);
  }

  get(name: string): SshToolDef | undefined {
    return this.tools.get(name);
  }

  list(category?: SshToolCategory): SshToolSummary[] {
    const all: SshToolSummary[] = [];
    for (const t of this.tools.values()) {
      if (category && t.category !== category) continue;
      all.push({ name: t.name, category: t.category, description: t.description });
    }
    return all;
  }

  listCategories(): SshToolCategory[] {
    const set = new Set<SshToolCategory>();
    for (const t of this.tools.values()) set.add(t.category);
    return Array.from(set);
  }

  async call(name: string, rawArgs: unknown): Promise<SshToolResult> {
    const def = this.tools.get(name);
    if (!def) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              errorCode: 'UNKNOWN_TOOL',
              data: {
                requested: name,
                available: Array.from(this.tools.keys()),
                hint: '调用 list_tools 查看完整工具列表',
              },
            }),
          },
        ],
        isError: true,
      };
    }

    ensureZodDefaultLocale();
    let objSchema = this.compiledSchemas.get(def.name);
    if (!objSchema) {
      objSchema = z.strictObject(def.inputShape);
      this.compiledSchemas.set(def.name, objSchema);
    }
    const parsed = objSchema.safeParse(coerceArgsForZodSchema(rawArgs ?? {}, objSchema));
    if (!parsed.success) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              errorCode: 'INVALID_ARGS',
              data: this.invalidArgs.describe(name, rawArgs, parsed.error.issues, objSchema),
            }),
          },
        ],
        isError: true,
      };
    }

    return def.handler(parsed.data as Record<string, unknown>);
  }
}
