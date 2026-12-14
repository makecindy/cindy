import ExpoModulesCore
import UIKit

public final class CindyChatSnowModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyChatSnow")
    View(ChatSnowView.self) {
      Prop("scene") { (view: ChatSnowView, scene: String) in
        view.scene = SnowScene(rawValue: scene)
      }
      Prop("dark") { (view: ChatSnowView, dark: Bool) in view.dark = dark }
      Prop("ice") { (view: ChatSnowView, ice: UIColor) in view.ice = ice }
    }
  }
}

enum SnowScene: String {
  case field, rim, button
}

final class ChatSnowView: ExpoView {
  var scene: SnowScene? { didSet { if oldValue != scene { invalidateSnow() } } }
  var dark = false { didSet { if dark != oldValue { invalidateSnow() } } }
  var ice: UIColor? { didSet { if ice != oldValue { invalidateSnow() } } }
  private var extent = CGSize.zero
  private let snow = CALayer()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    clipsToBounds = true
    layer.addSublayer(snow)
    let center = NotificationCenter.default
    for name in [UIApplication.willResignActiveNotification, UIAccessibility.reduceMotionStatusDidChangeNotification,
                 Notification.Name.NSProcessInfoPowerStateDidChange, ProcessInfo.thermalStateDidChangeNotification] {
      center.addObserver(self, selector: #selector(invalidateSnow), name: name, object: nil)
    }
    center.addObserver(self, selector: #selector(setNeedsLayout), name: UIApplication.didBecomeActiveNotification, object: nil)
  }

  @objc private func invalidateSnow() {
    snow.sublayers = nil
    extent = .zero
    setNeedsLayout()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { invalidateSnow() } else { setNeedsLayout() }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard let window, let scene, let ice, !bounds.isEmpty,
          UIApplication.shared.applicationState == .active,
          !UIAccessibility.isReduceMotionEnabled else { return }
    let process = ProcessInfo.processInfo
    guard process.thermalState != .critical else { return }
    let saving = process.isLowPowerModeEnabled || process.thermalState == .serious
    let height = scene == .field ? max(bounds.height, window.bounds.height) : bounds.height
    let size = CGSize(width: bounds.width.rounded(.up), height: height.rounded(.up))
    guard extent != size else { return }
    extent = size
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    snow.frame = CGRect(origin: .zero, size: size)
    snow.sublayers = SnowFlight.layers(scene: scene, size: size, dark: dark, ice: ice, saving: saving)
    CATransaction.commit()
  }
}
