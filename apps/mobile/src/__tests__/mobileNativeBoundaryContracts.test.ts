import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { resolveThemeColors } from '@/theme/tokens';
import { contrastRatio } from './wallpaperContrast';

it('invokes the composer attach bridge inline inside the worklet', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/session/composerPullThrough.tsx'), 'utf8',
  ).replace(/\r\n/g, '\n');
  expect(source).toContain('runOnJS(setAttach)(');
  expect(source).not.toMatch(/=\s*runOnJS\(setAttach\)/);
});

it('bounds native export and preserves the hidden document and system share boundaries', () => {
  const native = readFileSync(resolve(process.cwd(), 'modules/xdt-screenshot-monitor/ios/XdtScreenshotMonitorModule.swift'), 'utf8');
  expect(native).toContain('captureWidth * captureHeight <= conversationShareMaxSourcePixels');
  expect(native).toContain('waitForWebContentPaint(webView)');
  expect(native).toContain('merged.hasVisibleVariation');
  expect(native).toContain('no active window scene');
  expect(native).toContain('hostingWindow?.isHidden = true');
  const web = readFileSync(resolve(process.cwd(), 'src/session/ConversationShareWebView.tsx'), 'utf8');
  expect(web).toContain('onShouldStartLoadWithRequest={interceptNavigation}');
  expect(web).toContain('interceptHtmlNavigation(request, documentSettledRef.current)');
  expect(web).toContain('allowFileAccess={false}');
  expect(web).toContain('mediaCapturePermissionGrantType="deny"');
  const route = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
  const share = route.indexOf("await sharing.shareAsync(localUri, { mimeType: 'image/png' });");
  const completed = route.indexOf('shareCompleted = true;', share);
  expect(share).toBeGreaterThanOrEqual(0);
  expect(completed).toBeGreaterThan(share);
  expect(route).toContain('if (!shareCompleted && localUri)');
});

it('cancels native player loading and rejects callbacks after editor disposal', () => {
  const media = readFileSync(resolve(process.cwd(), 'src/session/mediaPlayerWebView.tsx'), 'utf8');
  const composer = readFileSync(resolve(process.cwd(), 'src/session/ComposerRichInput.tsx'), 'utf8');
  expect(media).toContain('webViewRef.current?.stopLoading();');
  expect(media).toContain('lifecycleRef.current.consumeReloadOnActive()');
  expect(media).toContain('if (!mountedRef.current) return;');
  expect(composer).toContain('if (disposedRef.current) return;');
});

