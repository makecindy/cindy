import {selectPhysicalGroups,physicalEffectiveConfig,sceneAccountContext,releaseSceneAccount,physicalOperationErrors} from './suite-physical-selection.mjs';
import { isDeepStrictEqual } from 'node:util';
import { pinnedDiagnosticInput } from './pinned-diagnostic-input.mjs';
import { devSpecialistProof } from './dev-specialist-proof.mjs';
import { pinnedToolInput } from './pinned-tool-input.mjs';
import { startupRepeatProof } from './startup-repeat-proof.mjs';
import { accountFieldProof, addAccountFieldReceipt, verifiedReplyFiles } from './account-field-proof.mjs';
import { verifiedPhysicalFields, physicalInventorySource } from './physical-inventory-fields.mjs';
import { registeredFieldSource, withSupplementalScenes } from './supplemental-scenes.mjs';
import { supplementalProof } from './supplemental-proof.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { copyFile, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { findBrowser } from './runner-helpers.mjs';
import { readBoundedJson } from './analyze.mjs';
const require = createRequire(import.meta.url);
import { catalog } from './report-catalog.mjs';
import { adapt } from './report-adapters.mjs';
import { fieldLedger,fieldPage,isDeferredField } from './suite-fields.mjs';
import { collectionContract, writeObservationIndex, readMetricPolicyValidation } from './collection-observations.mjs';
import { withDevStartupBuild } from './dev-startup-build-window.mjs';
import { collectionEnvironment, collectionConfigurationForRun, withPhysicalCollectionConfiguration, recordRuntimeHandoff } from './collection-handoff.mjs';
import { inventoryRun } from './suite-facts-audit.mjs';
import { writeFacts, verifyFacts, writeDeliveryReport } from './suite-run-facts.mjs';
import { withDelivery, currentDelivery, publishFile, readDeliveries } from './suite-deliveries.mjs';
import { generate as generateDiagnosis } from './diagnosis-pack.mjs';
import { readTestProfile } from './suite-test-profile.mjs';
import { readAccountProfile } from './real-usage/account-profile.mjs';
import { newStartupLines, readPreparedProfile } from './package-startup-prepared.mjs';
import { readWaitBounds } from './wait-analysis.mjs';
import { verifyClaudeEndpoint } from './claude-endpoint.mjs';
import { detailsFor } from './report-observation-details.mjs';
import { main as report } from './unified-report.mjs';
import {experienceIds,hasAccountTask,planExperience} from './real-usage/experience-plan.mjs';
import { scenes, root, evidenceRoot } from './suite-scenes.mjs';
import {diagnosticScenarios} from '../../../../packages/maker-core/scripts/performance/cde-scenarios.mjs';
import { readPackageIdentity } from './startup-package-identity.mjs';
import { readCandidateBuild, runPackagedScene } from './suite-package.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (data) => JSON.stringify(data, null, 2) + '\n';
const ids = catalog.map((g) => g.id);
const contractChecks = new Map([['upstream-byte-boundaries', 2], ['tool-identity-contracts', 7]]);
function tokens(value) {
  return value === undefined ? [] : value.split(',');
}
export function plan(options = {}, registry = scenes) {
  const metrics = tokens(options.metrics),
    categories = tokens(options.category),
    filters = tokens(options.scenes);
  for (const m of metrics)
    if (!ids.includes(m) && !ids.some((id) => id[0] === m)) throw Error('Unknown metric: ' + m);
  for (const c of categories)
    if (!ids.some((id) => id[0] === c)) throw Error('Unknown category: ' + c);
  for (const f of filters)
    if (!registry.some((s) => s.id === f || s.family === f)) throw Error('Unknown scene: ' + f);
  const wanted = ids.filter(
    (id) =>
      (!metrics.length && !categories.length) ||
      metrics.includes(id) ||
      [...categories, ...metrics].includes(id[0]),
  );
  const selected = registry.filter(
    (s) =>
      (s.required !== false || filters.length || metrics.length || categories.length || options.includeOptional) &&
      (!filters.length || filters.includes(s.id) || filters.includes(s.family)) &&
      s.metrics.some((m) => wanted.includes(m)),
  );
  const requested = wanted.filter((id) => selected.some((s) => s.metrics.includes(id)));
  if (
    !requested.length ||
    metrics.some((m) => !requested.some((id) => id === m || id[0] === m)) ||
    categories.some((c) => !requested.some((id) => id[0] === c)) ||
    filters.some((f) => !selected.some((s) => s.id === f || s.family === f))
  )
    throw Error('Selection has no matching scenario');
  return { acceptancePolicy:'suite-required-v2', requested, unselected: ids.filter((id) => !requested.includes(id)), scenes: selected };
}
// Resolve only registered collectors. A previous plan supplies identities and group
// assignments, never executable paths, process arguments, or environment settings.
async function designPlan(options) {
  if (!options.design) return plan(options);
  const directory = path.resolve(options.design);
  const bytes = await readFile(path.join(directory, 'preflight.json'));
  const lock = await readJson(path.join(directory, 'run-lock.json'));
  const design = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const sha256 = hash(bytes);
  if (!lock.runId || design.runId !== lock.runId || sha256 !== lock.planSha256)
    throw Error('Design run identity or preflight digest mismatch');
  const registry = new Map(scenes.map(scene => [scene.id, scene]));
  const included = new Set();
  const experienceSpecs=design.scenes.filter(s=>Array.isArray(s.experienceIds));
  const logical=Array.from(new Set(experienceSpecs.flatMap(s=>s.experienceIds)));
  const expanded=logical.map(id=>{
    if(!hasAccountTask(id))throw Error('Unknown real-account design scene: '+id);
    return registry.get(id);
  });
  if(expanded.length){
    const expected=planExperience({scenes:expanded,requested:[],unselected:ids},scenes).scenes;
    assertExperienceDesign(expected,experienceSpecs);
  }
  const retained = design.scenes.filter(s=>!Array.isArray(s.experienceIds)).map(spec => {
    const current = registry.get(spec.id);
    if (!current || included.has(spec.id) || current.family !== spec.family ||
        current.scope !== (spec.designScope??spec.scope) || !Array.isArray(spec.metrics) ||
        !spec.metrics.length || new Set(spec.metrics).size !== spec.metrics.length ||
        spec.metrics.some(id => !current.metrics.includes(id)))
      throw Error('Design scene missing, duplicated, or redefined: ' + spec.id);
    included.add(spec.id);
    return {...current, metrics:spec.metrics};
  });
  for(const s of expanded){
    if(included.has(s.id))throw Error('Logical scene duplicated in design: '+s.id);
    included.add(s.id);retained.push(s);
  }
  const selection = plan({...options,includeOptional:true}, retained);
  return {...selection, acceptancePolicy:design.acceptancePolicy??'legacy-all-selected-v1', design:{
    runId:lock.runId, planSha256:sha256, sceneCount:retained.length,
    additionalRegisteredScenes:scenes.filter(s => !included.has(s.id)).map(s => s.id),
  }};
}
function assertExperienceDesign(expected,specs){
  if(expected.length!==specs.length || new Set(specs.map(s=>s.id)).size!==specs.length)throw Error('Invalid account design owners');
  for(const s of specs){
    const e=expected.find(e=>e.id===s.id);
    if(!e || e.family!==s.family || e.designScope!==s.designScope ||
      e.accountVariant.engine!==s.accountVariant?.engine || e.accountVariant.task!==s.accountVariant?.task ||
      !isDeepStrictEqual([...e.experienceIds].sort(),[...s.experienceIds].sort()))
      throw Error('Redefined account design: '+s.id);
  }
}
function inside(base, file) {
  const rel = path.relative(base, file);
  return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}
