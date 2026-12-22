import { createTrackingReuse } from './trackingReuse.js';
import { app, ipcMain, shell } from 'electron';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CINDY_TEST_LOCAL, isTerraStreamRoute, type CindyTestInput, type CindyTestResult, type TerraFrameCounts } from '../../shared/cindyTest.js';
import { encodeCatalogModelPin, type CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import {
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
  isAppSessionBoundaryPending,
  getDataOwnerLifetime,
} from '../appSessionState.js';
import {
  requireObject,
  requireBoundedString,
  optionalBoundedString,
  requireEnum,
  requireNonNegativeInt,
} from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { onQuit } from '../lifecycle.js';
import { readLibrary, changeLibrary } from './library.js';

let dispatchAgent: ((payload: unknown, signal?: AbortSignal) => Promise<unknown>) | undefined;
export async function callCindyTest(payload: unknown, signal?: AbortSignal) {
  if (!dispatchAgent) throw Error('CINDY_TEST_UNAVAILABLE');
  return dispatchAgent(payload, signal);
}

type Invoke = (
  role: 'decision' | 'execution',
  prompt: string,
  image: Buffer | undefined,
  signal: AbortSignal,
  previousFrame?: Buffer,
  observe?: (frame: Buffer, at: number) => void,
) => Promise<string>;
type TestDriver = Awaited<ReturnType<typeof import('../mcp-integrations/computer.desktop.js').openCindyTestDriver>>;
interface Runtime {
  listTargets(target: string): Promise<Array<{ id: string; title: string }>>;
  waitForForeground?(id: string, signal: AbortSignal): Promise<void>;
  testTarget(
    input: CindyTestInput,
    signal: AbortSignal,
    options: {
      directory: string;
      invoke?: Invoke;
      cua?: NonNullable<TestDriver>['call'];
      foreground?: { holdMs?: number };
      sampleWindow?: (width: number, height: number) => Promise<Buffer | undefined>;
      pushFrame?: (frame: Buffer) => boolean | undefined;
      terra?: TerraFrameCounts;
    },
  ): Promise<CindyTestResult>;
}
function runtime(): Promise<Runtime> {
  const base = app.isPackaged ? process.resourcesPath : resolve(app.getAppPath(), '../../scripts');
  const url = pathToFileURL(join(base, 'cindy-test', 'server.mjs')).href;
  return import(/* @vite-ignore */ url);
}
function route(raw: unknown): CatalogModelPinRoute {
  const obj = requireObject(raw);
  return {
    model: requireBoundedString(obj.model, 'model', 512),
    providerId: requireBoundedString(obj.providerId, 'providerId', 512),
    agentKind: requireEnum(obj.agentKind, ['pi', 'claude-code', 'codex'] as const, 'agentKind'),
    agentDeviceId: optionalBoundedString(obj.agentDeviceId, 'agentDeviceId', 128),
  };
}
function parse(raw: unknown, fromSavedDefaults = false): CindyTestInput {
  const obj = requireObject(raw);
  const input: CindyTestInput = {
    target: requireEnum(
      obj.target,
      ['game', 'site', 'window', 'vm', 'android', 'bug', 'web'] as const,
      'target',
    ),
    count: requireNonNegativeInt(obj.count, 'count'),
    id: optionalBoundedString(obj.id, 'id', 512),
    url: optionalBoundedString(obj.url, 'url', 4096),
    color: optionalBoundedString(obj.color, 'color', 7),
    replay: optionalBoundedString(obj.replay, 'replay', 36),
  };
  if (obj.rules !== undefined) {
    const rules = requireObject(obj.rules);
    if (obj.control === 'gamepad' && [rules.actWhen, rules.stopWhen, rules.passWhen]
      .some(value => typeof value !== 'string' || !value.trim())) throw Error('INVALID_CASE');
    input.rules = {
      actWhen: requireBoundedString(rules.actWhen, 'actWhen', 800).trim(),
      stopWhen: requireBoundedString(rules.stopWhen, 'stopWhen', 800).trim(),
      passWhen: requireBoundedString(rules.passWhen, 'passWhen', 800).trim(),
    };
  }
  if (obj.control !== undefined) {
    if (obj.control !== 'gamepad' || input.target !== 'window' || input.replay || !input.rules) throw Error('INVALID_CASE');
    input.control = 'gamepad';
  }
  if (obj.tracking !== undefined) {
    if (obj.tracking !== true || input.control !== 'gamepad') throw Error('INVALID_CASE');
    input.tracking = true;
  }
  if (obj.execution !== undefined || obj.decision !== undefined) {
    input.goal = requireBoundedString(obj.goal, 'goal', 1500);
    input.execution = route(obj.execution);
    if (input.execution.agentDeviceId && !fromSavedDefaults) throw Error('LOCAL_EXECUTION_REQUIRED');
  }
  return input;
}
function continuousClicks(input: CindyTestInput) {
  if (process.platform !== 'win32' || input.target !== 'window' || input.count < 2) return false;
  const action = input.rules?.actWhen ?? input.goal ?? '';
  const instructions = [input.goal, action].join(' ');
  return /点击|单击|點擊|單擊|\bclick\b/i.test(action) &&
    !/拖|滑动|滑動|滚|滾|翻页|键|鍵|按下|按住|按[一二两三0-9 ]*次|长按|長按|输入|輸入|双击|雙擊|右击|禁止点击|不要点击|只读|只讀|\b(key\w*|type|enter|press|hold|tab|space|drag|swipe|scroll|wheel|double|right|hotkey|read.only|do not|never)\b/i.test(instructions);
}
export function registerCindyTest(loadRuntime = runtime): void {
  const log = createLogger('cindy-test');
  let active: AbortController | undefined;
  let result: CindyTestResult | undefined;
  const reports = new Set<string>();
  const reuse = createTrackingReuse(() => log.warn('CINDY_TEST_VISION_CLOSE_FAILED'));
  let generation = 0;
  function clear() {
    generation++;
    void reuse.discard();
    active?.abort();
    result = undefined;
    reports.clear();
  }
  onAppSessionInvalidated(clear);
  onQuit('cindy-test-stop', clear);
  async function dispatch(action: unknown, payload: unknown, sender?: Electron.WebContents, cancel?: AbortSignal): Promise<unknown> {
    cancel?.throwIfAborted();
    const lifetime = getDataOwnerLifetime();
    const started = generation;
    const current = () => started === generation && !isAppSessionBoundaryPending() && lifetime === getDataOwnerLifetime();
    if (!current()) throw Error('SESSION_CHANGED');
    try {
      const op = requireEnum(
        action,
        ['list', 'status', 'run', 'stop', 'report', 'remoteChoices','liveChoices','decisionChoices','library','defaults','save','delete','runCase','terraChoice'] as const,
        'action',
      );
      const file = ownerScopedUserDataPath('cindy-test', 'library.json');
      if (op === 'library') return readLibrary(file);
      if (op === 'save' || op === 'delete' || op === 'defaults') {
        void reuse.discard();
        return changeLibrary(file, op, payload, parse, route);
      }
      if (op === 'status') return {
        running: !!active,
        result,
        ...(process.platform === 'win32' ? { windowRunOptions: true, sharedTerraOnce: true, gamepad: true } : {}),
      };
      if (op === 'terraChoice') {
        if (!sender || process.platform !== 'win32') return;
        const source = readLibrary(file).defaults.execution;
        if (!source) return;
        const { sharedTerra } = await import('./sharedTerra.js');
        return await sharedTerra(source, current) && current() ? encodeCatalogModelPin(source) : undefined;
      }
      if (op === 'stop') {
        active?.abort();
        void reuse.discard();
        return;
      }
      if (op === 'liveChoices') {
        const live = await import('./liveVision.js');
        return current() ? live.listLiveVisionModels() : [];
      }
      if (op === 'decisionChoices') return [];
      if (op === 'remoteChoices') {
        const choices = await (await import('./remote.js')).listRemoteChoices();
        return current() ? choices : [];
      }
      if (op === 'list') {
        const target = requireEnum(payload, ['window', 'android', 'vm'] as const, 'target');
        const items = await (await loadRuntime()).listTargets(target);
        return current() ? items : [];
      }
      const directory = ownerScopedUserDataPath('cindy-test', 'reports');
      if (op === 'report') {
        const id = requireBoundedString(payload, 'report', 36);
        if (!reports.has(id) || (await shell.openPath(join(directory, id, 'index.html'))))
          throw Error('REPORT_UNAVAILABLE');
        return;
      }
      if (active) throw Error('BUSY');
      let input: CindyTestInput;
      let foreground = false;
      let useTerra = false;
      let caseId: string | undefined;
      if (op === 'runCase') {
        const db = readLibrary(file);
        const args = requireObject(payload);
        const id = requireBoundedString(args.id, 'id', 36);
        const item = db.cases.find(entry => entry.id === id);
        if (!item) throw Error('CASE_NOT_FOUND');
        caseId = id;
        if (!db.defaults.execution) throw Error('MODELS_REQUIRED');
        input = parse({ ...item.input, execution: db.defaults.execution }, true);
        input.windowTitle = item.input.windowTitle;
        if ((args.foreground !== undefined && args.foreground !== true) ||
            (args.executionOnly !== undefined && args.executionOnly !== true))
          throw Error('INVALID_CASE');
        foreground = args.foreground === true;
        if (foreground && (input.target !== 'window' || process.platform !== 'win32' || input.replay))
          throw Error('INVALID_CASE');
        if (args.terraFor !== undefined) {
          if (!sender || process.platform !== 'win32' || input.target !== 'window' || input.replay ||
              args.executionOnly !== true || args.terraFor !== encodeCatalogModelPin(db.defaults.execution))
            throw Error('INVALID_CASE');
          useTerra = true;
        }
        if (input.control === 'gamepad') {
          if (!foreground) throw Error('GAMEPAD_FOREGROUND_REQUIRED');
          if (!isTerraStreamRoute(input.execution)) {
            if (sender && !useTerra) throw Error('GAMEPAD_TERRA_REQUIRED');
            useTerra = true;
          }
        }
      } else input = parse(payload);
      const gamepad = input.control === 'gamepad';
      if (gamepad && op !== 'runCase') throw Error('INVALID_CASE');
      if (input.replay && !reports.has(input.replay)) throw Error('REPORT_UNAVAILABLE');
      const controller = (active = new AbortController());
      const abort = () => controller.abort();
      sender?.once('destroyed', abort);
      let driver: TestDriver;
      let lease: Awaited<ReturnType<typeof reuse.acquire>> | undefined;
      let passed = false;
      let vision: ReturnType<typeof import('./vision.js').createSharedVisionRun> | undefined;
      let liveVision: ReturnType<typeof import('./liveVision.js').createLiveVisionRun> | undefined;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000), ...(cancel ? [cancel] : [])]);
        const waitSignal = foreground && sender ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : undefined;
        if (!input.tracking) await reuse.discard();
        const engine = await loadRuntime();
        if (op === 'runCase' && input.target === 'window') {
          const matches = (await engine.listTargets('window')).filter(item => item.title === input.windowTitle);
          if (matches.length !== 1) throw Error(matches.length ? 'WINDOW_AMBIGUOUS' : 'WINDOW_NOT_FOUND');
          input.id = matches[0].id;
        }
        signal.throwIfAborted();
        if (!current()) throw Error('SESSION_CHANGED');
        if (waitSignal) {
          if (!input.id || !engine.waitForForeground) throw Error('WINDOW_FOREGROUND_UNAVAILABLE');
          waitSignal.throwIfAborted();
          await engine.waitForForeground(input.id, waitSignal);
          waitSignal.throwIfAborted();
          if (!current()) throw Error('SESSION_CHANGED');
        }
        let trackingEffort: 'low' | undefined;
        if (useTerra || input.tracking) {
          const { sharedTerra } = await import('./sharedTerra.js');
          const terra = await sharedTerra(input.execution, () => !signal.aborted && current(), input.tracking);
          signal.throwIfAborted();
          if (gamepad && current() && !terra) throw Error('GAMEPAD_TERRA_REQUIRED');
          if (!current() || !terra) throw Error('INVALID_MODEL_ROUTE');
          input.execution = terra.route;
          trackingEffort = terra.effort;
        }
        if (input.execution?.model.startsWith('cindy-live:') && !input.replay) {
          const live = await import('./liveVision.js');
          if (!current() || !live.isLiveVisionRoute(input.execution)) throw Error('INVALID_MODEL_ROUTE');
          liveVision = live.createLiveVisionRun(input.execution, signal, current);
        }
        if (!input.replay && input.execution && isTerraStreamRoute(input.execution)) {
          const { createSharedVisionRun } = await import('./vision.js');
          const selected = input.execution;
          const create = (parent: AbortSignal) => createSharedVisionRun(
            selected, parent, current, gamepad || continuousClicks(input), gamepad, input.tracking === true, trackingEffort,
          );
          if (input.tracking) {
            const key = JSON.stringify([generation, sender?.id ?? 'agent', caseId, input, trackingEffort]);
            lease = await reuse.acquire(key, signal, current, create);
            vision = lease.run;
          } else vision = create(signal);
        }
        const invoke: Invoke = async (role, prompt, image, cancel, previousFrame, observe) => {
          const guarded = cancel === signal ? signal : AbortSignal.any([signal, cancel]);
          guarded.throwIfAborted();
          if (role !== 'execution') throw Error('CINDY_TEST_EXECUTION_ONLY');
          const selected = input.execution;
          if (!current() || !selected) throw Error('SESSION_CHANGED');
          if (liveVision) {
            if (!image) throw Error('CINDY_TEST_IMAGE_REQUIRED');
            return liveVision.invoke(prompt, image, guarded);
          }
          if (selected.agentDeviceId) {
            if (!image) throw Error('CINDY_TEST_IMAGE_REQUIRED');
            vision ??= (await import('./vision.js')).createSharedVisionRun(selected, signal, current);
            return vision.invoke(prompt, image, guarded, previousFrame, observe);
          }
          return (await import('./model.js')).invokeModel(selected, prompt, image, guarded);
        };
        if (!gamepad && process.platform === 'win32' && input.target === 'window' && input.id) {
          driver = await (await import('../mcp-integrations/computer.desktop.js')).openCindyTestDriver(
            input.id, signal, current, foreground ? 'foreground' : 'background',
          );
          if (foreground && !driver) throw Error('WINDOW_FOREGROUND_UNAVAILABLE');
        }
        const data = await engine.testTarget(input, signal, {
          cua: driver?.call,
          ...(foreground ? { foreground: gamepad ? {} : { holdMs: 180 } } : {}),
          sampleWindow: (driver || gamepad) && input.id && input.execution && !input.replay
            ? (await import('./windowFrames.js')).createWindowSampler(input.id, signal, current)
            : undefined,
          pushFrame: liveVision?.pushFrame ?? vision?.terra?.pushFrame,
          terra: vision?.terra?.metrics,
          directory,
          invoke: input.execution ? invoke : undefined,
        });
        if (!current()) throw Error('SESSION_CHANGED');
        const report = /^\/reports\/([a-f0-9-]{36})\/index\.html$/.exec(data.report)?.[1];
        if (!report) throw Error('REPORT_UNAVAILABLE');
        reports.add(report);
        result = {
          ok: data.ok,
          reason: data.reason,
          ...(!data.ok && data.suggestForeground === true && !foreground && !input.replay &&
              process.platform === 'win32' && input.target === 'window' && !signal.aborted
            ? { suggestForeground: true as const } : {}),
          steps: data.steps,
          durationMs: data.durationMs,
          p95Ms: data.p95Ms,
          calls: data.calls,
          timing: data.timing,
          framesObserved: data.framesObserved,
          realtime: data.realtime,
          report,
        };
        passed = data.ok;
        return result;
      } finally {
        await driver?.close().catch(() => log.warn('CINDY_TEST_DRIVER_CLOSE_FAILED'));
        if (lease) await lease.finish(passed);
        else await vision?.close().catch(() => log.warn('CINDY_TEST_VISION_CLOSE_FAILED'));
        await liveVision?.close().catch(() => log.warn('CINDY_TEST_VISION_CLOSE_FAILED'));
        sender?.removeListener('destroyed', abort);
        active = undefined;
      }
    } catch (error) {
      if (error instanceof Error && ['CASE_NOT_FOUND','MODELS_REQUIRED','WINDOW_AMBIGUOUS','WINDOW_NOT_FOUND','INVALID_CASE','BUSY',
        'GAMEPAD_FOREGROUND_REQUIRED','GAMEPAD_TERRA_REQUIRED'].includes(error.message)) throw error;
      log.warn('CINDY_TEST_REQUEST_FAILED');
      throw Error('CINDY_TEST_REQUEST_FAILED');
    }
  }
  dispatchAgent = (raw, signal) => {
    const args = requireObject(raw);
    const op = requireEnum(args.op, ['library','targets','save','delete','runCase'] as const, 'op');
    return op === 'targets' ? dispatch('list', args.target, undefined, signal) : dispatch(op, args, undefined, signal);
  };
  ipcMain.handle(CINDY_TEST_LOCAL, async (event, action: unknown, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    return dispatch(action, payload, event.sender);
  });
}
