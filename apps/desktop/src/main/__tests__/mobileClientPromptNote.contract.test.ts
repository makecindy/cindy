import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('注入接线(源码级守卫)', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/main/maker-ipc/makerSendTransaction.ts'),
    'utf8',
  );

  it('说明只进 wire payload,落库走 persistUserMessage.content', () => {
    expect(source).toContain(
      'deps.isMobileClientInvoke?.() === true || so.fromMobileClient === true',
    );
    expect(source).toContain('prependPrivateChatContext(withGoalInactiveNote as HandoffWireMessage, replyQuoteNote, sessionId, deps.prepareSendUserMessage)');
    expect(source).toContain('prependNoteToWireUserMessage(withReplyQuoteNote as HandoffWireMessage, messageSourceNote)');
    expect(source).toContain("prependNoteToWireUserMessage(withVoiceDictationNote as HandoffWireMessage, plannedNotes['client-environment'])");
    expect(source).toContain('deps.planRepeatableWireNotes?.(sessionId, repeatableNotes, {');
    expect(source).toContain("force: attachedHandoff.attached, confirmedLocal: deviceInput && so[DEVICE_INPUT_ORIGIN] === 'local'");
    expect(source).toContain('readWireSourceDevice(so.sourceDevice)');
    expect(source).toContain('const sendPromptNoteOpts = soForReconcile.literalText === true ? { literalText: true } : undefined;');
    expect(source).toContain('shouldPrependMobileClientPromptNote(normalized, sess.agentKind, sendPromptNoteOpts)');
    expect(source).toContain('content: persistUserMessage.content');
    expect(source).not.toMatch(/content:\s*outgoing/);
  });

  it('来源判据经 deps 注入,不在事务里直接 import ALS', () => {
    expect(source).not.toMatch(/from '\.\.\/device-link\/invoke-context/);
    expect(source).not.toMatch(/isMobileControllerInvoke\s*\(/);
  });

  it('平台值只用于体验分流,不参与安全 / 鉴权 / 权限边界(平台由对端 hello 自报,无服务端校验)', () => {
    const invokeContextSource = readFileSync(
      resolve(process.cwd(), 'src/main/device-link/invoke-context.ts'),
      'utf8',
    ).replace(/\r\n?/g, '\n');
    const controllerPlatformSource = readFileSync(
      resolve(process.cwd(), 'src/main/device-link/controllerPlatform.ts'),
      'utf8',
    ).replace(/\r\n?/g, '\n');
    for (const text of [invokeContextSource, controllerPlatformSource, source]) {
      expect(text).not.toContain('不可伪造');
    }

    const originStart = invokeContextSource.indexOf(
      'export function readDeviceLinkModelSelectionOrigin(',
    );
    const originEnd = invokeContextSource.indexOf('\n}\n', originStart);
    expect(originStart).toBeGreaterThan(-1);
    expect(originEnd).toBeGreaterThan(originStart);
    const originBody = invokeContextSource.slice(originStart, originEnd);
    expect(originBody).toContain('!context.sharedTask && !isScopedPeer(context.controllerDeviceId)');
    expect(originBody).not.toContain('controllerPlatform');
    expect(originBody).not.toContain('isMobilePlatform');

    const sourceDeviceStart = invokeContextSource.indexOf(
      'export function readDeviceLinkInvokeSourceDevice(',
    );
    const sourceDeviceEnd = invokeContextSource.indexOf('\n}\n', sourceDeviceStart);
    expect(sourceDeviceStart).toBeGreaterThan(-1);
    expect(sourceDeviceEnd).toBeGreaterThan(sourceDeviceStart);
    expect(invokeContextSource.slice(sourceDeviceStart, sourceDeviceEnd)).toContain(
      'if (!context || context.sharedTask) return undefined;',
    );

    const deviceListSource = readFileSync(
      resolve(process.cwd(), '../../packages/maker-shared/src/deviceList.ts'),
      'utf8',
    ).replace(/\r\n?/g, '\n');

    expect(controllerPlatformSource).toContain(
      "import { isMobilePlatform } from '@cindy/maker-shared/device-list';",
    );
    expect(controllerPlatformSource).toContain('export { isMobilePlatform };');
    expect(controllerPlatformSource).toContain("const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux']);");
    const isMobileStart = deviceListSource.indexOf('export function isMobilePlatform(');
    const isMobileEnd = deviceListSource.indexOf('\n}\n', isMobileStart);
    expect(isMobileStart).toBeGreaterThan(-1);
    expect(isMobileEnd).toBeGreaterThan(isMobileStart);
    const isMobileBody = deviceListSource.slice(isMobileStart, isMobileEnd);
    expect(isMobileBody).toContain(
      "platform === 'ios' || platform === 'android' || platform === 'harmonyos'",
    );
    expect(isMobileBody).not.toContain('!isDesktopPlatform');
    expect(controllerPlatformSource).not.toMatch(/assert.*Access|sharedTask|isScopedPeer/);

    const mobileInvokeCalls = source.match(/deps\.isMobileClientInvoke\?\.\(\)/g) ?? [];
    expect(mobileInvokeCalls).toHaveLength(1);
    expect(source).toContain(
      'legacyMobile: deps.isMobileClientInvoke?.() === true || so.fromMobileClient === true,',
    );
  });

  it('装配处每次调用现取,不提前求值缓存', () => {
    const register = readFileSync(
      resolve(process.cwd(), 'src/main/maker-ipc/register.ts'),
      'utf8',
    );
    expect(register).toContain('isMobileClientInvoke: () => isMobileControllerInvoke()');
  });
});

