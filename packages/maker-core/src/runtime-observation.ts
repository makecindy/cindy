import type { ChildProcess } from 'node:child_process';
import { engineObservationEnabled, observationId, observeEngineEvent, observedMeasurement,
  currentEngineObservationContext, engineProcessBirthResolver } from './observability.js';

/** Pipe closure, release intent and confirmed OS exit are deliberately different events. */
export function observeRuntimeProcess(child: ChildProcess, engine: 'pi' | 'codex' | 'claude-code') {
  if (!engineObservationEnabled('runtime.create')) return { release: () => {}, disconnect: () => {} };
  const runtimeId = observationId();
  const identity = currentEngineObservationContext();
  const started = performance.now();
  let exited = false;
  const emit = (phase: string, attributes: Record<string, string | number | boolean | null> = {}) =>
    observeEngineEvent(`runtime.${phase}`, 'D02', `runtime.${engine}`, {
      engine, runtimeId, pid: child.pid ?? null, startTimeSource: 'node-spawn-event', ...attributes,
    }, [observedMeasurement('observedLifetime', performance.now() - started, 'ms'),
      observedMeasurement('osStartTime', null, 'ms', 'os-birth-time-owned-by-host-process-sampler')], identity);
  child.once('spawn', () => {
    emit('create');
    const pid = child.pid;
    const probe = engineProcessBirthResolver(identity);
    const observedSpawnUnixMs = Date.now();
    const probeStarted = performance.now();
    const unavailable = (reason: string) => emit('birth-unavailable', { reason });
    if (!probe || !Number.isSafeInteger(pid) || pid! <= 0) { unavailable('host-unavailable'); return; }
    void Promise.resolve().then(() => probe(pid!)).then(row => {
      if (exited || child.pid !== pid) { unavailable('process-exited'); return; }
      // A PID alone is not an OS generation. Reject a newly reused PID born
      // after this spawn; never backfill the earlier create event.
      if (!row || row.pid !== pid || !Number.isFinite(row.processCreationUnixMs)
        || row.processCreationUnixMs <= 0 || row.processCreationUnixMs > observedSpawnUnixMs
        || !Number.isFinite(row.observedAtUnixMs) || row.observedAtUnixMs < observedSpawnUnixMs
        || row.observedAtUnixMs < row.processCreationUnixMs) {
        unavailable('invalid-receipt'); return;
      }
      observeEngineEvent('runtime.birth-confirmed', 'D02', `runtime.${engine}`, {
        engine, runtimeId, pid: pid!, startTimeSource: 'os-process-creation',
        processCreationUnixMs: row.processCreationUnixMs, observedAtUnixMs: row.observedAtUnixMs,
      }, [observedMeasurement('osStartTime', row.processCreationUnixMs, 'ms'),
        observedMeasurement('birthProbeLatency', performance.now() - probeStarted, 'ms'),
        observedMeasurement('observedLifetime', performance.now() - started, 'ms')], identity);
    }).catch(() => unavailable('probe-failed'));
  });
  child.once('exit', (code, signal) => { exited = true; emit('exit', { exitCode: code, signal, confirmedExit: true }); });
  child.once('error', () => emit('error', { confirmedExit: false }));
  child.once('close', () => { exited = true; emit('pipes-closed'); });
  return { release: () => emit('release-requested'), disconnect: () => emit('disconnect', { confirmedExit: false }) };
}
