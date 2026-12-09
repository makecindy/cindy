const { withInfoPlist, withEntitlementsPlist, withAppDelegate, withDangerousMod } = require('expo/config-plugins');
const fs = require('node:fs/promises');
const path = require('node:path');

const sceneAnchor = '// Extension point for config plugins.';
const sceneImports = 'internal import CindyCarPlay\ninternal import CindyShortcuts\n';
const legacyShortcutsScene = `// Cindy Shortcuts: adopt a headless React Native root booted by a background App Intent.
  override func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
                      options connectionOptions: UIScene.ConnectionOptions) {
    if let windowScene = scene as? UIWindowScene,
       let adopted = CindyShortcutsBootstrap.adoptIfNeeded(into: windowScene) {
      window = adopted
      super.scene(scene, openURLContexts: connectionOptions.urlContexts)
      for activity in connectionOptions.userActivities { super.scene(scene, continue: activity) }
      if let shortcut = connectionOptions.shortcutItem {
        super.windowScene(windowScene, performActionFor: shortcut) { _ in }
      }
      return
    }
    super.scene(scene, willConnectTo: session, options: connectionOptions)
  }`;

const sceneExtension = `// Cindy CarPlay: share the Expo root created by either scene (including headless Shortcuts launch).
  override func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
                      options connectionOptions: UIScene.ConnectionOptions) {
    if let windowScene = scene as? UIWindowScene,
       let adopted = CindyShortcutsBootstrap.adoptIfNeeded(into: windowScene) {
      window = adopted
      CindyCarPlayBootstrap.window = adopted
      forwardCarPlayConnection(scene, windowScene: windowScene, options: connectionOptions)
      return
    }
    guard let windowScene = scene as? UIWindowScene,
          let provider = UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider,
          CindyCarPlayBootstrap.window != nil else {
      super.scene(scene, willConnectTo: session, options: connectionOptions)
      CindyCarPlayBootstrap.window = window
      return
    }
    let next = UIWindow(windowScene: windowScene)
    guard CindyCarPlayBootstrap.adopt(next) else { return }
    window = next
    provider.window = next
    next.makeKeyAndVisible()
    CindyCarPlayBootstrap.whenReady { [weak self] in
      self?.forwardCarPlayConnection(scene, windowScene: windowScene, options: connectionOptions)
    }
  }

  private func forwardCarPlayConnection(_ scene: UIScene, windowScene: UIWindowScene,
                                       options connectionOptions: UIScene.ConnectionOptions) {
    super.scene(scene, openURLContexts: connectionOptions.urlContexts)
    for activity in connectionOptions.userActivities { super.scene(scene, continue: activity) }
    if let shortcut = connectionOptions.shortcutItem {
      super.windowScene(windowScene, performActionFor: shortcut) { _ in }
    }
  }`;

const appExtension = `reactNativeFactory = factory
    CindyCarPlayBootstrap.start = { [weak self] window in
      self?.window = window
      factory.startReactNative(withModuleName: "main", in: window, launchOptions: launchOptions)
    }`;

const appSceneConfigAnchor = `return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }`;

const appSceneConfigExtension = `${appSceneConfigAnchor}

  public func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    CindyCarPlayBootstrap.sceneConfiguration(for: connectingSceneSession)
  }`;

function patchAppDelegate(source, enabled = true) {
  source = source
    .replace(/^(?:internal )?import CindyCarPlay\n/m, '')
    .replace(appExtension, 'reactNativeFactory = factory')
    .replace(appSceneConfigExtension, appSceneConfigAnchor);
  if (!enabled) return source;
  const anchor = 'reactNativeFactory = factory';
  if (!source.includes(anchor)) throw new Error('CarPlay: Expo factory setup changed; review shared-root integration');
  if (!source.includes(appSceneConfigAnchor)) {
    throw new Error('CarPlay: Expo AppDelegate launch return changed; review scene configuration routing');
  }
  return 'internal import CindyCarPlay\n' + source
    .replace(anchor, appExtension)
    .replace(appSceneConfigAnchor, appSceneConfigExtension);
}
function patchSceneDelegate(source, enabled = true) {
  const hadCarPlay = source.includes(sceneExtension);
  if (hadCarPlay) {
    source = source
      .replace(new RegExp(`^${sceneImports}(?:import UIKit\n)?`), '')
      .replace(sceneExtension, sceneAnchor);
  }
  if (!enabled) return source;
  if (source.includes(legacyShortcutsScene)) {
    source = source
      .replace(/^(?:internal )?import CindyShortcuts\n/m, '')
      .replace(legacyShortcutsScene, sceneAnchor);
  }
  if (!source.includes(sceneAnchor)) throw new Error('CarPlay: Expo SceneDelegate changed; review shared-root integration');
  const uiKitImport = /^(?:internal )?import UIKit$/m.test(source) ? '' : 'import UIKit\n';
  return sceneImports + uiKitImport + source.replace(sceneAnchor, sceneExtension);
}

module.exports = function withCarPlay(config, { enabled = false } = {}) {
  config = withAppDelegate(config, result => {
    result.modResults.contents = patchAppDelegate(result.modResults.contents, enabled);
    return result;
  });
  config = withDangerousMod(config, ['ios', async result => {
    const file = path.join(result.modRequest.platformProjectRoot, result.modRequest.projectName, 'SceneDelegate.swift');
    await fs.writeFile(file, patchSceneDelegate(await fs.readFile(file, 'utf8'), enabled));
    return result;
  }]);
  config = withEntitlementsPlist(config, result => {
    if (enabled) result.modResults['com.apple.developer.carplay-voice-based-conversation'] = true;
    else delete result.modResults['com.apple.developer.carplay-voice-based-conversation'];
    return result;
  });
  return withInfoPlist(config, result => {
    if (!enabled) {
      const configurations = result.modResults.UIApplicationSceneManifest?.UISceneConfigurations;
      if (configurations) delete configurations.CPTemplateApplicationSceneSessionRoleApplication;
      return result;
    }
    const manifest = result.modResults.UIApplicationSceneManifest ?? {};
    manifest.UISceneConfigurations = {
      ...manifest.UISceneConfigurations,
      CPTemplateApplicationSceneSessionRoleApplication: [{
        UISceneConfigurationName: 'Cindy CarPlay',
        UISceneClassName: 'CPTemplateApplicationScene',
        UISceneDelegateClassName: 'CindyCarPlaySceneDelegate',
      }],
    };
    result.modResults.UIApplicationSceneManifest = manifest;
    return result;
  });
};
module.exports.patchAppDelegate = patchAppDelegate;
module.exports.patchSceneDelegate = patchSceneDelegate;
