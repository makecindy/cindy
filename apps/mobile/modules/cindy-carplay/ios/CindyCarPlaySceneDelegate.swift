import AVFoundation
import CarPlay
import UIKit

@available(iOS 26.4, *)
@MainActor
final class CarPlayVoiceController: NSObject {
  static let shared = CarPlayVoiceController()
  var owner: String?
  var command: ((String) -> Void)?
  var connectionChanged: (([String: Bool]) -> Void)?
  private var sceneActive = false
  private weak var interface: CPInterfaceController?
  private var companions: [[String: String]] = []
  private var selected = ""
  private var reason = "connecting"
  private var template: CPVoiceControlTemplate?
  private var ready = false
  private var state = "unavailable"
  private var interruptionObserver: NSObjectProtocol?

  override init() {
    super.init()
    interruptionObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
    ) { notification in
      guard (notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
        == AVAudioSession.InterruptionType.began.rawValue else { return }
      Task { @MainActor in self.update("unavailable"); self.command?("cancel") }
    }
  }

  private func label(_ key: String) -> String {
    let bundle = Bundle(for: CarPlayVoiceController.self)
    let resources = bundle.url(forResource: "CindyCarPlay", withExtension: "bundle")
      .flatMap(Bundle.init(url:)) ?? bundle
    return resources.localizedString(forKey: key, value: key, table: nil)
  }

  func connect(_ controller: CPInterfaceController, active: Bool) {
    interface = controller
    sceneActive = active
    render()
    connectionChanged?(connectionSnapshot())
  }

  private func render() {
    guard let controller = interface else { return }
    let definitions = [("unavailable", "iphone"), ("ready", "mic"),
                       ("listening", "waveform"), ("processing", "ellipsis"), ("speaking", "speaker.wave.2")]
    let states = definitions.map { id, icon in
      let state = CPVoiceControlState(identifier: id, titleVariants: [id == "unavailable" ? label(reason) : id == "ready" ? (companions.first { $0["id"] == selected }?["name"] ?? label(id)) : label(id)],
                                     image: UIImage(systemName: icon), repeats: false)
      if id == "ready" {
        state.actionButtons = [button("start", "mic.fill")]
      } else if id == "listening" || id == "processing" || id == "speaking" {
        state.actionButtons = [button("cancel", "phone.down.fill")]

      }
      return state
    }
    let template = CPVoiceControlTemplate(voiceControlStates: states)
    self.template = template
    template.trailingNavigationBarButtons = [CPBarButton(title: label("companions")) { [weak self] _ in
      self?.command?("cancel")
      self?.showCompanions()
    }]
    template.leadingNavigationBarButtons = [CPBarButton(title: label("retry")) { [weak self] _ in
      self?.command?("refresh")
    }]
    controller.setRootTemplate(template, animated: false) { [weak self] success, _ in
      guard success, let self else { return }
      template.activateVoiceControlState(withIdentifier: self.state)
    }
  }

  func configure(_ rows: [[String: String]], selected: String, reason: String) {
    companions = rows
    let changed = self.reason != reason || self.selected != selected
    self.selected = selected
    self.reason = reason
    if changed { render() }
  }

  private func showCompanions() {
    guard let interface, sceneActive else { return }
    let items = companions.prefix(CPListTemplate.maximumItemCount).map { row in
      let item = CPListItem(text: row["name"] ?? "", detailText: row["id"] == selected ? label("selected") : nil)
      item.handler = { [weak self] _, completion in
        self?.command?("select:" + (row["id"] ?? ""))
        interface.popToRootTemplate(animated: true, completion: nil)
        completion()
      }
      return item
    }
    let list = CPListTemplate(title: label("companions"), sections: [CPListSection(items: items)])
    list.emptyViewTitleVariants = [label("noCompanions")]
    interface.pushTemplate(list, animated: true, completion: nil)
  }

  private func button(_ action: String, _ icon: String) -> CPButton {
    let image = UIImage(systemName: icon)!
    image.accessibilityLabel = label(action)
    return CPButton(image: image) { [weak self] _ in
      guard let self, self.ready, self.sceneActive else { return }
      self.command?(action)
    }
  }

  func update(_ requested: String) {
    let next = sceneActive ? requested : "unavailable"
    guard ["ready", "listening", "processing", "speaking", "unavailable"].contains(next) else { return }
    ready = next != "unavailable"
    state = next
    template?.activateVoiceControlState(withIdentifier: next)
  }

  func connectionSnapshot() -> [String: Bool] {
    ["connected": template != nil, "active": sceneActive]
  }

  func setSceneActive(_ active: Bool) {
    sceneActive = active
    if !active {
      command?("cancel")
      update("unavailable")
    }
    connectionChanged?(connectionSnapshot())
  }

  func disconnect() {
    template = nil
    interface = nil
    sceneActive = false
    connectionChanged?(connectionSnapshot())
    command?("cancel")
  }
}

@available(iOS 26.4, *)
@objc(CindyCarPlaySceneDelegate)
public final class CindyCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
  public func templateApplicationScene(_ scene: CPTemplateApplicationScene,
                                      didConnect interfaceController: CPInterfaceController) {
    CindyCarPlayBootstrap.ensureStarted()
    CarPlayVoiceController.shared.connect(interfaceController, active: scene.activationState == .foregroundActive)
  }
  public func sceneDidBecomeActive(_ scene: UIScene) {
    CarPlayVoiceController.shared.setSceneActive(true)
  }
  public func sceneWillResignActive(_ scene: UIScene) {
    CarPlayVoiceController.shared.setSceneActive(false)
  }

}

@available(iOS 26.4, *)
extension CindyCarPlaySceneDelegate {
  public func templateApplicationScene(_ scene: CPTemplateApplicationScene,
                                      didDisconnect interfaceController: CPInterfaceController) {
    CarPlayVoiceController.shared.disconnect()
  }
}
