/** Fixed, content-free milestones from Cindy's real main-process startup log. */
export const FULL_DESKTOP_STARTUP_SCOPE = 'full-desktop-isolated-mock-hidden';

// Legacy specialist reports attested only the Electron stop. New reports verify
// the terminal tree first; Electron can then already be gone at its own check.
export function hasConfirmedDevCleanup(startup) {
  if (!Object.hasOwn(startup, 'terminalCleanup')) return startup.cleanup === 'stopped';
  const confirmed = status => status === 'stopped' || status === 'already-exited';
  return confirmed(startup.terminalCleanup) && confirmed(startup.cleanup);
}

const allowedStages = new Set([
  'client-endpoints-ready',
  'main-window-created',
  'main-window-document-loaded',
  'main-window-first-frame-ready',
  'main-window-kept-hidden-for-benchmark',
  'main-window-benchmark-hidden-confirmed',
  'main-window-benchmark-visible-unexpectedly',
  'main-window-renderer-dispatch-evaluated',
  'main-window-renderer-i18n-ready',
  'main-window-main-entry-module-evaluated',
  'main-window-main-entry-pre-app-ready',
  'main-window-app-module-loaded',
  'main-window-app-render-submitted',
  'main-window-login-page-committed',
  'main-window-protected-shell-committed',
  'main-window-composer-editable-dom',
  'auth-initialized',
]);
const allowedPhases = new Set([
  'plugin-manager-create', 'plugin-first-sync-scan', 'plugin-first-async-scan',
  'mcp-local-http-bridge-listen', 'provider-first-model-refresh',
]);

export const REQUIRED_STARTUP_STAGES = Object.freeze([
  'client-endpoints-ready',
  'main-window-created',
  'main-window-document-loaded',
  'main-window-first-frame-ready',
  'main-window-kept-hidden-for-benchmark',
  'main-window-benchmark-hidden-confirmed',
  'main-window-renderer-dispatch-evaluated',
  'main-window-renderer-i18n-ready',
  'main-window-main-entry-module-evaluated',
  'main-window-main-entry-pre-app-ready',
  'main-window-app-module-loaded',
  'main-window-app-render-submitted',
  'main-window-protected-shell-committed',
  'main-window-composer-editable-dom',
]);

const logLine = /^\[(\d{4}-\d\d-\d\dT[^\]]+)\] \[INFO \] \[(logger|startup)\] (.+)$/;
const milestoneBody = /^milestone ([a-z0-9-]+) t\+(\d+)ms$/;
const phaseBody = /^phase ([a-z0-9-]+) start\+(\d+)ms duration=(\d+)ms status=(ok|error)$/;
const clockBody = /^clock source=(electron-creation|runtime-uptime) created=(\d+|none) wall=(\d+) uptime=(\d+)(?: launch=([a-f0-9-]{36}) pid=(\d+))?$/;

