import type { CatalogModelPinRoute } from './catalogModelPin';
import { providerShareIdOfAgentDeviceId } from './providerShare';

export function isTerraStreamRoute(route?: CatalogModelPinRoute) {
  return route?.agentKind === 'codex' && route.model === 'gpt-6.1-terra' &&
    !!route.agentDeviceId && !!providerShareIdOfAgentDeviceId(route.agentDeviceId);
}

export type TerraFrameCounts = { sent: number; accepted: number; confirmed: number; stale: number };

export type CindyTestDevice = 'window' | 'vm' | 'android';
export interface CindyTestInput {
  target: CindyTestDevice | 'game' | 'site' | 'web' | 'bug';
  count: number;
  url?: string;
  windowTitle?: string;
  control?: 'gamepad';
  tracking?: true;
  id?: string;
  goal?: string;
  rules?: { actWhen: string; stopWhen: string; passWhen: string };
  color?: string;
  decision?: CatalogModelPinRoute;
  execution?: CatalogModelPinRoute;
  replay?: string;
}
export interface CindyTestResult {
  ok: boolean;
  reason: string;
  suggestForeground?: true;
  durationMs: number;
  p95Ms: number;
  calls?: { execution: number; decision: number };
  timing?: { execution: number; decision: number; click: number };
  framesObserved?: number;
  realtime?: { duringInput: number; parallelInferences: number; forwarded: number; overlapMs: number; deliveryOverlapMs: number; confirmMs: number; terra?: TerraFrameCounts };
  steps: Array<{
    action?: 'click' | 'drag' | 'key' | 'scroll' | 'move';
    x?: number;
    y?: number;
    ms: number;
    key?: string;
    toX?: number;
    toY?: number;
    deltaY?: number;
  }>;
  report: string;
}
export interface CindyTestCase {
  id: string;
  folder: string;
  name: string;
  input: CindyTestInput;
}
export interface CindyTestLibrary {
  defaults: Pick<CindyTestInput, 'decision' | 'execution'>;
  cases: CindyTestCase[];
}
export interface CindyTestWindowOptions {
  foreground?: true;
  executionOnly?: true;
  terraFor?: string;
}
export interface CindyTestApi {
  liveChoices?(): Promise<Array<CatalogModelPinRoute & { name: string }>>;
  decisionChoices(): Promise<import('./pluginModelPicker').PluginDecisionModelPickerItem[]>;
  library(): Promise<CindyTestLibrary>;
  defaults(value: CindyTestLibrary['defaults']): Promise<CindyTestLibrary>;
  save(value: Omit<CindyTestCase, 'id'> & { id?: string }): Promise<CindyTestLibrary>;
  delete(id: string): Promise<CindyTestLibrary>;
  runCase(id: string): Promise<CindyTestResult>;
  runWindowCase?(id: string, options: CindyTestWindowOptions): Promise<CindyTestResult>;
  terraChoice?(): Promise<string | undefined>;
  remoteChoices(): Promise<
    Array<{ model: string; providerId: string; agentDeviceId: string; name: string }>
  >;
  list(target: CindyTestDevice): Promise<Array<{ id: string; title: string }>>;
  run(input: CindyTestInput): Promise<CindyTestResult>;
  stop(): Promise<void>;
  status(): Promise<{ running: boolean; result?: CindyTestResult; windowRunOptions?: true; sharedTerraOnce?: true; gamepad?: true }>;
  openReport(report: string): Promise<void>;
}
export const CINDY_TEST_LOCAL = 'window:cindy-test';