async function checkDependency(id, ctx) {
  if(ctx.setupErrors?.has(id))throw Error(ctx.setupErrors.get(id));
  switch (id) {
    case 'win32':
      if (process.platform !== 'win32') throw Error('Windows required');
      break;
    case 'evidence-root':
      if (!inside(evidenceRoot, ctx.out))
        throw Error('Specialist requires output below ' + evidenceRoot);
      break;
    case 'pi-binary':
    case 'ripgrep-binary':
    case 'claude-binary':
    case 'codex-binary': {
      const files = {
        'pi-binary': 'apps/pi-bin/win32-x64/pi.exe',
        'ripgrep-binary': 'apps/ripgrep-bin/win32-x64/rg.exe',
        'claude-binary': 'apps/claude-code-bin/win32-x64/claude.exe',
        'codex-binary': 'apps/codex-package-bin/win32-x64/bin/codex.exe',
      };
      if (!(await stat(path.join(root, files[id]))).isFile())
        throw Error('Engine executable unavailable');
      break;
    }
    case 'sdk': {
      if (!ctx.sdk && process.env.APPDATA)
        ctx.sdk = path.join(
          process.env.APPDATA,
          'npm/node_modules/@earendil-works/pi-coding-agent',
        );
      if (!ctx.sdk || (await readJson(path.join(ctx.sdk, 'package.json'))).version !== '0.85.1')
        throw Error('Pi SDK 0.85.1 required (--sdk PATH)');
      break;
    }
    case 'browser': {
      const { chromium } = require('playwright-core');
      ctx.browser = findBrowser(ctx.browser, chromium.executablePath());
      if (!(await stat(ctx.browser)).isFile()) throw Error('Invalid Chromium executable');
      break;
    }
    case 'ssh-window': {
      if (!ctx['ssh-host']) throw Error('No dedicated SSH fault window assigned (--ssh-host ALIAS)');
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(ctx['ssh-host'])) throw Error('Invalid SSH test alias');
      for (const f of ['packages/maker-pi-manager/dist/pi-manager.mjs','packages/maker-pi-manager/src/client.ts']) await stat(path.resolve(root,f));
      break;
    }
    case 'login-owner':
      if (!ctx['login-precheck'] || !Number.isFinite(Date.parse(ctx['login-created'])))
        throw Error(
          'Owned retained CN login requires --login-precheck FILE and --login-created ISO',
        );
      await readJson(ctx['login-precheck']);
      break;
    case 'electron':
      if (!(await stat(require('electron'))).isFile())
        throw Error('Electron executable unavailable');
      break;
    case 'tsx':
      require.resolve('tsx');
      break;
    case 'sqlite':
      require.resolve('better-sqlite3');
      break;
    case 'verify-soak':
      await stat(
        path.join(root, 'apps/desktop/scripts/performance-benchmark/resource-soak-verify.mjs'),
      );
      break;
    case 'package-driver':
      ctx.packageDriver = path.join(
        root,
        'apps/desktop/scripts/performance-benchmark/packaged-ui-driver.mjs',
      );
      if (!(await stat(ctx.packageDriver)).isFile()) throw Error('Packaged UI driver required');
      break;
    case 'candidate-build':
      if (!ctx.packageIdentity) throw Error('Missing package identity');
      ctx.candidateBuild = await readCandidateBuild(
        ctx.package,
        ctx['package-build'],
        ctx.packageIdentity,
      );
      break;
    case 'test-profile':
      if (ctx['test-profile']) {
        if (!ctx.candidateBuild) throw Error('Verified candidate required for test-profile restore');
        ctx.profileProvenance = (await readTestProfile(ctx['test-profile'], ctx.candidateBuild)).provenance;
      }
      break;
    case 'account-profile':
      await readAccountProfile(ctx);
      break;
    case 'native-pi-reconstruction':
      if (!ctx.candidateBuild?.observedPi)
        throw Error('Native reconstruction requires a verified dedicated observation Pi candidate; current candidate has no paired internal endpoints');
      break;
    case 'package-identity':
      if (ctx.candidateError) throw Error(ctx.candidateError);
      if (!ctx.package) throw Error('Missing --package directory');
      ctx.packageIdentity = await readPackageIdentity(ctx.package);
      break;
    default:
      throw Error('Unknown prerequisite ' + id);
  }
}
export async function driverIdentity(identityRoot = root) {
  const scripts = 'apps/desktop/scripts';
  const directories = [
    scripts + '/performance-benchmark', scripts + '/performance-benchmark/real-usage',
    scripts + '/performance-benchmark/real-usage/journeys', 'packages/maker-core/scripts/performance',
    'packages/maker-shared/src/performance/generated', scripts + '/ui-page', scripts + '/ui-page/harness',
    ...['companion-composer', 'companion-performance', 'markdown-render-benchmark', 'performance-benchmark',
      'tool-output-memory'].map(name => scripts + '/fixtures/' + name),
  ];
  // These definitions provide inherited stubs without importing their page components.
  const paths = ['companion-message-actions', 'transcript-scroll'].map(name => scripts + '/fixtures/' + name + '/ui-page.mjs');
  paths.push('apps/desktop/src/main/maker-host/__tests__/a4ProviderReadiness.test.ts');
  for (const directory of directories) {
    const entries = await readdir(path.join(identityRoot, directory), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && /\.(?:[cm]?[jt]sx?|css|json|py)$/.test(entry.name)) paths.push(directory + '/' + entry.name);
    }
  }
  const files = {};
  for (const relative of paths.sort()) files[relative] = hash(await readFile(path.join(identityRoot, relative)));
  return { sha256: hash(json(files)), files };
}
async function inspect(selection, ctx) {
  const deps = {};
  const dependencies = new Set(selection.scenes.flatMap((s) => [...s.dependencies,...s.optionalDependencies??[]]));
  if (selection.scenes.some(s => s.accountRun)) dependencies.add('account-profile');
  for (const id of dependencies) {
    try {
      await checkDependency(id, ctx);
      deps[id] = { available: true };
    } catch (e) {
      deps[id] = { available: false, reason: e.message };
    }
  }
  const collectorDefaults=collectionConfigurationForRun(ctx.out,ctx.runId??ctx['run-id']);
  const checked = selection.scenes.map((s) => {
    const reasons = [s.reason, ...s.dependencies.map((id) => deps[id].reason),
      s.accountRun ? deps['account-profile']?.reason : null].filter(Boolean);
    const config=selection.physicalSelection ? physicalEffectiveConfig(s,ctx,collectorDefaults) : null;
    const sampling = config ? config.packageSampling : s.packaged && !s.accountRun && ctx['test-profile'] && ctx['package-sampling']!=='single'
      ? {warmup:1,measured:3,independentProcesses:true} : null;
    return { ...s, ...(config?{effectiveConfig:config}:{}), sampling, blockedReason: reasons.join(' / ') || null,
      optionalPrerequisites:(s.optionalDependencies??[]).map(id=>({id,...deps[id]})) };
  });
  return {
    ...selection,
    dependencies: deps,
    packageIdentity: ctx.packageIdentity ?? null,
    profileProvenance: ctx.profileProvenance ?? null,
    scenes: checked,
  };
}
async function launch(args, ctx, slot) {
  return withDelivery({root:ctx.out,runId:ctx.runId,sceneId:slot.id,window:ctx.specialistRunId ?? ctx.sampleName,
    kind:ctx.specialistRunId ? 'local-specialist-process' : 'process'},call=>launchChild(typeof args==='function'?args(call.dir):args,ctx,slot));
}
async function launchChild(args, ctx, slot) {
  const log = await open(path.join(ctx.out, slot.id + '.log'), 'a');
  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, {
        cwd: ctx.cwd ?? root,
        windowsHide: true,
        stdio: ['ignore', log.fd, log.fd],
        env: { ...process.env, ...ctx.collectorEnv, ...collectionEnvironment(ctx,slot.id), CINDY_SUITE_RUN_ID: ctx.runId, CINDY_SUITE_SCENE: slot.id,
          CINDY_SUITE_CALL_ID:currentDelivery().id,CINDY_SUITE_DELIVERY_DIR:currentDelivery().dir },
      });
      child.once('spawn', () => {
        slot.executed = true;
        (slot.pids ??= []).push(child.pid);
      });
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    if (result.code !== 0)
      throw Error(
        'Collector exited ' + (result.signal ?? result.code) + ' (see ' + slot.id + '.log)',
      );
  } finally {
    await log.close();
  }
}
async function specialistFailureReason(message, directory) {
  if (!directory || !inside(evidenceRoot, directory)) return message;
  const diagnostic = await readJson(path.join(directory, 'report.json')).catch(() => null);
  const reasons = Array.isArray(diagnostic?.reasons) ? diagnostic.reasons.filter(value =>
    typeof value === 'string' && /^[a-z][a-z0-9-]+$/.test(value)) : [];
  return reasons.length ? message + ' (' + reasons.join(', ') + ')' : message;
}

