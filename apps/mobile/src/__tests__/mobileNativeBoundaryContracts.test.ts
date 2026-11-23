import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// guard: Reanimated serializes worklet captures across UI/JS native runtimes.
// A Node mock cannot reproduce a captured runOnJS wrapper becoming a non-callable
// RemoteFunction; retain the original cross-runtime regression in required guard.
it('invokes the composer attach bridge inline inside the worklet', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/session/composerPullThrough.tsx'), 'utf8',
  ).replace(/\r\n/g, '\n');
  expect(source).toContain('runOnJS(setAttach)(');
  expect(source).not.toMatch(/=\s*runOnJS\(setAttach\)/);
});

// guard: export spans Swift rendering, a hidden WebView, and the system share
// extension's deferred file read. These contracts cannot run in the JS unit host.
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
  // Selection now closes before opening the sheet. File lifetime still follows
  // the native promise, independent of that UI state.
  expect(route).toContain('if (!shareCompleted && localUri)');
});

// guard: native WebView commands and late callbacks cross the React/native host
// boundary; the runtime models and richContentViews exercise their behavior.
it('cancels native player loading and rejects callbacks after editor disposal', () => {
  const media = readFileSync(resolve(process.cwd(), 'src/session/mediaPlayerWebView.tsx'), 'utf8');
  const composer = readFileSync(resolve(process.cwd(), 'src/session/ComposerRichInput.tsx'), 'utf8');
  expect(media).toContain('webViewRef.current?.stopLoading();');
  expect(media).toContain('lifecycleRef.current.consumeReloadOnActive()');
  expect(media).toContain('if (!mountedRef.current) return;');
  expect(composer).toContain('if (disposedRef.current) return;');
});

