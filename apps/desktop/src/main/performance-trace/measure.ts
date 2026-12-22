import type { PerformanceTraceEvent } from '../../shared/performanceTrace';

export const TRACE_OPERATIONS = new Set([
  'local-db:sessions:list',
  'local-db:sessions:get',
  'local-db:messages:list',
  'local-db:messages:view',
  'local-db:messages:view-after',
  'local-db:messages:import',
  'local-db:messages:query',
  'local-db:messages:images',
  'local-db:messages:costs',
  'local-db:messages:project',
  'local-db:messages:hydrate',
  'maker:list-agent-skills',
  'maker:list-agent-skills:project-links',
  'maker:list-agent-skills:global-assets',
  'maker:list-agent-skills:fingerprint',
  'maker:list-agent-skills:built-ins',
  'maker:list-agent-skills:migrate',
  'maker:list-agent-skills:projection',
  'maker:list-agent-skills:scan',
  'maker:list-agent-skills:identity',
  'maker:list-customizations',
  'region-screenshot:windows',
  'region-screenshot:native',
  'region-screenshot:electron:platform',
  'region-screenshot:electron:helper-missing',
  'region-screenshot:electron:color-space',
  'region-screenshot:electron:native-frame-unavailable',
  'region-screenshot:electron:native-size-mismatch',
  'region-screenshot:electron:native-image-empty',
]);
let observer: ((event: PerformanceTraceEvent) => void) | null = null;
export function setTraceOperationObserver(next: typeof observer): void {
  observer = next;
}

export function measureTraceOperation<T>(channel: string, run: () => T): T {
  const current = observer;
  if (!current || !TRACE_OPERATIONS.has(channel)) return run();
  const at = Date.now();
  const started = performance.now();
  const finish = () => {
    if (observer !== current) return;
    try {
      current({ at, kind: 'ipc', label: channel, durationMs: performance.now() - started });
    } catch {
    }
  };
  try {
    const result = run();
    if (result instanceof Promise) return result.finally(finish) as T;
    finish();
    return result;
  } catch (error) {
    finish();
    throw error;
  }
}