describe('mobile native boundary contracts', () => {
  it('keeps StoreKit 2 authoritative and receipt lookup as a fallback', () => {
    const swift = readFileSync(
      resolve(
        process.cwd(),
        'modules/xdt-ios-app-distribution/ios/XdtIosAppDistributionModule.swift',
      ),
      'utf8',
    );
    const moduleConfig = readFileSync(
      resolve(process.cwd(), 'modules/xdt-ios-app-distribution/expo-module.config.json'),
      'utf8',
    );
    const endpointGate = readFileSync(
      resolve(process.cwd(), 'src/config/useStartupEndpointGate.ts'),
      'utf8',
    );
    const startupBundleCheck = readFileSync(
      resolve(process.cwd(), 'src/update/useBundleUpdatePrompt.ts'),
      'utf8',
    );
    const resumeUpdateCheck = readFileSync(
      resolve(process.cwd(), 'src/update/useResumeUpdateCheck.ts'),
      'utf8',
    );
    const settings = readFileSync(
      resolve(process.cwd(), 'app/settings/about.tsx'),
      'utf8',
    );

    expect(swift).toContain('try await AppTransaction.shared');
    expect(swift).toContain('case .verified(let transaction)');
    expect(swift).toContain('case .sandbox:');
    expect(swift).toContain('receiptName == "sandboxReceipt"');
    expect(moduleConfig).toContain('"platforms": ["apple"]');
    expect(moduleConfig).not.toContain('"android"');
    expect(endpointGate).toContain('resolveIsTestFlight: isTestFlightBuild');
    for (const source of [startupBundleCheck, settings, resumeUpdateCheck]) {
      expect(source).toContain('isTestFlightBuild: IS_TESTFLIGHT_BUILD');
    }
  });

  it('keeps the iOS native realtime recorder wired for interruption cleanup', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'modules/xdt-mobile-realtime-audio/ios/XdtMobileRealtimeAudioModule.swift'),
      'utf8',
    );

    expect(source).toContain('AVAudioSession.interruptionNotification');
    expect(source).toContain('AVAudioSession.routeChangeNotification');
    expect(source).toContain('removeAudioSessionObservers()');
    expect(source).toContain('handleAudioSessionInterruption');
    expect(source).toContain('handleAudioRouteChange');
    expect(source).toContain('OnAppEntersBackground');
    expect(source).toContain('stopCapture(deactivateImmediately: true)');
    expect(source).toContain('stopCapture()');
    expect(source).toContain('unsignedIntegerValue(notification.userInfo?[AVAudioSessionInterruptionTypeKey])');
    expect(source).toContain('unsignedIntegerValue(notification.userInfo?[AVAudioSessionRouteChangeReasonKey])');
  });

  it('configures iOS realtime voice capture for speech dynamics and Bluetooth HFP', () => {
    const swift = readFileSync(
      resolve(process.cwd(), 'modules/xdt-mobile-realtime-audio/ios/XdtMobileRealtimeAudioModule.swift'),
      'utf8',
    );

    expect(swift).toContain('private let captureSessionCategory: AVAudioSession.Category = .playAndRecord');
    expect(swift).toContain('private let captureSessionMode: AVAudioSession.Mode = .default');
    expect(swift).not.toContain('mode: .measurement');
    expect(swift).not.toContain('== .measurement');
    expect(swift).toContain('.allowBluetoothHFP');
    expect(swift).toContain('.allowBluetooth');
    expect(swift).toContain('sessionMatchesCaptureConfiguration(session)');
    expect(swift).toContain('try session.setCategory(captureSessionCategory, mode: captureSessionMode, options: captureSessionOptions)');
  });

  it('keeps iOS and Android full-duplex voice call AEC, playback, and capability probe wired', () => {
    const iosCapture = readFileSync(
      resolve(process.cwd(), 'modules/xdt-mobile-realtime-audio/ios/XdtAudioCapture.m'),
      'utf8',
    );
    const iosModule = readFileSync(
      resolve(process.cwd(), 'modules/xdt-mobile-realtime-audio/ios/XdtMobileRealtimeAudioModule.swift'),
      'utf8',
    );
    const androidCapture = readFileSync(
      resolve(process.cwd(), 'modules/xdt-mobile-realtime-audio/android/src/main/java/com/xdtmaker/realtimeaudio/XdtAudioCapture.kt'),
      'utf8',
    );
    const androidPlayer = readFileSync(
      resolve(process.cwd(), 'modules/xdt-mobile-realtime-audio/android/src/main/java/com/xdtmaker/realtimeaudio/XdtAudioPlayer.kt'),
      'utf8',
    );
    const androidModule = readFileSync(
      resolve(process.cwd(), 'modules/xdt-mobile-realtime-audio/android/src/main/java/com/xdtmaker/realtimeaudio/XdtMobileRealtimeAudioModule.kt'),
      'utf8',
    );
    const jsBridge = readFileSync(
      resolve(process.cwd(), 'src/session/mobileRealtimeAudio.ts'),
      'utf8',
    );

    expect(iosModule).toContain('mode: .voiceChat');
    expect(iosModule).toContain('mode: .default');
    expect(iosModule).toContain('isCarAudioRoute');
    expect(iosModule).toContain('.allowBluetoothA2DP');
    expect(iosModule).toContain('ownedSessionMode');
    expect(iosModule).toContain('AVAudioEngineConfigurationChange');
    expect(iosModule).toMatch(/default:\s*emitError\("Realtime audio playback failed\.", playbackFailed: true\)\s*stopCaptureLocked\(deactivateImmediately: true\)\s*return false/);
    expect(iosModule).toContain('AVAudioSession.InterruptionType.ended');
    expect(iosModule).toContain('.shouldResume');
    expect(iosModule).toContain('chunkIndexBase');
    expect(iosCapture).toContain('setVoiceProcessingEnabled:YES');
    expect(iosCapture).toContain('allowCarRouteFallback:(BOOL)allowCarRouteFallback');
    expect(iosCapture).toContain('if (!allowCarRouteFallback)');
    expect(iosCapture).toContain('enableVoiceProcessing:NO');
    expect(iosCapture).toContain('enqueuePlaybackItemId:');
    expect(iosCapture).toContain('stopPlayback');
    expect(iosCapture).toContain('captureMuted');
    expect(iosCapture).toContain('playCueKind:');
    expect(iosModule).toContain('AsyncFunction("enqueuePlayback")');
    expect(iosModule).toContain('AsyncFunction("stopPlayback")');
    expect(iosModule).toContain('AsyncFunction("setCaptureMuted")');
    expect(iosModule).toContain('AsyncFunction("setAllowBackground")');
    expect(iosModule).toContain('AsyncFunction("playCue")');
    expect(iosModule).toContain('let allowBackground = voiceProcessing && ((options?["allowBackground"] as? Bool) ?? false)');
    expect(iosModule).toContain('guard !((self.isCapturing || self.interruptedVoiceCall) && self.allowBackgroundCapture) else { return }');

    const rebuildStart = iosModule.indexOf('private func rebuildVoiceCallCaptureLocked(reason: String)');
    const rebuildEnd = iosModule.indexOf('private func voiceCallEngineRecoveredLocked', rebuildStart);
    expect(rebuildStart).toBeGreaterThan(-1);
    expect(rebuildEnd).toBeGreaterThan(rebuildStart);
    const rebuildBlock = iosModule.slice(rebuildStart, rebuildEnd);
    const activateIdx = rebuildBlock.indexOf('try activateAudioSessionLocked(');
    const carRouteIdx = rebuildBlock.indexOf('let carRouteFallback = isCarAudioRoute(session)');
    const captureStartIdx = rebuildBlock.indexOf('try capture.start(');
    const canContinueIdx = rebuildBlock.indexOf('voiceCallCanContinueLocked(');
    expect(activateIdx).toBeGreaterThan(-1);
    expect(carRouteIdx).toBeGreaterThan(activateIdx);
    expect(captureStartIdx).toBeGreaterThan(carRouteIdx);
    expect(canContinueIdx).toBeGreaterThan(captureStartIdx);
    expect(rebuildBlock.slice(captureStartIdx, canContinueIdx)).toContain('allowCarRouteFallback: carRouteFallback');
    expect(rebuildBlock.slice(canContinueIdx)).toContain('allowCarRouteFallback: carRouteFallback');

    const canContinueFnStart = iosModule.indexOf('private func voiceCallCanContinueLocked(');
    const canContinueFnEnd = iosModule.indexOf('private func failVoiceCallRecoveryLocked(', canContinueFnStart);
    expect(canContinueFnStart).toBeGreaterThan(-1);
    expect(canContinueFnEnd).toBeGreaterThan(canContinueFnStart);
    const canContinueFnBlock = iosModule.slice(canContinueFnStart, canContinueFnEnd);
    expect(canContinueFnBlock).toContain('recoveryState.canContinueVoiceCallRecovery(');
    expect(canContinueFnBlock).toContain('allowCarRouteFallback: allowCarRouteFallback ?? isCarAudioRoute(AVAudioSession.sharedInstance())');

    const carPlayStrings = readFileSync(
      resolve(process.cwd(), 'modules/cindy-carplay/ios/en.lproj/Localizable.strings'),
      'utf8',
    );
    const carPlayDelegate = readFileSync(
      resolve(process.cwd(), 'modules/cindy-carplay/ios/CindyCarPlaySceneDelegate.swift'),
      'utf8',
    );
    const carPlayBootstrap = readFileSync(
      resolve(process.cwd(), 'modules/cindy-carplay/ios/CindyCarPlayBootstrap.swift'),
      'utf8',
    );
    const carPlayModule = readFileSync(
      resolve(process.cwd(), 'modules/cindy-carplay/ios/CindyCarPlayModule.swift'),
      'utf8',
    );
    expect(carPlayStrings).toContain('"companions" = "Buddies";');
    expect(carPlayStrings).not.toMatch(/=\s*"[^"]*companions?/i);
    expect(carPlayModule).not.toContain('setTranscript');
    expect(carPlayModule).not.toContain('CarPlayTranscriptPayloadRecord');
    expect(carPlayModule).toContain('AsyncFunction("setRecent")');
    expect(carPlayModule).toContain('AsyncFunction("speak")');
    expect(carPlayModule).toContain('CindyCarPlayBootstrap.hasConnectedScene');
    expect(carPlayModule).toContain('Property("enabled") { Self.isCarPlayEnabled() }');
    expect(carPlayBootstrap).toContain('connectingSceneSession.role == .carTemplateApplication');
    expect(carPlayBootstrap).toContain('CindyCarPlaySceneDelegate.self');
    expect(carPlayBootstrap).toContain('CindyCarPlayUnsupportedSceneDelegate.self');
    expect(carPlayDelegate).toContain('CindyCarPlayUnsupportedSceneDelegate');
    expect(carPlayDelegate.match(/CindyCarPlayBootstrap\.markSceneConnected\(\)/g)).toHaveLength(2);
    expect(carPlayDelegate).toContain('sections: [CPListSection(items: [item])]');
    expect(carPlayDelegate).toContain('Self.liveCallStates.contains(self.state)');

    const usageWidgets = readFileSync(
      resolve(process.cwd(), 'plugins/usage-widgets/CindyUsageWidgets.swift'),
      'utf8',
    );
    const timelineBlock = usageWidgets.slice(
      usageWidgets.indexOf('func timeline('),
      usageWidgets.indexOf('private static func resolveState('),
    );
    expect(timelineBlock).toContain('let resolved = Self.resolveState(configuration)');
    expect(timelineBlock).not.toContain('Self.entry(');

    const watchAudio = readFileSync(
      resolve(process.cwd(), 'plugins/watch-voice/WatchVoiceAudioEngine.swift'),
      'utf8',
    );
    const removeTapIndex = watchAudio.indexOf('inputNode.removeTap(onBus: 0)');
    const installTapIndex = watchAudio.indexOf('inputNode.installTap(onBus: 0');
    expect(removeTapIndex).toBeGreaterThan(-1);
    expect(installTapIndex).toBeGreaterThan(removeTapIndex);
    expect(watchAudio).toContain('engine.isRunning,');
    expect(watchAudio).toContain('engine.attachedNodes.contains(player)');
    expect(watchAudio).toContain('forName: .AVAudioEngineConfigurationChange');

    const audioCaptureObjC = readFileSync(
      resolve(process.cwd(), 'modules/xdt-mobile-realtime-audio/ios/XdtAudioCapture.m'),
      'utf8',
    );
    expect(audioCaptureObjC).toContain('AudioCaptureExceptionError(NSException *exception)');
    expect(audioCaptureObjC).toContain('_player.engine != _engine');
    expect(audioCaptureObjC).toContain('_cuePlayer.engine != _engine');
    expect(audioCaptureObjC).toContain('if (!marker) return XdtPlaybackEnqueueResultFailed;');
    expect((audioCaptureObjC.match(/@catch \(NSException \*exception\)/g) ?? []).length).toBeGreaterThanOrEqual(8);

    const holdToTalkSpeech = readFileSync(
      resolve(process.cwd(), 'modules/cindy-hold-to-talk/ios/HoldToTalkSpeech.swift'),
      'utf8',
    );
    const holdToTalkPodspec = readFileSync(
      resolve(process.cwd(), 'modules/cindy-hold-to-talk/ios/CindyHoldToTalk.podspec'),
      'utf8',
    );
    const holdToTalkObjCHeader = readFileSync(
      resolve(process.cwd(), 'modules/cindy-hold-to-talk/ios/CindyHoldToTalkObjCException.h'),
      'utf8',
    );
    const holdToTalkObjCImpl = readFileSync(
      resolve(process.cwd(), 'modules/cindy-hold-to-talk/ios/CindyHoldToTalkObjCException.m'),
      'utf8',
    );
    expect(holdToTalkPodspec).toContain("s.source_files = '**/*.{h,m,swift}'");
    expect(holdToTalkPodspec).toContain("'DEFINES_MODULE' => 'YES'");
    expect(holdToTalkObjCHeader).toContain('+ (BOOL)tryExecute:');
    expect(holdToTalkObjCImpl).toContain('@catch (NSException *exception)');
    const holdRemoveTap = holdToTalkSpeech.indexOf('input.removeTap(onBus: 0)');
    const holdInstallTap = holdToTalkSpeech.indexOf('input.installTap(onBus: 0');
    expect(holdRemoveTap).toBeGreaterThan(-1);
    expect(holdInstallTap).toBeGreaterThan(holdRemoveTap);
    expect(holdToTalkSpeech).toContain('CindyHoldToTalkObjCException.tryExecute');

    const expoUiPatch = readFileSync(
      resolve(process.cwd(), '../../dependency-patches/@expo__ui@58.0.27.patch'),
      'utf8',
    );
    expect(expoUiPatch).toContain('FormInitialScrollCoordinator');
    expect(expoUiPatch).toContain('scrollCoordinator.cancel()');
    expect(expoUiPatch).toContain('!(props?.children ?? []).isEmpty');
    expect(expoUiPatch).toContain('transaction.animation = nil');

    const expoSharingPatch = readFileSync(
      resolve(process.cwd(), '../../dependency-patches/expo-sharing@58.0.22.patch'),
      'utf8',
    );
    const workspaceManifest = readFileSync(
      resolve(process.cwd(), '../../pnpm-workspace.yaml'),
      'utf8',
    );
    expect(workspaceManifest).toContain(
      'expo-sharing@58.0.22: dependency-patches/expo-sharing@58.0.22.patch',
    );
    expect(expoSharingPatch).toContain('resolvePresenterViewController');
    expect(expoSharingPatch).toContain('UIDevice.current.userInterfaceIdiom == .pad');
    expect(expoSharingPatch).toContain('viewController.viewIfLoaded?.window != nil');
    expect(expoSharingPatch).toContain('SceneGeometry.keyWindow()');
    expect(expoSharingPatch).toContain('sourceBounds.midX');
    expect(expoSharingPatch).toContain('sourceBounds.maxY');

    const incomingShare = readFileSync(
      resolve(process.cwd(), 'modules/cindy-incoming-share/ios/CindyIncomingShareModule.swift'),
      'utf8',
    );
    expect(incomingShare).toContain('beginBackgroundTask(withName: "CindyIncomingShareLock")');
    expect(incomingShare).toContain('endBackgroundTask(');
    expect(carPlayDelegate).not.toContain('AVAudioSession.interruptionNotification');
    expect(carPlayDelegate).toContain('isPoppingToRoot');
    expect(carPlayDelegate).toContain('contentStyleDidChange');
    expect(carPlayDelegate).not.toContain('maybeAutoOpenCaptions');
    expect(carPlayDelegate).not.toContain('makeCaptionsBarButton');
    expect(carPlayDelegate).toContain('makeRecentList');
    expect(carPlayDelegate).toContain('CPVoiceControlTemplate');
    expect(carPlayDelegate).toContain('CPListTemplate.maximumItemCount');
    expect(carPlayDelegate).toContain('CPInformationTemplate');
    expect(carPlayDelegate).not.toContain('refreshCaptionsIfVisible');
    expect(carPlayDelegate).toContain('reader.stop()');
    expect(carPlayDelegate).toContain('reader.read(text)');
    expect(carPlayDelegate).toContain('row["hostName"]');
    expect(carPlayDelegate).toContain('row["hostOnline"]');
    const disconnectBlock = carPlayDelegate.slice(carPlayDelegate.indexOf('func disconnect()'));
    expect(disconnectBlock).not.toContain('command?("cancel")');

    expect(androidCapture).toContain('VOICE_COMMUNICATION');
    expect(androidCapture).toContain('AcousticEchoCanceler');
    expect(androidModule).toContain('MODE_IN_COMMUNICATION');
    expect(androidPlayer).toContain('USAGE_VOICE_COMMUNICATION');
    expect(androidModule).toContain('AsyncFunction("enqueuePlayback")');
    expect(androidModule).toContain('AsyncFunction("stopPlayback")');
    expect(androidModule).toContain('AsyncFunction("setCaptureMuted")');
    expect(androidModule).toContain('AsyncFunction("playCue")');

    expect(jsBridge).toContain('isMobileVoiceCallAudioSupported');
    expect(jsBridge).toContain('startMobileVoiceCallAudio');

    const voiceCallBar = readFileSync(
      resolve(process.cwd(), 'src/voice-call/MobileVoiceCallBar.tsx'),
      'utf8',
    );
    expect(voiceCallBar).not.toContain('useNativeDriver: false');
    expect(voiceCallBar).toContain('useNativeDriver: true');
  });

  it('cancels voice runs in both composers when the app enters the background', () => {
    const newSessionSource = readFileSync(
      resolve(process.cwd(), 'app/sessions/new.tsx'),
      'utf8',
    );
    const existingSessionSource = readFileSync(
      resolve(process.cwd(), 'app/sessions/[sessionId].tsx'),
      'utf8',
    );

    for (const source of [newSessionSource, existingSessionSource]) {
      expect(source).toContain("AppState.addEventListener('change'");
      expect(source).toContain("nextState !== 'background'");
      expect(source).toContain('voiceControllerSessionRef.current = null');
      expect(source).toContain('discardPendingPrewarm()');
      expect(source).not.toContain("setAudioModeAsync");
    }
    expect(newSessionSource).toContain('cancelVoiceForDeviceSwitch();');
    expect(existingSessionSource).toContain('cancelVoiceForAppBackground();');
  });

  it('releases composer focus that a covering sheet or alert window leaves without a keyboard', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'modules/cindy-composer/ios/CindyComposerModule.swift'),
      'utf8',
    );
    const nativeInputSource = readFileSync(
      resolve(process.cwd(), 'src/session/ComposerNativeInput.ios.tsx'),
      'utf8',
    );

    expect(source).toContain('Constant("keyboardRecovery") { true }');
    expect(source).toContain('Constant("interruptedKeyboardRecovery") { true }');
    expect(source).toContain('private var softwareKeyboardExpected = false');
    expect(source).toContain('if frame.height != 0 { softwareKeyboardExpected = false }');
    expect(source).toContain('UIResponder.keyboardWillHideNotification');
    expect(source).toContain('UIResponder.keyboardDidHideNotification');
    expect(source).toContain('pending.append(contentsOf: controller.children)');
    expect(source).toContain('if let scene = window.windowScene');
    expect(source).toContain('guard editor.isFirstResponder, coveredByPresentation else { return }');
    expect(source).toContain('AsyncFunction("focus") { (view: CindyComposerView) in view.focus() }');
    expect(source).toContain('AsyncFunction("blur") { (view: CindyComposerView) in view.blur() }');
    expect(source).toContain('guard !releasingForPresentation else { return }');
    expect(source).toContain('isSoftwareKeyboardFrame');
    expect(source).toContain('let wasVisible = softwareKeyboardVisible');
    expect(source).toContain('DispatchQueue.main.async { [weak self] in');
    expect(source).toContain('recoverKeyboardIfNeeded()');
    expect(source).toContain('if !editor.isScrollEnabled && editor.contentOffset != .zero');
    expect(nativeInputSource).toContain('nativeKeyboardRecoveryAvailable');
    expect(nativeInputSource).toContain('interruptedKeyboardRecovery');
    expect(nativeInputSource).toContain('useIosKeyboardFocusRecovery');
  });

  it('wires first-party Apple, public Google, and the minimal official WeChat bridge', () => {
    const appJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'app.json'), 'utf8'),
    );
    const packageJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'),
    );
    const configSource = readFileSync(
      resolve(process.cwd(), 'app.config.js'),
      'utf8',
    );
    const pluginSource = readFileSync(
      resolve(process.cwd(), 'modules/xdt-wechat-login/plugin/index.js'),
      'utf8',
    );
    const iosPodspec = readFileSync(
      resolve(
        process.cwd(),
        'modules/xdt-wechat-login/ios/XdtWechatLogin.podspec',
      ),
      'utf8',
    );
    const androidGradle = readFileSync(
      resolve(process.cwd(), 'modules/xdt-wechat-login/android/build.gradle'),
      'utf8',
    );
    const moduleConfig = readFileSync(
      resolve(
        process.cwd(),
        'modules/xdt-wechat-login/expo-module.config.json',
      ),
      'utf8',
    );
    const iosCoordinator = readFileSync(
      resolve(
        process.cwd(),
        'modules/xdt-wechat-login/ios/XdtWechatAuthCoordinator.swift',
      ),
      'utf8',
    );
    const iosWechatPodfilePlugin = readFileSync(
      resolve(process.cwd(), 'plugins/with-wechat-opensdk-modulemap.js'),
      'utf8',
    );
    const iosSubscriber = readFileSync(
      resolve(
        process.cwd(),
        'modules/xdt-wechat-login/ios/XdtWechatLoginAppDelegateSubscriber.swift',
      ),
      'utf8',
    );

    expect(appJson.expo.ios.usesAppleSignIn).toBe(true);
    expect(appJson.expo.plugins).toContain('expo-apple-authentication');
    expect(packageJson.dependencies['expo-apple-authentication']).toBeTruthy();
    expect(
      packageJson.dependencies['@react-native-google-signin/google-signin'],
    ).toBe('16.1.2');
    expect(packageJson.dependencies['xdt-wechat-login']).toBe(
      'file:./modules/xdt-wechat-login',
    );
    expect(
      existsSync(
        resolve(
          process.cwd(),
          'modules/xdt-feishu-login/expo-module.config.json',
        ),
      ),
    ).toBe(false);
    expect(configSource).toContain(
      "'@react-native-google-signin/google-signin'",
    );
    expect(configSource).toContain("'xdt-wechat-login/plugin'");
    expect(pluginSource).toContain("'weixinULAPI'");
    expect(pluginSource).toContain("'.wxapi.WXEntryActivity'");
    expect(pluginSource).toContain('withWechatEntryActivity(config, appId)');
    expect(pluginSource).toContain('createWXAPI(this, ${kotlinAppId}, false)');
    expect(iosPodspec).toContain("s.dependency 'WechatOpenSDK', '2.0.5'");
    expect(androidGradle).toContain('wechat-sdk-android:6.8.38');
    expect(moduleConfig).toContain('XdtWechatLoginAppDelegateSubscriber');
    expect(iosCoordinator).toContain(
      'WXApi.handleOpenUniversalLink(userActivity, delegate: self)',
    );
    expect(iosCoordinator).toContain('#if targetEnvironment(simulator)');
    expect(iosCoordinator).toContain('ERR_WECHAT_UNAVAILABLE_ON_SIMULATOR');
    expect(iosWechatPodfilePlugin).toContain(
      'xdt-wechat-login: arm64 simulator stub linkage',
    );
    expect(iosWechatPodfilePlugin).toContain(
      "other_linker_flags[:libraries].delete?('WechatOpenSDK')",
    );
    expect(iosWechatPodfilePlugin).toContain(
      "OTHER_LDFLAGS[sdk=iphoneos*]",
    );
    expect(iosSubscriber).toContain('continue userActivity: NSUserActivity');
  });

  it('keeps all bottom controls under the native reservation clipping ancestor', () => {
    const source = ts.createSourceFile('session.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const elements = new Map<string, ts.JsxElement>();
    const statuses: ts.JsxSelfClosingElement[] = [];
    function visit(node: ts.Node) {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'ComposerActivityStatus') statuses.push(node);
      if (ts.isJsxElement(node)) {
        const id = node.openingElement.attributes.properties.find(prop => ts.isJsxAttribute(prop) && prop.name.getText(source) === 'testID') as ts.JsxAttribute | undefined;
        if (id?.initializer && ts.isStringLiteral(id.initializer)) elements.set(id.initializer.text, node);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    const viewport = elements.get('session.bottomViewport')!;
    const layer = elements.get('session.bottomLayer')!;
    expect(layer.parent).toBe(viewport);
    expect(layer.openingElement.getText(source)).toContain('ref={bottomOverlayRef}');
    expect(viewport.openingElement.getText(source)).toContain('pointerEvents="box-none"');
    expect(statuses).toHaveLength(1);
    expect(ts.findAncestor(statuses[0], ts.isVariableDeclaration)?.name.getText(source)).toBe('renderActivity');
    const bottom = layer.getText(source);
    expect(bottom).toContain('<SessionComposerPalette');
    expect(bottom).toContain('{renderActivity(false)}');
    expect(bottom).toMatch(/<SessionComposerInput\b[^>]*\brenderActivity=\{splitComposer \? renderActivity : undefined\}/);
    const header = elements.get('session.composerHeader')!;
    expect(ts.findAncestor(header, ts.isFunctionDeclaration)?.name?.text).toBe('SessionComposerInput');
    expect(header.getText(source)).toContain('{renderActivity(');
    expect(header.getText(source)).toContain('<ComposerPrButton');
  });
  it('connects Metro manifest injection to runtime while keeping dev release routing outside production config', () => {
    const runtime = readFileSync(resolve(process.cwd(), 'src/config/env.ts'), 'utf8');
    const config = readFileSync(resolve(process.cwd(), 'app.config.js'), 'utf8');
    expect(runtime).toContain('process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL');
    expect(config).toContain("...(region === 'dev'");
    expect(config).toContain('EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL:');
    expect(config).toContain("resolveManifestBaseUrl('cn')");
    expect(config).not.toContain('xdtProductionEnv: mobileBundleEnv');
  });
});