// guard: mobile-development.md native/runtime boundary and engineering-conventions.md section 3.2.
// Native distribution authority, recording cleanup, and delegate/JS call sites must stay connected.
// JS unit tests exercise their bridges but cannot execute Swift, Android delegates, or native clipping.
// Keep existing cross-runtime assertions here; do not substitute these for the unit behavior suites.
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
      resolve(process.cwd(), 'app/settings.tsx'),
      'utf8',
    );

    expect(swift).toContain('try await AppTransaction.shared');
    expect(swift).toContain('case .verified(let transaction)');
    expect(swift).toContain('case .sandbox:');
    expect(swift).toContain('receiptName == "sandboxReceipt"');
    expect(moduleConfig).toContain('"platforms": ["apple"]');
    expect(moduleConfig).not.toContain('"android"');
    // The async StoreKit lookup must complete inside the endpoint gate, before
    // REVIEW_MODE is consumed by any update hook or settings screen.
    expect(endpointGate).toContain('resolveIsTestFlight: isTestFlightBuild');
    // Startup, settings, and resume must all consume the resolved TestFlight
    // state before deciding whether the full-package channel is available.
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

  // guard: mobile-development.md native audio boundary — JS tests cannot run AVAudioSession or
  // CoreAudio capture. Lock in speech-ready session mode, Bluetooth HFP input routing,
  // and shared session ownership matching.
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

    // iOS full-duplex VoiceProcessingIO + in-engine 24 kHz player + CarAudio-scoped fallback & interruption resume
    expect(iosModule).toContain('mode: .voiceChat');
    expect(iosModule).toContain('mode: .default');
    expect(iosModule).toContain('isCarAudioRoute');
    expect(iosModule).toContain('.allowBluetoothA2DP');
    expect(iosModule).toContain('ownedSessionMode');
    expect(iosModule).toContain('AVAudioEngineConfigurationChange');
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

    // CarPlay glossary terminology, native on-demand CPInformationTemplate live captions, host metadata, background survival, non-cancelling disconnect, and pop-race guard
    const carPlayStrings = readFileSync(
      resolve(process.cwd(), 'modules/cindy-carplay/ios/en.lproj/Localizable.strings'),
      'utf8',
    );
    const carPlayDelegate = readFileSync(
      resolve(process.cwd(), 'modules/cindy-carplay/ios/CindyCarPlaySceneDelegate.swift'),
      'utf8',
    );
    const carPlayModule = readFileSync(
      resolve(process.cwd(), 'modules/cindy-carplay/ios/CindyCarPlayModule.swift'),
      'utf8',
    );
    expect(carPlayStrings).toContain('"companions" = "Buddies";');
    expect(carPlayStrings).not.toMatch(/=\s*"[^"]*companions?/i);
    expect(carPlayModule).toContain('AsyncFunction("setTranscript")');
    expect(carPlayModule).toContain('CarPlayTranscriptPayloadRecord');
    expect(carPlayDelegate).toContain('Self.liveCallStates.contains(self.state)');
    expect(carPlayDelegate).not.toContain('AVAudioSession.interruptionNotification');
    expect(carPlayDelegate).toContain('isPoppingToRoot');
    expect(carPlayDelegate).toContain('contentStyleDidChange');
    expect(carPlayDelegate).not.toContain('maybeAutoOpenCaptions');
    expect(carPlayDelegate).toContain('makeCaptionsBarButton');
    expect(carPlayDelegate).toContain('CPInformationTemplate');
    expect(carPlayDelegate).toContain('refreshCaptionsIfVisible');
    expect(carPlayDelegate).toContain('row["hostName"]');
    expect(carPlayDelegate).toContain('row["hostOnline"]');
    const disconnectBlock = carPlayDelegate.slice(carPlayDelegate.indexOf('func disconnect()'));
    expect(disconnectBlock).not.toContain('command?("cancel")');

    // Android full-duplex MODE_IN_COMMUNICATION + AcousticEchoCanceler + AudioTrack player
    expect(androidCapture).toContain('VOICE_COMMUNICATION');
    expect(androidCapture).toContain('AcousticEchoCanceler');
    expect(androidModule).toContain('MODE_IN_COMMUNICATION');
    expect(androidPlayer).toContain('USAGE_VOICE_COMMUNICATION');
    expect(androidModule).toContain('AsyncFunction("enqueuePlayback")');
    expect(androidModule).toContain('AsyncFunction("stopPlayback")');
    expect(androidModule).toContain('AsyncFunction("setCaptureMuted")');
    expect(androidModule).toContain('AsyncFunction("playCue")');

    // Cold-update capability probe gracefully detects older native binaries
    expect(jsBridge).toContain('isMobileVoiceCallAudioSupported');
    expect(jsBridge).toContain('startMobileVoiceCallAudio');

    // Voice call bar waveform must run on the GPU native driver (never JS-driven setNativeProps height)
    // to prevent iOS background CPU watchdog kills during locked-screen CarPlay calls.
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

  it('releases composer focus that a covering sheet leaves without a keyboard', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'modules/cindy-composer/ios/CindyComposerModule.swift'),
      'utf8',
    );

    expect(source).toContain('UIResponder.keyboardWillHideNotification');
    // A SwiftUI sheet is registered as presented only by the time the keyboard
    // has finished hiding, and it may be presented by a child hosting controller.
    expect(source).toContain('UIResponder.keyboardDidHideNotification');
    expect(source).toContain('pending.append(contentsOf: controller.children)');
    expect(source).toContain('guard editor.isFirstResponder, coveredByPresentation else { return }');
    expect(source).toContain('AsyncFunction("blur") { (view: CindyComposerView) in view.blur() }');
    expect(source).toContain('guard !releasingForPresentation else { return }');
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

  // DESIGN §5: the same native ancestor must clip input, palette, and held cards.
  it('keeps all bottom controls under the native reservation clipping ancestor', () => {
    const source = ts.createSourceFile('session.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const elements = new Map<string, ts.JsxElement>();
    function visit(node: ts.Node) {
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
    for (const component of ['SessionComposerPalette', 'ComposerActivityStatus', 'SessionComposerInput']) {
      expect(viewport.getText(source)).toContain('<' + component);
    }
  });
  // mobile-development.md: Metro-only manifest routing must not enter native fingerprint config.
  it('connects Metro manifest injection to runtime while keeping dev release routing outside production config', () => {
    const runtime = readFileSync(resolve(process.cwd(), 'src/config/env.ts'), 'utf8');
    const config = readFileSync(resolve(process.cwd(), 'app.config.js'), 'utf8');
    expect(runtime).toContain('process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL');
    expect(config).toContain("...(region === 'dev'");
    expect(config).toContain('EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL:');
    expect(config).toContain("resolveManifestBaseUrl('cn')");
    expect(config).not.toContain('xdtProductionEnv: mobileBundleEnv');
  });
  // guard: mobile-development.md「Android 桌面入口组件」. 三套版式共用 root / icon / title
  // 这组 id；RemoteViews 碰到布局里没有的 id 会抛 ActionException，整次更新被桌面拒绝，
  // 组件就停在旧画面且没有可见报错。原生端没有可跑的渲染测试，只能在 guard 里锁。
  it('keeps every entry widget layout carrying the view ids the provider updates', () => {
    const xml = (path: string) => readFileSync(
      resolve(process.cwd(), 'modules/cindy-entry-widget/android/src/main/res', path),
      'utf8',
    );
    const shared = ['cindy_entry_widget_root', 'cindy_entry_widget_icon', 'cindy_entry_widget_title'];
    for (const name of ['cindy_entry_widget', 'cindy_entry_widget_compact', 'cindy_entry_widget_row']) {
      const layout = xml(`layout/${name}.xml`);
      for (const id of shared) expect(layout).toContain(`@+id/${id}`);
      // 电脑名只属于标准卡：紧凑 / 横排版式一旦带上它，Provider 的 CARD 分支就会碰到
      // 不存在的 id（也可能反过来让紧凑版被多写一行）。
      if (name === 'cindy_entry_widget') expect(layout).toContain('@+id/cindy_entry_widget_subtitle');
      else expect(layout).not.toContain('cindy_entry_widget_subtitle');
    }
  });
  // guard: 版式只有一套，日夜差异全在 values(-night)/colors.xml。夜间只覆盖该翻的几个，
  // 少一份定义时系统会默默退回白天值；引用了一个压根没定义的名字则整份布局编译不过，
  // 所以两头都要锁。
  it('defines every entry widget colour, with night only overriding', () => {
    const dir = 'modules/cindy-entry-widget/android/src/main/res';
    const read = (path: string) => readFileSync(resolve(process.cwd(), dir, path), 'utf8');
    const names = (xml: string, pattern: RegExp) => [...xml.matchAll(pattern)].map((match) => match[1]);
    const referenced = ['layout/cindy_entry_widget.xml', 'layout/cindy_entry_widget_compact.xml',
      'layout/cindy_entry_widget_row.xml', 'drawable/cindy_entry_widget_card.xml']
      .flatMap((file) => names(read(file), /@color\/([a-z0-9_]+)/g));
    const day = names(read('values/colors.xml'), /<color name="([a-z0-9_]+)"/g);
    const night = names(read('values-night/colors.xml'), /<color name="([a-z0-9_]+)"/g);
    expect(referenced.length).toBeGreaterThan(0);
    for (const colour of new Set(referenced)) expect(day).toContain(colour);
    // 坐在卡片底板上的三处必须随主题翻转；只补白天会让深色卡片上出现深色字。
    for (const colour of ['cindy_entry_widget_card', 'cindy_entry_widget_text', 'cindy_entry_widget_text_secondary']) {
      expect(night).toContain(colour);
    }
    // 夜间只能覆盖白天已有的名字，不能凭空多出只在深色模式存在的颜色。
    for (const colour of night) expect(day).toContain(colour);
  });
});

