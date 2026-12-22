/// <reference path="../vite-env.d.ts" />

import { z } from 'zod';
import upstreamCatalog from '@jackwener/opencli/catalog';

import { ExtractSpecSchema } from './extract.js';

const RecipeGuardSchema = z.object({
  url: z.string().min(1),
  selector: z.string().optional(),
  text: z.string().optional(),
});
const RecipeExpectationSchema = z.object({
  minCount: z.number().int().positive().optional(),
  requiredFields: z.array(z.string().min(1)).optional(),
  equals: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
}).refine((v) => v.minCount !== undefined || Boolean(v.requiredFields?.length) || Boolean(Object.keys(v.equals ?? {}).length), 'expect must contain a result check');

export const RecipeStepSchema = z.object({
  action: z.enum([
    'navigate',
    'click',
    'type',
    'select',
    'wait',
    'extract',
    'evaluate',
    'requests',
    'responseBody',
  ]),
  url: z.string().optional(),
  selector: z.string().optional(),
  fn: z.string().optional(),
  value: z.string().optional(),
  values: z.array(z.string()).optional(),
  submit: z.boolean().optional(),
  loadState: z.string().optional(),
  textGone: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  filter: z.string().optional(),
  maxChars: z.number().int().positive().optional(),
  extract: ExtractSpecSchema.optional(),
  as: z.string().optional(),
  optional: z.boolean().optional(),
  guard: RecipeGuardSchema.optional(),
  expect: RecipeExpectationSchema.optional(),
}).refine((s) => !s.expect || s.action === 'extract' || s.action === 'evaluate', 'expect is only supported for extract/evaluate')
  .refine((s) => !s.optional || (!s.guard && !s.expect), 'validation steps cannot be optional');

export const RecipeSchema = z.object({
  id: z.string().min(1),
  match: z.array(z.string()).optional(),
  description: z.string().optional(),
  recommendationPaths: z.array(z.string().startsWith("/")).optional(),
  inputs: z.record(z.string(), z.object({ required: z.boolean().optional(), type: z.string().optional(), default: z.unknown().optional(), description: z.string().optional(), choices: z.array(z.string()).optional() })).optional(),
  adapter: z.string().optional(),
  adapterInputMap: z.record(z.string(), z.string()).optional(),
  access: z.enum(['read', 'write']).optional(),
  steps: z.array(RecipeStepSchema).default([]),
  output: z.string().optional(),
  validation: z.object({
    site: z.string(),
    state: z.enum(['candidate', 'active', 'suspended']),
    profile: z.string().optional(),
  }).optional(),
}).refine(recipe => recipe.adapter ? recipe.steps.length === 0 : recipe.steps.length > 0, 'recipe requires steps or a bundled adapter, exclusively');

export type Recipe = z.infer<typeof RecipeSchema>;
export type RecipeStep = z.infer<typeof RecipeStepSchema>;

export function deferredRecipeIssue(recipe: Recipe): string | undefined {
  if (recipe.access !== 'read') return '延后验证仅支持声明为 read 的新流程';
  if (recipe.adapter || recipe.steps.some(step => step.fn !== undefined
    || !['navigate', 'wait', 'extract', 'requests', 'responseBody'].includes(step.action))) {
    return '延后验证仅支持 navigate、无 fn 的 wait、extract、requests、responseBody；交互、evaluate 或脚本步骤必须在当次真实操作中验证后再保存，不能为测试重放写操作';
  }
  return undefined;
}

export const SiteGuideSchema = z
  .object({
    site: z.string(),
    auth: z.string().optional(),
    entry: z.record(z.string(), z.string()).optional(),
    pages: z.array(z.unknown()).optional(),
    recipes: z.array(z.string()).optional(),
    notes: z.string().optional(),
  })
  .passthrough();

export type SiteGuide = z.infer<typeof SiteGuideSchema>;

export function parseRecipes(rawEntries: Record<string, string>): Map<string, Recipe> {
  const map = new Map<string, Recipe>();
  for (const [path, raw] of Object.entries(rawEntries)) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new Error(`recipe ${path}: invalid JSON — ${err instanceof Error ? err.message : String(err)}`);
    }
    const parsed = RecipeSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(`recipe ${path}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    if (map.has(parsed.data.id)) {
      throw new Error(`duplicate recipe id "${parsed.data.id}" (${path})`);
    }
    map.set(parsed.data.id, parsed.data);
  }
  return map;
}

export function parseSiteGuides(rawEntries: Record<string, string>): Map<string, SiteGuide> {
  const map = new Map<string, SiteGuide>();
  for (const [path, raw] of Object.entries(rawEntries)) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new Error(`siteguide ${path}: invalid JSON — ${err instanceof Error ? err.message : String(err)}`);
    }
    const parsed = SiteGuideSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(`siteguide ${path}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    map.set(parsed.data.site, parsed.data);
  }
  return map;
}

