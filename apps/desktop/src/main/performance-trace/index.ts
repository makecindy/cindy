import { app, ipcMain, shell, type BrowserWindow, type WebContents } from 'electron';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import {
  PERFORMANCE_TRACE_CHANNEL,
  PERFORMANCE_TRACE_EVENTS_CHANNEL,
  PERFORMANCE_TRACE_DELIVERY_CHANNEL,
} from '../../shared/performanceTrace';
import { PERFORMANCE_REPLY_RECEIPT_CHANNEL, parsePerformanceReplyReceipt } from '../../shared/performanceReplyReceipt';
import {
  activeOwnerScopeKey,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../appSessionState';
import { onQuit } from '../lifecycle';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer';
import { throwIpcError } from '../utils/ipcValidate';
import { uploadPerformanceTraceReport } from '../log-upload';
import { generateUploadCode } from '../log-upload/uploadCode';
import { PerformanceTraceController, type TraceCapture } from './controller';
import { beginNativeTrace } from './capture';
import { createTraceCommandHandler, createTraceStatePublisher, createTraceDeliveryProbe } from './ipc';
import { observeTaskReplyReceipt, setTaskDeliveryObserver } from './task-chain';
import { readTraceArtifacts } from './artifacts';
import { cleanupTraceReports, startTraceRetention } from './retention';

import { openTraceLineage } from './lineage-store';
import { TraceLineage } from './lineage';

let registered = false;

export function initPerformanceTraceService(getMainWindow: () => BrowserWindow | null): void {
  if (registered) return;
  registered = true;
  // Capture the owner's path at start; a later account switch must not redirect the save.
  const directories = new Map<string, string>();
  const directory = (id: string) => {
    const result = directories.get(id);
    if (!result) throw new Error('Unknown recording');
    return result;
  };
  let source: WebContents | null = null;
  let b3Owner: { id:string; sender:WebContents; changed:boolean; clean:()=>void } | undefined;
  const b3Stamp = async (dir: string, reportId: string, phase: 'before'|'after') => {
    const isolatedDev = !app.isPackaged && process.env.XDT_ISOLATED === '1' && process.env.XDT_UI_MOCK === '1'
      && /^s2mock_[a-f0-9]{14}$/.test(process.env.XDT_ISOLATED_NAME ?? '');
    const isolatedCandidate = app.isPackaged && process.env.XDT_B3_CANDIDATE === '1'
      && /^suite-[a-f0-9-]{36}$/.test(app.commandLine.getSwitchValue('cindy-benchmark-marker'))
      && !!app.commandLine.getSwitchValue('user-data-dir');
    if (process.env.XDT_B3_MAIN_CLOCK !== '1' || !(isolatedDev || isolatedCandidate)) return;
    const win = getMainWindow();
    if (!win || !source || source.isDestroyed() || source !== win.webContents) return;
    if (phase==='before') {
      b3Owner?.clean();
      const wc=source;
      const owner={id:reportId,sender:wc,changed:false,clean:()=>{
        wc.removeListener('did-navigate',changed);wc.removeListener('render-process-gone',changed);
      }};
      const changed=()=>{owner.changed=true};
      wc.on('did-navigate',changed);wc.on('render-process-gone',changed);b3Owner=owner;
    }
    const sameGeneration=b3Owner?.id===reportId && b3Owner.sender===source && !b3Owner.changed;
    const stamp = {schema:'b3-main-handle-v1', phase, reportId, sameGeneration, pid:process.pid,
      origin:performance.timeOrigin, epoch:performance.timeOrigin+performance.now(),
      rendererPid:source.getOSProcessId(), webContentsId:source.id, windowId:win.id, hidden:!win.isVisible()};
    await writeFile(path.join(dir,'b3-'+phase+'.json'),JSON.stringify(stamp),{mode:0o600,flag:'wx'});
    if(phase==='after'){b3Owner?.clean();b3Owner=undefined;}
  };
  const delivery = createTraceDeliveryProbe({
    sourceId: () => source && !source.isDestroyed() ? source.id : undefined,
    send: token => source?.send(PERFORMANCE_TRACE_DELIVERY_CHANNEL, token),
  });
  setTaskDeliveryObserver(delivery.request);
  ipcMain.on(PERFORMANCE_TRACE_DELIVERY_CHANNEL, (event, token: unknown) => {
    if (event.sender !== source || !isTrustedAppRendererEvent(event)) return;
    delivery.acknowledge(event.sender.id, token);
  });
  const controller = new PerformanceTraceController({
    now: Date.now,
    owner: activeOwnerScopeKey,
    reportId: () => generateUploadCode((size) => crypto.randomBytes(size), CURRENT_CINDY_REGION),
    environment: () => ({
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
    }),
    changed: createTraceStatePublisher({
      getMainWindow,
      isTrustedWindow: isTrustedAppRendererWindow,
    }),
    save: async (report) => {
      const dir = directory(report.reportId);
      await mkdir(dir, { recursive: true });
      if (report.mode === 'task-chain') await b3Stamp(dir,report.reportId,'after');
      const temporary = path.join(dir, 'report.json.tmp');
      await writeFile(temporary, JSON.stringify(report), { mode: 0o600 });
      await rename(temporary, path.join(dir, 'report.json'));
      if (report.otel) {
        const otlpTemporary = path.join(dir, 'otel-traces.json.tmp');
        await writeFile(otlpTemporary, JSON.stringify({ resourceSpans: report.otel.resourceSpans }), { mode: 0o600 });
        await rename(otlpTemporary, path.join(dir, 'otel-traces.json'));
      }
    },
    upload: (report, note) =>
      uploadPerformanceTraceReport(report, note, () =>
        readTraceArtifacts(directory(report.reportId)),
      ),
    reveal: async (id) => {
      shell.showItemInFolder(path.join(directory(id), 'report.json'));
    },
    begin: async (id, startedAt, isCurrent, mode): Promise<TraceCapture> => {
      const sender = source!;
      const root = ownerScopedUserDataPath('diagnostics', 'performance-traces');
      const dir = path.join(root, id);
      directories.clear();
      directories.set(id, dir);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await cleanup();
      if (!isCurrent() || sender.isDestroyed())
        throwIpcError('PRECONDITION_FAILED', 'Recording session changed before capture started');
      const lineage = await openTraceLineage(root, isCurrent).catch(() => new TraceLineage());
      const withLineage = (capture: TraceCapture): TraceCapture => ({
        ...capture, lineage,
        stop: async options => {
          const result = await capture.stop(options);
          await lineage.flush();
          return result;
        },
      });
      if (mode === 'task-chain') {
        await b3Stamp(dir,id,'before');
        const onDestroyed = () => { void controller.close(); };
        sender.once('destroyed', onDestroyed);
        return withLineage({ stop: async () => {
          sender.removeListener('destroyed', onDestroyed);
          return { profiles: [], partial: false };
        } });
      }
      return withLineage(await beginNativeTrace({
        dir,
        source: sender,
        startedAt,
        isCurrent,
        onSample: (sample) => controller.sample(sample),
        onEvent: (events) => controller.events(events),
        onStop: () => controller.close(),
      }));
    },
  });
  const cleanup = () => {
    const owner = activeOwnerScopeKey();
    return cleanupTraceReports(
      ownerScopedUserDataPath('diagnostics', 'performance-traces'),
      (id) => owner === activeOwnerScopeKey() && controller.releaseExpiredReport(id),
    );
  };
  const stopRetention = startTraceRetention(cleanup);
  ipcMain.handle(
    PERFORMANCE_TRACE_CHANNEL,
    createTraceCommandHandler({
      controller,
      authorize: assertTrustedAppRendererEvent,
      isSource: (event) => source === event.sender,
      isSourceDestroyed: () => source?.isDestroyed() === true,
      isMainWindow: (event) => event.sender === getMainWindow()?.webContents,
      selectSource: (event) => {
        source = event.sender;
      },
      showFolder: async () => {
        const root = ownerScopedUserDataPath('diagnostics', 'performance-traces');
        await mkdir(root, { recursive: true });
        if (await shell.openPath(root))
          throwIpcError('INTERNAL', 'Could not open local recordings');
      },
    }),
  );
  ipcMain.on(PERFORMANCE_TRACE_EVENTS_CHANNEL, (event, values: unknown) => {
    if (
      !isTrustedAppRendererEvent(event) ||
      event.sender !== source ||
      !Array.isArray(values) ||
      values.length > 100
    )
      return;
    controller.events(values);
  });
  ipcMain.on(PERFORMANCE_REPLY_RECEIPT_CHANNEL, (event, raw: unknown) => {
    if (event.sender !== source || event.sender !== getMainWindow()?.webContents
      || !isTrustedAppRendererEvent(event) || controller.snapshot().phase !== 'recording') return;
    const receipt = parsePerformanceReplyReceipt(raw, controller.snapshot().reportId ?? null);
    if (receipt) observeTaskReplyReceipt(receipt);
  });
  onQuit(
    'performance-trace',
    () => {
      stopRetention();
      return controller.close();
    },
    'async',
  );
  onAppSessionInvalidated(() => {
    void controller
      .invalidate()
      .then(cleanup)
      .catch(() => {});
  });
}
