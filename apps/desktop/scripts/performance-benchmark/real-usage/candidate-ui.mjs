import {preparePassiveDisplay,registerPassivePage,nativePassiveReceipt} from './stdio-left-display.mjs';
import { isCandidateMainPage } from '../packaged-main-page.mjs';
import { candidateQuitLogCursor, candidateQuitLogSuffix, classifyCandidateQuit, waitOwnedWindowsExit } from './candidate-quit.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { collectionEnvironment } from '../collection-handoff.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ownedProcessIdentity,waitForPageReceipt } from './lifecycle-workload.mjs';
import {stopOwnedDesktopChild} from './desktop-workload-lifetime.mjs';
import {captureJourneyPageEnvironment} from './journey-score-environment.mjs';
import {captureStartupObservation} from './desktop-workload-startup.mjs';

import { withDelivery,saveDeliveredJson } from '../suite-deliveries.mjs';
import {checkProfilePortOwner,inspectOwner,dismissWelcome,waitForOwnedServices} from '../packaged-ui-driver.mjs';

// Never persist arbitrary IPC/Playwright messages (they can contain drafts, paths
// and provider headers). Keep a bounded classification plus original fingerprint.
export function desktopFailureReceipt(error,phase) {
  const message=String(error?.message??error),stack=String(error?.stack??'');
  const reason=error?.code==='EBUSY'&&phase==='candidate-cdp-connect'?'port-file-busy'
    :/model .*not available|任务模型不可用/.test(message)?'model-not-admitted'
    :/任务模型服务尚未就绪|owned-services-not-ready/.test(message)?'services-not-ready'
    :/id too long \(max 40\)/.test(message)?'provider-id-too-long'
    :/history-provider/.test(message)?'history-provider-not-confirmed'
    :/\[INVALID_PARAMS\]/.test(message)?'invalid-params'
    :/Timeout|timeout|timed out/.test(message)?'timeout'
    :/abort|cancel/i.test(message)?'cancelled'
    :/PRECONDITION_FAILED/.test(message)?'precondition-failed'
    :error?.name==='AssertionError'?'assertion-failed':'unclassified';
  return {schema:'cindy-desktop-driver-failure-v1',phase:/^[a-z][a-z0-9:-]{0,95}$/.test(phase??'')?phase:'unknown',reason,
    errorName:['Error','AssertionError','TimeoutError','AbortError','TypeError','ReferenceError'].includes(error?.name)?error.name:'Error',
    code:['ENOENT','EBUSY','EEXIST','ECONNREFUSED','ERR_ASSERTION','ABORT_ERR'].includes(error?.code)?error.code:null,
    messageSha256:createHash('sha256').update(message).digest('hex'),
    frames:[...stack.matchAll(/(?:^|[/\\])(desktop-workload(?:-[a-z]+)?|history-workload(?:-actions)?|candidate-ui|lifecycle-workload)\.mjs:(\d+):(\d+)/gm)].slice(0,8).map(m=>({file:m[1]+'.mjs',line:Number(m[2]),column:Number(m[3])})),
    rawTextRetained:false};
}

export { isCandidateMainPage };

const heapTerminalStatuses=new Set([
  'collected','zero-ambiguous','unsupported-field','invalid-value','debugger-busy','attach-failed',
  'command-failed','deadline','target-changed','closed','process-identity-unavailable',
]);

export async function waitForHeapBeforeDriver(file, env, pid, signal, timeoutMs=30000) {
  const deadline=performance.now()+timeoutMs;
  while (performance.now()<deadline) {
    signal?.throwIfAborted();
    const bytes=await fs.promises.readFile(file,'utf8').catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if (bytes!==null) {
      const receipt=JSON.parse(bytes);
      assert(receipt.mainPid===pid && receipt.runId===env.CINDY_PERFORMANCE_RUN_ID &&
        receipt.buildId===env.CINDY_PERFORMANCE_BUILD_ID && receipt.scenarioId==='idle-login' &&
        receipt.windowId==='startup' && Number.isInteger(receipt.webContentsId) && receipt.webContentsId>0 &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(receipt.probeId) &&
        receipt.ownDebuggerReleased===true && heapTerminalStatuses.has(receipt.status) &&
        Number.isFinite(receipt.probeWallMs) && receipt.probeWallMs>=0, 'Unbound renderer heap probe handoff');
      return receipt;
    }
    await delay(100,undefined,{signal});
  }
  throw Error('No settled renderer heap probe before automation CDP; inspect the candidate package and D01 source');
}

