import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { DesktopCaptureWindow } from '../remote-desktop/captureWindow.js';
import { createTransportIngress } from '../device-link/deviceTransportIngressCore.js';
import { captureReporterKey, type CaptureReporter, type CaptureSample, type CaptureTransport } from '../device-link/linkTrafficHourStoreCore.js';

type WindowPort = Pick<DesktopCaptureWindow, 'assertSender' | 'retiringSender'>;

export type CaptureReportFrame =
  | (CaptureSample & { source: string; final?: boolean })
  | { source: string; final: true };

export interface CaptureReportPort {
  readonly identity: Readonly<CaptureReporter>;
  report(frame: CaptureReportFrame): Promise<void>;
}

export interface CaptureReports {
  sample(event: IpcMainInvokeEvent, channel: CaptureTransport, sent: unknown, received: unknown): Promise<void>;
  takeFinal(contents: WebContents): (sent: unknown, received: unknown) => Promise<void>;
}

type Binding = { source: string; port: CaptureReportPort; frame: IpcMainInvokeEvent['senderFrame']; reports: CaptureReports };
const bindings = new WeakMap<WebContents, Map<CaptureTransport, Binding>>();

export function bindCaptureReports(
  event: IpcMainInvokeEvent,
  windows: { direct: WindowPort; files: WindowPort },
  current: () => CaptureReportPort | null,
  now: () => number = Date.now,
): CaptureReports {
  const port = current();
  if (!port) throw new Error('Capture reporter unavailable');
  const { transport } = port.identity;
  const host = transport === 'file-peer' ? windows.files : windows.direct;
  host.assertSender(event);
  const { sender, senderFrame } = event;
  const source = captureReporterKey(port.identity);
  const streams = bindings.get(sender) ?? new Map<CaptureTransport, Binding>();
  const prior = streams.get(transport);
  if (prior?.source === source) {
    if (prior.port !== port || prior.frame !== senderFrame) throw new Error('Capture generation already bound');
    return prior.reports;
  }
  const registry = createTransportIngress<WebContents>();
  const kind = transport === 'agent-net-rtc' ? 'agentNet' : 'deviceLink';
  const pending = new Map<number, CaptureSample & { source: string }>();
  let hour = -1, sequence = 0, sent = 0, received = 0;
  let retiring = false;
  let sending: Promise<void> | undefined;
  let finalizing: Promise<void> | undefined;
  let finalized = false;
  let terminalFrame: CaptureReportFrame | undefined;
  let terminalBucket: number | undefined;
  const check = () => {
    if (streams.get(transport)?.port !== port || current() !== port || captureReporterKey(port.identity) !== source || sender.isDestroyed() || sender.mainFrame !== senderFrame)
      throw new Error('Capture reporter changed');
    if (retiring) {
      if (!host.retiringSender(event)) throw new Error('Capture window not retiring');
    } else host.assertSender(event);
  };
  function record(_kind: string, tx: number, rx: number) {
    const time = now(), next = Math.floor(time / 3_600_000);
    if (next < hour) throw new Error('Capture clock moved backwards');
    if (next !== hour) { sent = 0; received = 0; hour = next; }
    if (!tx && !rx) return;
    sent += tx;
    received += rx;
    for (const [bucket, sample] of pending) if (time - sample.time >= 86_400_000) pending.delete(bucket);
    pending.set(hour, { source, time, sequence: ++sequence, sent, received });
  }
  async function drain() {
    while (pending.size && !retiring) {
      check();
      const [bucket, sample] = pending.entries().next().value!;
      await port!.report(sample);
      if (pending.get(bucket) === sample) pending.delete(bucket);
    }
  }
  async function flush() {
    while (pending.size && !retiring) {
      sending ??= drain().finally(() => { sending = undefined; });
      await sending;
    }
    check();
  }
  async function drainFinal() {
    if (sending) {
      await sending.catch(() => undefined);
    }
    while (pending.size > 1) {
      check();
      const [bucket, sample] = pending.entries().next().value!;
      await port!.report(sample);
      if (pending.get(bucket) === sample) pending.delete(bucket);
    }
    check();
    if (!terminalFrame) {
      if (pending.size === 1) {
        const [bucket, sample] = pending.entries().next().value!;
        terminalBucket = bucket;
        terminalFrame = { ...sample, final: true };
      } else {
        terminalBucket = undefined;
        terminalFrame = { source, final: true };
      }
    }
    await port!.report(terminalFrame);
    if (terminalBucket !== undefined) pending.delete(terminalBucket);
    finalized = true;
    check();
  }
  const reports: CaptureReports = {
    async sample(input: IpcMainInvokeEvent, channel: CaptureTransport, tx: unknown, rx: unknown) {
      if (retiring || channel !== transport || input.sender !== sender || input.senderFrame !== senderFrame)
        throw new Error('Wrong capture source');
      host.assertSender(input);
      registry.traffic(sender, kind, tx, rx);
      await flush();
    },
    takeFinal(contents: WebContents) {
      if (contents !== sender || !host.retiringSender(event)) throw new Error('Wrong retiring window');
      const final = registry.takeFinal(sender);
      if (!final) throw new Error('Capture reporter already retired');
      retiring = true;
      let captured = false;
      return async (tx: unknown, rx: unknown) => {
        check();
        if (!captured) { final[kind](tx, rx); captured = true; }
        if (finalized) return;
        finalizing ??= drainFinal().finally(() => { finalizing = undefined; });
        await finalizing;
      };
    },
  };
  streams.set(transport, { source, port, frame: senderFrame, reports });
  bindings.set(sender, streams);
  registry.register(sender, () => ({ check, record }));
  return reports;
}
