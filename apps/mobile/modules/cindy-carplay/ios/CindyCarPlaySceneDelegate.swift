import CarPlay
import UIKit

private func carPlayLabel(_ key: String) -> String {
  let bundle = Bundle(for: CindyCarPlayUnsupportedSceneDelegate.self)
  let resources = bundle.url(forResource: "CindyCarPlay", withExtension: "bundle")
    .flatMap(Bundle.init(url:)) ?? bundle
  return resources.localizedString(forKey: key, value: key, table: nil)
}

@available(iOS 26.4, *)
@MainActor
final class CarPlayVoiceController: NSObject, CPInterfaceControllerDelegate {
  static let shared = CarPlayVoiceController()
  var owner: String? {
    didSet {
      guard owner != oldValue else { return }
      clearHistory()
      companions = []
      selected = ""
      reason = "connecting"
      if let interface, interface.topTemplate !== template {
        interface.popToRootTemplate(animated: false, completion: nil)
      }
      update("unavailable")
      if interface != nil { render() }
    }
  }
  var command: ((String) -> Void)?
  var connectionChanged: (([String: Bool]) -> Void)?

  private static let recoverableReasons: Set<String> = [
    "connectionFailed",
    "voiceFailed",
    "noSpeech",
    "offline",
    "saveFailed",
    "configureVoice",
    "upgradeHost",
    "busy",
    "phoneOnly",
    "unavailableTask",
    "noResult",
  ]
  private static let liveCallStates: Set<String> = ["listening", "processing", "speaking"]

  private lazy var reader = CindyCarPlayReader()
  private var recent: [[String: String]] = []
  private weak var recentList: CPListTemplate?
  private weak var detail: CPInformationTemplate?
  private var detailID: String?
  private var readingID: String?
  private var sceneActive = false
  private var contentStyle: UIUserInterfaceStyle = .unspecified
  private weak var interface: CPInterfaceController?
  private var companions: [[String: String]] = []
  private var selected = ""
  private var reason = "connecting"
  private var muted = false
  private var isSettingRootTemplate = false
  private var needsPostSetRootRender = false
  private var template: CPVoiceControlTemplate?
  private weak var companionsList: CPListTemplate?
  private var companionItems: [String: CPListItem] = [:]
  private var companionSignatures: [String: String] = [:]
  private var isPoppingToRoot = false
  private var pendingRootRender = false
  private var lastSelectedSignature = ""
  private var ready = false
  private var state = "unavailable"

  private func label(_ key: String) -> String {
    carPlayLabel(key)
  }

  private func carScale() -> CGFloat {
    let scale = interface?.carTraitCollection.displayScale ?? 2.0
    return scale > 0 ? scale : 2.0
  }

  private func resolvedStyle() -> UIUserInterfaceStyle {
    if contentStyle != .unspecified { return contentStyle }
    let traitStyle = interface?.carTraitCollection.userInterfaceStyle ?? .unspecified
    return traitStyle == .unspecified ? .dark : traitStyle
  }

  private func trimmed(_ value: String?) -> String? {
    guard let s = value?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return s
  }

  private func selectedRow() -> [String: String]? {
    companions.first { $0["id"] == selected }
  }

  func connect(_ controller: CPInterfaceController, active: Bool, style: UIUserInterfaceStyle) {
    interface = controller
    controller.delegate = self
    sceneActive = active
    contentStyle = style
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    clearHistory()
    isPoppingToRoot = false
    pendingRootRender = false
    isSettingRootTemplate = false
    needsPostSetRootRender = false
    render()
    connectionChanged?(connectionSnapshot())
  }

  func setContentStyle(_ style: UIUserInterfaceStyle) {
    guard style != .unspecified, style != contentStyle else { return }
    contentStyle = style
    guard template != nil else { return }
    if isPushedTemplateVisibleOrPopping() {
      pendingRootRender = true
      return
    }
    render()
  }

  private func isPushedTemplateVisibleOrPopping() -> Bool {
    if isPoppingToRoot { return true }
    guard let interface else { return false }
    return interface.topTemplate != nil && interface.topTemplate !== template
  }

