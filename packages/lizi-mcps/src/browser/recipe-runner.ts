import type { BrowserControlRequest, BrowserControlResult } from '@cindy/browser-control-runtime';

import { buildExtractFnSource, type ExtractSpec } from './extract.js';
import type { Recipe, RecipeStep } from './recipe-loader.js';
import { isHttpUrl } from './url-guard.js';
import type { RecipeFiles } from '@jackwener/opencli/cindy';

export interface RecipeRunDeps {
  call: (req: BrowserControlRequest) => Promise<BrowserControlResult>;
  targetId?: string;
  recipeSecrets?: { read(key: string): string | null; write(key: string, value: string): boolean };
  recipeFiles?: () => Promise<RecipeFiles>;
  logger?: { warn?: (message: string, meta?: unknown) => void };
}

export interface RecipeRunResult {
  ok: boolean;
  recipe: string;
  steps: Array<{ action: string; ok: boolean }>;
  output?: unknown;
  lateDownloads?: unknown[];
  failedStep?: number;
  failedAction?: string;
  message?: string;
  failureKind?: 'input' | 'guard' | 'expect' | 'action';
}

const VAR_RE = /\{\{\s*([\w-]+)\s*(?:\|\s*([a-z]+)\s*)?\}\}/g;
const SINGLE_VAR_RE = /^\{\{\s*([\w-]+)\s*\}\}$/;