async function collect(s, ctx, slot) {
  const dest = ctx.sceneDest ?? path.join(ctx.out, s.id);
  const location = path.join(root, 'apps/desktop/scripts/performance-benchmark');
  if(s.candidateRun==='login-idle') {
    const {collectLoginIdle}=await import('./real-usage/login-idle.mjs');
    return collectLoginIdle({ctx,slot,root,dest});
  }
  if(s.accountRun){
    const {collectAccountTurn}=await import('./real-usage/account-scene.mjs');
    const result = await collectAccountTurn({scene:s,ctx,slot,root,dest});
    const account = await addAccountFieldReceipt(result,dest,ctx.runId,s);
    if (!s.supplements?.length || !account.acceptance || account.blocked || account.unobserved) return account;
    // Release the tested account process before measuring an isolated local
    // condition. The next account action reopens the same owned profile.
    if (ctx.closeAccount) {
      const closed = await ctx.closeAccount();
      if (!closed?.exited) throw Error('Candidate exit unconfirmed before local specialist');
      ctx.closedOptions = ctx.accountOptions;
      Object.assign(ctx,{accountOptions:null,closeAccount:null,currentEngine:null,currentRoute:null,accountReady:false});
    }
    const files = [...account.files];
    slot.supplements = [];
    for (const item of s.supplements) {
      const logical = scenes.find(entry=>entry.id === item.id);
      const subRunId = randomUUID(), target = path.join(dest,'specialists',logical.id);
      await mkdir(path.dirname(target),{recursive:true});
      const entry = {id:logical.id,runId:subRunId,scope:logical.scope,status:'running',startedUtc:new Date().toISOString()};
      slot.supplements.push(entry);
      await ctx.saveState?.();
      try {
        const inner = {...ctx,sceneDest:target,specialistRunId:subRunId,
          collectorEnv:{...ctx.collectorEnv,CINDY_PERF_SPECIALIST_RUN_ID:subRunId}};
        // Each nested invocation owns its own evidence directory.
        delete slot.specialistDirectory;
        const collected = await collect(logical,inner,slot);
        if (!collected.files?.length || collected.blocked || collected.unobserved)
          throw Error(collected.blocked ?? collected.unobserved ?? 'Local specialist returned no raw files');
        const artifacts = [];
        for (const f of collected.files) {
          const actual=await realpath(f.file);
          if (!inside(await realpath(target),actual)) throw Error('Local evidence outside specialist directory');
          const sha256=hash(await readFile(actual));
          if (f.sha256 && sha256 !== f.sha256) throw Error('Local specialist output changed');
          artifacts.push({file:path.relative(target,actual).replaceAll('\\','/'),sha256});
        }
        const bytes=json({schema:'cindy-supplemental-scene-v1',suiteRunId:ctx.runId,sceneId:s.id,
          id:logical.id,runId:subRunId,scope:logical.scope,status:'collected',artifacts});
        await writeFile(path.join(target,'specialist-receipt.json'),bytes,{flag:'wx'});
        const specialist={id:logical.id,runId:subRunId,scope:logical.scope,receiptSha256:hash(bytes)};
        Object.assign(entry,{status:'collected',receiptSha256:specialist.receiptSha256,files:artifacts.length});
        files.push(...artifacts.map(a=>({file:path.join(target,a.file),sha256:a.sha256,specialist})));
      } catch (error) {
        const reason = await specialistFailureReason(error.message, slot.specialistDirectory);
        Object.assign(entry,{status:'failed',reason});
        throw Error('Local specialist '+logical.id+': '+reason,{cause:error});
      } finally {entry.finishedUtc=new Date().toISOString(); await ctx.saveState?.();}
    }
    return {...account,files};
  }
  if (s.prepared) {
    // Reuse the matching window of this run's already-closed local startup.
    // Preparation must not dispatch a model turn or require foreground reply
    // timing/OTel. Those remain separate, strictly validated measurements.
    let prior = path.join(ctx.out, 'package-startup', ...(ctx.sampleName ? [ctx.sampleName,'package-startup'] : []), 'launch.json');
    const exists = await stat(prior).then(() => true).catch(e => { if(e.code==='ENOENT') return false; throw e; });
    if (!exists) {
      if (!ctx.profileProvenance && ctx['accept-test-terms'] !== 'yes')
        return {blocked:'Requires same-run local startup or authorized anonymous test profile'};
      const setup=path.join(ctx.out,'work','prepared-startup',ctx.sampleName??'single','package-startup');
      await mkdir(path.dirname(setup),{recursive:true});
      const context={...ctx,sceneDest:setup};
      await runPackagedScene({id:'package-startup'},context,slot,(args,childCtx,childSlot)=>launch(args,{...childCtx,out:ctx.out},childSlot));
      prior=path.join(setup,'launch.json');
    }
    await readPreparedProfile(prior,ctx.runId);
    await launch([path.join(location,'package-startup-prepared.mjs'),'--prior-launch',prior,'--out',dest],ctx,slot);
    const file=path.join(dest,'report.json'), sample=await readJson(file);
    if(sample.priorRunId!==ctx.runId || sample.package?.asarSha256!==ctx.candidateBuild.asarSha256 ||
        sample.package.exeSha256!==ctx.candidateBuild.exeSha256 || sample.mainExited!==true)
      throw Error('Prepared launch did not bind the current run and candidate');
    return { files: [{file}] };
  }
  if (s.terminalEngine) {
    if (ctx.packageSetupBlock) return {blocked:ctx.packageSetupBlock};
    await mkdir(dest);
    const nested = {...ctx, out:dest, sceneDest:path.join(dest,'package-reply'), b3Probe:true, b3Engine:s.terminalEngine,
      collectorEnv:{CINDY_B3_ENGINE:s.terminalEngine,CINDY_B3_OUTCOME:s.outcome}};
    const ui = path.join(dest,'package-reply','ui');
    try {
      await runPackagedScene({id:'package-reply'}, nested, slot,
        (args, childCtx, childSlot) => launch(args,{...childCtx,out:ctx.out},childSlot));
    } catch (error) {
      if (error.message.startsWith('Collector exited 1 (')) {
        const index = await readJson(path.join(ui,'index.json')).catch(()=>null);
        if(index?.passed===false && index.engine===s.terminalEngine && index.intended===s.outcome &&
            index.requests>0 && index.productTerminal && index.bound?.outcome===index.productTerminal) {
          throw Error('Requested '+s.terminalEngine+' '+s.outcome+'; product recorded '+index.productTerminal+
            ' ('+index.reportId+'); see '+path.relative(ctx.out,path.join(ui,'index.json')));
        }
      }
      if (s.id !== 'terminal-claude-code-success' || !error.message.startsWith('Collector exited 1 (')) throw error;
      const endpoint = await verifyClaudeEndpoint(path.dirname(ui),ctx.runId,ctx.candidateBuild,slot.pids);
      if (!isDeepStrictEqual(await readPackageIdentity(ctx.package),ctx.packageIdentity)) throw Error('Candidate changed during endpoint collection');
      const file = path.join(ui,'terminal-evidence.json');
      await writeFile(file,json({...endpoint.wrapper,scope:endpoint.scope,primaryRequestQualified:false}),{flag:'wx'});
      Object.assign(slot,{terminalEngine:'claude',terminalOutcome:'success',scope:endpoint.scope,collectorStatus:'rejected',primaryRequestQualified:false});
      return {files:[{file}]};
    }
    const index = await readJson(path.join(ui,'index.json'));
    if (index.engine !== s.terminalEngine || index.intended !== s.outcome || index.passed !== true)
      throw Error('Terminal collector did not verify the requested engine and outcome');
    const bound = await readJson(path.join(ui,'run1-b3-bound.json'));
    const recording = await readBoundedJson(path.join(ui,'run1-report.json'));
    const trace = await readBoundedJson(path.join(ui,'run1-otel.json'));
    if (bound.runId !== ctx.runId || bound.reportSha256 !== recording.sha256 || bound.otelSha256 !== trace.sha256)
      throw Error('Terminal evidence identity mismatch');
    slot.terminalEngine=index.engine === 'claude-code' ? 'claude' : index.engine;
    slot.terminalOutcome=index.productTerminal;
    const file = path.join(ui,'terminal-evidence.json');
    await writeFile(file, json({kind:'cindy-b3-submit-terminal-evidence',version:1,reportFile:'run1-report.json',evidence:bound}),{flag:'wx'});
    return {files:[{file},{file:path.join(ui,'run1-report.json'),sha256:recording.sha256}]};
  }
  if (s.packaged) {
    if (ctx.packageSetupBlock) return {blocked:ctx.packageSetupBlock};
    try {
      const result=await runPackagedScene(s, ctx, slot, launch);
      if(ctx['account-profile'] && ctx.profileProvenance && s.navigationModes && (!ctx.sampleName || ctx.sampleName==='r1')) {
        const {collectNavigation}=await import('./real-usage/collect-navigation.mjs');
        result.files.push(...await collectNavigation({ctx,root,dest,modes:s.navigationModes}));
      }
      if(s.id==='package-startup' && ctx.profileProvenance) {
        const ui=path.join(dest,'ui');
        const [gate,welcome,cleanup,receipt]=await Promise.all([
          path.join(ui,'startup-editor-gate.json'),path.join(ui,'welcome-setup.json'),path.join(dest,'cleanup.json'),path.join(ui,'receipt.json')
        ].map(readJson));
        const startupLines=await newStartupLines(path.join(dest,'profile','logs'),new Map());
        const milestones=startupLines.filter(line=>line.includes('main-window-composer-editable-dom'));
        if(!welcome.present && !welcome.dismissed && receipt.passed && cleanup.mainExited && gate.contentEditable &&
            !gate.hidden && !gate.disabled && !gate.inert && gate.rect?.height>0 && gate.rect?.width>0 &&
            milestones.length===1 && !startupLines.some(line=>line.includes('main-window-login-page-committed'))) {
          const file=path.join(dest,'direct-startup.json');
          await writeFile(file,json({schema:'cindy-package-startup-fresh-v1',runId:ctx.runId,package:ctx.candidateBuild,
            status:'passed',mainExited:true,editor:{editable:1,hash:gate.hash},startupLines,
            processToComposerEditableDomMs:Number(milestones[0].match(/ t\+(\d+)ms$/)?.[1]),
            receiptSha256:hash(await readFile(path.join(ui,'receipt.json')))}),{flag:'wx'});
          result.files.push({file});
        }
      }
      return result;
    } catch (e) {
      const receipt = await readJson(path.join(dest,'ui','receipt.json')).catch(() => null);
      if (receipt?.runId === ctx.runId && ['privacy-consent-required','local-mode-required'].includes(receipt.reason)) {
        ctx.packageSetupBlock = receipt.reason;
        return {blocked:receipt.reason};
      }
      throw e;
    }
  }
  if (s.sshRecovery) {
    const script=path.join(root,'packages/maker-core/scripts/performance/i3-ssh-recovery.mjs');
    await launch([script,'--run','--host',ctx['ssh-host'],'--out',dest],ctx,slot);
    return {files:[{file:path.join(dest,'report.json')}]};
  }
  if (s.providerReadiness) {
    await mkdir(dest);
    const desktop = path.join(root, 'apps/desktop');
    const cli = path.join(path.dirname(require.resolve('vitest/package.json', { paths: [desktop] })), 'vitest.mjs');
    await launch([cli, 'run', 'src/main/maker-host/__tests__/a4ProviderReadiness.test.ts'],
      { ...ctx, cwd: desktop, collectorEnv: { CINDY_A4_JSON: path.join(dest, 'sample') } }, slot);
    return { files: ['claude-code','codex','pi'].map(engine => ({ file: path.join(dest, 'sample.' + engine + '.json') })) };
  }
  if (s.loginIdle) {
    await launch(
      [
        '--import',
        'tsx',
        path.join(location, 'h1-login-idle.mjs'),
        ctx['login-precheck'],
        ctx['login-created'],
        dest,
        '300',
      ],
      ctx,
      slot,
    );
    await launch(
      [path.join(location, 'h1-login-idle-verify.mjs'), dest, path.join(dest, 'verification.json')],
      ctx,
      slot,
    );
    return { files: [{ file: path.join(dest, 'report.json') }] };
  }
  if (s.lazy) {
    const label = 's1-lazy-' + ctx.runId,
      source = path.join(evidenceRoot, label);
    slot.specialistDirectory = source;
    await launch(['--import', 'tsx', path.join(location, 's1-owned-lazy.mjs'), label], ctx, slot);
    await launch([path.join(location, 'verify-s1-owned-lazy.mjs'), source], ctx, slot);
    await mkdir(dest);
    const files = [];
    for (const name of ['report.json', 'lazy-receipt.json', 'lazy-trace.json']) {
      const file = path.join(dest, name);
      await writeFile(file, await readFile(path.join(source, name)), { flag: 'wx' });
      files.push({ file });
    }
    return { files };
  }
  if (s.replyMode) {
    const label =
      's2-mock-local-' +
      (ctx.specialistRunId ?? ctx.runId).slice(0, 22) +
      '-' +
      (s.replyMode === '--cadence' ? 'cad' : 'codex');
    const source = path.join(evidenceRoot, label);
    // The specialist owns a single fixed parent. Reserve a unique name and copy
    // only verified current-run receipts, keeping its original matrix and logs intact.
    if (
      await stat(source)
        .then(() => true)
        .catch((e) => {
          if (e.code !== 'ENOENT') throw e;
          return false;
        })
    )
      throw Error('Specialist output already exists');
    slot.specialistDirectory = source;
    // Matrix IDs and SHA-256 below are produced by this owned invocation.
    await launch(
      ['--import', 'tsx', path.join(location, 's2-local-model-desktop.mjs'), label, s.replyMode],
      ctx,
      slot,
    );
    await mkdir(dest);
    if (s.replyMode === '--cadence')
      await launch(
        [
          path.join(location, 's2-cadence-audit.mjs'),
          source,
          path.join(dest, 'cadence-audit.json'),
        ],
        ctx,
        slot,
      );
    const files = [],
      matrix = await readJson(path.join(source, 'matrix.json'));
    for (const [i, row] of matrix.rows.entries()) {
      if (
        !['pi', 'claude-code', 'codex'].includes(row.engine) ||
        row.intended !== 'success' ||
        row.terminal !== 'success'
      )
        throw Error('Unexpected reply receipt');
      const name = i + 1 + '-' + row.engine + '-success-report.json';
      const bytes = await readFile(path.join(source, name));
      if (hash(bytes) !== row.reportSha) throw Error('Reply report digest mismatch');
      const file = path.join(dest, name);
      await writeFile(file, bytes, { flag: 'wx' });
      files.push({ file, sha256: row.reportSha });
      const uiName = name.replace('-report.json', '.json');
      const uiBytes = await readFile(path.join(source, uiName));
      if (!isDeepStrictEqual(JSON.parse(uiBytes), row)) throw Error('Reply UI receipt differs from matrix');
      const uiFile = path.join(dest, uiName);
      await writeFile(uiFile, uiBytes, { flag: 'wx' });
      files.push({ file: uiFile, sha256: hash(uiBytes) });
    }
    if (ctx.specialistRunId) {
      const archive = path.join(dest,label);
      await mkdir(archive);
      for (const name of await readdir(source)) {
        if (/^(?:report|matrix|server-receipts)\.json$|^\d+-(?:pi|claude-code|codex)-success(?:-report|-otel)?\.json$/.test(name))
          await copyFile(path.join(source,name),path.join(archive,name));
      }
    }
    return { files };
  }
  if (s.contractCheck) {
    const collector=diagnosticScenarios(root,ctx.sdk,ctx.out).find(entry=>entry.id===s.contractCheck);
    await launch(collector.args,ctx,slot);
    const file=path.join(dest,'report.json'), artifact=await readJson(file);
    const boundary=s.contractCheck==='upstream-byte-boundaries';
    if (artifact.purpose!==(boundary?'functional-boundary-validation':'synthetic-native-event-contract') ||
        !isDeepStrictEqual(artifact.hashBefore,artifact.hashAfter) || !Object.keys(artifact.hashBefore).length ||
        artifact.scenarios?.length!==contractChecks.get(s.contractCheck)) throw Error('Incomplete contract diagnostic');
    return {files:[{file}],acceptance:{kind:'functional-contract',scope:s.scope,checks:artifact.scenarios.length}};
  }
  if (s.familyRunner) {
    const { buildBatchPlan, runBatchPlan } =
      await import('../../../../packages/maker-core/scripts/performance/cde-batch.mjs');
    const pinned = await buildBatchPlan({
      sdk: ctx.sdk ?? path.join(ctx.out, 'absent-sdk'),
      out: dest,
      only: [s.familyRunner],
    });
    const runnable = pinned.slots.filter((x) => x.state === 'planned');
    if (!runnable.length) return { blocked: pinned.slots[0]?.reason ?? 'No runnable profile' };
    const batch = await runBatchPlan(pinned);
    slot.executed = batch.denominators.processesStarted > 0;
    if (!batch.sourceUnchanged || batch.status !== 'collected-not-accepted')
      throw Error('Pinned batch ' + batch.status + '; inspect batch.json');
    const files = [];
    for (const r of batch.runs.filter((r) => r.role !== 'warmup' && r.state === 'collected')) {
      for (const a of r.artifacts.filter((a) => /(^|\/)(sample|report)\.json$/.test(a.path))) {
        files.push({ file: path.join(r.resultDirectory, a.path), sha256: a.sha256 });
      }
    }
    return { files };
  }
  if (s.positional) {
    const prefix = s.dependencies.includes('tsx') ? ['--import','tsx'] : [];
    await launch(dir=>{
      const variables = { '@out': s.receipts?.length ? dest : dir, '@browser': ctx.browser, '@sdk': ctx.sdk };
      return [...prefix,path.resolve(root,s.script),...s.args.map(arg=>variables[arg]??arg)];
    },ctx,slot);
    if (s.id === 'renderer-final-layout') await launch([path.join(location,'verify-final-layout-smoke.mjs'), dest, '--lifecycle'],ctx,slot);
    return { files: (s.receipts??[]).map(name => ({file:path.join(dest,name)})) };
  }
  const args = s.args.map((arg) =>
    arg === '@hardware'
      ? ctx.hardware
      : arg === '@sandbox'
        ? 'suite_' + ctx.runId.slice(0, 18)
        : arg,
  );
  if (ctx.browser && s.dependencies.includes('browser')) args.push('--browser', ctx.browser);
  const prefix = s.script.endsWith('.ts') ? ['--import', 'tsx'] : [];
  const command = dir=>[...prefix, path.resolve(root, s.script), ...args, '--out', s.receipts?.length ? dest : dir];
  if (s.id === 'dev-startup' && slot.id === s.id && process.platform === 'win32') {
    await withDevStartupBuild(ctx, slot.id, env=>launch(command, {...ctx,collectorEnv:{...ctx.collectorEnv,...env}},slot));
  } else {
    await launch(command, ctx, slot);
  }
  if (s.dependencies.includes('verify-soak'))
    await launch(
      [
        path.join(root, 'apps/desktop/scripts/performance-benchmark/resource-soak-verify.mjs'),
        dest,
        path.join(dest, 'verification.json'),
      ],
      ctx,
      slot,
    );
  return { files: (s.receipts??[]).map((file) => ({ file: path.join(dest, file) })) };
}
async function receipts(files, s, ctx) {
  const sources = [],
    artifacts = [],
    eligibleObserved = new Set(),
    specialistEligible = new Set(),
    registeredFields = [],
    conditionAbsent = new Set(),
    observed = new Set();
  if (!files.length) return {sources,artifacts,observed:[],eligibleObserved:[],specialistEligible:[],registeredFields,conditionAbsent:[]};
  const directory = await realpath(path.join(ctx.out, s.id));
  if (!inside(await realpath(ctx.out), directory)) throw Error('Scene directory escaped run');
  let replyProof;
  const loadReply=()=>replyProof??=verifiedReplyFiles(directory,ctx.runId);
  for (const descriptor of files) {
    const file = await realpath(descriptor.file);
    if (!inside(directory, file)) throw Error('Evidence escaped scene');
    const { value: raw, sha256 } = await readBoundedJson(file);
    if (descriptor.sha256 && descriptor.sha256 !== sha256)
      throw Error('Specialist receipt digest mismatch');
    if (s.contractCheck) {
      artifacts.push({file:path.relative(ctx.out,file).replaceAll('\\','/'),sha256,adapter:'functional-contract',applicableRows:0});
      continue;
    }
    const metaFile = path.join(path.dirname(file), 'manifest.json');
    const sibling = await readJson(metaFile).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return {};
    });
    const metadata = {};
    for (const field of [
      'scenario',
      'scope',
      'workloadId',
      'engine',
      'mode',
      'platform',
      'arch',
      'viewport',
      'hardwareId',
      'cacheState',
      'runtimeVersion',
      'buildType',
      'revision',
      'dirtyFingerprint',
    ]) {
      const value = sibling[field] ?? raw.conditions?.[field] ?? raw.environment?.[field];
      if (value != null) metadata[field] = value;
    }
    for (const key of ['buildType', 'revision', 'dirtyFingerprint']) metadata[key] ??= null;
    const specialist = descriptor.specialist;
    if (s.packaged && !specialist)
      Object.assign(metadata, {
        revision: ctx.candidateBuild.sourceRevision,
        dirtyFingerprint: ctx.candidateBuild.samplingBuildDigest ?? ctx.candidateBuild.buildSourceDigest,
        buildType: 'packaged',
      });
    const sourceIdentity = {sceneId:s.id,runId:ctx.runId,...(specialist ? {specialist} : {})};
    const proof = await supplementalProof(file,sha256,sourceIdentity) ?? await accountFieldProof(raw,file,sourceIdentity) ??
      await startupRepeatProof(raw,file,sha256,{sceneId:s.id,runId:ctx.runId}) ?? await pinnedToolInput(file, sha256, s.id) ??
      await pinnedDiagnosticInput(file, sha256, s.id) ??
      await devSpecialistProof(file, sha256, s.id, ctx.runId);
    const projection = adapt(raw, sha256, Object.fromEntries(Object.entries(metadata).filter(([,v])=>v!=null)), proof);
    const applicable = new Set(
      catalog
        .filter((g) => s.metrics.includes(g.id))
        .flatMap((g) => [...g.metrics.map((m) => m.id), ...g.references]),
    );
    const relevant = projection.rows.filter((row) => applicable.has(row.id));
    artifacts.push({
      file: path.relative(ctx.out, file).replaceAll('\\', '/'),
      sha256,
      adapter: projection.adapter,
      applicableRows: relevant.length,
      ...(specialist ? {specialist} : {}),
    });
    const details = await detailsFor(raw,sha256,file,metadata);
    for (const row of details) if (applicable.has(row.id) && /^H[1-4]\.other$/.test(row.id) &&
      row.state === 'absent-at-samples') conditionAbsent.add(row.id);
    if (!relevant.length) {
      const bounds = await readWaitBounds(raw, sha256, file);
      for (const bound of bounds) if (applicable.has(bound.id)) observed.add(bound.id);
      const other = [...bounds,...details];
      if (!other.some(row => applicable.has(row.id))) continue;
    }
    const physical = specialist ? [] : await verifiedPhysicalFields({sceneId:s.id,runId:ctx.runId,engine:s.accountVariant?.engine,
      file,sha256,raw,adapter:projection.adapter,proof},loadReply);
    for (const row of relevant) {
      observed.add(row.id);
      const localId = specialist?.id ?? (s.accountRun ? null : s.id);
      if (registeredFieldSource(localId,row.id)) registeredFields.push({id:row.id,sceneId:localId,
        scope:specialist?.scope ?? s.scope,sha256,pointer:row.evidence.pointer});
      const inventoryField=!specialist && physicalInventorySource(s.id,projection.adapter,row.id);
      if (inventoryField && physical.includes(row.id)) registeredFields.push({id:row.id,sceneId:s.id,runId:ctx.runId,
        kind:'physical-field',adapter:projection.adapter,scope:s.scope,sha256,pointer:row.evidence.pointer});
      if (row.eligible && (!inventoryField || physical.includes(row.id))) {
        eligibleObserved.add(row.id);
        if (specialist) specialistEligible.add(row.id);
      }
    }
    sources.push({
      file: path.relative(ctx.out, file).replaceAll('\\', '/'),
      sha256,
      manifest: metadata,
      runId: ctx.runId,
      sceneId: s.id,
      ...(specialist ? {specialist} : {}),
      sampleId: ctx.runId + '/' + s.id + '/' + path.relative(directory, file).replaceAll('\\', '/'),
    });
  }
  return { sources, artifacts, observed: [...observed], eligibleObserved: [...eligibleObserved],
    specialistEligible:[...specialistEligible],registeredFields,conditionAbsent:[...conditionAbsent] };
}
async function repeatedPackage(scene,ctx,slot,save) {
  const root = path.join(ctx.out,scene.id);
  await mkdir(root);
  const files = [], processes = new Set(), profiles = new Set();
  slot.windows = [];
  for (const sampleName of ['warmup','r1','r2','r3']) {
    const parent = path.join(root,sampleName);
    await mkdir(parent);
    const dest = path.join(parent,scene.terminalEngine?'b':scene.id);
    const window = {sampleName,startedUtc:new Date().toISOString()};
    slot.windows.push(window);
    try {
      const sampleCtx={...ctx,sampleName,sceneDest:dest};
      const result=await registeredCollect(scene,sampleCtx,slot,collect,save);
      if(result.blocked) {
        window.status='blocked';
        window.reason=result.blocked;
        if(sampleCtx.packageSetupBlock) ctx.packageSetupBlock=sampleCtx.packageSetupBlock;
        if(sampleName==='warmup') return result;
        continue;
      }
      const owner=scene.terminalEngine ? path.join(dest,'package-reply') : dest;
      const launch=await readJson(path.join(owner,scene.prepared?'report.json':'launch.json'));
      const cleanup=scene.prepared ? launch : await readJson(path.join(owner,'cleanup.json'));
      if(cleanup.mainExited!==true || cleanup.mainPid!==launch.mainPid ||
          (scene.prepared?launch.priorRunId:launch.runId)!==ctx.runId ||
          !launch.mainCreatedUtc || (!scene.prepared && cleanup.observedCreation!==launch.mainCreatedUtc) ||
          (launch.package??launch).asarSha256!==ctx.candidateBuild.asarSha256) throw Error('Sample ownership mismatch');
      const identity=launch.mainPid+'@'+launch.mainCreatedUtc;
      if(processes.has(identity)||profiles.has(launch.profileDir)) throw Error('Duplicate package sample');
      processes.add(identity);profiles.add(launch.profileDir);
      const checked=await receipts(result.files,scene,ctx);
      Object.assign(window,{status:'collected',processIdentity:identity,profile:launch.profileDir,
        observed:checked.observed,eligible:checked.eligibleObserved,artifacts:checked.artifacts});
      if(sampleName!=='warmup') files.push(...result.files);
    } catch(e) {
      window.status='failed';window.reason=e.message;
    } finally {
      window.finishedUtc=new Date().toISOString();
      await save();
    }
  }
  const complete=slot.windows.every(w=>w.status==='collected') && slot.primaryRequestQualified!==false;
  slot.quantitativeAcceptance = complete ? 'warmup-and-three-independent-windows' : 'incomplete-repetition';
  const measured=slot.windows.slice(1);
  slot.repeatedFields=complete ? measured[0].observed.filter(id=>measured.every(w=>w.observed.includes(id))) : [];
  if(!files.length) {
    const reasons=[...new Set(slot.windows.map(w=>w.reason).filter(Boolean))];
    throw Error('No measured package windows completed: '+reasons.join(' / '));
  }
  return {files};
}
export async function registeredCollect(scene,ctx,slot,dispatch,save) {
  return withDelivery({root:ctx.out,runId:ctx.runId,sceneId:scene.id,window:ctx.sampleName,
    onStart:async id=>{(slot.deliveryCalls??=[]).push(id);await save();}},async call=>{
    const prior=ctx.deliveryDir;
    ctx.deliveryDir=call.dir;
    const published=new Set();
    try {
      const result=ctx.effectiveConfig
        ? await withPhysicalCollectionConfiguration(ctx,()=>dispatch(scene,ctx,slot))
        : await dispatch(scene,ctx,slot);
      if(result.blocked)return result;
      const metricFiles=[];let existingDelivery;
      for(const descriptor of result.files??[]) {
        const file=path.resolve(descriptor.file);
        if(!path.relative(call.dir,file).startsWith('..') && !path.isAbsolute(path.relative(call.dir,file)))continue;
        const root=path.join(ctx.out,scene.id);
        if(!inside(root,file)) {
          if(!result.workloadReceipt)throw Error('Evidence escaped scene');
          existingDelivery??=await readDeliveries(ctx.out,ctx.runId,ctx.out);
          const registered=existingDelivery.calls.some(c=>c.kind==='runtime-freeze'&&c.registration==='closed'&&c.artifacts.some(a=>a.status==='registered'&&path.resolve(ctx.out,a.file)===file));
          if(!registered)throw Error('Evidence escaped scene without frozen registration');
          // Already frozen and hash-verified by registry. Keep the locator, do not copy
          // it under a different scene and accidentally relabel its owner.
          continue;
        }
        if(!published.has(file)) await publishFile(call,root,file);
        published.add(file);
        if(file.endsWith('.json'))metricFiles.push(descriptor);
      }
      return {...result,files:metricFiles,...(result.workloadReceipt?{registeredFiles:result.files??[]}:{})};
    } finally {
      ctx.deliveryDir=prior;
      // Preserve named legacy outputs even if the driver threw before returning descriptors.
      const dest=ctx.sceneDest??path.join(ctx.out,scene.id);
      for(const name of scene.receipts??[]) {
        const file=path.resolve(dest,name);
        if(published.has(file))continue;
        try {await publishFile(call,dest,file);}
        catch(e) {if(e.code!=='ENOENT')call.issues.push({file:name,status:'registration-failed'});}
      }
    }
  });
}
export async function execute(selection, opts = {}, dispatch = collect) {
  const runId = opts['run-id'] ?? randomUUID(),
    out = path.resolve(opts.out ?? path.join(evidenceRoot, 'suite-' + runId));
  const ctx = { ...opts, out, runId, hardware: opts.hardware ?? 'local-anonymous' };
  if(opts['account-profile']==='fresh' && process.env.LOCALAPPDATA)
    ctx.freshAccountHome=path.join(process.env.LOCALAPPDATA,'CindyPerformance','account-profiles',randomUUID());
  await mkdir(path.dirname(out), { recursive: true });
  await mkdir(out);
  const state = {
    schema: 'cindy-suite-run-v1',
    acceptancePolicy: selection.acceptancePolicy ?? 'legacy-all-selected-v1',
    ...(opts['account-profile']?{accountMode:'unattended'}:{}),
    runId,
    startedUtc: new Date().toISOString(),
    ...(selection.design ? {design:selection.design} : {}),
    ...(selection.physicalSelection ? {physicalSelection:selection.physicalSelection} : {}),
    requested: selection.requested,
    unselected: selection.unselected,
    scenarios: selection.scenes.map((s) => ({
      id: s.id,
      scope: s.scope,
      metrics: s.metrics,
      required: s.required !== false,
      status: 'pending',
      executed: false,
      observed: [],
    })),
  };
  // Functional checks may checkpoint concurrently. Take each snapshot inside
  // the queue so an older atomic rename cannot overwrite newer state.
  let checkpoint=Promise.resolve();
  function save() {
    checkpoint=checkpoint.then(async()=>{
      const file=path.join(out,'run.json');
      await writeFile(file+'.tmp',json(state));
      await rename(file+'.tmp',file);
    });
    return checkpoint;
  }
  await save();
  const sources = [];
  // Use the same pinned installer as Desktop before starting any measurement.
  // Dry-run stays read-only. Setup failures block only the affected scenes.
  if(dispatch===collect) {
    const needs=new Set(selection.scenes.flatMap(s=>s.dependencies));
    ctx.setupErrors=new Map();
    const {ensureBinary}=await import('../../../../scripts/ensure-agent-binaries.mjs');
    for(const kind of ['pi','codex','claude','ripgrep']) {
      const dependency=kind+'-binary';
      if(!needs.has(dependency))continue;
      try {await ensureBinary(kind);} catch(error) {ctx.setupErrors.set(dependency,'Pinned '+kind+' runtime setup failed: '+error.message);}
    }
  }
  const inspected = await inspect(selection, ctx);
  if(state.physicalSelection){
    state.physicalSelection=structuredClone(state.physicalSelection);
    for(const scene of inspected.scenes)Object.assign(state.physicalSelection.contracts[scene.id],{
      sampling:!!scene.sampling,growthTurns:scene.effectiveConfig.account?.growthTurns??null});
    inspected.physicalSelection=state.physicalSelection;
  }
  const frozenPlan=json({...inspected,runId});
  await writeFile(path.join(out,'preflight.json'), frozenPlan, {flag:'wx'});
  const driver=await driverIdentity();
  const candidate = ctx.candidateBuild;
  const collectionTarget = candidate?.verifiedPlatform === process.platform ? {
    kind:'local-desktop-package', platform:process.platform, runId, buildId:candidate.asarSha256,
    officialBuildInfoSha256:candidate.officialBuildInfoSha256,
  } : null;
  const lock={runId,planSha256:hash(frozenPlan),driver,candidateBuild:candidate ?? null,collection:collectionContract,collectionTarget};
  await writeFile(path.join(out,'run-lock.json'),json(lock),{flag:'wx'});
  state.runLockSha256=hash(json(lock));
  state.dependencies = inspected.dependencies;
  state.packageIdentity = inspected.packageIdentity;
  if (ctx.candidateBuild) state.candidateBuild = ctx.candidateBuild;
  ctx.saveState=save;
  let unreleasedAccount;
  async function runScene(i) {
    const s=inspected.scenes[i];
    const slot = state.scenarios[i];
    const local=s.accountRun || s.effectiveConfig ? sceneAccountContext(ctx,s) : {...ctx};
    if(s.effectiveConfig)slot.effectiveConfig=s.effectiveConfig;
    try {
      if (s.accountRun && unreleasedAccount) {
        try {await releaseSceneAccount(unreleasedAccount);unreleasedAccount=null;}
        catch {slot.status='blocked';slot.reason='Previous owned account cleanup unconfirmed';return;}
      }
      slot.reason = s.blockedReason;
      slot.optionalPrerequisites=s.optionalPrerequisites;
      if (slot.reason) {
        slot.status = 'blocked';
        return;
      }
      slot.status = 'running';
      slot.driverBeforeSha256=(await driverIdentity()).sha256;
      slot.startedUtc = new Date().toISOString();
      await save();
      const repeat = dispatch===collect && !!s.sampling;
      const result = repeat ? await repeatedPackage(s,local,slot,save) : await registeredCollect(s,local,slot,dispatch,save);
      if (result.blocked) {
        slot.status = 'blocked';
        slot.reason = result.blocked;
        return;
      }
      if(result.unobserved)slot.reason=result.unobserved;
      if(result.acceptance) slot.acceptance=result.acceptance;
      const checked = await receipts(result.files, s, ctx);
      sources.push(...checked.sources);
      slot.artifacts = checked.artifacts;
      slot.observed = checked.observed;
      // Only repeated fields may contribute to formal package acceptance.
      slot.conditionAbsent = checked.conditionAbsent;
      slot.registeredFields = checked.registeredFields;
      slot.eligibleObserved = s.packaged ? [...new Set([...checked.specialistEligible,
        ...(slot.repeatedFields??[]).filter(id=>checked.eligibleObserved.includes(id))])] : checked.eligibleObserved;
      if (s.packaged) slot.quantitativeAcceptance ??= 'functional-single-window';
      slot.samples = checked.sources.map((x) => x.sampleId);
      slot.status = result.unobserved?'no-observations': result.acceptance?.kind==='functional-contract' ? 'validated-contract' : checked.sources.length ? 'collected' : 'no-observations';
      if(slot.status==='no-observations' && s.id==='package-startup')
        slot.reason='First attach yields only a setup-inclusive upper bound; the editable milestone is measured by package-startup-prepared';
      if(slot.windows?.some(w=>w.status!=='collected')) {
        slot.status='failed';
        slot.reason='Independent package windows incomplete; inspect windows';
      }
    } catch (e) {
      slot.status = 'failed';
      slot.reason = e.message;
      if (!slot.supplements?.some(entry => entry.status === 'failed'))
        slot.reason = await specialistFailureReason(e.message, slot.specialistDirectory);
    } finally {
      if (s.accountRun && (local.closeAccount || local.removeProbe)) {
        try {await releaseSceneAccount(local);}
        catch(error) {
          unreleasedAccount=local;
          slot.cleanupIssue=error.message;
          slot.status='failed';
          slot.reason=[slot.reason,'Owned account cleanup failed'].filter(Boolean).join(': ');
        }
      }
      if(slot.driverBeforeSha256) {
        slot.driverAfterSha256=(await driverIdentity()).sha256;
        slot.driverUnchanged=slot.driverBeforeSha256===driver.sha256 && slot.driverAfterSha256===driver.sha256;
        if(!slot.driverUnchanged) {
          slot.status='failed';
          slot.reason='Collection driver differs from the frozen batch plan';
        }
      }
      const collected=slot.status==='collected' && slot.executed && slot.artifacts?.length &&
        slot.observed?.length && slot.primaryRequestQualified!==false &&
        (!s.sampling || slot.quantitativeAcceptance==='warmup-and-three-independent-windows');
      slot.verdict = slot.status==='blocked'?'受阻':slot.status==='failed'?'失败':
        slot.acceptance || collected?'完成':'未能验收';
      if(slot.verdict==='未能验收')slot.verdictReason=slot.reason??'当前采集结果缺少完整的场景验收依据';
      slot.finishedUtc = new Date().toISOString();
      await save();
    }
  }
  try {
    const parallelContract=s=>contractChecks.has(s.id) && s.contractCheck===s.id &&
      !s.accountRun && !s.packaged && !s.sampling && !s.supplements?.length;
    const workers=Number(opts['contract-workers']??2);
    for(let i=0;i<inspected.scenes.length;i++){
      if(workers===2 && parallelContract(inspected.scenes[i]) &&
        inspected.scenes[i+1] && parallelContract(inspected.scenes[i+1])){
        const results=await Promise.allSettled([runScene(i),runScene(i+1)]);
        const failed=results.find(result=>result.status==='rejected');
        if(failed)throw failed.reason;
        i++;
      }else await runScene(i);
    }
  } finally {
    if(unreleasedAccount){
      try {await releaseSceneAccount(unreleasedAccount);}
      catch(error){state.cleanupIssue=error.message;}
    }
  }
  state.driverUnchanged = (await driverIdentity()).sha256 === driver.sha256;
  return finishRun(state,sources,out,save,collectionTarget);
}