  private func updateNavigationBars(for template: CPVoiceControlTemplate, activeState: String) {
    let live = Self.liveCallStates.contains(activeState)
    template.leadingNavigationBarButtons = []
    template.trailingNavigationBarButtons = []
    if live {
      if readingID == nil && CPVoiceControlState.maximumActionButtonCount < 2 {
        template.trailingNavigationBarButtons = [makeMuteBarButton(scale: carScale())]
      }
      return
    }
    if owner != nil && !["signIn", "connecting", "unlock"].contains(reason) {
      template.leadingNavigationBarButtons = [CPBarButton(title: label("recent")) { [weak self] _ in
        self?.showRecent()
      }]
    }
    template.trailingNavigationBarButtons = companions.isEmpty ? [] : [makeBuddiesBarButton()]
  }

  private func makeBuddiesBarButton() -> CPBarButton {
    CPBarButton(title: label("companions")) { [weak self] _ in
      self?.showCompanions()
    }
  }

  private func makeMuteBarButton(scale: CGFloat) -> CPBarButton {
    let img = CindyCarPlayAvatar.navBarMuteImage(muted: muted, scale: scale)
    img.accessibilityLabel = label(muted ? "unmute" : "mute")
    return CPBarButton(image: img) { [weak self] _ in
      guard let self, self.sceneActive, Self.liveCallStates.contains(self.state) else { return }
      self.command?("toggleMute")
    }
  }

  private func liveCallStatusText(for id: String) -> String {
    (id == "listening" && muted) ? label("muted") : label(id)
  }

  private func titleVariants(for id: String, selectedRow: [String: String]?) -> [String] {
    let buddyName = trimmed(selectedRow?["name"])
    let hostName = trimmed(selectedRow?["hostName"])

    if id == "unavailable" {
      if reason == "offline", let hostName {
        return [String(format: label("hostOfflineFormat"), hostName), label("offline")]
      }
      return [label(reason)]
    }
    if id == "ready" {
      if let buddyName, let hostName {
        return ["\(buddyName) · \(hostName)", buddyName]
      }
      return [buddyName ?? label("ready")]
    }
    if readingID != nil { return [label(id == "speaking" ? "reading" : "loading")] }
    let statusText = liveCallStatusText(for: id)
    if let buddyName {
      return ["\(buddyName) · \(statusText)", statusText]
    }
    return [statusText]
  }

  private func actionButtons(for id: String, scale: CGFloat) -> [CPButton] {
    let maxButtons = max(1, CPVoiceControlState.maximumActionButtonCount)
    switch id {
    case "ready":
      return [actionButton(action: "start", labelKey: "start", kind: .start, scale: scale, requiresReady: true)]
    case "listening", "processing", "speaking":
      let endButton = actionButton(action: "cancel", labelKey: "cancel", kind: .endCall, scale: scale, requiresReady: true)
      if readingID == nil && maxButtons >= 2 {
        let muteButton = actionButton(
          action: "toggleMute",
          labelKey: muted ? "unmute" : "mute",
          kind: muted ? .unmute : .mute,
          scale: scale,
          requiresReady: true
        )
        return [muteButton, endButton]
      }
      return [endButton]
    case "unavailable" where Self.recoverableReasons.contains(reason):
      return [actionButton(action: "refresh", labelKey: "retry", kind: .retry, scale: scale, requiresReady: false)]
    default:
      return []
    }
  }

  private func clearHistory() {
    if readingID != nil { reader.stop() }
    readingID = nil
    recent = []
    recentList = nil
    detail = nil
    detailID = nil
  }

  func setRecent(_ rows: [[String: String]]) {
    guard rows != recent else { return }
    recent = rows
    recentList?.updateSections(recentSections())
    if let detail, let detailID {
      let row = recent.first { $0["id"] == detailID }
      detail.title = row?["title"] ?? label("recent")
      detail.items = detailItems(row)
      detail.actions = detailActions(row)
    }
  }

  private func recentSections() -> [CPListSection] {
    let limit = min(8, CPListTemplate.maximumItemCount)
    let items = recent.prefix(limit).compactMap { row -> CPListItem? in
      guard let id = row["id"], let title = row["title"], let status = row["status"] else { return nil }
      let symbol: String
      switch status {
      case "phoneOnly": symbol = "iphone"
      case "running": symbol = "waveform"
      case "offlineShort": symbol = "wifi.slash"
      case "task": symbol = "checklist"
      default: symbol = "bubble.left.and.bubble.right"
      }
      let image = UIImage(systemName: symbol)?.withRenderingMode(.alwaysTemplate)
      let item = CPListItem(text: title, detailText: label(status), image: image, accessoryImage: nil, accessoryType: .disclosureIndicator)
      item.handler = { [weak self] _, completion in
        self?.showDetail(id)
        completion()
      }
      return item
    }
    return items.isEmpty ? [] : [CPListSection(items: items)]
  }