it('keeps content OTA independent while suppressing website APK checks on Google Play installs', () => {
const layout = readFileSync(resolve(process.cwd(), 'app/_layout.tsx'), 'utf8');
expect(layout).toContain('const otaReady = useStartupOtaGate(channel);');
const settings = readFileSync(resolve(process.cwd(), 'app/settings/about.tsx'), 'utf8');
expect(settings).toContain('isGooglePlayInstallation: playManagedUpdates,');
expect(settings).toContain('checkBundleUpdate: bundleCheckEnabled ? checkBundleUpdate : undefined,');
expect(settings).toContain('const updateCheckEnabled = bundleCheckEnabled || updatesEnabled;');
expect(settings).toContain("t('settings.version.googlePlayUpdateManaged')");
});

describe('persistent native history ownership', () => {
  const hostParent = (node: ts.Node, source: ts.SourceFile): ts.Node | undefined => {
    let parent: ts.Node | undefined = node.parent;
    while (
      parent
      && ts.isJsxElement(parent)
      && parent.openingElement.tagName.getText(source) === 'RenderDiagnosticBoundary'
    ) {
      parent = parent.parent;
    }
    return parent;
  };
  it('hosts transient route notices above the resident message surface', () => {
    const source = ts.createSourceFile('session.tsx', readFileSync(
      resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8',
    ), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const notices: ts.JsxSelfClosingElement[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'SessionTransientNotice') notices.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(notices).toHaveLength(1);
    const parent = hostParent(notices[0]!, source);
    expect(parent && ts.isJsxElement(parent)).toBe(true);
    if (!parent || !ts.isJsxElement(parent)) return;
    expect(parent.openingElement.tagName.getText(source)).toBe('MessageHistoryOverlay');
    expect(parent.openingElement.attributes.properties).toHaveLength(0);
  });
  it('mounts plugin shortcut overlays above the resident message surface and composer', () => {
    const raw = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    const source = ts.createSourceFile('session.tsx', raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const overlays: ts.JsxExpression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isJsxExpression(node) && node.expression?.getText(source) === 'taskPlugins.overlay') overlays.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(overlays).toHaveLength(1);
    const parent = hostParent(overlays[0]!, source);
    expect(parent && ts.isJsxElement(parent)).toBe(true);
    if (!parent || !ts.isJsxElement(parent)) return;
    expect(parent.openingElement.tagName.getText(source)).toBe('MessageHistoryOverlay');
    expect(parent.openingElement.attributes.properties).toHaveLength(0);
    expect(overlays[0]!.getStart(source)).toBeGreaterThan(raw.indexOf('testID="session.mainLayer"'));
  });
  it('keeps the persistent sidebar on the shared list below its native host', () => {
    const home = readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8');
    expect(home).toContain('{residentList.enabled ? (');
    expect(home).not.toContain('residentList.enabled && !embedded');
    const route = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    const layout = readFileSync(resolve(process.cwd(), 'src/session/SessionTaskLayout.tsx'), 'utf8');
    expect(route).toContain('<SessionTaskLayout>');
    const drawerOwner = readFileSync(resolve(process.cwd(), 'src/session/SessionTaskDrawer.tsx'), 'utf8');
    expect(layout).toContain('<SessionTaskDrawerProvider');
    expect(drawerOwner).toContain('<MessageHistoryOverlay enabled={false}>');
    expect(layout).toContain('persistent={paneLayout.persistent}');
  });
  it('does not keep the old route preloading mechanism alongside the resident host', () => {
    const home = readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8');
    expect(home).not.toContain('useRecentTaskPreload');
    expect(home).not.toContain('router.prefetch');
    const layout = readFileSync(resolve(process.cwd(), 'app/_layout.tsx'), 'utf8');
    for (const source of [layout.replace(/\r\n/g, '\n'), layout.replace(/\r?\n/g, '\r\n')]) {
      const provider = source.search(/<RecentMessageHistoriesProvider(?:\s|>)/);
      const residentProvider = source.indexOf('<ResidentHomeListProvider>');
      const stack = source.search(/<AdaptiveNavigationStack[\s/>]/);
      expect(provider).toBeGreaterThanOrEqual(0);
      expect(residentProvider).toBeGreaterThan(provider);
      expect(stack).toBeGreaterThan(provider);
      expect(stack).toBeGreaterThan(residentProvider);
      expect(source.indexOf('</ResidentHomeListProvider>')).toBeGreaterThan(stack);
      expect(source.indexOf('</RecentMessageHistoriesProvider>')).toBeGreaterThan(
        source.indexOf('</ResidentHomeListProvider>'),
      );
    }
  });
});

describe('android on-device speech pipe lifecycle', () => {
  it('retains pipe read descriptor across async startListening and closes it on listener or cleanup', () => {
    const source = readFileSync(
      resolve(
        process.cwd(),
        'modules/cindy-hold-to-talk/android/src/main/java/com/xd/cindy/holdtotalk/CindyHoldToTalkModule.kt',
      ),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const startIdx = source.indexOf('createdRecognizer.startListening(intent)');
    const clearIdx = source.indexOf('readFd = null', startIdx);
    expect(startIdx).toBeGreaterThan(-1);
    expect(clearIdx).toBeGreaterThan(startIdx);
    expect(source.slice(startIdx, clearIdx)).not.toContain('readFd?.close()');
    expect(source).toContain('readFd = pipe[0]');
    expect(source).toContain('private fun closeReadEnd()');
    expect(source).toContain('override fun onReadyForSpeech(params: Bundle?) {\n      closeReadEnd()');
  });

  it('drains queued PCM writes before closing pipe write end and stopping recognizer on normal finish', () => {
    const moduleSource = readFileSync(
      resolve(
        process.cwd(),
        'modules/cindy-hold-to-talk/android/src/main/java/com/xd/cindy/holdtotalk/CindyHoldToTalkModule.kt',
      ),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const writerSource = readFileSync(
      resolve(
        process.cwd(),
        'modules/cindy-hold-to-talk/android/src/main/java/com/xd/cindy/holdtotalk/PcmPipeWriter.kt',
      ),
      'utf8',
    ).replace(/\r\n/g, '\n');

    expect(writerSource).not.toContain('import android.');
    const drainBlockStart = writerSource.indexOf('fun drainAndClose(');
    const closeImmediatelyStart = writerSource.indexOf('fun closeImmediately()');
    expect(drainBlockStart).toBeGreaterThan(-1);
    expect(closeImmediatelyStart).toBeGreaterThan(drainBlockStart);
    const drainBlock = writerSource.slice(drainBlockStart, closeImmediatelyStart);
    const executeIdx = drainBlock.indexOf('writerExecutor.execute');
    const closeIdx = drainBlock.indexOf('closeWriteEnd()', executeIdx);
    const drainedCbIdx = drainBlock.indexOf('onDrained()', closeIdx);
    expect(executeIdx).toBeGreaterThan(-1);
    expect(closeIdx).toBeGreaterThan(executeIdx);
    expect(drainedCbIdx).toBeGreaterThan(closeIdx);

    const closeImmBlock = writerSource.slice(closeImmediatelyStart);
    expect(closeImmBlock).toContain('aborted.set(true)');
    expect(closeImmBlock).toContain('closeWriteEnd()');
    expect(closeImmBlock).toContain('writerExecutor.shutdownNow()');

    const finishStart = moduleSource.indexOf('fun finish(');
    const cancelStart = moduleSource.indexOf('fun cancel(');
    expect(finishStart).toBeGreaterThan(-1);
    expect(cancelStart).toBeGreaterThan(finishStart);
    const finishBlock = moduleSource.slice(finishStart, cancelStart);
    const delayIdx = finishBlock.indexOf('mainHandler.postDelayed(timeoutRunnable, timeoutMs)');
    const drainCallIdx = finishBlock.indexOf('pcmWriter.drainAndClose');
    const stopIdx = finishBlock.indexOf('recognizer.stopListening()');
    expect(delayIdx).toBeGreaterThan(-1);
    expect(drainCallIdx).toBeGreaterThan(delayIdx);
    expect(stopIdx).toBeGreaterThan(drainCallIdx);
    expect(finishBlock).toContain('mainHandler.removeCallbacks(');

    const cancelBlock = moduleSource.slice(cancelStart);
    expect(cancelBlock).toContain('pcmWriter.closeImmediately()');
    expect(moduleSource).toContain('override fun onError(error: Int) {\n      finished.set(true)\n      closeReadEnd()\n      pcmWriter.closeImmediately()');
  });
});

describe('mobile file open-with native boundary contracts', () => {
  it('declares Android ACTION_VIEW only for content/file schemes and whitelisted MIME types', () => {
    const manifest = readFileSync(
      resolve(process.cwd(), 'modules/cindy-incoming-share/android/src/main/AndroidManifest.xml'),
      'utf8',
    );
    const viewFilter = manifest
      .match(/<intent-filter>[\s\S]*?<\/intent-filter>/g)
      ?.find((block) => block.includes('android.intent.action.VIEW'));
    expect(viewFilter).toBeDefined();
    const filter = viewFilter!;
    expect(filter).toContain('android.intent.category.DEFAULT');
    expect(filter).toContain('android.intent.category.BROWSABLE');
    expect(filter).toContain('android:scheme="content"');
    expect(filter).toContain('android:scheme="file"');
    expect(filter).not.toContain('android:scheme="http"');
    expect(filter).not.toContain('android:scheme="https"');
    expect(filter).toContain('android:mimeType="application/pdf"');
    expect(filter).toContain('android:mimeType="text/*"');
    expect(filter).toContain('android:mimeType="image/*"');
    expect(filter).toContain('android:mimeType="application/json"');
    expect(filter).toContain('android:mimeType="application/zip"');
    expect(filter).toContain(
      'android:mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"',
    );
    expect(filter).not.toContain('android:mimeType="*/*"');
    expect(filter).not.toContain('android:mimeType="application/octet-stream"');
    expect(filter).not.toContain('android:mimeType="audio/*"');
    expect(filter).not.toContain('android:mimeType="video/*"');
    expect(filter).not.toContain('android:mimeType="application/vnd.android.package-archive"');
  });

  it('registers the iOS AppDelegate subscriber and gates file:// open handling cleanly', () => {
    const moduleConfig = JSON.parse(
      readFileSync(resolve(process.cwd(), 'modules/cindy-incoming-share/expo-module.config.json'), 'utf8'),
    );
    expect(moduleConfig.apple?.appDelegateSubscribers).toContain('CindyIncomingShareAppDelegateSubscriber');

    const swift = readFileSync(
      resolve(process.cwd(), 'modules/cindy-incoming-share/ios/CindyIncomingShareModule.swift'),
      'utf8',
    );
    expect(swift).toContain('Events("onIncomingShareUpdated")');
    expect(swift).toContain('class CindyIncomingShareAppDelegateSubscriber: ExpoAppDelegateSubscriber');
    expect(swift).toContain('guard url.isFileURL else { return false }');
    expect(swift).toContain('url.startAccessingSecurityScopedResource()');
    expect(swift).toContain('beginBackgroundTask(withName: "CindyIncomingShareOpenFile")');
    expect(swift).toContain('lifetime.expire(on: app)');
    expect(swift).toContain('activeCoordinator?.cancel()');
    expect(swift).toContain('app.endBackgroundTask(activeTaskId)');
    expect(swift).toContain('CindyIncomingShareUpdateBridge.shared.notifyUpdated()');
    expect(swift).toContain('IncomingShareOpenFileIntake.importFile(');
    expect(swift).toContain('Function("cancelPendingImports")');
    expect(swift).toContain('IncomingShareOpenFileGate.shared.invalidatePending()');
    expect(swift).toContain('IncomingShareOpenFileGate.shared.begin');
    expect(swift).toContain('try checkImportCancellation()');
    expect(swift).toContain('_ = try? storage.clear(snapshot)');
    const beginIndex = swift.indexOf('IncomingShareOpenFileGate.shared.begin');
    expect(beginIndex).toBeGreaterThan(-1);
    expect(beginIndex).toBeLessThan(swift.indexOf('containerURL(forSecurityApplicationGroupIdentifier: group)', beginIndex));
    expect(beginIndex).toBeLessThan(swift.indexOf('url.startAccessingSecurityScopedResource()', beginIndex));

    const lifecycle = readFileSync(
      resolve(process.cwd(), 'src/session/mobileColdStartLifecycle.ts'),
      'utf8',
    );
    expect(lifecycle).toContain('installIncomingShareStartupAccountGuard()');

    const activity = readFileSync(
      resolve(
        process.cwd(),
        'modules/cindy-incoming-share/android/src/main/java/app/cindy/incomingshare/IncomingShareActivity.kt',
      ),
      'utf8',
    );
    expect(activity).toContain('IncomingShareIntake.isOwnContentAuthority(');
    expect(activity).toContain('!fileTarget.isFile');
  });
});

describe('android save-as native boundary contracts', () => {
  it('passes the resolved MIME type and sanitized title from the native save entry to the document picker', () => {
    const module = readFileSync(
      resolve(
        process.cwd(),
        'modules/cindy-incoming-share/android/src/main/java/app/cindy/incomingshare/CindyIncomingShareModule.kt',
      ),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const saveStart = module.indexOf('AsyncFunction("saveFileAs")');
    const resultStart = module.indexOf('OnActivityResult', saveStart);
    expect(saveStart).toBeGreaterThan(-1);
    expect(resultStart).toBeGreaterThan(saveStart);
    const saveEntry = module.slice(saveStart, resultStart);
    expect(saveEntry).toMatch(
      /FileSaveSupport\.resolveSaveRequest\(mimeType, fileName\)\s*\{\s*extension\s*->\s*MimeTypeMap\.getSingleton\(\)\.getMimeTypeFromExtension\(extension\)\s*\}/,
    );
    expect(saveEntry).toMatch(/type\s*=\s*request\.mimeType/);
    expect(saveEntry).toMatch(/putExtra\(Intent\.EXTRA_TITLE,\s*request\.title\)/);
    expect(saveEntry).not.toMatch(/type\s*=\s*FileSaveSupport\.normalizeMimeType\(/);
    expect(saveEntry).not.toMatch(/putExtra\(Intent\.EXTRA_TITLE,\s*FileSaveSupport\.normalizeFileName\(/);
  });
});

describe('iOS Live Activity lock screen banner colors', () => {
  const widgets = resolve(process.cwd(), 'plugins/usage-widgets');
  const activity = readFileSync(resolve(widgets, 'CindyAgentActivityWidget.swift'), 'utf8').replace(/\r\n/g, '\n');
  const palette = readFileSync(resolve(widgets, 'WidgetPalette.swift'), 'utf8');
  const between = (start: string, end: string) => {
    const from = activity.indexOf(start);
    const to = activity.indexOf(end, from);
    expect(from, start).toBeGreaterThan(-1);
    expect(to, end).toBeGreaterThan(from);
    return activity.slice(from, to);
  };

  it.runIf(process.platform === 'darwin')('renders a primary title without overriding system activity tints', () => {
    const banner = between('private struct AgentActivityBanner: View', '\n}\n') + '\n}';
    const probe = readFileSync(resolve(process.cwd(), 'scripts/test-agent-activity-banner.swift'), 'utf8');
    const result = spawnSync('xcrun', ['swift', '-'], {
      input: [banner, probe].join('\n'),
      encoding: 'utf8',
      timeout: 90_000,
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr + result.stdout).toBe(0);
  }, 100_000);

  it.each(['running', 'attention', 'completed'])('keeps %s text legible on light and unchanged on dark', (status) => {
    const background = palette.match(/static let background = dynamic\(rgb\(0x([0-9A-F]{6})\), rgb\(0x([0-9A-F]{6})\)\)/);
    const ink = activity.match(new RegExp(`${status}: bannerInk\\(0x([0-9A-F]{6}), dark: standard\\.${status}\\)`));
    expect(ink, `${status} banner ink`).not.toBeNull();
    expect(contrastRatio(`#${ink![1]}`, `#${background![1]}`)).toBeGreaterThanOrEqual(4.5);
    if (status === 'attention') {
      expect(`#${ink![1]}`).toBe(resolveThemeColors('light', true).statusAwaiting);
    }

    expect(activity).toContain(`static let ${status} = Color("agent-island-${status}")`);
    const { components } = JSON.parse(readFileSync(
      resolve(widgets, `Assets.xcassets/agent-island-${status}.colorset/Contents.json`), 'utf8',
    )).colors[0].color;
    const dark = '#' + [components.red, components.green, components.blue]
      .map((value) => Math.round(Number(value) * 255).toString(16).padStart(2, '0')).join('');
    expect(contrastRatio(dark, `#${background![2]}`)).toBeGreaterThanOrEqual(4.5);
    expect(activity).toContain('UIColor { $0.userInterfaceStyle == .dark ? UIColor(dark) : light }');
  });

  it('applies banner inks only to lock screen status text and counts', () => {
    const banner = between('private struct AgentActivityBanner: View', '\n}\n');
    expect(banner).toContain('.foregroundStyle(state.tint(in: .banner))');
    expect(banner).toContain('AgentActivityCounts(state: state, size: 18, tints: .banner)');
    expect(banner).toContain('AgentActivityMascot(state: state, size: 38, showBadge: true)');
    expect(activity.match(/: \.banner\)|in: \.banner\)/g)).toHaveLength(2);
    expect(activity).toContain('var tint: Color { tint(in: .standard) }');
    expect(activity).toContain('var tints = AgentActivityTints.standard');
    expect(activity).toContain('static let standard = Self(running: AgentActivityPalette.running, attention: AgentActivityPalette.attention, completed: AgentActivityPalette.completed)');

    const island = between('} dynamicIsland: { context in', '.keylineTint(state.tint)');
    expect(island).toContain('AgentActivityCounts(state: state, size: 20, showLabels: true)');
    expect(island.match(/AgentActivityCompactCounts\(state: state\)/g)).toHaveLength(2);
    expect(island).toContain('AgentActivityCompactCounts(state: state, limitedWidth: limited)');
    expect(island).not.toContain('tints:');
    expect(between('struct AgentActivityGlance: View', '\n}\n')).not.toContain('.banner');
  });

  it('marks pending work with a dot on compact and minimal islands and keeps narrow islands readable', () => {
    const mascot = between('private struct AgentActivityMascot', 'private struct AgentActivityCounts');
    expect(mascot).toContain('let pending = state.status != "stale" && (state.attentionCount > 0 || state.status == "attention")');
    expect(mascot).toContain('return pending ? AgentActivityTints.standard.attention : nil');
    expect(mascot).toContain('return showBadge || showsCompanion ? state.tint : nil');
    expect(mascot).toContain('.accessibilityLabel(accessibilityText ?? Text(state.detail))');

    const compact = between('private struct AgentActivityCompactCounts', 'private struct AgentActivityAttentionBreakdown');
    expect(compact).toContain('private let tints = AgentActivityTints.standard');
    expect(compact).toContain('number(state.noticeCount).foregroundStyle(state.attentionCount > 0 ? tints.attention : tints.completed)');
    expect(compact).toContain('&& (state.noticeCount > 9 || state.runningCount > 9) {');
    expect(compact).toContain('.font(.system(size: 12, weight: .semibold, design: .rounded))');
    expect(compact).toContain('limitedWidth && value > 99 ? Text(verbatim: "99+")');
    expect(compact).toContain('@Environment(\\.isDynamicIslandLimitedInWidth)');
    expect(compact).toContain('.accessibilityLabel(agentActivityCountLabel(state))');
    expect(compact).toContain('activity.pendingCount');
    expect(compact).toContain('activity.unreadCount');

    const leading = between('} compactLeading: {', '} compactTrailing: {');
    expect(leading.match(/pendingDot: true/g)).toHaveLength(3);
    expect(leading).toContain('.padding(.trailing, limited ? 3 : 0)');
    const minimal = between('} minimal: {', '.keylineTint(state.tint)');
    expect(minimal).toContain('showBadge: true, pendingDot: true, dotInset: 3,');
    expect(mascot).toContain('.offset(x: -dotInset, y: -dotInset)');
    expect(minimal).toContain('agentActivityCountLabel(state)');
    expect(minimal).not.toContain('.accessibilityLabel(');
    expect(activity.match(/pendingDot: true/g)).toHaveLength(4);
  });
});
