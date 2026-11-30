import AVFoundation
import CarPlay
import UIKit

@available(iOS 26.4, *)
@MainActor
final class CarPlayVoiceController: NSObject, CPInterfaceControllerDelegate {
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
  private weak var companionsList: CPListTemplate?
  private var companionItems: [String: CPListItem] = [:]
  private var companionSignatures: [String: String] = [:]
  private var pendingRootRender = false
  private var lastSelectedSignature = ""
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

  private func carScale() -> CGFloat {
    let scale = interface?.carTraitCollection.displayScale ?? 2.0
    return scale > 0 ? scale : 2.0
  }

  func connect(_ controller: CPInterfaceController, active: Bool) {
    interface = controller
    controller.delegate = self
    sceneActive = active
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    pendingRootRender = false
    render()
    connectionChanged?(connectionSnapshot())
  }

  private func render() {
    guard let controller = interface else { return }
    pendingRootRender = false
    let selectedRow = companions.first { $0["id"] == selected }
    lastSelectedSignature = selectedRow.map { CindyCarPlayAvatar.signature(for: $0) } ?? ""
    let scale = carScale()
    let definitions = [("unavailable", "iphone"), ("ready", "mic"),
                       ("listening", "waveform"), ("processing", "ellipsis"), ("speaking", "speaker.wave.2")]
    let states = definitions.map { id, icon in
      let title: String
      if id == "unavailable" {
        title = label(reason)
      } else if id == "ready" {
        title = selectedRow?["name"] ?? label(id)
      } else {
        title = label(id)
      }
      let image: UIImage?
      if id != "unavailable", let row = selectedRow {
        image = CindyCarPlayAvatar.voiceStateImage(for: row, state: id, scale: scale)
      } else {
        image = UIImage(systemName: icon)
      }
      let state = CPVoiceControlState(identifier: id, titleVariants: [title], image: image, repeats: false)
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
      guard success, let self, self.template === template else { return }
      template.activateVoiceControlState(withIdentifier: self.state)
    }
  }

  func configure(_ rows: [[String: String]], selected: String, reason: String) {
    companions = rows
    let nextSelectedRow = rows.first { $0["id"] == selected }
    let nextSignature = nextSelectedRow.map { CindyCarPlayAvatar.signature(for: $0) } ?? ""
    let rootChanged = self.reason != reason || self.selected != selected || self.lastSelectedSignature != nextSignature
    self.selected = selected
    self.reason = reason

    if let list = companionsList, let interface, interface.topTemplate === list {
      let scale = carScale()
      let maxSize = CPListItem.maximumImageSize
      for row in rows {
        guard let id = row["id"], let item = companionItems[id] else { continue }
        let sig = CindyCarPlayAvatar.signature(for: row)
        if companionSignatures[id] != sig {
          companionSignatures[id] = sig
          item.setImage(CindyCarPlayAvatar.listItemImage(for: row, maxSize: maxSize, scale: scale))
        }
      }
      if rootChanged { pendingRootRender = true }
      return
    }
    if rootChanged { render() }
  }

  private func showCompanions() {
    guard let interface, sceneActive else { return }
    if let list = companionsList, interface.topTemplate === list { return }
    let scale = carScale()
    let maxSize = CPListItem.maximumImageSize
    var nextItems: [String: CPListItem] = [:]
    var nextSignatures: [String: String] = [:]
    let items = companions.prefix(CPListTemplate.maximumItemCount).map { row in
      let avatar = CindyCarPlayAvatar.listItemImage(for: row, maxSize: maxSize, scale: scale)
      let item = CPListItem(
        text: row["name"] ?? "",
        detailText: row["id"] == selected ? label("selected") : nil,
        image: avatar
      )
      item.handler = { [weak self] _, completion in
        self?.companionsList = nil
        self?.companionItems.removeAll()
        self?.companionSignatures.removeAll()
        self?.command?("select:" + (row["id"] ?? ""))
        interface.popToRootTemplate(animated: true, completion: nil)
        completion()
      }
      if let id = row["id"] {
        nextItems[id] = item
        nextSignatures[id] = CindyCarPlayAvatar.signature(for: row)
      }
      return item
    }
    let list = CPListTemplate(title: label("companions"), sections: [CPListSection(items: items)])
    list.emptyViewTitleVariants = [label("noCompanions")]
    companionsList = list
    companionItems = nextItems
    companionSignatures = nextSignatures
    interface.pushTemplate(list, animated: true, completion: nil)
  }

  nonisolated func templateDidAppear(_ aTemplate: CPTemplate, animated: Bool) {
    Task { @MainActor in
      guard aTemplate === self.template else { return }
      self.companionsList = nil
      self.companionItems.removeAll()
      self.companionSignatures.removeAll()
      if self.pendingRootRender { self.render() }
    }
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
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    pendingRootRender = false
    interface?.delegate = nil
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