  private func showRecent() {
    guard let interface, sceneActive, !isSettingRootTemplate, !isPoppingToRoot,
          interface.topTemplate === template, !Self.liveCallStates.contains(state) else { return }
    let list = makeRecentList()
    recentList = list
    interface.pushTemplate(list, animated: true, completion: nil)
  }

  func makeRecentList() -> CPListTemplate {
    let list = CPListTemplate(title: label("recent"), sections: recentSections())
    list.emptyViewTitleVariants = [label("noRecent")]
    list.emptyViewSubtitleVariants = [label("noRecentHint")]
    return list
  }

  private func detailItems(_ row: [String: String]?) -> [CPInformationItem] {
    [CPInformationItem(title: label(row?["status"] ?? "unavailableTask"), detail: nil)]
  }

  private func canChoose(_ row: [String: String], read: Bool) -> Bool {
    guard let status = row["status"], ["running", "conversation", "task"].contains(status) else { return false }
    return read ? status != "running" : row["mode"] != "listenOnly"
  }

  private func detailActions(_ row: [String: String]?) -> [CPTextButton] {
    guard let row, let id = row["id"] else { return [] }
    var actions: [CPTextButton] = []
    if canChoose(row, read: false) {
      actions.append(CPTextButton(title: label("resume"), textStyle: .confirm) { [weak self] _ in
        self?.choose(id, read: false)
      })
    }
    if canChoose(row, read: true) {
      actions.append(CPTextButton(title: label("listen"), textStyle: .normal) { [weak self] _ in
        self?.choose(id, read: true)
      })
    }
    return actions
  }

  func makeDetail(_ row: [String: String]) -> CPInformationTemplate {
    CPInformationTemplate(title: row["title"] ?? label("recent"), layout: .leading,
                          items: detailItems(row), actions: detailActions(row))
  }

  private func showDetail(_ id: String) {
    guard let interface, sceneActive, interface.topTemplate === recentList,
          let row = recent.first(where: { $0["id"] == id }) else { return }
    let info = makeDetail(row)
    detailID = id
    detail = info
    interface.pushTemplate(info, animated: true, completion: nil)
    if row["status"] == "phoneOnly" { command?("refreshRecent:" + id) }
  }

  private func choose(_ id: String, read: Bool) {
    guard let interface, sceneActive, !isPoppingToRoot, let owner, interface.topTemplate === detail,
          detailID == id, !Self.liveCallStates.contains(state) else { return }
    isPoppingToRoot = true
    interface.popToRootTemplate(animated: true) { [weak self] success, _ in
      Task { @MainActor in
        guard let self, self.owner == owner else { return }
        self.finishPopToRoot()
        guard success, self.sceneActive, !Self.liveCallStates.contains(self.state),
              let row = self.recent.first(where: { $0["id"] == id }),
              self.canChoose(row, read: read) else { return }
        if read {
          self.readingID = id
          self.update("processing")
          self.render()
        }
        self.command?((read ? "read:" : "resume:") + id)
      }
    }
  }

  func stopReading() {
    guard readingID != nil else { return }
    reader.stop()
    readingID = nil
    render()
  }

  func speak(id: String, text: String) -> Bool {
    guard sceneActive, readingID == id, !text.isEmpty, state == "processing" else { return false }
    update("speaking")
    reader.read(text) { [weak self] in
      guard let self, self.readingID == id else { return }
      self.command?("readFinished:" + id)
    }
    return true
  }