describe('排队 / 插入两条路径的接线(源码级守卫)', () => {
  const register = readFileSync(resolve(process.cwd(), 'src/main/maker-ipc/register.ts'), 'utf8');
  const question = readFileSync(resolve(process.cwd(), 'src/main/maker-ipc/asyncQuestionInput.ts'), 'utf8');
  const coordinator = readFileSync(
    resolve(process.cwd(), 'src/main/maker-ipc/agent-input-coordinator.ts'),
    'utf8',
  );
  const transaction = readFileSync(
    resolve(process.cwd(), 'src/main/maker-ipc/makerSendTransaction.ts'),
    'utf8',
  );
  const sendHandler = readFileSync(
    resolve(process.cwd(), 'src/main/maker-ipc/sessionSendHandler.ts'),
    'utf8',
  );

  it('enqueue 与 steer 两个 IPC 边界都盖章,编辑时按编辑者重新盖章', () => {
    const stamps = register.match(/stampMobileClientOrigin\(/g) ?? [];
    expect(stamps.length).toBe(3);
    expect(question).toContain('stampMobileClientOrigin(item, isMobileControllerInvoke())');
    expect(register.match(/stampQueuedEditProvenance\(sid, updated, remote, editor, previous\)/g)?.length).toBe(2);
    expect(register).toContain('isMobileControllerInvoke(),');
  });

  it('device-link provenance is stamped at both queue input boundaries', () => {
    const stamps = register.match(/stampTrustedDeviceLinkQueuedOrigin\(/g) ?? [];
    expect(stamps.length).toBe(3);
    expect(question).toContain('stampTrustedDeviceLinkQueuedOrigin(');
    expect(register).toContain('!isDeviceLinkInvoke() && isTrustedAppRendererEvent(event)');
    expect(register).toContain('deviceLinkInvoke,');
    expect(register.match(/deviceLinkInvoke,\r?\n\s+readDeviceLinkInvokeSourceDevice\(\),/g)?.length).toBe(2);
  });

  it('直连 maker:send / maker:steer 在 IPC 边界按 invoke context 盖设备来源', () => {
    expect(register.split('stampDirectDeviceInput(message,')).toHaveLength(3);
  });

  it('coordinator 在 drain 与 steer 两处都透传设备来源', () => {
    expect(coordinator).toContain('...(head.sourceDevice ? { sourceDevice: head.sourceDevice } : {})');
    expect(coordinator).toContain('...(item.sourceDevice ? { sourceDevice: item.sourceDevice } : {})');
    expect(coordinator).toContain('...(!isHostGeneratedSteerItem(item) && item.origin ? { sourceOrigin: item.origin } : {})');
  });

  it('coordinator 在 drain 与 steer 两处都透传', () => {
    const passes = coordinator.match(/fromMobileClient: true \} : \{\}\)/g) ?? [];
    expect(passes.length).toBe(2);
  });

  it('coordinator drain carries device-link provenance into the send transaction', () => {
    expect(coordinator).toContain('fromDeviceLinkClient: true } : {})');
    expect(transaction).toContain('requestedSendOpts.fromDeviceLinkClient === true');
  });

  it('send 事务认 async context 与透传值两个来源', () => {
    expect(transaction).toContain(
      "deps.isMobileClientInvoke?.() === true || so.fromMobileClient === true",
    );
  });

  it('steer 投递也注入说明,且只进 wire payload', () => {
    const steer = readFileSync(resolve(process.cwd(), 'src/main/maker-ipc/makerSteerTransaction.ts'), 'utf8');
    expect(steer).toContain("isMobileControllerInvoke() || so.fromMobileClient === true");
    expect(steer).toContain('const steerPromptNoteOpts = so.literalText === true ? { literalText: true } : undefined;');
    expect(steer).toContain('shouldPrependMobileClientPromptNote(normalized, sess.agentKind, steerPromptNoteOpts)');
    expect(steer).toContain('prependPrivateChatContext(normalized as HandoffWireMessage, steerReplyQuoteNote, sessionId,');
    expect(steer).toContain('prependNoteToWireUserMessage(withSteerReplyQuoteNote as HandoffWireMessage, steerSourceNote)');
    expect(steer).toContain("prependNoteToWireUserMessage(withSteerVoiceDictationNote as HandoffWireMessage, steerPlannedNotes['client-environment'])");
    expect(steer).toContain('steerNotePlan?.commit()');
    expect(steer).toContain('readWireSourceDevice(so.sourceDevice)');
    expect(steer).toContain('await sess.steer(steerPayload as never');
  });

  it('直连 maker:send 的 wire sendOpts 必须消毒', () => {
    expect(sendHandler).toContain(
      'attachMainOwnedInputBoundary(sendOpts, mainOwnedBoundaryStamp)',
    );
  });

  it('直连 maker:steer 的 wire sendOpts 同样必须消毒', () => {
    expect(register).toContain(
      'const sanitizedSendOpts = attachMainOwnedInputBoundary(',
    );
    expect(register).toContain('stripMainOnlySendOpts(sendOpts)');
    expect(register).toContain('steerToAgent: (sessionId, message, sendOpts) => {');
    expect(register).toContain('const expectedText = trustedDesktopSteerText.getStore();');
  });
});