// guard: mobile-development.md Google Play install authority: all JS update entry points must honor it.
it('keeps content OTA independent while suppressing website APK checks on Google Play installs', () => {
const layout = readFileSync(resolve(process.cwd(), 'app/_layout.tsx'), 'utf8');
expect(layout).toContain('const otaReady = useStartupOtaGate(channel);');
const settings = readFileSync(resolve(process.cwd(), 'app/settings.tsx'), 'utf8');
expect(settings).toContain('isGooglePlayInstallation: playManagedUpdates,');
expect(settings).toContain('checkBundleUpdate: bundleCheckEnabled ? checkBundleUpdate : undefined,');
expect(settings).toContain('const updateCheckEnabled = bundleCheckEnabled || updatesEnabled;');
expect(settings).toContain("t('settings.version.googlePlayUpdateManaged')");
});

// guard: native persistent history hosts must wrap routes and replace route prefetch ownership.
describe('persistent native history ownership', () => {
  // guard: mobile-development.md native rendering boundary; a route-local notice cannot
  // paint above Android's opaque resident message surface regardless of its zIndex.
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
    const parent = notices[0]!.parent;
    expect(ts.isJsxElement(parent)).toBe(true);
    if (!ts.isJsxElement(parent)) return;
    expect(parent.openingElement.tagName.getText(source)).toBe('MessageHistoryOverlay');
    // Unlike the sidebar panel, a notice needs the overlay on persistent layouts too.
    expect(parent.openingElement.attributes.properties).toHaveLength(0);
  });
  // guard: keep the real route wired to the shared list and native clipping layers.
  // The provider behavior suite cannot exercise Android native stacking.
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
    // Source structure is independent of checkout line endings.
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