// Required acceptance is independent of execution outcomes. Optional failures
// stay visible; identity, cleanup and evidence errors always block acceptance.
function sceneComplete(s) {
  if (!contractChecks.has(s.id)) return s.status === 'collected';
  return s.status === 'validated-contract' && s.executed === true &&
    s.acceptance?.kind === 'functional-contract' && s.acceptance.checks === contractChecks.get(s.id) &&
    s.artifacts?.some(a => a.file === s.id + '/report.json' && a.adapter === 'functional-contract' &&
      a.applicableRows === 0 && /^[a-f0-9]{64}$/.test(a.sha256));
}
function hasRegisteredMetric(slot,id,runId) {
  if (!slot.observed?.includes(id)) return false;
  return slot.registeredFields?.some(r=>{
    if (r.id!==id) return false;
    if (r.kind==='physical-field') return Boolean(runId && r.runId===runId && r.sceneId===slot.id &&
      typeof r.pointer==='string' && r.pointer.startsWith('/') && physicalInventorySource(slot.id,r.adapter,id) &&
      slot.artifacts?.some(a=>!a.specialist && a.adapter===r.adapter && a.sha256===r.sha256));
    return registeredFieldSource(r.sceneId,id) &&
      slot.artifacts?.some(a=>a.sha256===r.sha256 && (a.specialist?.id??slot.id)===r.sceneId);
  });
}
function metricResult(group,slots,modern=true,runId) {
  const definitions=[...group.metrics.map(m=>m.id),...group.references];
  const quantitative=modern?slots.filter(s=>!contractChecks.has(s.id)):slots;
  const observed=definitions.filter(id=>quantitative.some(s=>s.observed?.includes(id)));
  const complete=definitions.every(id=>quantitative.some(s=>s.eligibleObserved?.includes(id))) &&
    slots.every(s=>modern?sceneComplete(s):s.status==='collected');
  const exemptions = modern ? definitions.flatMap(id=>{
    if (isDeferredField(id)) return [{id,status:'deferred'}];
    if (/^H[1-4]\.other$/.test(id) && !observed.includes(id) && quantitative.some(s=>s.conditionAbsent?.includes(id)))
      return [{id,status:'condition-absent'}];
    return [];
  }) : [];
  const requirementsSatisfied = complete || (modern && slots.length > 0 && slots.every(sceneComplete) &&
    definitions.every(id=>exemptions.some(e=>e.id===id) || quantitative.some(s=>s.eligibleObserved?.includes(id) ||
      hasRegisteredMetric(s,id,runId))));
  const status=complete?'measured':observed.length?'partial':slots.some(s=>s.status==='failed')?'failed':
    slots.some(s=>s.status==='collected'||s.status==='no-observations')?'unmeasured':'blocked';
  return {id:group.id,status,observed,missing:definitions.filter(id=>!observed.includes(id)),scenarios:slots.map(s=>s.id),
    ...(modern ? {requirementsSatisfied,exemptions} : {})};
}
function scopeMetric(result,group,slots,state) {
  const selection=state.physicalSelection;
  if(!selection || selection.kind!=='physical-subset')return result;
  const fields=new Set([...group.metrics.map(m=>m.id),...group.references]);
  const ownership=slots.flatMap(slot=>(selection.fieldOwnership[slot.id]??[]).filter(id=>fields.has(id)).map(id=>{
    const attested=slot.observed?.includes(id) || (/^H[1-4]\.other$/.test(id) && slot.conditionAbsent?.includes(id));
    return {id,sceneId:slot.id,attested:!!attested};
  }));
  return {...result,coverageScope:'physical-subset',catalogRequirementsSatisfied:result.requirementsSatisfied,
    ownership,requirementsSatisfied:slots.every(sceneComplete) && ownership.every(o=>o.attested)};
}

