import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  powerMonitor,
  screen,
} from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createComputerMcpServer } from '@cindy/mcps/computer';
import { cleanupComputerDriverSession, getComputerMcpDeps, USER_INPUT_ACTIVE_WINDOW_MS } from '../mcp-integrations/computer.desktop.js';
import { createLogger } from '../logger.js';
import { windowStateElements } from './windowStateElements.js';
import { runFolderPickerWheelSmoke } from './folderPickerWheelSmoke.js';

const logger = createLogger('computer-use-smoke');
let started = false;
const cursorGoalDemo = process.env.CINDY_CUA_SMOKE === 'cursor-goal';
const desktopPointerSmoke = process.env.CINDY_CUA_SMOKE === 'desktop-pointer';
const requested =
  !app.isPackaged &&
  process.env.XDT_ISOLATED === '1' &&
  (process.env.CINDY_CUA_SMOKE === '1' || cursorGoalDemo || desktopPointerSmoke);

export async function runComputerUseSmokeIfRequested(mainWindow?: BrowserWindow): Promise<void> {
  if (!started && !app.isPackaged && process.env.XDT_ISOLATED === '1'
    && process.env.XDT_UI_MOCK === '1' && process.env.CINDY_CUA_SMOKE === 'folder-picker'
    && mainWindow) {
    started = true;
    await runFolderPickerWheelSmoke(mainWindow);
    return;
  }
  if (started || !requested) return;
  started = true;
  const sessionId = `cua-smoke-${randomUUID()}`;
  const checks: string[] = [];
  let currentStep = 'setup';
  let root: string | undefined;
  let window: BrowserWindow | undefined;
  let client: Client | undefined;
  let server: ReturnType<typeof createComputerMcpServer> | undefined;
  const report: Record<string, unknown> = { ok: false, checks, pid: process.pid };
  const check = (condition: unknown, message: string) => {
    if (!condition) throw new Error(message);
    checks.push(message);
  };
  const waitForIdle = async () => {
    currentStep = 'wait for native input to settle';
    const idleDeadline = Date.now() + 10_000;
    while (powerMonitor.getSystemIdleTime() * 1000 < USER_INPUT_ACTIVE_WINDOW_MS) {
      if (Date.now() >= idleDeadline) throw new Error('Native input did not settle before the next capture');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  try {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-cua-smoke-'));
    if (process.platform === 'darwin') {
      const { stdout } = await promisify(execFile)(
        '/usr/sbin/ioreg',
        ['-l', '-n', 'Root', '-d', '1'],
        { timeout: 5000 },
      );
      if (/"IOConsoleLocked"\s*=\s*Yes/.test(stdout))
        throw new Error('macOS desktop is locked. Unlock it and rerun the isolated smoke.');
    }
    app.setAccessibilitySupportEnabled(true);
    window = new BrowserWindow({
      width: 680,
      height: 440,
      show: false,
      title: 'Cindy Computer Use Smoke',
      webPreferences: {
        partition: sessionId,
        sandbox: true,
        contextIsolation: true,
        webSecurity: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        plugins: false,
        navigateOnDragDrop: false,
        webviewTag: false,
      },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    const script = `document.getElementById('increment').addEventListener('click',()=>{const n=document.getElementById('count');n.textContent=String(Number(n.textContent)+1);const b=document.getElementById('increment');b.textContent='Smoke clicked once';b.disabled=true})`;
    const hash = createHash('sha256').update(script).digest('base64');
    await window.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><title>Cindy Computer Use Smoke</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'"></head><body><h1>Computer Use regression fixture</h1><label for="message">Smoke message</label><textarea id="message" aria-label="Smoke message"></textarea><button id="increment">Increment smoke count</button><output id="count">0</output>${desktopPointerSmoke ? '<p><input id="desktop-drag" aria-label="Desktop drag" type="range" min="0" max="100" value="0"></p>' : ''}<script>${script}</script></body></html>`)}`,
    );
    window.showInactive();
    server = createComputerMcpServer(getComputerMcpDeps({ isComputerUseEnabled: () => true }), {
      sessionId,
      getSessionContext: () => ({ sessionId, agentKind: 'computer-smoke', workingDir: root! }),
    });
    client = new Client({ name: 'cindy-cua-smoke', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
      currentStep = name;
      const result = await client!.callTool(
        { name: 'call_tool', arguments: { name, args } },
        undefined,
        { signal, timeout: 60_000 },
      );
      const first = (result.content as Array<{ text?: string }>)[0];
      const payload = JSON.parse(first?.text ?? '{}') as Record<string, any>;
      report.lastResult = {
        ok: payload.ok,
        errorCode: payload.errorCode,
        outcome: payload.outcome,
        effect: payload.data?.effect,
        status: payload.data?.status,
        message: payload.data?.message,
      };
      if (name === 'verify_state') report.verification = payload.data;
      return payload;
    };
    if (desktopPointerSmoke) {
      window.show();
      window.focus();
      const rect = await window.webContents.executeJavaScript(`(() => {
        const r = document.getElementById('increment').getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2};
      })()`);
      const content = window.getContentBounds();
      const display = screen.getPrimaryDisplay().bounds;
      check(content.x >= display.x && content.y >= display.y
        && content.x + content.width <= display.x + display.width
        && content.y + content.height <= display.y + display.height, 'fixture is inside primary display');
      const captureArgs = { max_image_dimension: 1600 };
      const capture = await call('get_desktop_state', { ...captureArgs, session_goal: 'Test desktop pointer' });
      check(capture.ok && capture.data?.capture_id, 'desktop capture returns a credential');
      check((await fs.stat(capture.data.screenshot_file_path)).size > 0, 'generated desktop screenshot is readable');
      const pointer = {
        target: { kind: 'desktop', display_id: 'primary' },
        capture_id: capture.data.capture_id,
        delivery_mode: 'foreground',
        x: (content.x + rect.x - display.x) * capture.data.screenshot_width / display.width,
        y: (content.y + rect.y - display.y) * capture.data.screenshot_height / display.height,
      };
      const fresh = await call('get_desktop_state', captureArgs);
      check(fresh.ok && fresh.data?.capture_id !== capture.data.capture_id, 'new desktop capture replaces the credential');
      check(!await fs.stat(capture.data.screenshot_file_path).then(() => true, () => false),
        'superseded desktop screenshot is removed');
      const stale = await call('click', pointer);
      check(!stale.ok, 'old desktop capture is refused');
      check(await window.webContents.executeJavaScript("document.getElementById('count').textContent") === '0', 'refused capture sent no click');
      const clicked = await call('click', { ...pointer, capture_id: fresh.data.capture_id });
      check(clicked.ok, 'fresh desktop click is delivered');
      check(await window.webContents.executeJavaScript("document.getElementById('count').textContent") === '1', 'desktop click reached own fixture exactly once');
      await waitForIdle();
      const after = await call('get_desktop_state', captureArgs);
      check(after.ok, 'desktop can be observed after input');
      const slider = await window.webContents.executeJavaScript(`(() => {
        const r = document.getElementById('desktop-drag').getBoundingClientRect();
        return {x:r.x+8,y:r.y+r.height/2,right:r.right-8};
      })()`);
      const dragged = await call('drag', {
        target: pointer.target, capture_id: after.data.capture_id, delivery_mode: 'foreground',
        from_x: (content.x + slider.x - display.x) * after.data.screenshot_width / display.width,
        from_y: (content.y + slider.y - display.y) * after.data.screenshot_height / display.height,
        to_x: (content.x + slider.right - display.x) * after.data.screenshot_width / display.width,
        to_y: (content.y + slider.y - display.y) * after.data.screenshot_height / display.height,
        duration_ms: 500,
      });
      check(dragged.ok, 'desktop drag is delivered');
      check(Number(await window.webContents.executeJavaScript("document.getElementById('desktop-drag').value")) >= 80,
        'desktop drag moved own slider to the far end');
      await cleanupComputerDriverSession(sessionId);
      check(!await fs.stat(after.data.screenshot_file_path).then(() => true, () => false),
        'session cleanup removes the last generated desktop screenshot');
      const exportPath = path.join(root, 'exported-desktop.png');
      const exported = await call('get_desktop_state', { ...captureArgs, screenshot_out_file: exportPath });
      check(exported.ok, 'explicit desktop screenshot export succeeds');
      await cleanupComputerDriverSession(sessionId);
      check((await fs.stat(exportPath)).size > 0, 'session cleanup preserves explicit desktop exports');
      report.ok = true;
      report.mode = 'desktop-pointer';
      return;
    }
    if (cursorGoalDemo) {
      let previousSession: unknown;
      for (let step = 0; step < 12 && !window.isDestroyed(); step += 1) {
        const bounds = window.getContentBounds();
        const moved = await call('move_cursor', {
          x: bounds.x + 160 + (step % 3) * 140,
          y: bounds.y + 220,
          ...(step === 0 ? { session_goal: 'Test cursor goal' } : {}),
        });
        check(moved.ok, `cursor demo move ${step + 1} succeeded`);
        const state = await call('get_agent_cursor_state', {});
        check(state.ok, `cursor demo state ${step + 1} available`);
        report.cursorState = state.data;
        if (step === 0) {
          previousSession = state.data?.session;
          check(
            typeof previousSession === 'string' && previousSession.startsWith('Test cursor goal'),
            'native cursor session starts with the run goal',
          );
        } else check(state.data?.session === previousSession, 'cursor session remains stable');
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            window?.removeListener('closed', done);
            resolve();
          };
          const timer = setTimeout(done, 10_000);
          window!.once('closed', done);
          if (window!.isDestroyed()) done();
        });
      }
      report.ok = true;
      return;
    }
    const catalog = await call('list_windows', {
      pid: process.pid,
      session_goal: 'Test computer controls',
    });
    const target = catalog.data?.windows?.find(
      (item: { title?: string }) => item.title === 'Cindy Computer Use Smoke',
    );
    check(target && Number.isInteger(target.window_id), 'own fixture window discovered');
    const targetArgs = { pid: process.pid, window_id: target.window_id };
    let state = await call('get_window_state', { ...targetArgs, include_screenshot: false });
    for (
      let attempt = 0;
      attempt < 10 &&
      !windowStateElements(state.data).some(
        (item) => item.role === 'AXTextArea' && item.label === 'Smoke message',
      );
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      state = await call('get_window_state', { ...targetArgs, include_screenshot: false });
    }
    check(
      state.ok &&
        !state.data?.screenshot &&
        !state.data?.screenshot_path &&
        !state.data?.screenshot_out_file,
      'text observation excludes screenshot',
    );
    const elements = windowStateElements(state.data);
    report.observationSummary = {
      keys: Object.keys(state.data ?? {}),
      element_count: state.data?.element_count,
      degraded_reason: state.data?.degraded_reason,
      roles: elements.slice(0, 12).map((item) => item.role),
      window_id: target.window_id,
    };
    report.fixtureElements = elements.filter(
      (item) => item.label === 'Smoke message' || item.label === 'Increment smoke count',
    );
    const input = elements.find(
      (item) => item.role === 'AXTextArea' && item.label === 'Smoke message',
    );
    let button = elements.find(
      (item) => item.role === 'AXButton' && item.label === 'Increment smoke count',
    );
    check(input?.element_token && button?.element_token, 'opaque element tokens available');
    const value = 'Cindy smoke 中文🙂\n第二行 123\n'.repeat(30);
    const set = await call('set_value', {
      ...targetArgs,
      element_token: input!.element_token,
      value,
    });
    check(set.ok, 'set_value dispatched successfully');
    if (set.outcome?.status === 'unknown') {
      check(
        set.postcheck?.ok && set.postcheck.tool === 'get_window_state',
        'unknown input receives one state postcheck',
      );
      if (set.postcheck.reusable_snapshot === true) {
        const snapshot = set.postcheck.data?.snapshot_id;
        check(typeof snapshot === 'string' && snapshot.length > 0, 'stable rows carry a snapshot');
        const staleText = await call('set_value', {
          ...targetArgs,
          element_token: `${snapshot}:${input!.element_token!.split(':').at(-1)}`,
          value: 'stale input',
        });
        check(staleText.errorCode === 'STALE_SNAPSHOT', 'carried rows cannot authorize text input');
      } else {
        check(set.postcheck.reusable_snapshot === false && !set.postcheck.data?.snapshot_id,
          'automatic observation without stable rows is evidence only');
      }
    }
    check(
      (await window.webContents.executeJavaScript('document.getElementById("message").value')) ===
        value,
      'independent DOM confirms exact input',
    );
    state = await call('get_window_state', { ...targetArgs, include_screenshot: false });
    button = windowStateElements(state.data).find(
      (item) => item.role === 'AXButton' && item.label === 'Increment smoke count',
    );
    check(state.ok && button?.element_token, 'fresh button token obtained after input');
    const click = await call('click', {
      ...targetArgs,
      element_token: button!.element_token,
      delivery_mode: 'background',
    });
    check(click.ok, 'background click dispatched successfully');
    check(
      (await window.webContents.executeJavaScript(
        'document.getElementById("count").textContent',
      )) === '1',
      'independent DOM confirms exactly one click',
    );
    const textVerification = await call('verify_state', {
      ...targetArgs,
      expect: [
        {
          element: {
            selector: { role: 'AXTextArea', label_contains: 'Smoke message' },
            value_equals: value,
          },
        },
      ],
      timeout_ms: 2000,
    });
    check(
      !textVerification.ok && textVerification.outcome?.status === 'unknown',
      'untrusted web value is not reported as verified',
    );
    const verified = await call('verify_state', {
      ...targetArgs,
      expect: [{ window: { exists: true } }],
      timeout_ms: 2000,
    });
    check(
      verified.ok && verified.outcome?.status === 'confirmed',
      'bounded window existence verification satisfied',
    );
    const stale = await call('click', { ...targetArgs, element_token: button!.element_token });
    check(stale.errorCode === 'STALE_SNAPSHOT', 'verification invalidates old element credentials');
    check(
      (await window.webContents.executeJavaScript(
        'document.getElementById("count").textContent',
      )) === '1',
      'stale action never reaches fixture',
    );
    const imagePath = path.join(root, 'window.png');
    const imageState = await call('get_window_state', {
      ...targetArgs,
      include_screenshot: true,
      screenshot_out_file: imagePath,
    });
    check(
      imageState.ok && (await fs.stat(imagePath)).size > 0,
      'explicit screenshot written inside temporary workspace',
    );
    const controller = new AbortController();
    controller.abort();
    await call('click', { ...targetArgs, x: 1, y: 1 }, controller.signal).then(
      () => {
        throw new Error('pre-cancelled action unexpectedly returned');
      },
      () => checks.push('pre-cancelled action rejected'),
    );
    check(
      (await window.webContents.executeJavaScript(
        'document.getElementById("count").textContent',
      )) === '1',
      'cancelled action leaves fixture unchanged',
    );
    await window.webContents.executeJavaScript('document.getElementById("message").value = ""');
    state = await call('get_window_state', { ...targetArgs, include_screenshot: false });
    const freshInput = windowStateElements(state.data).find(
      (item) => item.role === 'AXTextArea' && item.label === 'Smoke message',
    );
    check(freshInput?.element_token, 'fresh input token available for native typing');
    const typedValue = '原生输入测试🙂\n第二行内容';
    const typed = await call('type_text', {
      ...targetArgs,
      element_token: freshInput!.element_token,
      text: typedValue,
      delivery_mode: 'foreground',
      postcondition: [
        {
          element: {
            selector: { role: 'AXTextArea', label_contains: 'Smoke message' },
            value_equals: typedValue,
          },
        },
      ],
    });
    const actualTypedValue = await window.webContents.executeJavaScript(
      'document.getElementById("message").value',
    );
    const nativeTypingPassed =
      typed.postcheck?.tool === 'verify_state' &&
      typed.outcome?.status === 'unknown' &&
      actualTypedValue === typedValue;
    report.nativeTyping = {
      errorCode: typed.errorCode,
      message: typed.data?.message,
      expected: typedValue,
      actual: actualTypedValue,
      passed: nativeTypingPassed,
      postcheckTool: typed.postcheck?.tool,
      outcomeUnknown: typed.data?.outcome_unknown,
    };
    if (nativeTypingPassed)
      checks.push('bounded postcheck and independent DOM confirm multilingual native typing');
    let dragPassed = true;
    if (process.platform === 'darwin') {
      await window.webContents.executeJavaScript(
        '(()=>{const e=document.getElementById("message");e.value="abcdefghijklmno";e.setSelectionRange(0,0)})()',
      );
      const dragWindow = window;
      const dragArgs = async (phase: 'background' | 'foreground') => {
        const screenshot = path.join(root!, `drag-${phase}.png`);
        const capture = await call('get_window_state', {
          ...targetArgs,
          include_screenshot: true,
          screenshot_out_file: screenshot,
        });
        check(capture.ok && (await fs.stat(screenshot)).size > 0, `fresh window screenshot for ${phase} drag`);
        const rect = await dragWindow.webContents.executeJavaScript(
          '(()=>{const r=document.getElementById("message").getBoundingClientRect();return {x:r.x,y:r.y}})()',
        );
        const bounds = dragWindow.getBounds();
        const content = dragWindow.getContentBounds();
        const fromX = content.x - bounds.x + rect.x + 4;
        const fromY = content.y - bounds.y + rect.y + 10;
        return {
          ...targetArgs,
          from_x: fromX,
          from_y: fromY,
          to_x: fromX + 70,
          to_y: fromY,
          duration_ms: 400,
        };
      };
      const background = await call('drag', await dragArgs('background'));
      check(!background.ok && background.errorCode === 'background_unavailable',
        'macOS refuses a background drag on its own host window');
      check(await window.webContents.executeJavaScript(
        '(()=>{const e=document.getElementById("message");return e.selectionStart===0&&e.selectionEnd===0})()',
      ), 'refused drag leaves the selection unchanged');
      await waitForIdle();
      const drag = await call('drag', { ...await dragArgs('foreground'), delivery_mode: 'foreground' });
      check(
        drag.ok && drag.data?.effect !== 'refused',
        'macOS delivers an explicit foreground drag on its own host window',
      );
      dragPassed = await window.webContents.executeJavaScript(
        '(()=>{const e=document.getElementById("message");return e.selectionEnd>e.selectionStart})()',
      );
      report.drag = { passed: dragPassed, effect: drag.data?.effect, outcome: drag.outcome };
      if (dragPassed) checks.push('independent DOM confirms drag selection');
    }
    const missingApp = await call('launch_app', { name: `Cindy Smoke Missing ${sessionId}` });
    check(
      !missingApp.ok && missingApp.errorCode === 'APP_NOT_INSTALLED',
      'original app resolution error preserved',
    );
    check(
      missingApp.recovery?.target_selected === false,
      'unresolved app discovery never selects another app',
    );
    check(
      missingApp.recovery?.installed_discovery?.tool === 'list_apps',
      'failed app name receives installed-app discovery',
    );
    window.destroy();
    const missingWindow = await call('get_window_state', {
      ...targetArgs,
      include_screenshot: false,
    });
    check(
      !missingWindow.ok && missingWindow.recovery?.target_selected === false,
      'closed window is not silently retargeted',
    );
    check(
      missingWindow.recovery?.discovery?.tool === 'list_windows',
      'closed window receives fresh discovery',
    );
    check(nativeTypingPassed, 'native typing must pass before accepting the smoke');
    check(dragPassed, 'drag selection must pass before accepting the smoke');
    report.ok = true;
    delete report.lastResult;
    delete report.observation;
    delete report.fixtureElements;
    delete report.observationSummary;
    delete report.verification;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.step = currentStep;
  } finally {
    await client?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await cleanupComputerDriverSession(sessionId).catch(() => undefined);
    if (window && !window.isDestroyed()) window.destroy();
    if (root) await fs.rm(root, { recursive: true, force: true });
    const reportPath = path.join(app.getPath('userData'), 'computer-use-smoke.json');
    await fs
      .writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`)
      .catch((error: unknown) =>
        logger.warn('failed to write smoke report', { error: String(error) }),
      );
    logger.info('Computer Use smoke finished', {
      ok: report.ok,
      checks: checks.length,
      reportPath,
    });
  }
}
