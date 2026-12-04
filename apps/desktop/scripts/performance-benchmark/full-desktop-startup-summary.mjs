import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FULL_DESKTOP_STARTUP_SCOPE } from './full-desktop-startup-metrics.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const evidenceRoot = path.resolve(root, '../../outputs/cindy-performance-benchmark');
const metricNames = [
  'processToWindowCreatedMs',
  'processToDocumentLoadedMs',
  'processToFirstFrameReadyMs',
  'processToProtectedShellMs',
  'processToComposerEditableDomMs',
  'processToRendererDispatchMs',
  'processToI18nReadyMs',
  'processToMainEntryModuleMs',
  'processToPreAppReadyMs',
  'processToAppModuleLoadedMs',
  'processToAppRenderSubmittedMs',
  'dispatchToI18nReadyMs',
  'i18nReadyToMainEntryMs',
  'mainEntryToPreAppReadyMs',
  'preAppReadyToAppLoadedMs',
  'appLoadedToRenderSubmittedMs',
  'renderSubmittedToProtectedShellMs',
  'windowCreatedToDocumentLoadedMs',
  'protectedShellToComposerDomMs',
];

function underEvidenceRoot(file, basename = null) {
  const absolute = path.resolve(file);
  const relative = path.relative(evidenceRoot, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)
    || (basename && path.basename(absolute) !== basename))
    throw new Error('Evidence path outside benchmark root');
  return { absolute, relative: relative.replaceAll('\\', '/') };
}

export function parseFullDesktopSummaryOptions(args) {
  const input = { fresh: [], existing: [], out: null };
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error('Invalid startup summary options');
    if (key === '--out' && input.out === null) input.out = underEvidenceRoot(value).absolute;
    else if (key === '--fresh') input.fresh.push(underEvidenceRoot(value, 'report.json'));
    else if (key === '--existing') input.existing.push(underEvidenceRoot(value, 'report.json'));
    else throw new Error('Invalid startup summary options');
  }
  if (!input.out || input.fresh.length !== 3 || input.existing.length !== 3)
    throw new Error('Expected three fresh and three existing reports');
  const paths = [...input.fresh, ...input.existing].map((item) => item.absolute.toLowerCase());
  if (new Set(paths).size !== paths.length) throw new Error('Duplicate startup report');
  return input;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[1]; // exactly three independently recorded runs
}

/** Refuse historical reports that lack the pre/post dirty-source proof. */
export function summarizeFullDesktopStartupReports(fresh, existing) {
  if (fresh.length !== 3 || existing.length !== 3)
    throw new Error('Expected three reports per profile state');
  const all = [...fresh, ...existing];
  const first = all[0];
  const digest = first?.sourceFingerprint?.beforeDigest;
  const revision = first?.conditions?.revision;
  const hardwareId = first?.conditions?.hardwareId;
  const platform = first?.conditions?.platform;
  const arch = first?.conditions?.arch;
  const electronVersion = first?.conditions?.electronVersion;
  if (!/^[a-f0-9]{64}$/.test(digest ?? '') || !/^[a-f0-9]{40}$/.test(revision ?? '')
    || !hardwareId || !platform || !arch || !electronVersion)
    throw new Error('Missing build source fingerprint or revision');
  for (const [index, report] of all.entries()) {
    const expectedProfile = index < 3 ? 'fresh' : 'existing';
    if (report?.scope !== FULL_DESKTOP_STARTUP_SCOPE || report.eligible !== true
      || report.profile !== expectedProfile || !report.sandbox
      || report.sourceFingerprint?.stable !== true
      || report.sourceFingerprint.beforeDigest !== digest
      || report.sourceFingerprint.afterDigest !== digest
      || report.conditions?.sourceFingerprint !== digest
      || report.conditions.revision !== revision
      || report.conditions.hardwareId !== hardwareId
      || report.conditions.platform !== platform
      || report.conditions.arch !== arch
      || report.conditions.electronVersion !== electronVersion
      || report.conditions.region !== 'global'
      || report.conditions.mock !== true || report.conditions.isolated !== true
      || report.conditions.hiddenRequested !== true
      || report.milestones?.['main-window-benchmark-hidden-confirmed'] == null
      || report.milestones?.['main-window-benchmark-visible-unexpectedly'] != null)
      throw new Error('Ineligible or incompatible full Desktop startup sample');
    for (const name of metricNames)
      if (!Number.isFinite(report.metrics?.[name]) || report.metrics[name] < 0)
        throw new Error(`Missing startup metric: ${name}`);
  }
  const freshSandboxes = fresh.map((report) => report.sandbox);
  if (new Set(freshSandboxes).size !== 3) throw new Error('Fresh samples must use distinct profiles');
  const existingSandboxes = existing.map((report) => report.sandbox);
  if (new Set(existingSandboxes).size !== 3
    || freshSandboxes.toSorted().join('\0') !== existingSandboxes.toSorted().join('\0'))
    throw new Error('Each existing sample must reuse a different fresh benchmark profile');
  const group = (reports) => Object.fromEntries(metricNames.map((name) => {
    const values = reports.map((report) => report.metrics[name]);
    return [name, { count: 3, values, median: median(values), min: Math.min(...values), max: Math.max(...values), unit: 'ms' }];
  }));
  return {
    schemaVersion: 1,
    scope: FULL_DESKTOP_STARTUP_SCOPE,
    status: 'passed',
    sampleCount: 6,
    conditions: {
      revision,
      sourceFingerprint: digest,
      hardwareId,
      platform,
      arch,
      electronVersion,
      region: 'global',
      mock: true,
      hiddenWindow: 'single-state-check-500ms-after-first-frame',
      osCache: 'uncontrolled',
    },
    fresh: group(fresh),
    existing: group(existing),
  };
}

export async function main(args = process.argv.slice(2)) {
  const options = parseFullDesktopSummaryOptions(args);
  const fresh = await Promise.all(options.fresh.map(async (item) => JSON.parse(await readFile(item.absolute, 'utf8'))));
  const existing = await Promise.all(options.existing.map(async (item) => JSON.parse(await readFile(item.absolute, 'utf8'))));
  const summary = summarizeFullDesktopStartupReports(fresh, existing);
  summary.evidence = {
    fresh: options.fresh.map((item) => item.relative),
    existing: options.existing.map((item) => item.relative),
  };
  await mkdir(options.out);
  await writeFile(path.join(options.out, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx' });
  console.log('FULL_DESKTOP_STARTUP_SUMMARY_STATUS=passed');
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('FULL_DESKTOP_STARTUP_SUMMARY_STATUS=failed');
    process.exitCode = 1;
  });
}