export type Provenance = 'builtin' | 'user' | 'overridden';
export interface MergedRecipe {
  recipe: Recipe;
  provenance: Provenance;
}
export interface MergedSiteGuide {
  guide: SiteGuide;
  provenance: Provenance;
}

export function mergeRecipes(
  builtin: Map<string, Recipe>,
  user: Map<string, Recipe>,
): Map<string, MergedRecipe> {
  const out = new Map<string, MergedRecipe>();
  for (const [id, recipe] of builtin) out.set(id, { recipe, provenance: 'builtin' });
  for (const [id, recipe] of user) {
    out.set(id, { recipe, provenance: out.has(id) ? 'overridden' : 'user' });
  }
  return out;
}

export function mergeSiteGuides(
  builtin: Map<string, SiteGuide>,
  user: Map<string, SiteGuide>,
): Map<string, MergedSiteGuide> {
  const out = new Map<string, MergedSiteGuide>();
  for (const [site, guide] of builtin) out.set(site, { guide, provenance: 'builtin' });
  for (const [site, guide] of user) {
    out.set(site, { guide, provenance: out.has(site) ? 'overridden' : 'user' });
  }
  return out;
}

let cachedBuiltinRecipes: ReadonlyMap<string, Recipe> | null = null;
let cachedBuiltinSiteGuides: ReadonlyMap<string, SiteGuide> | null = null;

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== 'object') return value;
  const target = value as object;
  if (seen.has(target) || Object.isFrozen(target)) return value;
  seen.add(target);
  if (Array.isArray(target)) {
    for (const item of target) deepFreeze(item, seen);
  } else {
    for (const prop of Object.values(target as Record<string, unknown>)) {
      deepFreeze(prop, seen);
    }
  }
  return Object.freeze(value);
}

function resolveBuiltinRecipes(): ReadonlyMap<string, Recipe> {
  if (cachedBuiltinRecipes) return cachedBuiltinRecipes;
  const mods = import.meta.glob(['./recipes/*/recipe.json', './cindy-recipes/*/*.recipe.json'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  const recipes = parseRecipes(mods);
  for (const entry of upstreamCatalog) {
    const id = `opencli:${entry.site}/${entry.name}`;
    recipes.set(id, {
      id, adapter: `${entry.site}/${entry.name}`, access: entry.access as 'read' | 'write',
      description: entry.description, match: entry.domain ? [entry.domain] : [], steps: [],
      inputs: Object.fromEntries(entry.args.map(arg => [arg.name, {
        required: arg.required, type: arg.type, default: 'default' in arg ? arg.default : undefined,
        description: arg.help, choices: 'choices' in arg ? arg.choices as string[] : undefined,
      }])),
    });
  }
  for (const recipe of recipes.values()) {
    deepFreeze(recipe);
  }
  cachedBuiltinRecipes = recipes;
  return recipes;
}

export function loadRecipes(): Map<string, Recipe> {
  return new Map(resolveBuiltinRecipes());
}

export function loadSiteGuides(): Map<string, SiteGuide> {
  if (cachedBuiltinSiteGuides) return new Map(cachedBuiltinSiteGuides);
  const mods = import.meta.glob(['./recipes/*/siteguide.json', './cindy-recipes/*/siteguide.json'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  const guides = parseSiteGuides(mods);
  const recipes = resolveBuiltinRecipes();
  const siteKeys = new Map<string, string>();
  for (const recipe of recipes.values()) {
    if (recipe.id.startsWith('opencli:') || !recipe.adapter) continue;
    const host = recipe.match?.find(host => guides.has(host));
    if (host) siteKeys.set(recipe.adapter.split('/')[0], host);
  }
  for (const entry of upstreamCatalog) {
    if (!siteKeys.has(entry.site)) siteKeys.set(entry.site, entry.domain || entry.site);
  }
  for (const entry of upstreamCatalog) {
    const site = siteKeys.get(entry.site)!;
    const id = `opencli:${entry.site}/${entry.name}`;
    const guide = guides.get(site) ?? { site, recipes: [], notes: '内置 OpenCLI 适配器；先查看参数与 read/write 分类。登录、API 凭据和平台依赖按具体命令要求准备。' };
    guide.recipes = [...(guide.recipes ?? []), id];
    const aliases = Array.isArray(guide.aliases) ? guide.aliases as string[] : [];
    guide.aliases = [...new Set([...aliases, entry.site, ...(entry.domain ? [entry.domain] : [])])];
    guides.set(site, guide);
  }
  for (const recipe of recipes.values()) {
    if (recipe.adapter) continue;
    for (const host of recipe.match ?? []) {
      const guide = guides.get(host) ?? { site: host, recipes: [] };
      guide.recipes = [...new Set([...(guide.recipes ?? []), recipe.id])];
      guides.set(host, guide);
    }
  }
  for (const guide of guides.values()) {
    deepFreeze(guide);
  }
  cachedBuiltinSiteGuides = guides;
  return new Map(guides);
}
