import path from 'node:path';
import { processReceipt } from '../suite-package.mjs';
export async function serviceProcessReceipt(probe, service, read = processReceipt) {
  try {
    const result = await read(service.pid);
    if (
      path.win32.basename(result.exe).toLowerCase() !== 'node.exe' ||
      !result.commandLine.includes(probe.directory) ||
      !result.commandLine.includes(probe.scope)
    )
      return { observed: false, reason: 'Owned service process identity did not match' };
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?Z$/.exec(result.created);
    if (!m || !Number.isFinite(Date.parse(m[1] + 'Z')))
      return { observed: false, reason: 'Windows creation time unavailable' };
    const nano = BigInt(Date.parse(m[1] + 'Z')) * 1000000n + BigInt((m[2] ?? '').padEnd(9, '0'));
    return {
      observed: true,
      pid: service.pid,
      peer: service.peer ?? null,
      createdUtc: result.created,
      createdTimeUnixNano: nano.toString(),
      timestampPrecision: 'Windows DateTime 100ns representation',
      clock: 'Windows Process.StartTime UTC; not a monotonic clock',
      identity: 'PID plus exact dedicated service directory and scope in process command line',
    };
  } catch {
    return { observed: false, reason: 'Windows process creation receipt unavailable' };
  }
}