export function suiteAcceptance(state) {
  const modern=state.acceptancePolicy==='suite-required-v2';
  const requiredScenes=state.scenarios.filter(s=>!modern || s.required!==false);
  const requiredMetrics=state.metrics.filter(g=>state.requested.includes(g.id) &&
    (!modern || (catalog.find(c=>c.id===g.id)?.required!==false && requiredScenes.some(s=>s.metrics.includes(g.id)))))
    .map(g=>{
      if(!modern)return g;
      const group=catalog.find(c=>c.id===g.id),slots=requiredScenes.filter(s=>s.metrics.includes(g.id));
      return scopeMetric(metricResult(group,slots,true,state.runId),group,slots,state);
    });
  const safetyFailure=Boolean(state.cleanupIssue || state.driverUnchanged===false || state.reportError ||
    state.evidenceCheck?.differences || state.evidenceCheck?.blockingIssues);
  const failed=safetyFailure || requiredScenes.some(s=>s.status==='failed');
  const physicalOperations=state.physicalSelection ? requiredScenes.map(slot=>{
    const contract=state.physicalSelection.contracts[slot.id];
    const errors=contract ? physicalOperationErrors(slot,contract,state.runId) : ['missing-physical-contract'];
    for(const id of state.physicalSelection.fieldOwnership[slot.id]??[]){
      if(!(slot.observed?.includes(id) || (/^H[1-4]\.other$/.test(id) && slot.conditionAbsent?.includes(id))))
        errors.push('missing-owned-field:'+id);
    }
    return {sceneId:slot.id,errors};
  }) : undefined;
  const incomplete=physicalOperations?.some(s=>s.errors.length) || requiredScenes.some(s=>modern?!sceneComplete(s):s.status!=='collected') ||
    requiredMetrics.some(g=>modern ? !g.requirementsSatisfied : g.status!=='measured');
  const status=failed?'failed':incomplete?'incomplete':requiredScenes.length?'passed':'not-applicable';
  return {policyVersion:state.acceptancePolicy??'legacy-all-selected-v1', status,
    ...(physicalOperations?{scope:state.physicalSelection.kind,physicalOperations}:{}),
    passed:status==='not-applicable'?null:status==='passed', exitCode:failed?1:incomplete?2:0,
    requiredScenes:requiredScenes.map(s=>s.id),requiredMetrics:requiredMetrics.map(g=>g.id),
    requiredMetricResults:requiredMetrics.map(({id,status,exemptions})=>({id,status,...(exemptions?.length ? {exemptions} : {})})),
    optionalFailures:modern?state.scenarios.filter(s=>s.required===false && s.status==='failed').map(s=>s.id):[],
    optionalMissing:modern?state.scenarios.filter(s=>s.required===false && !['failed','collected'].includes(s.status)).map(s=>s.id):[],
    safetyFailure};
}

