import { InvalidArgsFeedback } from '../shared/invalidArgs.js';
import { z } from 'zod';
import { ensureZodDefaultLocale } from '../shared/zodLocale.js';

export type BrowserToolCategory = 'browser';

export const SCREENSHOT_ARGS_HINT = 'screenshot 直接返回图片，可用 type 指定 png 或 jpeg。请移除 maxWidth、width、height、path、outPath 等尺寸或保存参数。';

export type BrowserToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface BrowserToolResult {
  content: BrowserToolContentBlock[];
  isError?: boolean;
  [k: string]: unknown;
}

export type BrowserToolHandler<T = Record<string, unknown>> = (
  args: T,
) => Promise<BrowserToolResult>;

type BrowserArgsNormalizer = (raw: Record<string, unknown>, issues: z.ZodIssue[]) => Record<string, unknown>;

export interface BrowserToolDef {
  name: string;
  category: BrowserToolCategory;
  description: string;
  rules?: string[];
  inputShape: z.ZodRawShape;
  normalizeArgs?: BrowserArgsNormalizer;
  handler: BrowserToolHandler;
}

export interface BrowserToolSummary {
  name: string;
  category: BrowserToolCategory;
  description: string;
  rules?: string[];
}

export class BrowserToolRegistry {
  private readonly invalidArgs = new InvalidArgsFeedback();
  private readonly tools = new Map<string, BrowserToolDef>();
  private readonly compiledSchemas = new Map<string, z.ZodObject<z.ZodRawShape>>();
  private readonly clearHooks: Array<() => void> = [];
  rulesBackend?: string;

  onClear(hook: () => void): void {
    this.clearHooks.push(hook);
  }

  clear(): void {
    for (const hook of this.clearHooks) {
      try { hook(); } catch { }
    }
    this.clearHooks.length = 0;
    this.tools.clear();
    this.compiledSchemas.clear();
  }

  private schemaFor(def: BrowserToolDef): z.ZodObject<z.ZodRawShape> {
    let schema = this.compiledSchemas.get(def.name);
    if (!schema) {
      schema = z.strictObject(def.inputShape);
      this.compiledSchemas.set(def.name, schema);
    }
    return schema;
  }

  private parseArgs(def: BrowserToolDef, rawArgs: unknown) {
    ensureZodDefaultLocale();
    const issues: z.ZodIssue[] = [];
    const input = rawArgs && typeof rawArgs === 'object' && def.normalizeArgs
      ? def.normalizeArgs(rawArgs as Record<string, unknown>, issues)
      : rawArgs;
    const parsed = issues.length
      ? { success: false as const, error: new z.ZodError(issues) }
      : this.schemaFor(def).safeParse(input ?? {}, {
          error: (issue) => {
            if (issue.code !== 'unrecognized_keys' || issue.path?.length) return;
            const action = (input as Record<string, unknown> | null)?.action;
            if (action === 'open' && issue.keys.some(key => key === 'background' || key === 'active')) {
              return 'open 默认后台打开，请省略 background 和 active。';
            }
            if (action === 'screenshot' && issue.keys.some(key => ['maxWidth', 'width', 'height', 'path'].includes(key))) {
              return SCREENSHOT_ARGS_HINT;
            }
          },
        });
    return { input, parsed };
  }

  register<T extends z.ZodRawShape>(def: {
    name: string;
    category: BrowserToolCategory;
    description: string;
    rules?: string[];
    inputShape: T;
    normalizeArgs?: BrowserArgsNormalizer;
    handler: BrowserToolHandler<{ [K in keyof T]: z.infer<T[K]> }>;
  }): void {
    if (this.tools.has(def.name)) {
      throw new Error(`[browserToolRegistry] duplicate tool name: ${def.name}`);
    }
    this.compiledSchemas.delete(def.name);
    this.tools.set(def.name, def as unknown as BrowserToolDef);
  }

  list(category?: BrowserToolCategory): BrowserToolSummary[] {
    const all: BrowserToolSummary[] = [];
    for (const t of this.tools.values()) {
      if (category && t.category !== category) continue;
      all.push({
        name: t.name,
        category: t.category,
        description: t.description,
        ...(t.rules && t.rules.length > 0 ? { rules: t.rules } : {}),
      });
    }
    return all;
  }

  collectRuleKeys(category?: BrowserToolCategory): string[] {
    const set = new Set<string>();
    for (const t of this.tools.values()) {
      if (category && t.category !== category) continue;
      for (const k of t.rules ?? []) set.add(k);
    }
    return Array.from(set);
  }

  listCategories(): BrowserToolCategory[] {
    const set = new Set<BrowserToolCategory>();
    for (const t of this.tools.values()) set.add(t.category);
    return Array.from(set);
  }

  check(name: string, rawArgs: unknown): { ok: true; data: Record<string, unknown> } | { ok: false; issues: string[] } {
    const def = this.tools.get(name);
    if (!def) return { ok: false, issues: [`unknown tool: ${name}`] };
    const { parsed } = this.parseArgs(def, rawArgs);
    if (parsed.success) return { ok: true, data: parsed.data as Record<string, unknown> };
    return { ok: false, issues: parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`) };
  }

  async call(name: string, rawArgs: unknown): Promise<BrowserToolResult> {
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

    const { input, parsed } = this.parseArgs(def, rawArgs);
    if (!parsed.success) {
      const issues = parsed.error.issues;
      const named = new Set<string>();
      let unknownKeys = false;
      let whole = !input || typeof input !== 'object' || Object.keys(input).length === 0;
      for (const issue of issues) {
        const top = issue.path[0];
        if (typeof top === 'string' && top in def.inputShape) named.add(top);
        else if (issue.code === 'unrecognized_keys' && issue.path.length === 0) unknownKeys = true;
        else whole = true;
      }
      const schema = whole ? this.schemaFor(def)
        : z.object(Object.fromEntries([...named].map((key) => [key, def.inputShape[key]!])));
      const projection = whole ? undefined : {
        fields: [...named], hint: '请按 schema 修正参数后重试(只列出有问题的字段;args 传 {} 可取完整 schema)',
      };
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              errorCode: 'INVALID_ARGS',
              data: {
                ...this.invalidArgs.describe(name, rawArgs, issues, schema, projection),
                ...(!whole && unknownKeys ? { validKeys: Object.keys(def.inputShape) } : {}),
              },
            }),
          },
        ],
        isError: true,
      };
    }

    return def.handler(parsed.data as Record<string, unknown>);
  }
}