/** Reject mixed dev processes instead of assigning an interleaved line by title or time alone. */
export function parseFullDesktopStartupLog(text, processCreatedAtEpochMs, owner = null) {
  const rawLines = [];
  const bootMarkers = [];
  const milestones = {};
  const phases = {};
  const reasons = [];
  let clock = null;
  let previousWallMs = null;
  for (const line of text.split(/\r?\n/)) {
    const match = logLine.exec(line);
    if (!match) continue;
    const atEpochMs = Date.parse(match[1]);
    if (!Number.isFinite(atEpochMs)) continue;
    if (match[2] === 'logger' && match[3].startsWith('=== App started ===')) {
      bootMarkers.push(atEpochMs);
      rawLines.push(line);
      continue;
    }
    if (match[2] !== 'startup') continue;
    if (match[3].startsWith('clock ')) {
      rawLines.push(line);
      const anchor = clockBody.exec(match[3]);
      if (!anchor || clock) { reasons.push('startup-clock-invalid-or-duplicate'); continue; }
      const [, source, created, wall, uptime, launchId, pid] = anchor;
      clock = { source, createdMs: created === 'none' ? null : Number(created), wallMs: Number(wall),
        uptimeMs: Number(uptime), launchId: launchId ?? null, pid: pid ? Number(pid) : null };
      if (source !== 'electron-creation' || !Number.isSafeInteger(clock.createdMs)
        || !Number.isSafeInteger(clock.wallMs) || !Number.isSafeInteger(clock.uptimeMs)
        || clock.wallMs < clock.createdMs || clock.wallMs - clock.createdMs + 2 < clock.uptimeMs
        || !Number.isFinite(processCreatedAtEpochMs) || Math.abs(clock.createdMs - processCreatedAtEpochMs) > 2
        || clock.wallMs > atEpochMs + 2) reasons.push('startup-clock-origin-unverified');
      if (!owner || clock.pid !== owner.pid || clock.launchId !== owner.launchId)
        reasons.push('startup-clock-owner-unverified');
      previousWallMs = atEpochMs;
      continue;
    }
    const body = match[3].replace(/(?: clock=runtime-uptime)?(?: pid=\d+)?$/, '');
    const phase = phaseBody.exec(body);
    const milestone = milestoneBody.exec(body);
    if (!(phase && allowedPhases.has(phase[1])) && !(milestone && allowedStages.has(milestone[1]))) continue;
    if (owner || body !== match[3]) {
      const pid = / pid=(\d+)$/.exec(match[3]);
      if (!owner || !pid || Number(pid[1]) !== owner.pid) reasons.push('startup-line-owner-unverified');
      if (!clock || match[3].includes(' clock=runtime-uptime')) reasons.push('startup-clock-origin-unverified');
      if (previousWallMs !== null && atEpochMs < previousWallMs) reasons.push('startup-clock-wall-regressed');
      previousWallMs = atEpochMs;
    }
    if (phase && allowedPhases.has(phase[1])) {
      const [, name, startText, durationText, status] = phase;
      const startMs = Number(startText);
      const durationMs = Number(durationText);
      if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(durationMs)
        || startMs > 600_000 || durationMs > 600_000) continue;
      rawLines.push(line);
      if (phases[name]) {
        reasons.push(`duplicate-phase:${name}`);
        continue;
      }
      phases[name] = { startMs, durationMs, endMs: startMs + durationMs, status, atEpochMs };
      continue;
    }
    if (!milestone || !allowedStages.has(milestone[1])) continue;
    const [, stage, elapsedText] = milestone;
    const elapsedMs = Number(elapsedText);
    if (!Number.isSafeInteger(elapsedMs) || elapsedMs > 600_000) continue;
    rawLines.push(line);
    if (milestones[stage]) {
      reasons.push(`duplicate-stage:${stage}`);
      continue;
    }
    milestones[stage] = { elapsedMs, atEpochMs };
  }
  if (bootMarkers.length !== 1) reasons.push('boot-marker-count-invalid');
  if (owner && !clock) reasons.push('startup-clock-missing');
  if (!Number.isFinite(processCreatedAtEpochMs)) reasons.push('process-creation-unavailable');
  if (milestones['main-window-benchmark-visible-unexpectedly'])
    reasons.push('window-visible-at-check');
  if (milestones['main-window-login-page-committed'])
    reasons.push('login-page-instead-of-mock-app');
  for (const stage of REQUIRED_STARTUP_STAGES)
    if (!milestones[stage]) reasons.push(`missing-stage:${stage}`);
  for (const [stage, value] of Object.entries(milestones)) {
    const inferredProcessStart = value.atEpochMs - value.elapsedMs;
    if (Number.isFinite(processCreatedAtEpochMs)
      && Math.abs(inferredProcessStart - processCreatedAtEpochMs) > 2_000)
      reasons.push(`process-time-mismatch:${stage}`);
    if (bootMarkers.length === 1 && value.atEpochMs < bootMarkers[0] - 1_000)
      reasons.push(`before-boot-marker:${stage}`);
  }
  for (const [name, value] of Object.entries(phases)) {
    const inferredProcessStart = value.atEpochMs - value.endMs;
    if (Number.isFinite(processCreatedAtEpochMs)
      && Math.abs(inferredProcessStart - processCreatedAtEpochMs) > 2_000)
      reasons.push(`process-time-mismatch:${name}`);
    if (bootMarkers.length === 1 && value.atEpochMs < bootMarkers[0] - 1_000)
      reasons.push(`before-boot-marker:${name}`);
  }
  const created = milestones['main-window-created']?.elapsedMs;
  const document = milestones['main-window-document-loaded']?.elapsedMs;
  const firstFrame = milestones['main-window-first-frame-ready']?.elapsedMs;
  const shell = milestones['main-window-protected-shell-committed']?.elapsedMs;
  const composer = milestones['main-window-composer-editable-dom']?.elapsedMs;
  const dispatch = milestones['main-window-renderer-dispatch-evaluated']?.elapsedMs;
  const i18nReady = milestones['main-window-renderer-i18n-ready']?.elapsedMs;
  const moduleReady = milestones['main-window-main-entry-module-evaluated']?.elapsedMs;
  const preAppReady = milestones['main-window-main-entry-pre-app-ready']?.elapsedMs;
  const appLoaded = milestones['main-window-app-module-loaded']?.elapsedMs;
  const renderSubmitted = milestones['main-window-app-render-submitted']?.elapsedMs;
  if (created != null && document != null && document < created) reasons.push('phase-order-invalid');
  if (created != null && firstFrame != null && firstFrame < created) reasons.push('phase-order-invalid');
  if (shell != null && composer != null && composer < shell) reasons.push('phase-order-invalid');
  const entryStages = [dispatch, i18nReady, moduleReady, preAppReady, appLoaded, renderSubmitted, shell];
  if (entryStages.some((value, index) => index > 0 && value != null && entryStages[index - 1] != null
    && value < entryStages[index - 1])) reasons.push('entry-phase-order-invalid');
  return {
    eligible: reasons.length === 0,
    reasons: [...new Set(reasons)],
    bootMarkerCount: bootMarkers.length,
    clock,
    milestones,
    phases,
    metrics: {
      processToWindowCreatedMs: created ?? null,
      processToDocumentLoadedMs: document ?? null,
      processToFirstFrameReadyMs: firstFrame ?? null,
      processToProtectedShellMs: shell ?? null,
      processToComposerEditableDomMs: composer ?? null,
      processToRendererDispatchMs: dispatch ?? null,
      processToI18nReadyMs: i18nReady ?? null,
      processToMainEntryModuleMs: moduleReady ?? null,
      processToPreAppReadyMs: preAppReady ?? null,
      processToAppModuleLoadedMs: appLoaded ?? null,
      processToAppRenderSubmittedMs: renderSubmitted ?? null,
      dispatchToI18nReadyMs: dispatch != null && i18nReady != null ? i18nReady - dispatch : null,
      i18nReadyToMainEntryMs: i18nReady != null && moduleReady != null ? moduleReady - i18nReady : null,
      mainEntryToPreAppReadyMs: moduleReady != null && preAppReady != null ? preAppReady - moduleReady : null,
      preAppReadyToAppLoadedMs: preAppReady != null && appLoaded != null ? appLoaded - preAppReady : null,
      appLoadedToRenderSubmittedMs: appLoaded != null && renderSubmitted != null ? renderSubmitted - appLoaded : null,
      renderSubmittedToProtectedShellMs: renderSubmitted != null && shell != null ? shell - renderSubmitted : null,
      windowCreatedToDocumentLoadedMs: created != null && document != null ? document - created : null,
      protectedShellToComposerDomMs: shell != null && composer != null ? composer - shell : null,
    },
    rawLines,
  };
}