// Same transport is used for the read-only PID handshake and all later UI actions.
export async function connectProfileBrowser({
  profile, exe, processIdentity, marker, signal, connect,
  read = fs.promises.readFile, inspect = inspectOwner, identify = ownedProcessIdentity, wait = delay,
  now = () => performance.now(), timeoutMs = 30000,
}) {
  const deadline = now() + timeoutMs;
  const file = path.join(profile, 'DevToolsActivePort');
  let lastBusy = false;
  while (now() < deadline) {
    signal?.throwIfAborted();
    let raw;
    try {
      raw = await read(file, 'utf8');
      lastBusy = false;
    } catch (error) {
      if (!['ENOENT', 'EBUSY'].includes(error.code)) throw error;
      lastBusy = error.code === 'EBUSY';
    }
    const record = raw?.trim().match(/^(\d{1,5})\r?\n(\/devtools\/browser\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i);
    if (record && +record[1] > 0 && +record[1] <= 65535) {
      const owner = {mainPid:processIdentity.pid, mainCreatedUtc:processIdentity.createdUtc,
        exePath:exe, profileDir:profile, cdpPort:+record[1]};
      const os = await inspect(owner, {waitingForPort:true});
      // Process reuse or different switches are terminal. A stale port may still rotate.
      if (checkProfilePortOwner(owner, os, marker && '--cindy-benchmark-marker=' + marker)) {
        signal?.throwIfAborted();
        const remaining = deadline - now();
        if (remaining <= 0) break;
        let browser, cdp, accepted = false;
        try {
          try {
            browser = await connect('ws://127.0.0.1:' + owner.cdpPort + record[2], Math.min(1000, remaining));
            cdp = await matchingBrowserSession(browser, owner.mainPid, deadline - now());
          } catch {
            // Chromium can rotate its socket after the OS listener inspection.
            signal?.throwIfAborted();
          }
          if (cdp && now() < deadline) {
            assert.deepEqual(await identify(owner.mainPid, {exe, profile}), processIdentity,
              'Candidate process generation changed during CDP handshake');
            signal?.throwIfAborted();
            if (now() >= deadline) break;
            accepted = true;
            return {browser, cdp};
          }
        } finally {
          if (browser && !accepted) await browser.close();
        }
      }
    }
    if (now() < deadline) await wait(Math.min(250, deadline - now()), undefined, {signal});
  }
  if (lastBusy) throw Object.assign(Error('Candidate DevTools port file remained busy until deadline'), {code:'EBUSY'});
  throw Error('Candidate CDP ownership handshake timed out');
}

async function matchingBrowserSession(browser, pid, remainingMs) {
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const session = await browser.newBrowserCDPSession();
        const {processInfo} = await session.send('SystemInfo.getProcessInfo');
        const browsers = processInfo.filter(item => item.type === 'browser');
        return browsers.length === 1 && browsers[0].id === pid ? session : null;
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('CDP PID handshake timed out')), Math.min(1000, Math.max(1, remainingMs)));
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function runUi(options) {
  options.signal?.throwIfAborted();
  const id=options.id??randomUUID();
  return withDelivery({root:options.base,runId:id,sceneId:options.mode,...options.deliveryOwner,kind:'real-ui/'+options.mode},
    async ()=>{
      let spawned,phase='candidate-start';
      try {return await runUiCall({...options,id,onStage:value=>{phase=value;options.onStage?.(value);},onSpawn:child=>{spawned=child;options.onSpawn?.(child);}});}
      catch(error) {
        try{saveDeliveredJson(options.base,id+'-failure-'+randomUUID()+'.json',desktopFailureReceipt(error,phase));}catch{/* Preserve the original failure even if evidence storage itself failed. */}
        if(spawned && spawned.exitCode===null && spawned.signalCode===null) {
          try{await stopOwnedDesktopChild(spawned);}catch{/* Keep the original UI failure; the owned reopen guard records unconfirmed cleanup. */}
        }
        throw error;
      }
    });
}
async function runUiCall({ base, repo, manifest, source, mode, id, ownedHome, deliveryOwner, onPage, focusOnOpen=true,onSpawn,onStage=()=>{},prepareOwnedServices=false,historyRows=1800,sessionCount=1,signal,prepareProfile,idleLoginHeapOnce=false,privateMemoryDiagnostics=false }) {
  assert(path.isAbsolute(base) && path.isAbsolute(manifest));
  const build = JSON.parse(fs.readFileSync(manifest));
  const exe = path.join(build.packageDir, 'Cindy.exe');
  const { chromium } = createRequire(path.join(repo, 'package.json'))('playwright-core');
  assert(
    [
      'open',
      'status',
      'close',
      'turn',
      'begin',
      'open-local',
      'history',
      'buddy',
      'update',
      'buddy-open',
      'stream',
      'cancel',
      'idle',
      'history-cycles',
      'resource-turn',
      'scroll-input',
    ].includes(mode),
  );
  assert(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id));
  fs.mkdirSync(base, { recursive: true });
  const work = path.resolve(base, '../work');
  fs.mkdirSync(work, { recursive: true });
  const home = ownedHome ?? path.join(work, id),
    profile = path.join(home, 'profile');
  const save = (name,data)=>saveDeliveredJson(base,id+'-'+name+'.json',data);
  const sha = async (file) => {
    const hash = createHash('sha256');
    for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
    return hash.digest('hex');
  };
  const passive=preparePassiveDisplay({repo,build,ownedHome,base,id,scene:deliveryOwner?.sceneId,mode});
  let pid, processIdentity, marker;
  if (mode === 'open' || mode === 'open-local') {
    assert.equal(await sha(exe), build.exeSha256);
    assert.equal(await sha(path.join(build.packageDir, 'resources/app.asar')), build.asarSha256);
    fs.mkdirSync(home,{recursive:!!ownedHome});
    const env = {};
    for (const key of [
      'PATH',
      'SystemRoot',
      'windir',
      'SystemDrive',
      'ComSpec',
      'PATHEXT',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramW6432',
      'ProgramData',
      'NUMBER_OF_PROCESSORS',
      'PROCESSOR_ARCHITECTURE',
      'USERNAME',
      'USERDOMAIN',
      'OS',
    ])
      if (process.env[key]) env[key] = process.env[key];
    Object.assign(env, {
      ...collectionEnvironment({candidateBuild:build,collectionRequired:true,idleLoginHeapOnce:mode==='open' && idleLoginHeapOnce}),
      ...(passive?{CINDY_STDIO_LEFT_REQUEST:id,XDT_DISABLE_GLOBAL_SHORTCUTS:'1',
        CINDY_STDIO_LEFT_CENTER:JSON.stringify(passive.target)}:{}),
      HOME: home,
      USERPROFILE: home,
      HERMES_HOME: path.join(home, '.hermes'),
      OPENCLAW_STATE_DIR: path.join(home, '.openclaw'),
      CINDY_PI_REQUEST_DIAGNOSTICS: '1',
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      TMP: path.join(home, 'temp'),
      TEMP: path.join(home, 'temp'),
    });
    for (const folder of [profile, env.APPDATA, env.LOCALAPPDATA, env.TEMP])
      fs.mkdirSync(folder, { recursive: true });
    if (mode === 'open-local') {
      const core = await import(
        (await import('node:url')).pathToFileURL(
          path.join(repo, 'apps/desktop/scripts/performance-benchmark/suite-test-profile.mjs'),
        )
      );
      assert(source, 'Anonymous local mode requires an accepted local test-profile receipt');
      await core.restoreTestProfile(source, build, profile);
    }
    if(privateMemoryDiagnostics){
      assert(mode==='open-local' && !ownedHome,'Private memory diagnostics require a new anonymous candidate home');
      env.CINDY_PERFORMANCE_PRIVATE_MEMORY='1';
      env.CINDY_PERFORMANCE_PRIVATE_MEMORY_DIR=path.join(home,'private-main-memory');
    }
    if(prepareProfile){onStage('candidate-profile-prepare');await prepareProfile({profile,build});signal?.throwIfAborted();}
    marker = 'suite-' + id;
    const child = spawn(
      exe,
      [
        ...(passive?['--cindy-stdio-left-main-v1='+id]:[]),
        '--no-protocol-registration',
        '--user-data-dir=' + profile,
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        '--cindy-benchmark-marker=' + marker,
      ],
      { env, cwd: home, detached: true, stdio: 'ignore' },
    );
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    pid = child.pid;
    onSpawn(child);
    child.unref();
    processIdentity=await ownedProcessIdentity(pid,{exe,profile});
    save('launch', {
      id,
      pid,
      processIdentity,
      marker,
      ...(passive?{passiveDisplay:passive}:{}),
      mode,
      privateMemoryDiagnostics:privateMemoryDiagnostics===true,
      exe,
      manifest,
      exeSha256: build.exeSha256,
      asarSha256: build.asarSha256,
      collectionDeliveryDirectory: env.CINDY_PERFORMANCE_DELIVERY_DIR??null,
      collectionSourceDirectory: env.CINDY_PERFORMANCE_SOURCE_DIR??null,
      ...(ownedHome?{accountHome:home}:{}),
      startedUtc: new Date().toISOString(),
    });
    if (env.CINDY_PERFORMANCE_RENDERER_HEAP_BEFORE_DRIVER === '1') {
      onStage('candidate-heap-before-driver');
      const file = path.join(env.CINDY_PERFORMANCE_SOURCE_DIR,'heap-probe-settled.json');
      const receipt = await waitForHeapBeforeDriver(file, env, pid, signal);
      save('heap-before-driver', receipt);
    }
  } else {
    const launch = JSON.parse(fs.readFileSync(path.join(base, id + '-launch.json')));
    assert.equal(launch.passiveDisplay?.binding,passive?.binding,'Active window policy differs from launch');
    assert.equal(launch.exe, exe);
    assert.equal(launch.asarSha256, build.asarSha256);
    pid = launch.pid;
    marker = launch.marker;
    if (marker !== undefined) assert.equal(marker, 'suite-' + id);
    processIdentity=launch.processIdentity;
    assert.equal(processIdentity.pid, pid, 'Launch process identity does not match its PID');
  }
  onStage('candidate-cdp-connect');
  const { browser, cdp } = await connectProfileBrowser({
    profile, exe, processIdentity, marker, signal,
    connect: (endpoint, timeout) => chromium.connectOverCDP(endpoint, { timeout }),
  });
  const abortPage=()=>{void browser.close().catch(()=>{});};
  signal?.addEventListener('abort',abortPage,{once:true});
  try {
    signal?.throwIfAborted();
    if (mode === 'close') {
      onStage('candidate-owned-quit');
      const cursor=await candidateQuitLogCursor(profile);
      const native=await waitOwnedWindowsExit(processIdentity,exe,()=>{
        void cdp.send('Browser.close').catch(()=>{}); // CDP may disconnect before acknowledging the request.
      });
      const receipt={id,pid,processInstanceId:processIdentity.processInstanceId,createdUtc:processIdentity.createdUtc,
        ...classifyCandidateQuit(pid,native,await candidateQuitLogSuffix(cursor))};
      save('close-'+randomUUID(),receipt);
      assert(receipt.released===true,'Natural candidate shutdown and OS exit were not both confirmed');
      return receipt;
    }
    await cdp.detach();
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      signal?.throwIfAborted();
      const candidates = browser
        .contexts()
        .flatMap((c) => c.pages())
        .filter(p=>isCandidateMainPage(p.url(),build.packageDir));
      assert(candidates.length<=1,'Ambiguous candidate main pages');page=candidates[0];
      if (!page) await delay(250);
    }
    assert(page, '未找到候选包主界面');onStage('candidate-shell');
    if(passive){
      registerPassivePage(page);
      await page.waitForFunction(()=>document.visibilityState==='visible',null,{timeout:10000});
      const revealFile=path.join(profile,'stdio-left-'+id+'.json');
      const deadline=performance.now()+10000;
      while(!fs.existsSync(revealFile) && performance.now()<deadline)await delay(100);
      const reveal=JSON.parse(fs.readFileSync(revealFile,'utf8'));
      assert(reveal.pid===pid && reveal.binding===id && reveal.visible && !reveal.focused && !reveal.focusable,
        'Failed owned left-screen reveal');
      const native=nativePassiveReceipt({identity:processIdentity,exe});
      save('passive-window-'+randomUUID(),{reveal,native});
      assert(native.eligible,'Native window outside dedicated left-display contract');
    }
    await page.waitForFunction(()=>typeof window.electronAPI?.localDb?.sessions?.get==='function'&&typeof window.electronAPI?.maker?.listProviders==='function',null,{timeout:15000});
    save('page-selection-'+randomUUID(),{selectedHash:new URL(page.url()).hash,mainBridgeConfirmed:true,pages:browser.contexts().flatMap(c=>c.pages()).map(p=>{const u=new URL(p.url());return {protocol:u.protocol,hash:u.hash,queryKeys:[...u.searchParams.keys()],selected:p===page,mainUrlMatches:isCandidateMainPage(p.url(),build.packageDir)};})});
    const postpone=page.getByRole('alertdialog',{name:/^(Cindy 上次意外退出了|Cindy 上次意外結束了|Cindy exited unexpectedly)$/})
      .getByRole('button',{name:/^(暂不处理|暫不處理|Not now)$/});
    if(await postpone.isVisible())await postpone.click({timeout:5000});
    const login = page.getByTestId('login-stage'),
      editor = page.locator('[data-chat-input-root] [contenteditable=true]:visible');
    if (mode.startsWith('open')) await login.or(editor).or(page.locator('button[title="新任务"]:visible,button[aria-label="新任务"]:visible'))
      .or(page.getByRole('alertdialog',{name:/^(继续上次中断的任务|繼續上次中斷的任務|Resume interrupted sessions)$/}))
      .first().waitFor({ timeout: 45000 });
    if(prepareOwnedServices){
      onStage('candidate-services');
      save('owned-services-ready',await waitForOwnedServices(profile));signal?.throwIfAborted();
      await waitForPageReceipt(page,async()=>{try{const [sessions,providers]=await Promise.all([window.electronAPI.localDb.sessions.list(1,'active'),window.electronAPI.maker.listProviders()]);return Array.isArray(sessions)&&Array.isArray(providers?.providers);}catch{return false;}},null,{signal,timeoutMs:60000});
      onStage('candidate-welcome');save('welcome-setup',await dismissWelcome(page));
    }
    const state = {
      environment:await captureJourneyPageEnvironment(page),
      id,
      pid,
      processIdentity,
      loginVisible: await login.isVisible(),
      editorVisible: await editor.first().isVisible(),
    };
    if (mode.startsWith('open')) {
      if(focusOnOpen && !passive) await page.bringToFront();
      if(!state.loginVisible)Object.assign(state,await captureStartupObservation({page,browser,processIdentity,profile,build,exe,signal}));
      save('screen', state);
    }
    if(onPage){onStage('candidate-page-callback');return await onPage({page,browser,profile,editor,state});}
    if (['history', 'buddy', 'update', 'buddy-open'].includes(mode)) {
      const launch = JSON.parse(fs.readFileSync(path.join(base, id + '-launch.json')));
      assert.equal(launch.mode, 'open-local', 'Synthetic data belongs in anonymous candidate only');
      const { run } = await import('./navigation.mjs');
      await run({ mode, page, profile, save, base, id,historyRows,sessionCount });
    }
    if (['stream', 'cancel', 'resource-turn'].includes(mode)) {
      const { run } = await import('./live-turn.mjs');
      const { recordTurn } = await import('./task-trace.mjs');
      const perform = () =>
        run({ page, repo, mode: mode === 'resource-turn' ? 'stream' : mode, save, editor });
      if (mode === 'resource-turn') {
        const { resourceWindow } = await import('./resource-window.mjs');
        await recordTurn({ page, profile, save }, () =>
          resourceWindow({ page, browser, save }, perform),
        );
      } else await recordTurn({ page, profile, save }, perform);
    }
    if (mode === 'history-cycles') {
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(base, id + '-launch.json'))).mode,
        'open-local',
      );
      const { cycles } = await import('./history-cycles.mjs');
      await cycles({ page, base, id, save });
    }
    if (mode === 'idle') {
      const { sampleIdle } = await import('./desktop-samples.mjs');
      await sampleIdle({ page, browser, save });
    }
    if (mode === 'scroll-input') {
      const { scrollInput } = await import('./desktop-samples.mjs');
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(base, id + '-launch.json'))).mode,
        'open-local',
      );
      const seeds = fs.readdirSync(base).filter((f) => f.startsWith(id + '-seed-'));
      await scrollInput({
        page,
        save,
        seed: JSON.parse(fs.readFileSync(path.join(base, seeds.at(-1)))),
      });
    }
    if (mode === 'begin') {
      const welcome = page.getByRole('dialog').filter({ hasText: '欢迎使用 Cindy' });
      await welcome
        .getByRole('button', { name: /^(开始|下一步|完成|开始使用|开始第一个任务)$/ })
        .click({ timeout: 5000 });
    }

    if (mode === 'turn') {
      assert(state.editorVisible && !state.loginVisible, '请先在此包登录并打开空白新聊天');
      assert.equal(await editor.count(), 1);
      assert.equal(
        await page.locator('[role=dialog]:visible').count(),
        0,
        'Finish onboarding first',
      );
      const previous = (await editor.innerText()).trim();
      assert(
        !previous ||
          /^只回复下面字符串倒序后的结果，不要调用工具或添加解释。CINDY-[0-9a-f-]{36}$/.test(
            previous,
          ),
        'Composer contains another draft',
      );
      const marker = randomUUID(),
        expected = 'OK' + marker.slice(0, 8);
      const prompt =
        '请直接把大写字母 OK 和 ' +
        marker.slice(0, 8) +
        ' 拼接并输出。只输出拼接结果，不使用工具。';

      // The expected answer does not occur in the prompt.
      assert(!prompt.includes(expected));
      await editor.fill(prompt);
      await page.evaluate((expected) => {
        const events = new Map();
        const stats = {};
        let matched = null;
        const off = window.electronAPI.maker.onEvent(({ event: e, persistId, sessionId }) => {
          if (
            !e ||
            !persistId ||
            !sessionId ||
            e.turnScope === 'background' ||
            e.hostProjection ||
            e.runtimeRecovery
          )
            return;
          stats[e.type] = (stats[e.type] || 0) + 1;
          if (e.type !== 'text' || typeof e.data?.text !== 'string') return;
          const key = sessionId + '/' + persistId;
          const obj = events.get(key) ?? { tail: '', times: [], engine: e.source };
          const str = (e.data.isFullText ? '' : obj.tail) + e.data.text;
          if (e.data.text && !e.data.isFullText && !e.data.isFinal)
            obj.times.push(performance.now());
          obj.tail = str.slice(-expected.length);
          if (str.includes(expected)) matched = { key, obj, persistId };
          events.set(key, obj);
        });
        const proof = { start: null, dom: null };
        const button = document.querySelector(
          '[data-chat-input-root] button[aria-label="发送消息"]',
        );
        if (!button) throw Error('Missing send control');
        button.addEventListener('click', () => (proof.start = performance.now()), {
          capture: true,
          once: true,
        });
        const observe = () => {
          if (!matched || proof.dom !== null) return;
          const row = [...document.querySelectorAll('[data-message-client-id]')].find(
            (r) => r.dataset.messageClientId === matched.persistId,
          );
          const p = [...(row?.querySelectorAll('p') ?? [])].find(
            (n) => n.textContent.trim() === expected,
          );
          if (!p) return;
          const r = p.getBoundingClientRect();
          if (
            document.visibilityState === 'visible' &&
            r.width > 0 &&
            r.height > 0 &&
            r.top < innerHeight &&
            r.bottom > 0
          )
            proof.dom = performance.now();
        };
        const observer = new MutationObserver(observe);
        observer.observe(document.body, { childList: true, characterData: true, subtree: true });
        window.__usageFinish = () => {
          observe();
          observer.disconnect();
          off();
          delete window.__usageFinish;
          return {
            start: proof.start,
            dom: proof.dom,
            engine: matched?.obj.engine ?? null,
            matched: !!matched,
            deltaTimes: matched?.obj.times ?? [],
            eventCounts: stats,
          };
        };
      }, expected);
      const startedUtc = new Date().toISOString();
      await page.getByRole('button', { name: '发送消息', exact: true }).click({ timeout: 7000 });
      let visible = false;
      try {
        await page
          .locator('[data-message-client-id] p')
          .filter({ hasText: expected })
          .first()
          .waitFor({ state: 'visible', timeout: 90000 });
        visible = true;
      } finally {
        const observation = await page.evaluate(() => window.__usageFinish());
        save('attempt-' + marker, {
          id,
          pid,
          startedUtc,
          expected,
          visible,
          observation,
          scope: 'candidate UI, send click to exact marker paragraph in matching engine event row',
          routeEvidence: 'upstream model route not independently attested',
        });
      }
    }
    if (mode !== 'status')
      save('driver-' + randomUUID(), {
        mode,
        session: id,
        files: await Promise.all(
          [
            'candidate-ui.mjs',
            'navigation.mjs',
            'desktop-samples.mjs',
            'live-turn.mjs',
            'task-trace.mjs',
            'resource-window.mjs',
            'history-cycles.mjs',
          ].map(async (name) => ({
            name,
            sha256: await sha(fileURLToPath(new URL(name, import.meta.url))),
          })),
        ),
      });
    return state;
  } finally {
    signal?.removeEventListener('abort',abortPage);
    if (browser.isConnected() && mode !== 'close') await browser.close();
  }
}