  func makeVoiceState(
    id: String,
    selectedRow: [String: String]?,
    style: UIUserInterfaceStyle,
    scale: CGFloat
  ) -> CPVoiceControlState {
    let titles = titleVariants(for: id, selectedRow: selectedRow)
    let hero = CindyCarPlayAvatar.voiceStateImage(
      for: selectedRow,
      state: id,
      muted: muted,
      reason: reason,
      style: style,
      scale: scale
    )
    let stateObj: CPVoiceControlState = {
      #if compiler(>=6.4)
      if #available(iOS 27.0, *) {
        let backdrop = CindyCarPlayAvatar.voiceBackgroundImage(
          for: selectedRow,
          state: id,
          muted: muted,
          reason: reason,
          style: style
        )
        return CPVoiceControlState(
          identifier: id,
          titleVariants: titles,
          image: hero.image,
          backgroundImage: backdrop,
          repeats: hero.repeats
        )
      }
      #endif
      return CPVoiceControlState(
        identifier: id,
        titleVariants: titles,
        image: hero.image,
        repeats: hero.repeats
      )
    }()
    stateObj.actionButtons = actionButtons(for: id, scale: scale)
    return stateObj
  }

  private func render() {
    guard let controller = interface else { return }
    if isSettingRootTemplate {
      needsPostSetRootRender = true
      return
    }
    pendingRootRender = false
    needsPostSetRootRender = false
    let currentRow = selectedRow()
    lastSelectedSignature = currentRow.map { CindyCarPlayAvatar.signature(for: $0) } ?? ""
    let scale = carScale()
    let style = resolvedStyle()

    let allIdentifiers = ["unavailable", "ready", "listening", "processing", "speaking"]
    let orderedIdentifiers = [self.state] + allIdentifiers.filter { $0 != self.state }
    let states = orderedIdentifiers.map { id in
      makeVoiceState(
        id: id,
        selectedRow: currentRow,
        style: style,
        scale: scale
      )
    }
    let template = CPVoiceControlTemplate(voiceControlStates: states)
    self.template = template
    updateNavigationBars(for: template, activeState: self.state)
    isSettingRootTemplate = true
    controller.setRootTemplate(template, animated: false) { [weak self] success, _ in
      Task { @MainActor in
        guard let self else { return }
        self.isSettingRootTemplate = false
        if self.needsPostSetRootRender && !self.isPushedTemplateVisibleOrPopping() {
          self.needsPostSetRootRender = false
          self.render()
          return
        }
        guard success, self.template === template else { return }
        if template.activeStateIdentifier != self.state {
          template.activateVoiceControlState(withIdentifier: self.state)
        }
        self.updateNavigationBars(for: template, activeState: self.state)
      }
    }
  }

  func configure(_ rows: [[String: String]], selected: String, reason: String) {
    let hadCompanions = !companions.isEmpty
    companions = rows
    let nextSelectedRow = rows.first { $0["id"] == selected }
    let nextSignature = nextSelectedRow.map { CindyCarPlayAvatar.signature(for: $0) } ?? ""
    let rootChanged = self.reason != reason
      || self.selected != selected
      || self.lastSelectedSignature != nextSignature
      || hadCompanions != !rows.isEmpty
    self.selected = selected
    self.reason = reason

    if isPushedTemplateVisibleOrPopping() {
      if let list = companionsList, !isPoppingToRoot {
        refreshVisibleList(list, rows: rows)
      }
      if rootChanged { pendingRootRender = true }
      return
    }
    if rootChanged { render() }
  }

  private func orderedCompanions(_ rows: [[String: String]]) -> [[String: String]] {
    let online = rows.filter { $0["hostOnline"] != "0" }
    let offline = rows.filter { $0["hostOnline"] == "0" }
    return online + offline
  }

  private func buddyDetailText(for row: [String: String], isSelected: Bool) -> String? {
    let host = trimmed(row["hostName"])
    let onlineFlag = row["hostOnline"]
    if isSelected {
      if let host, onlineFlag == "0" {
        return "\(label("selected")) · \(host) · \(label("offlineShort"))"
      }
      if let host {
        return "\(label("selected")) · \(host)"
      }
      return label("selected")
    }
    if let host {
      if onlineFlag == "1" { return "\(host) · \(label("online"))" }
      if onlineFlag == "0" { return "\(host) · \(label("offlineShort"))" }
      return host
    }
    if onlineFlag == "1" { return label("online") }
    if onlineFlag == "0" { return label("offlineShort") }
    return nil
  }

  private func refreshVisibleList(_ list: CPListTemplate, rows: [[String: String]]) {
    let scale = carScale()
    let maxSize = CPListItem.maximumImageSize
    let ordered = orderedCompanions(rows)
    let idsMatch = ordered.prefix(CPListTemplate.maximumItemCount).compactMap { $0["id"] }
      == list.sections.first?.items.compactMap { ($0 as? CPListItem)?.userInfo as? String }
    if !idsMatch {
      let rebuilt = buildListItems(rows: ordered, scale: scale, maxSize: maxSize)
      companionItems = rebuilt.itemsById
      companionSignatures = rebuilt.signaturesById
      list.updateSections([CPListSection(items: rebuilt.items)])
      return
    }
    for row in ordered {
      guard let id = row["id"], let item = companionItems[id] else { continue }
      let sig = CindyCarPlayAvatar.signature(for: row)
      if companionSignatures[id] != sig {
        companionSignatures[id] = sig
        item.setImage(CindyCarPlayAvatar.listItemImage(for: row, maxSize: maxSize, scale: scale))
      }
      let isSelected = id == selected
      item.setDetailText(buddyDetailText(for: row, isSelected: isSelected))
      item.setAccessoryImage(isSelected ? CindyCarPlayAvatar.selectedAccessoryImage(scale: scale) : nil)
    }
  }

  private func buildListItems(
    rows: [[String: String]],
    scale: CGFloat,
    maxSize: CGSize
  ) -> (items: [CPListItem], itemsById: [String: CPListItem], signaturesById: [String: String]) {
    let checkmark = CindyCarPlayAvatar.selectedAccessoryImage(scale: scale)
    var nextItems: [String: CPListItem] = [:]
    var nextSignatures: [String: String] = [:]
    let items = rows.prefix(CPListTemplate.maximumItemCount).map { row in
      let id = row["id"] ?? ""
      let isSelected = id == selected
      let avatar = CindyCarPlayAvatar.listItemImage(for: row, maxSize: maxSize, scale: scale)
      let item = CPListItem(
        text: row["name"] ?? "",
        detailText: buddyDetailText(for: row, isSelected: isSelected),
        image: avatar,
        accessoryImage: isSelected ? checkmark : nil,
        accessoryType: .none
      )
      item.userInfo = id
      item.handler = { [weak self] _, completion in
        guard let self else {
          completion()
          return
        }
        self.handleBuddySelection(id: id, completion: completion)
      }
      if !id.isEmpty {
        nextItems[id] = item
        nextSignatures[id] = CindyCarPlayAvatar.signature(for: row)
      }
      return item
    }
    return (items, nextItems, nextSignatures)
  }

  private func handleBuddySelection(id: String, completion: @escaping () -> Void) {
    guard let interface else {
      completion()
      return
    }
    guard sceneActive, !Self.liveCallStates.contains(state) else {
      completion()
      return
    }
    isPoppingToRoot = true
    selected = id
    pendingRootRender = true
    command?("select:" + id)
    completion()
    interface.popToRootTemplate(animated: true) { [weak self] _, _ in
      Task { @MainActor in
        self?.finishPopToRoot()
      }
    }
  }

  private func showCompanions() {
    guard let interface, sceneActive else { return }
    guard !isSettingRootTemplate, !isPoppingToRoot, !Self.liveCallStates.contains(state),
          interface.topTemplate === template else { return }
    let scale = carScale()
    let maxSize = CPListItem.maximumImageSize
    let ordered = orderedCompanions(companions)
    let built = buildListItems(rows: ordered, scale: scale, maxSize: maxSize)
    let list = CPListTemplate(title: label("companions"), sections: [CPListSection(items: built.items)])
    list.emptyViewTitleVariants = [label("noCompanions")]
    list.emptyViewSubtitleVariants = [label("noCompanionsHint")]
    let refreshImage = CindyCarPlayAvatar.navBarRefreshImage(scale: scale)
    refreshImage.accessibilityLabel = label("refresh")
    list.trailingNavigationBarButtons = [CPBarButton(image: refreshImage) { [weak self] _ in
      self?.command?("refresh")
    }]
    companionsList = list
    companionItems = built.itemsById
    companionSignatures = built.signaturesById
    interface.pushTemplate(list, animated: true) { [weak self] success, _ in
      guard !success else { return }
      Task { @MainActor in
        self?.finishPopToRoot()
      }
    }
  }

  private func finishPopToRoot() {
    isPoppingToRoot = false
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    recentList = nil
    detail = nil
    detailID = nil
    if pendingRootRender {
      render()
    }
  }

  nonisolated func templateDidAppear(_ aTemplate: CPTemplate, animated: Bool) {
    Task { @MainActor in
      if aTemplate === self.template {
        self.finishPopToRoot()
      }
    }
  }

  private func actionButton(
    action: String,
    labelKey: String,
    kind: CindyCarPlayAvatar.ActionButtonKind,
    scale: CGFloat,
    requiresReady: Bool
  ) -> CPButton {
    let image = CindyCarPlayAvatar.actionButtonImage(kind: kind, scale: scale)
    image.accessibilityLabel = label(labelKey)
    return CPButton(image: image) { [weak self] _ in
      guard let self, self.sceneActive else { return }
      if requiresReady && !self.ready { return }
      self.command?(action)
    }
  }

  func setMuted(_ nextMuted: Bool) {
    guard nextMuted != muted else { return }
    muted = nextMuted
    guard template != nil else { return }
    if isPushedTemplateVisibleOrPopping() {
      pendingRootRender = true
      return
    }
    if Self.liveCallStates.contains(state) {
      render()
    }
  }

  func update(_ requested: String) {
    guard interface != nil else { return }
    let next = requested
    guard ["ready", "listening", "processing", "speaking", "unavailable"].contains(next) else { return }
    let changed = next != state
    let wasInLiveCall = Self.liveCallStates.contains(state)
    let nowInLiveCall = Self.liveCallStates.contains(next)
    let leavingLiveCall = wasInLiveCall && !nowInLiveCall
    ready = next != "unavailable"
    state = next

    if leavingLiveCall {
      let redraw = muted || readingID != nil || pendingRootRender
      muted = false
      if readingID != nil { reader.stop() }
      readingID = nil
      if redraw && !isPushedTemplateVisibleOrPopping() {
        render()
        return
      }
    }
    if nowInLiveCall && (recentList != nil || companionsList != nil) && !isPoppingToRoot {
      interface?.popToRootTemplate(animated: false, completion: nil)
    }
    if let template, changed || template.activeStateIdentifier != next {
      template.activateVoiceControlState(withIdentifier: next)
      updateNavigationBars(for: template, activeState: next)
    }
  }

  func connectionSnapshot() -> [String: Bool] {
    ["connected": template != nil, "active": sceneActive]
  }

  func setSceneActive(_ active: Bool) {
    sceneActive = active
    if !active {
      if readingID != nil { reader.stop() }
    } else if pendingRootRender && !isPushedTemplateVisibleOrPopping() {
      render()
    }
    connectionChanged?(connectionSnapshot())
  }

  func disconnect() {
    clearHistory()
    selected = ""
    companions = []
    reason = "connecting"
    template = nil
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    isPoppingToRoot = false
    pendingRootRender = false
    isSettingRootTemplate = false
    needsPostSetRootRender = false
    muted = false
    ready = false
    state = "unavailable"
    CindyCarPlayAvatar.clearCache()
    interface?.delegate = nil
    interface = nil
    sceneActive = false
    connectionChanged?(connectionSnapshot())
  }
}