function jsStringEscape(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/`/g, '\\`')
    .replace(/\$/g, '\\$')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function renderVar(value: unknown, modifier: string | undefined, key: string): string {
  if (modifier === 'url') return encodeURIComponent(typeof value === 'string' ? value : String(value));
  if (modifier === 'js') return jsStringEscape(typeof value === 'string' ? value : String(value));
  if (modifier) throw new Error(`unknown interpolation modifier "${modifier}" for variable ${key}`);
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function interpolate(template: string, vars: Record<string, unknown>): string {
  return template.replace(VAR_RE, (_m, key: string, modifier: string | undefined) => {
    if (!(key in vars)) throw new Error(`missing recipe variable: ${key}`);
    return renderVar(vars[key], modifier, key);
  });
}

function interpOpt(s: string | undefined, vars: Record<string, unknown>): string | undefined {
  return s === undefined ? undefined : interpolate(s, vars);
}

export function findUnsafeEvaluateInterpolations(recipe: { steps: RecipeStep[] }): string[] {
  const issues: string[] = [];
  recipe.steps.forEach((step, i) => {
    if (!step.fn || (step.action !== 'evaluate' && step.action !== 'wait')) return;
    const re = new RegExp(VAR_RE.source, 'g');
    const unsafe = new Set<string>();
    for (const m of step.fn.matchAll(re)) {
      if (m[2] !== 'js') unsafe.add(m[0]);
    }
    if (unsafe.size > 0) {
      issues.push(
        `step ${i} (${step.action}): ${[...unsafe].join(', ')} inside \`fn\` must use the |js modifier — ` +
          'only |js escapes for a JS string literal (|url leaves single quotes unescaped; bare leaves everything raw)',
      );
    }
  });
  return issues;
}

export function stepToRequest(step: RecipeStep, vars: Record<string, unknown>): BrowserControlRequest {
  switch (step.action) {
    case 'navigate': {
      if (!step.url) throw new Error('navigate step requires `url`');
      const url = interpolate(step.url, vars);
      if (!isHttpUrl(url)) {
        throw new Error(`navigate url 必须是 http(s);不支持 file:// / chrome:// / data: 等协议(收到 "${url}")`);
      }
      return { action: 'navigate', url };
    }
    case 'click':
      if (!step.selector) throw new Error('click step requires `selector`');
      return {
        action: 'act',
        request: { kind: 'click', selector: interpolate(step.selector, vars), timeoutMs: step.timeoutMs },
      };
    case 'type': {
      if (!step.selector) throw new Error('type step requires `selector`');
      const text = interpOpt(step.value, vars);
      if (text === undefined) throw new Error('type step requires `value`');
      return {
        action: 'act',
        request: {
          kind: 'type',
          selector: interpolate(step.selector, vars),
          text,
          submit: step.submit,
          timeoutMs: step.timeoutMs,
        },
      };
    }
    case 'select':
      if (!step.selector) throw new Error('select step requires `selector`');
      return {
        action: 'act',
        request: {
          kind: 'select',
          selector: interpolate(step.selector, vars),
          values: step.values?.map((v) => interpolate(v, vars)),
          timeoutMs: step.timeoutMs,
        },
      };
    case 'wait':
      return {
        action: 'act',
        request: {
          kind: 'wait',
          selector: interpOpt(step.selector, vars),
          url: interpOpt(step.url, vars),
          fn: interpOpt(step.fn, vars),
          loadState: step.loadState,
          textGone: interpOpt(step.textGone, vars),
          timeoutMs: step.timeoutMs,
        },
      };
    case 'extract':
      if (!step.extract) throw new Error('extract step requires `extract`');
      return {
        action: 'act',
        request: { kind: 'evaluate', fn: buildExtractFnSource(step.extract as ExtractSpec),
          domRead: { kind: 'extract', extract: step.extract as ExtractSpec }, timeoutMs: step.timeoutMs },
      };
    case 'evaluate':
      if (!step.fn) throw new Error('evaluate step requires `fn`');
      return { action: 'act', request: { kind: 'evaluate', fn: interpolate(step.fn, vars), timeoutMs: step.timeoutMs } };
    case 'requests':
      return { action: 'requests', filter: interpOpt(step.filter, vars) };
    case 'responseBody':
      if (!step.url) throw new Error('responseBody step requires `url`');
      return { action: 'responseBody', url: interpolate(step.url, vars), maxChars: step.maxChars, timeoutMs: step.timeoutMs };
    default: {
      const exhaustive: never = step.action;
      throw new Error(`unknown recipe step action: ${String(exhaustive)}`);
    }
  }
}

function resolveOutput(template: string, vars: Record<string, unknown>): unknown {
  const single = template.match(SINGLE_VAR_RE);
  if (single) {
    const key = single[1];
    if (!(key in vars)) throw new Error(`missing recipe variable: ${key}`);
    return vars[key];
  }
  return interpolate(template, vars);
}

function innerEvaluateError(step: RecipeStep, res: BrowserControlResult): string | undefined {
  if (step.action !== 'extract') return undefined;
  const inner = (res.data as { result?: { ok?: boolean; error?: string } } | undefined)?.result;
  return inner?.ok === false ? (inner.error ?? 'in-page extract reported ok:false') : undefined;
}

function stepResultValue(step: RecipeStep, res: BrowserControlResult): unknown {
  if (step.action === 'extract' || step.action === 'evaluate') {
    const d = res.data as { result?: unknown } | undefined;
    if (d && typeof d === 'object' && 'result' in d) return d.result;
  }
  return res.data;
}

function guardRequest(step: RecipeStep, vars: Record<string, unknown>): BrowserControlRequest | undefined {
  if (!step.guard) return undefined;
  const guard = {
    url: interpolate(step.guard.url, vars),
    selector: interpOpt(step.guard.selector, vars),
    text: interpOpt(step.guard.text, vars),
  };
  if (!isHttpUrl(guard.url)) throw new Error('guard.url 必须是完整 http(s) URL');
  return { action: 'act', request: { kind: 'evaluate', fn: `() => {
    const g = ${JSON.stringify(guard)};
    if (location.href !== g.url) return false;
    const nodes = g.selector ? Array.from(document.querySelectorAll(g.selector)).filter(el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.visibility !== 'collapse';
    }) : [document.body];
    return nodes.length === 1 && !!nodes[0] && (g.text === undefined || nodes[0].textContent.trim() === g.text);
  }` } };
}

function expectationError(expectation: RecipeStep['expect'], value: unknown): string | undefined {
  if (!expectation) return undefined;
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  const rows = Array.isArray(value) ? value : Array.isArray(record?.records) ? record.records : record ? [record] : [];
  const { minCount, requiredFields, equals } = expectation;
  if (minCount !== undefined && rows.length < minCount) return `expect: 至少 ${minCount} 条，实际 ${rows.length} 条`;
  if ((requiredFields?.length || Object.keys(equals ?? {}).length) && !rows.length) return 'expect: 结果为空';
  for (const row of rows) {
    if (!row || typeof row !== 'object') return 'expect: 结果必须是对象';
    for (const field of requiredFields ?? []) {
      const v = (row as Record<string, unknown>)[field];
      if (v == null || (typeof v === 'string' && !v.trim())) return `expect: 必需字段 ${field} 为空`;
    }
    for (const [field, expected] of Object.entries(equals ?? {})) {
      if ((row as Record<string, unknown>)[field] !== expected) return `expect: 字段 ${field} 不匹配`;
    }
  }
  return undefined;
}

function isAdapterArgumentError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as { code?: unknown; exitCode?: unknown };
  return candidate.code === 'ARGUMENT' && candidate.exitCode === 2;
}

export async function runRecipe(
  recipe: Recipe,
  inputs: Record<string, unknown> | undefined,
  deps: RecipeRunDeps,
): Promise<RecipeRunResult> {
  if (recipe.adapter) {
    let started = false;
    try {
      const args = { ...(inputs ?? {}) };
      for (const [from, to] of Object.entries(recipe.adapterInputMap ?? {})) {
        if (Object.hasOwn(args, from)) { args[to] = args[from]; if (from !== to) delete args[from]; }
      }
      const { runOpenCliAdapter } = await import('./opencli-page.js');
      const output = await runOpenCliAdapter(recipe.adapter, args, {
        ...deps,
        onExecutionStart: () => { started = true; },
      });
      return { ok: true, recipe: recipe.id, steps: [{ action: 'adapter', ok: true }], output };
    } catch (error) {
      const inputFailure = !started || isAdapterArgumentError(error);
      return {
        ok: false,
        recipe: recipe.id,
        steps: inputFailure ? [] : [{ action: 'adapter', ok: false }],
        ...(inputFailure ? {} : { failedStep: 0, failedAction: 'adapter' }),
        failureKind: inputFailure ? 'input' : 'action',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const vars: Record<string, unknown> = { ...(inputs ?? {}) };
  for (const [name, spec] of Object.entries(recipe.inputs ?? {})) {
    if (spec.required && (vars[name] === undefined || vars[name] === null)) {
      return { ok: false, recipe: recipe.id, steps: [], message: `missing required input: ${name}` };
    }
  }
  for (const [name, value] of Object.entries(vars)) {
    if (value !== undefined && value !== null && typeof value !== 'string') {
      if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        if (typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER) {
          return {
            ok: false,
            recipe: recipe.id,
            steps: [],
            message:
              `recipe input "${name}" exceeds the JSON safe-integer range and has lost precision — ` +
              'pass it as a string (e.g. a 19-digit tweet id must be quoted)',
          };
        }
        vars[name] = String(value);
      } else {
        return {
          ok: false,
          recipe: recipe.id,
          steps: [],
          message: `recipe input "${name}" must be a string, number, or boolean (got ${typeof value})`,
        };
      }
    }
  }

  const steps: Array<{ action: string; ok: boolean }> = [];
  const lateDownloads: unknown[] = [];
  const collectLateDownloads = (res: BrowserControlResult | undefined) => {
    const items = (res?.data as { lateDownloads?: unknown } | undefined)?.lateDownloads;
    if (Array.isArray(items) && items.length > 0) lateDownloads.push(...items);
  };
  const withLateDownloads = <T extends RecipeRunResult>(result: T): T =>
    lateDownloads.length > 0 ? { ...result, lateDownloads } : result;
  for (let i = 0; i < recipe.steps.length; i++) {
    const step = recipe.steps[i];
    let req: BrowserControlRequest;
    let expectation: RecipeStep['expect'];
    let combinedGuard = false;
    try {
      req = stepToRequest(step, vars);
      expectation = step.expect && { ...step.expect,
        equals: step.expect.equals && Object.fromEntries(Object.entries(step.expect.equals)
          .map(([field, expected]) => [field, typeof expected === 'string' ? interpolate(expected, vars) : expected])),
      };
      const guard = guardRequest(step, vars);
      if (guard && step.action === 'extract') {
        const extractFn = req.request!.fn;
        req = { ...req, request: { ...req.request!, fn: `async () => {
          if (!((${guard.request!.fn})())) return { matched: false };
          return { matched: true, value: await ((${extractFn})()) };
        }` } };
        delete req.request!.domRead;
        combinedGuard = true;
      } else if (guard) {
        let matched = false;
        try {
          const result = await deps.call(guard);
          collectLateDownloads(result);
          matched = result.ok && (result.data as { result?: unknown } | undefined)?.result === true;
        } catch { }
        if (!matched) return withLateDownloads({
          ok: false, recipe: recipe.id, steps, failedStep: i, failedAction: step.action,
          failureKind: 'guard', message: '页面身份或定位条件已变化；该步骤未执行，请重新观察页面。',
        });
      }
    } catch (err) {
      return withLateDownloads({
        ok: false,
        recipe: recipe.id,
        steps,
        failedStep: i,
        failedAction: step.action,
        failureKind: 'input',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    let res: BrowserControlResult;
    try {
      res = await deps.call(req);
      collectLateDownloads(res);
    } catch (err) {
      res = { ok: false, action: req.action, message: err instanceof Error ? err.message : String(err) };
    }
    if (combinedGuard && res.ok) {
      const checked = (res.data as { result?: { matched?: boolean; value?: unknown } } | undefined)?.result;
      if (checked?.matched !== true) return withLateDownloads({
        ok: false, recipe: recipe.id, steps, failedStep: i, failedAction: step.action,
        failureKind: 'guard', message: '页面身份或定位条件已变化；未读取结果，请重新观察页面。',
      });
      res = { ...res, data: { ...(res.data as object), result: checked.value } };
    }
    const innerError = innerEvaluateError(step, res);
    let expectError: string | undefined;
    try {
      if (res.ok && !innerError) expectError = expectationError(expectation, stepResultValue(step, res));
    } catch (err) {
      expectError = err instanceof Error ? err.message : String(err);
    }
    const stepOk = res.ok && innerError === undefined && expectError === undefined;
    steps.push({ action: step.action, ok: stepOk });
    if (stepOk && step.as) vars[step.as] = stepResultValue(step, res);
    if (!stepOk) {
      const failMessage = res.message ?? innerError ?? expectError ?? `step ${i} (${step.action}) failed`;
      if (step.optional) {
        deps.logger?.warn?.(`recipe ${recipe.id} step ${i} (${step.action}) failed but is optional`, {
          message: failMessage,
        });
        continue;
      }
      return withLateDownloads({
        ok: false,
        recipe: recipe.id,
        steps,
        failedStep: i,
        failedAction: step.action,
        failureKind: expectError ? 'expect' : 'action',
        message: failMessage,
      });
    }
  }

  let output: unknown;
  try {
    output = recipe.output !== undefined ? resolveOutput(recipe.output, vars) : undefined;
  } catch (err) {
    return withLateDownloads({
      ok: false,
      recipe: recipe.id,
      steps,
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return withLateDownloads({ ok: true, recipe: recipe.id, steps, output });
}