async function finishRun(state,sources,out,save,collectionTarget) {
  const runId=state.runId;
  const selectionMeta = {
    runId,
    ...(state.physicalSelection?{physicalScope:state.physicalSelection.kind}:{}),
    requested: state.requested,
    scenarios: state.scenarios.map(({ id, status, metrics }) => ({ id, status, metrics })),
  };
  const manifest = path.join(out, 'inputs.json');
  let reportSeries = 0;
  state.metrics = catalog.map((g) => {
    const required=state.acceptancePolicy==='suite-required-v2'?g.required!==false:true;
    if (!state.requested.includes(g.id)) return { id: g.id, required, status: 'unselected' };
    const slots = state.scenarios.filter((s) => s.metrics.includes(g.id));
    return {required,...scopeMetric(metricResult(g,slots,state.acceptancePolicy==='suite-required-v2',state.runId),g,slots,state)};
  });
  state.executed = state.scenarios.filter((s) => s.executed).map((s) => s.id);
  selectionMeta.execution = {
    executed: state.executed,
    metrics: state.metrics.map(({ id, status }) => ({ id, status })),
  };
  await writeFile(
    manifest,
    json({ kind: 'cindy-report-inputs', protocolVersion: 1, selection: selectionMeta, sources }),
    { flag: 'wx' },
  );
  state.counts = Object.fromEntries(
    ['measured', 'partial', 'failed', 'blocked', 'unmeasured', 'unselected'].map((k) => [
      k,
      state.metrics.filter((g) => g.status === k).length,
    ]),
  );
  state.status = state.cleanupIssue || state.driverUnchanged === false || state.scenarios.some((s) => s.status === 'failed')
    ? 'completed-with-failures'
    : state.scenarios.some((s) => state.acceptancePolicy==='suite-required-v2'?!sceneComplete(s):s.status !== 'collected') ||
        state.metrics.some(g=>state.requested.includes(g.id) &&
          (state.acceptancePolicy==='suite-required-v2' ? !g.requirementsSatisfied : g.status!=='measured'))
      ? 'incomplete'
      : 'collected';
  state.exitCode =
    state.status === 'completed-with-failures' ? 1 : state.status === 'incomplete' ? 2 : 0;
  state.executionExitCode=state.exitCode;
  state.acceptance=suiteAcceptance(state);
  // Missing optional coverage does not block. Actual execution errors still
  // return a nonzero process code, independently of required-only acceptance.
  if(state.acceptancePolicy==='suite-required-v2'){
    state.exitCode=state.executionExitCode===1?1:state.acceptance.exitCode;
    if(state.status==='collected' && state.acceptance.status==='incomplete')state.status='incomplete';
  }
  try {
    const raw = state.replay?.raw ?? out;
    const original = state.replay ? (await readBoundedJson(path.join(raw,'run.json'))).value : state;
    const inputs = (await readBoundedJson(path.join(raw,'inputs.json'))).value;
    const observationInventory=await inventoryRun(raw,original,inputs);
    const handoff=await recordRuntimeHandoff({raw,out,runId,buildId:state.candidateBuild?.asarSha256});
    state.collectionHandoff={path:'collection-handoff.json',complete:handoff.complete,singleSceneComplete:handoff.singleSceneComplete,windows:handoff.windows};
    const frozenTargetManifests = collectionTarget ? handoff.windows
      .filter(w => w.status === 'frozen' && w.identity.runId === runId && w.identity.buildId === collectionTarget.buildId)
      .flatMap(w => w.files.filter(file => path.basename(file) === 'collector-manifest.json')) : [];
    const collection=await writeObservationIndex({accountingWindows:handoff.windows,raw,out,runId,collectionTarget,frozenTargetManifests,policies:handoff.requirements.map(r=>r.collectionPolicy).filter(Boolean),authorizedScopes:handoff.authorizedScopes,files:[...new Set([...observationInventory.files.filter(f=>/\.(jsonl|ndjson)$/i.test(f)),...handoff.files])]});
    state.collection={path:'collection.json',page:'collection.html',costReceipt:'collection-cost.json',schemaVersion:'collection-v1',capabilities:collection.capabilities,
      issueCount:collection.issueCount,files:collection.files.length};
    const policyStarted=performance.now(),policyCpu=process.cpuUsage();
    const verifiedPolicy=await readMetricPolicyValidation({out,runId});
    const policyUsed=process.cpuUsage(policyCpu);
    const {version,definitionCounts,requirementCounts,requiredDefinitionsSatisfied,optionalExecutionErrors}=verifiedPolicy.validation;
    state.collection.metricPolicy={version,definitionCounts,requirementCounts,requiredDefinitionsSatisfied,optionalExecutionErrors,
      receipt:verifiedPolicy.receipt,scope:'D01-D15 parameter requirements; independent of A-I suite and product outcomes'};
    state.collection.policyValidationCost={bytesRead:verifiedPolicy.bytesRead,wallMs:performance.now()-policyStarted,
      processCpuUs:policyUsed.user+policyUsed.system,cpuSource:'node-process.cpuUsage-delta',
      cpuAttribution:'shared-process-interval-not-exclusive-observer',boundary:'read-hash-parse-json-html-and-cost-receipt',wholeChainComplete:false};
    if(!state.replay) original.collection=state.collection;
    await writeFacts({state:original, manifest:inputs, raw, out, receiptWorkers:4},true);
    state.runFacts = 'run-facts.json';
    const result = await report(['--baseline', manifest, '--out', path.join(out, 'report')]);
    reportSeries = result.series.length;
    const ledger = await fieldLedger(result, state);
    await writeFile(path.join(out, 'fields.json'), json(ledger), { flag: 'wx' });
    const diagnostic = await generateDiagnosis({
      inputs:manifest,comparison:path.join(out,'report','comparison.json'),out:path.join(out,'diagnosis'),
    });
    state.diagnosis = {path:'diagnosis/diagnosis.json',observations:diagnostic.observations.length,
      insufficient:diagnostic.insufficient.length};
    await writeFile(path.join(out, 'fields.html'),fieldPage(ledger),{flag:'wx'});
    state.diagnosis.runFacts = 'run-facts.json';
    if(!state.replay) await save();
    const check=await verifyFacts(raw,out,{receiptWorkers:4});
    await writeFile(path.join(out,'evidence-check.json'),json(check),{flag:'wx'});
    state.evidenceCheck={path:'evidence-check.json',differences:check.differences.length,issues:check.issues.length};
    // A missing planned receipt is already reflected by a partial or failed run.
    const incoherent=check.issues.some(issue=>issue.kind!=='planned-receipt-not-seen' || state.status==='collected');
    state.evidenceCheck.blockingIssues=check.issues.filter(issue=>issue.kind!=='planned-receipt-not-seen' || state.status==='collected').length;
    if(check.differences.length || incoherent) throw Error('Evidence reconciliation failed; inspect evidence-check.json');
  } catch (e) {
    state.reportError = e.message;
    state.collection ??= {status:'collection-failed',missingReason:'collection or report finalization failed'};
    state.status = 'report-failed';
    state.exitCode = 1;
    state.executionExitCode=1;
    state.acceptance={...suiteAcceptance(state),status:'failed',passed:false,exitCode:1,safetyFailure:true};
  }
  state.finishedUtc ??= new Date().toISOString();
  state.elapsedMs = Date.parse(state.finishedUtc) - Date.parse(state.startedUtc);
  for (const slot of state.scenarios) slot.elapsedMs = slot.startedUtc ? Date.parse(slot.finishedUtc) - Date.parse(slot.startedUtc) : null;
  await save();
  if (state.accountMode==='unattended' && !state.replay && state.evidenceCheck) {
    try {
      const {results}=await import('./suite-results.mjs');
      await results(path.join(out,'scene-results'),[out]);
      state.sceneReport='scene-results/index.html';
    } catch(error) {
      state.reportError=error.message;state.status='report-failed';state.exitCode=1;
      state.executionExitCode=1;
      state.acceptance=suiteAcceptance(state);
    }
    await save();
  }
  return {
    out,
    runId,
    status: state.status,
    exitCode: state.exitCode,
    executionExitCode:state.executionExitCode,
    acceptance:state.acceptance,
    counts: state.counts,
    executed: state.executed,
    reportSeries,
    failed: state.exitCode === 1,
  };
}
// Recompute the report from byte-bound artifacts already listed by a completed run.
async function replay(rawDirectory, out) {
  const raw = await realpath(rawDirectory);
  const runFile = path.join(raw,'run.json'), inputFile=path.join(raw,'inputs.json');
  const [record,input] = await Promise.all([readBoundedJson(runFile),readBoundedJson(inputFile)]);
  const state = record.value;
  if (state.schema !== 'cindy-suite-run-v1' || !state.finishedUtc || state.runId !== input.value.selection?.runId)
    throw Error('Completed suite run and matching input selection required');
  if (state.physicalSelection?.kind!==input.value.selection.physicalScope ||
      !isDeepStrictEqual(state.requested,input.value.selection.requested) ||
      !isDeepStrictEqual(state.scenarios.map(({id,status,metrics})=>({id,status,metrics})),input.value.selection.scenarios))
    throw Error('Original input scope differs from run journal');
  let originalPlan, collectionTarget = null;
  if(state.acceptancePolicy==='suite-required-v2') {
    const planBytes=await readFile(path.join(raw,'preflight.json'));
    const frozen=JSON.parse(planBytes.toString('utf8'));
    originalPlan=frozen;
    const lockBytes=await readFile(path.join(raw,'run-lock.json'));
    const lock=JSON.parse(lockBytes);
    if (lock.collectionTarget) {
      if (hash(lockBytes)!==state.runLockSha256 || lock.collectionTarget.buildId!==lock.candidateBuild?.asarSha256 ||
          lock.collectionTarget.platform!==lock.candidateBuild?.verifiedPlatform ||
          lock.collectionTarget.officialBuildInfoSha256!==lock.candidateBuild?.officialBuildInfoSha256)
        throw Error('Original collection target differs from frozen candidate');
      collectionTarget=lock.collectionTarget;
    }
    if(lock.runId!==state.runId || hash(planBytes)!==lock.planSha256 ||
      frozen.acceptancePolicy!==state.acceptancePolicy ||
      !isDeepStrictEqual(frozen.physicalSelection,state.physicalSelection) ||
      !isDeepStrictEqual(frozen.scenes.map(s=>({id:s.id,required:s.required!==false})),
        state.scenarios.map(s=>({id:s.id,required:s.required!==false}))))
      throw Error('Original acceptance policy differs from frozen design');
  }
  const allArtifacts = new Set(state.scenarios.flatMap(s=>(s.artifacts ?? []).map(a=>s.id+'|'+a.file+'|'+a.sha256)));
  for (const s of input.value.sources)
    if (s.runId !== state.runId || !allArtifacts.has(s.sceneId+'|'+s.file+'|'+s.sha256))
      throw Error('Original source outside the run artifact register');
  await mkdir(out);
  const sources=[];
  for(const slot of state.scenarios) {
    if (!slot.artifacts?.length || !['collected','no-observations','failed'].includes(slot.status)) continue;
    const scene=(originalPlan?.scenes ?? scenes).find(s=>s.id===slot.id);
    if (!scene) throw Error('Unknown scene in original run: '+slot.id);
    const descriptors=slot.artifacts.map(a=>({file:path.resolve(raw,a.file),sha256:a.sha256,...(a.specialist?{specialist:a.specialist}:{})}));
    const checked=await receipts(descriptors,scene,{out:raw,runId:state.runId,candidateBuild:state.candidateBuild});
    for (const source of checked.sources) sources.push({...source,file:path.relative(out,path.resolve(raw,source.file)).split(path.sep).join('/')});
    slot.artifacts=checked.artifacts;
    slot.samples=checked.sources.map(s=>s.sampleId);
    slot.observed=checked.observed;
    slot.conditionAbsent=checked.conditionAbsent;
    slot.registeredFields=checked.registeredFields;
    slot.eligibleObserved=scene.packaged ? [...new Set([...checked.specialistEligible,
      ...(slot.repeatedFields??[]).filter(id=>checked.eligibleObserved.includes(id))])] : checked.eligibleObserved;
    if(slot.status!=='failed') slot.status=checked.sources.length ? 'collected' : 'no-observations';
  }
  state.replay={raw,originalRunSha256:record.sha256,originalInputsSha256:input.sha256,reporterDigest:(await driverIdentity()).sha256,replayedUtc:new Date().toISOString()};
  delete state.reportError;
  return finishRun(state,sources,out,()=>writeFile(path.join(out,'run.json'),json(state),{flag:'wx'}),collectionTarget);
}
export async function main(argv) {
  if(argv[0]==='workload'){
    const {workloadMain}=await import('./real-usage/workload-runner.mjs');
    return workloadMain(argv.slice(1),{root,inspect,registeredCollect,driverIdentity});
  }
  if(argv[0]==='collection-client'){
    const get=k=>argv[argv.indexOf(k)+1];
    const config=argv.includes('--config')?await readJson(path.resolve(get('--config'))):{};
    const module=await import('./collection-client-drivers.mjs');
    if(argv.includes('--plan'))return module.clientDriverPlan(config);
    if(!argv.includes('--out'))throw Error('collection-client requires --out NEW_DIRECTORY');
    return module.runClientDrivers({config,out:path.resolve(get('--out')),execute});
  }
  if(argv[0]==='collection-build'){
    const get=k=>argv[argv.indexOf(k)+1],config={driver:get('--driver')};
    const module=await import('./collection-build-drivers.mjs');
    if(argv.includes('--plan'))return module.buildDriverPlan(config);
    if(!argv.includes('--out'))throw Error('collection-build requires --out NEW_DIRECTORY');
    return module.runBuildDriver({...config,out:path.resolve(get('--out'))});
  }
  if(argv[0]==='collection-control'){
    if(argv[1]!=='--out'||!argv[2])throw Error('Use collection-control --out NEW_DIRECTORY');
    return (await import('./collection-control.mjs')).collectionControl(path.resolve(argv[2]),execute,{crash:argv.includes('--crash')});
  }
  if(argv[0]==='collection-triggers')return (await import('./collection-triggers.mjs')).triggerMain(argv.slice(1));
  const [cmd, ...args] = argv,
    opts = {};
  if(cmd==='results') {
    if(args[0]!=='--out' || args.length<3)throw Error('Use results --out NEW_DIRECTORY RUN [RETEST...]');
    const {results}=await import('./suite-results.mjs');
    return results(args[1],args.slice(2));
  }
  if(cmd==='observations'){
    if(args[0]!=='--out'||args.length<3)throw Error('Use observations --out NEW_DIRECTORY RUN [RUN...]');
    const {observations}=await import('./suite-results.mjs');
    return observations(args[1],args.slice(2));
  }
  if (cmd === 'verify-account-chain') {
    const legacy=args.includes('--experience') && args[args.indexOf('--experience')+1]==='false';
    const selected = [...(legacy?['sqlite-write']:[]), ...scenes.filter(s => s.accountVariant).map(s => s.id)];
    if(!args.includes('--account-profile')) throw Error('Specify a dedicated --account-profile receipt or authorized unattended fresh SSO');
    const result = await main(['run', '--scenes', selected.join(','), ...args]);
    const state = await readJson(path.join(result.out, 'run.json'));
    const check = await readJson(path.join(result.out, 'evidence-check.json'));
    const firstAccount = state.scenarios.find(s => s.login);
    const login = firstAccount && await readJson(path.join(result.out, firstAccount.id, 'login.json')).catch(() => null);
    const expected=legacy?selected.length:planExperience(plan({scenes:selected.join(',')}),scenes).scenes.length;
    const passed = state.driverUnchanged && !state.reportError && state.scenarios.length === expected &&
      state.scenarios.every(s => s.verdict === '完成' && (s.id === 'sqlite-write' || s.acceptance?.provider === 'cindy')) &&
      login?.authenticated === true && (login.mode!=='unattended-sso' || login.steps.includes('org')) &&
      !check.issues.length && !check.differences.length && check.unattributed === 0;
    const verification = {runId:state.runId, out:result.out, scenes:selected,physicalScenes:state.scenarios.map(s=>s.id),passed, suiteStatus:state.status, suiteExitCode:state.exitCode, exitCode:passed ? 0 : 1};
    await writeFile(path.join(result.out,'account-chain-check.json'),json(verification),{flag:'wx'});
    return verification;
  }
  if (cmd === 'real-local') {
    const [group, ...options] = args;
    const groups = {
      storage: 'stdio-formal-list,sqlite-page,sqlite-write,logical-io,desktop-clone-read,pi-clone-read,claude-clone-read,codex-clone-read',
      sdk: 'sdk-preparation,sdk-result-append,host-stdio,plugin-discovery',
      startup: 'package-startup',
    };
    if (!Object.hasOwn(groups, group) || options.some(v => ['--scenes','--metrics','--category'].includes(v)))
      throw Error('Use real-local storage | sdk | startup with run options');
    return main(['run','--scenes',groups[group],...options]);
  }
  if (cmd === 'real-ui') {
    const [mode, out, manifest, id, source] = args;
    if (!mode || !out || !manifest || args.length > 5)
      throw Error('Use real-ui MODE OUT CANDIDATE-BUILD [SESSION-UUID [LOCAL-TEST-PROFILE]]');
    if (!id && !['open', 'open-local'].includes(mode)) throw Error('Existing session UUID required');
    const { runUi } = await import('./real-usage/candidate-ui.mjs');
    const base=path.resolve(out), session=id??randomUUID();
    try {
      return await runUi({mode,base,repo:root,manifest:path.resolve(manifest),id:session,source});
    } finally {
      const reportOut=path.join(base,'delivery-reports',randomUUID());
      await writeDeliveryReport(base,session,reportOut);
      console.error('Delivery report:',path.join(reportOut,'index.html'));
    }
  }
  if (!['list', 'dry-run', 'run','replay'].includes(cmd))
    throw Error(
      'Use list | dry-run | run [--metrics A1,B1,F2] [--category F] [--scenes S4,sqlite-page]',
    );
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i].slice(2),
      v = args[i + 1];
    if (
      !args[i].startsWith('--') ||
      ![
        'metrics',
        'design',
        'category',
        'scenes',
        'physical-scene',
        'physical-scenes',
        'out',
        'from',
        'browser',
        'hardware',
        'sdk',
        'package',
        'package-build',
        'test-profile',
        'package-sampling',
        'contract-workers',
        'ssh-host',
        'account-profile',
        'experience',
        'login-timeout',
        'growth-turns',
        'cancel-challenge',
        'sso-org',
        'sso-flow',
        'await-local-seconds',
        'login-precheck',
        'login-created',
        'accept-test-terms',
        'run-id',
      ].includes(k) ||
      !v ||
      v.startsWith('--') ||
      Object.hasOwn(opts, k)
    )
      throw Error('Invalid option: ' + args[i]);
    opts[k] = v;
  }
  if (
    opts['await-local-seconds'] !== undefined &&
    (!/^\d+$/.test(opts['await-local-seconds']) || Number(opts['await-local-seconds']) > 3600)
  )
    throw Error('Expected 0..3600 seconds for local-mode setup');
  if(opts['login-timeout']!==undefined && !/^(?:0|[1-9][0-9]{0,4})$/.test(opts['login-timeout'])) throw Error('Invalid login-timeout seconds');
  if(opts['growth-turns']!==undefined && !/^(?:[3-9]|[1-4][0-9]|50)$/.test(opts['growth-turns']))throw Error('Expected --growth-turns 3..50');
  if(opts['cancel-challenge'] && !['owned-tool-wait-v1','sdk-input-accepted-active-v1'].includes(opts['cancel-challenge']))
    throw Error('Expected --cancel-challenge owned-tool-wait-v1 or sdk-input-accepted-active-v1');
  if(opts['cancel-challenge'] && (!opts['account-profile']||opts.experience==='false'))throw Error('Cancellation challenge requires --account-profile and account experience');
  if(opts['sso-flow'] && !['retained','unattended'].includes(opts['sso-flow']))throw Error('Expected retained or unattended SSO flow');
  if(opts['contract-workers'] && !['1','2'].includes(opts['contract-workers']))
    throw Error('Expected --contract-workers 1 or 2');
  if(opts['package-sampling'] && !['single','formal'].includes(opts['package-sampling'])) throw Error('Expected single or formal package sampling');
  if (opts['accept-test-terms'] !== undefined && opts['accept-test-terms'] !== 'yes')
    throw Error('Expected --accept-test-terms yes');
  if (opts['run-id'] && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(opts['run-id']))
    throw Error('Expected a UUID v4 for --run-id');
  if (opts.hardware && !/^[A-Za-z0-9_-]{1,64}$/.test(opts.hardware))
    throw Error('Invalid anonymous hardware label');
  for (const k of ['out', 'browser', 'sdk', 'package', 'package-build', 'login-precheck','test-profile'])
    if (opts[k]) opts[k] = path.resolve(opts[k]);
  if (cmd === 'replay') {
    if (!opts.from || !opts.out || Object.keys(opts).length !== 2) throw Error('Use replay --from ORIGINAL_RUN --out NEW_DIRECTORY');
    return replay(path.resolve(opts.from),opts.out);
  }
  if (opts.from) throw Error('--from is for replay');
  if (!opts['package-build'] && process.env.CINDY_PERF_CANDIDATE_BUILD)
    opts['package-build']=path.resolve(process.env.CINDY_PERF_CANDIDATE_BUILD);
  if (!opts['test-profile'] && process.env.CINDY_PERF_TEST_PROFILE)
    opts['test-profile']=path.resolve(process.env.CINDY_PERF_TEST_PROFILE);
  opts.design ??= process.env.CINDY_PERF_DESIGN;
  if(opts.experience && !['true','false'].includes(opts.experience))throw Error('Invalid --experience flag');
  if(opts.experience==='true' && !opts['account-profile'])throw Error('--experience true requires an authorized --account-profile');
  if(opts.experience==='true' && !opts.scenes)opts.scenes=experienceIds.join(',');
  let selection=await designPlan(opts);
  if(opts['account-profile'] && opts.experience!=='false'){
    const target=selection.scenes.filter(s=>hasAccountTask(s.id));
    if(target.length){
      const local=selection.scenes.filter(s=>!hasAccountTask(s.id));
      const mapped=planExperience({...selection,scenes:target},scenes);
      const requestedIds = new Set(target.map(s=>s.id));
      selection={...mapped,scenes:[...local,...mapped.scenes.map(s=>withSupplementalScenes(s,scenes,requestedIds))]};
    }
  }
  if(opts['account-profile']){
    if(Number(opts['await-local-seconds']??0)>0)throw Error('Unattended batches cannot wait for attended local setup');
    selection.scenes=selection.scenes.map(s=>{
      if(s.experienceIds) return s;
      if(s.candidateVariant && !opts['login-precheck']) return {...s,candidateRun:s.candidateVariant.collector,designScope:s.scope,
        scope:s.candidateVariant.scope,dependencies:['win32','package-identity','candidate-build']};
      if(s.accountVariant) return {...s,designScope:s.scope,scope:'Cindy account UI / '+s.accountVariant.engine+' / '+s.accountVariant.action, accountRun:true};
      if ((s.controlledFault || s.prepared) && !opts['test-profile'])
        return {...s,reason:'Requires a candidate-matched anonymous --test-profile for the registered local condition'};
      return s;
    }).sort((a,b)=>Number(!!a.accountRun)-Number(!!b.accountRun) ||
      (a.accountRun && b.accountRun ? ['pi','claude-code','codex'].indexOf(a.accountVariant.engine)-['pi','claude-code','codex'].indexOf(b.accountVariant.engine) : 0));
  }
  // Filter after account aliases have been assigned. Logical selection alone
  // would omit observations shared by a physical owner and several other IDs.
  if (opts['physical-scenes'] && opts['physical-scene']) throw Error('Choose one physical scene selector');
  const selector=opts['physical-scenes']??opts['physical-scene'];
  if (opts['physical-scene']?.includes(',')) throw Error('Use --physical-scenes for several physical groups');
  const filtered=Boolean(opts.scenes || opts.metrics || opts.category);
  if(selector!==undefined || !filtered)
    selection=selectPhysicalGroups(selection,selector,{filtered,options:opts});
  if(opts['cancel-challenge'] && !selection.scenes.some(s=>s.id==='terminal-claude-code-cancel'))
    throw Error('Cancellation challenge requires the explicit account Claude cancel scene');
  opts['ssh-host'] ??= process.env.CINDY_PERF_SSH_HOST;
  if (cmd === 'list') return selection;
  if (opts['package-build'] && !opts.package) {
    try {
      const build = await readJson(opts['package-build']);
      if (!path.isAbsolute(build.packageDir)) throw Error('Expected absolute candidate packageDir');
      opts.package = path.resolve(build.packageDir);
    } catch (e) {
      opts.candidateError = 'Cannot resolve candidate from build manifest: ' + e.message;
    }
  }
  if (cmd === 'dry-run') {
    const ctx = { ...opts, out: opts.out ?? path.join(evidenceRoot, 'suite-preview') };
    const result = await inspect(selection, ctx);
    return opts['run-id'] ? { ...result, runId: opts['run-id'] } : result;
  }
  if (selection.scenes.some(s => s.accountRun)) {
    const preflight = await inspect(selection, { ...opts, out: opts.out ?? path.join(evidenceRoot, 'suite-preview') });
    if (!preflight.dependencies['account-profile']?.available)
      throw Error('Account preflight failed: ' + preflight.dependencies['account-profile']?.reason);
  }
  await mkdir(evidenceRoot,{recursive:true});
  const lockPath = path.join(evidenceRoot,'.suite-running.lock');
  const lock = await open(lockPath,'wx').catch(e => {
    if (e.code === 'EEXIST') throw Error('Performance window already reserved: ' + lockPath);
    throw e;
  });
  try {
    await lock.writeFile(json({pid:process.pid,startedUtc:new Date().toISOString(),out:opts.out ?? null}));
    return await execute(selection,opts);
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main(process.argv.slice(2))
    .then((value) => {
      console.log(json(value));
      process.exitCode = value.exitCode ?? 0;
    })
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