@objc(CindyCarPlayUnsupportedSceneDelegate)
public final class CindyCarPlayUnsupportedSceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
  public func templateApplicationScene(_ scene: CPTemplateApplicationScene,
                                      didConnect interfaceController: CPInterfaceController) {
    CindyCarPlayBootstrap.markSceneConnected()
    let item = CPListItem(text: carPlayLabel("requiresNewerIOS"), detailText: nil)
    item.isEnabled = false
    let fallback = CPListTemplate(title: "Cindy", sections: [CPListSection(items: [item])])
    interfaceController.setRootTemplate(fallback, animated: false, completion: nil)
  }
}

extension CindyCarPlayUnsupportedSceneDelegate {
  public func templateApplicationScene(_ scene: CPTemplateApplicationScene,
                                      didDisconnect interfaceController: CPInterfaceController) {}
}

@available(iOS 26.4, *)
@objc(CindyCarPlaySceneDelegate)
public final class CindyCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
  public func templateApplicationScene(_ scene: CPTemplateApplicationScene,
                                      didConnect interfaceController: CPInterfaceController) {
    CindyCarPlayBootstrap.markSceneConnected()
    CindyCarPlayBootstrap.ensureStarted()
    CarPlayVoiceController.shared.connect(
      interfaceController,
      active: scene.activationState == .foregroundActive,
      style: scene.contentStyle
    )
  }

  public func contentStyleDidChange(_ contentStyle: UIUserInterfaceStyle) {
    CarPlayVoiceController.shared.setContentStyle(contentStyle)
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
