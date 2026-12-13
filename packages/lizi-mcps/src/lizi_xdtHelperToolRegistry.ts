import { InvalidArgsFeedback } from './shared/invalidArgs.js';
import { z } from 'zod';
import { coerceArgsForZodSchema } from './shared/coerceSchemaArgs.js';
import { ensureZodDefaultLocale } from './shared/zodLocale.js';

export type XdtHelperToolCategory =
  | 'cindy'
  | 'auth'
  | 'history'
  | 'control'
  | 'feedback'
  | 'handoff'
  | 'skills'
  | 'app_update'
  | 'bots'
  | 'groups'
  | 'github'
  | 'settings'
  | 'terminal'
  | 'files'
  | 'storage'
  | 'usage'
  | 'discovery';

export type XdtHelperToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface XdtHelperToolResult {
  content: XdtHelperToolContentBlock[];
  isError?: boolean;
  [k: string]: unknown;
}

export type XdtHelperToolHandler<T = Record<string, unknown>> = (
  args: T,
  signal?: AbortSignal,
) => Promise<XdtHelperToolResult>;

export interface XdtHelperToolDef {
  name: string;
  category: XdtHelperToolCategory;
  description: string;
  inputShape: z.ZodRawShape;
  handler: XdtHelperToolHandler;
  hidden?: boolean;
}

export interface XdtHelperToolSummary {
  name: string;
  category: XdtHelperToolCategory;
  description: string;
}

export class XdtHelperToolRegistry {
  constructor(private readonly invalidArgs = new InvalidArgsFeedback()) {}

  static forUnattributedRequests(): XdtHelperToolRegistry {
    return new XdtHelperToolRegistry(new InvalidArgsFeedback(() => undefined));
  }

  private readonly tools = new Map<string, XdtHelperToolDef>();
  private readonly aliases = new Map<string, string>();
  private readonly compiledSchemas = new Map<string, z.ZodObject<z.ZodRawShape>>();

  registerAlias(alias: string, name: string): void {
    if (this.tools.has(alias) || this.aliases.has(alias) || !this.tools.has(name)) {
      throw new Error(`[cindyHelperToolRegistry] invalid tool alias: ${alias}`);
    }
    this.aliases.set(alias, name);
  }

  register<T extends z.ZodRawShape>(def: {
    name: string;
    category: XdtHelperToolCategory;
    description: string;
    inputShape: T;
    handler: XdtHelperToolHandler<{ [K in keyof T]: z.infer<T[K]> }>;
    hidden?: boolean;
  }): void {
    if (this.tools.has(def.name) || this.aliases.has(def.name)) {
      throw new Error(`[cindyHelperToolRegistry] duplicate tool name: ${def.name}`);
    }
    this.compiledSchemas.delete(def.name);
    this.tools.set(def.name, def as unknown as XdtHelperToolDef);
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  get(name: string): XdtHelperToolDef | undefined {
    return this.tools.get(this.aliases.get(name) ?? name);
  }

  list(category?: XdtHelperToolCategory): XdtHelperToolSummary[] {
    const all: XdtHelperToolSummary[] = [];
    for (const t of this.tools.values()) {
      if (t.hidden) continue;
      if (category && t.category !== category) continue;
      all.push({
        name: t.name,
        category: t.category,
        description: t.description,
      });
    }
    return all;
  }

  listCategories(): XdtHelperToolCategory[] {
    const set = new Set<XdtHelperToolCategory>();
    for (const t of this.tools.values()) if (!t.hidden) set.add(t.category);
    return Array.from(set);
  }

  async call(name: string, rawArgs: unknown, signal?: AbortSignal): Promise<XdtHelperToolResult> {
    const def = this.get(name);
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
                available: Array.from(this.tools.values()).filter((t) => !t.hidden).map((t) => t.name),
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

    return def.handler(parsed.data as Record<string, unknown>, signal);
  }
}
