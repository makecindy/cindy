import CarPlay
import UIKit

@available(iOS 26.4, *)
@MainActor
final class CarPlayVoiceController: NSObject, CPInterfaceControllerDelegate {
  static let shared = CarPlayVoiceController()
  private(set) var owner: String?
  private var command: ((String) -> Void)?
  private var connectionChanged: (([String: Bool]) -> Void)?

  private struct CaptionsItemSnapshot: Equatable {
    let title: String
    let detail: String
  }

  private static let recoverableReasons: Set<String> = [
    "connectionFailed",
    "voiceFailed",
    "noSpeech",
    "offline",
    "saveFailed",
    "configureVoice",
    "upgradeHost",
    "busy",
  ]
  private static let liveCallStates: Set<String> = ["listening", "processing", "speaking"]
  private static let captionsStreamThrottleInterval: TimeInterval = 0.14
  private static let maxCaptionsItems = 10

  private var sceneActive = false
  private var contentStyle: UIUserInterfaceStyle = .unspecified
  private weak var interface: CPInterfaceController?
  private var companions: [[String: String]] = []
  private var selected = ""
  private var reason = "connecting"
  private var muted = false
  private var transcriptLiveDraft = ""
  private var transcriptItems: [[String: String]] = []
  private weak var captionsTemplate: CPInformationTemplate?
  private var isPushingCaptions = false
  private var lastCaptionsTitle = ""
  private var lastCaptionsMuted: Bool?
  private var lastCaptionsItems: [CaptionsItemSnapshot] = []
  private var captionsRefreshTask: Task<Void, Never>?
  private var lastCaptionsRefreshUptime: TimeInterval = 0
  private var isSettingRootTemplate = false
  private var needsPostSetRootRender = false
  private var template: CPVoiceControlTemplate?
  private weak var companionsList: CPListTemplate?
  private var companionItems: [String: CPListItem] = [:]
  private var companionSignatures: [String: String] = [:]
  private var rootPop: UUID?
  private var isPoppingToRoot: Bool { rootPop != nil }
  private var pendingRootRender = false
  private var lastSelectedSignature = ""
  private var ready = false
  private var state = "unavailable"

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

  private func resolvedStyle() -> UIUserInterfaceStyle {
    if contentStyle != .unspecified { return contentStyle }
    let traitStyle = interface?.carTraitCollection.userInterfaceStyle ?? .unspecified
    return traitStyle == .unspecified ? .dark : traitStyle
  }

  private func trimmed(_ value: String?) -> String? {
    guard let s = value?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return s
  }

  private func normalizedCaptionText(_ value: String?) -> String? {
    guard let raw = trimmed(value) else { return nil }
    let collapsed = raw
      .components(separatedBy: .whitespacesAndNewlines)
      .filter { !$0.isEmpty }
      .joined(separator: " ")
    return collapsed.isEmpty ? nil : collapsed
  }

  private func selectedRow() -> [String: String]? {
    companions.first { $0["id"] == selected }
  }

  private func cancelPendingCaptionsRefresh() {
    captionsRefreshTask?.cancel()
    captionsRefreshTask = nil
  }

  private func clearCaptionsPresentationState() {
    cancelPendingCaptionsRefresh()
    captionsTemplate = nil
    isPushingCaptions = false
    lastCaptionsTitle = ""
    lastCaptionsMuted = nil
    lastCaptionsItems = []
  }

  func connect(_ controller: CPInterfaceController, active: Bool, style: UIUserInterfaceStyle) {
    interface = controller
    controller.delegate = self
    sceneActive = active
    contentStyle = style
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    clearCaptionsPresentationState()
    rootPop = nil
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
    if isPoppingToRoot || isPushingCaptions { return true }
    guard let interface else { return false }
    if let list = companionsList, interface.topTemplate === list { return true }
    if let info = captionsTemplate, interface.topTemplate === info { return true }
    return false
  }

  private func updateNavigationBars(for template: CPVoiceControlTemplate, activeState: String) {
    let inLiveCall = Self.liveCallStates.contains(activeState)
    let scale = carScale()
    let maxButtons = max(1, CPVoiceControlState.maximumActionButtonCount)

    if inLiveCall {
      template.leadingNavigationBarButtons = [makeCaptionsBarButton()]
      var trailing: [CPBarButton] = []
      if maxButtons < 2 {
        trailing.append(makeMuteBarButton(scale: scale))
      }
      if !companions.isEmpty {
        trailing.append(makeBuddiesBarButton())
      }
      template.trailingNavigationBarButtons = trailing
      return
    }

    // Idle / unavailable: clean Buddies button on the trailing side only.
    template.leadingNavigationBarButtons = []
    template.trailingNavigationBarButtons = companions.isEmpty ? [] : [makeBuddiesBarButton()]
  }

  private func makeBuddiesBarButton() -> CPBarButton {
    let scope = owner
    return CPBarButton(title: label("companions")) { [weak self] _ in
      guard let self, self.owner == scope else { return }
      self.showCompanions()
    }
  }

  private func makeCaptionsBarButton() -> CPBarButton {
    let scope = owner
    return CPBarButton(title: label("captions")) { [weak self] _ in
      guard let self, self.owner == scope else { return }
      self.showCaptions()
    }
  }

  private func makeMuteBarButton(scale: CGFloat) -> CPBarButton {
    let scope = owner
    let img = CindyCarPlayAvatar.navBarMuteImage(muted: muted, scale: scale)
    img.accessibilityLabel = label(muted ? "unmute" : "mute")
    return CPBarButton(image: img) { [weak self] _ in
      guard let self, self.owner == scope, self.sceneActive, Self.liveCallStates.contains(self.state) else { return }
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
      if maxButtons >= 2 {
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

  // MARK: - Native Multi-Line Live Captions (CPInformationTemplate)

  private func handoffStatusLabel(_ rawState: String?) -> String? {
    switch rawState {
    case "sending": return label("taskSending")
    case "accepted": return label("taskAccepted")
    case "completed": return label("taskCompleted")
    case "failed": return label("taskFailed")
    default: return nil
    }
  }

  private func captionsTitle() -> String {
    let statusText = liveCallStatusText(for: state)
    if let buddyName = trimmed(selectedRow()?["name"]) {
      return "\(buddyName) · \(statusText)"
    }
    return statusText
  }

  private func buildCaptionsActions() -> [CPTextButton] {
    let scope = owner
    let muteButton = CPTextButton(
      title: label(muted ? "unmuteButton" : "muteButton"),
      textStyle: muted ? .confirm : .normal
    ) { [weak self] _ in
      guard let self, self.owner == scope, self.sceneActive, Self.liveCallStates.contains(self.state) else { return }
      self.command?("toggleMute")
    }
    let endButton = CPTextButton(
      title: label("endCallButton"),
      textStyle: .cancel
    ) { [weak self] _ in
      guard let self, self.owner == scope, self.sceneActive, Self.liveCallStates.contains(self.state) else { return }
      self.command?("cancel")
    }
    return [muteButton, endButton]
  }

  private func buildCaptionsItemSnapshots() -> [CaptionsItemSnapshot] {
    var snapshots: [CaptionsItemSnapshot] = []
    let buddyName = trimmed(selectedRow()?["name"]) ?? "Cindy"
    let draft = normalizedCaptionText(transcriptLiveDraft)

    if let draft {
      snapshots.append(CaptionsItemSnapshot(
        title: "● \(label("you"))",
        detail: draft
      ))
    }

    var seenAssistant = false
    for entry in transcriptItems {
      if snapshots.count >= Self.maxCaptionsItems { break }
      guard let text = normalizedCaptionText(entry["text"]) else { continue }
      let kind = entry["kind"] ?? "user"
      if let draft, kind != "assistant", text == draft {
        continue
      }
      let handoffState = trimmed(entry["handoffState"])
      let failed = entry["failed"] == "1"
      let time = trimmed(entry["time"])
      let timeSuffix = time.map { " · \($0)" } ?? ""

      let title: String
      if kind == "task" {
        let stateTag = handoffState ?? "accepted"
        let isLive = stateTag == "sending" || stateTag == "accepted"
        let status = handoffStatusLabel(handoffState) ?? label("taskTitle")
        title = isLive ? "● \(status)" : status
      } else if let handoffState {
        let isLive = handoffState == "sending" || handoffState == "accepted"
        let status = handoffStatusLabel(handoffState) ?? label("taskTitle")
        title = "\(isLive ? "● " : "")\(label("you")) · \(status)"
      } else if kind == "assistant" {
        let isLive = !seenAssistant && state == "speaking"
        seenAssistant = true
        title = "\(isLive ? "● " : "")\(buddyName)\(timeSuffix)"
      } else {
        let suffix = failed ? " · \(label("sendFailed"))" : timeSuffix
        title = "\(label("you"))\(suffix)"
      }

      snapshots.append(CaptionsItemSnapshot(title: title, detail: text))
    }

    if snapshots.isEmpty {
      snapshots.append(CaptionsItemSnapshot(
        title: liveCallStatusText(for: state),
        detail: label("captionsEmptyHint")
      ))
    }
    return snapshots
  }

  private func showCaptions() {
    guard let interface, sceneActive, Self.liveCallStates.contains(state) else { return }
    guard !isSettingRootTemplate, !isPoppingToRoot, !isPushingCaptions,
          captionsTemplate == nil, companionsList == nil else { return }

    let title = captionsTitle()
    let snapshots = buildCaptionsItemSnapshots()
    let items = snapshots.map { CPInformationItem(title: $0.title, detail: $0.detail) }
    let actions = buildCaptionsActions()

    let info = CPInformationTemplate(title: title, layout: .leading, items: items, actions: actions)
    info.trailingNavigationBarButtons = []
    captionsTemplate = info
    isPushingCaptions = true
    lastCaptionsTitle = title
    lastCaptionsMuted = muted
    lastCaptionsItems = snapshots
    lastCaptionsRefreshUptime = ProcessInfo.processInfo.systemUptime

    interface.pushTemplate(info, animated: true) { [weak self] success, _ in
      Task { @MainActor in
        guard let self, self.captionsTemplate === info else { return }
        self.isPushingCaptions = false
        guard success else {
          self.clearCaptionsPresentationState()
          return
        }
        if !Self.liveCallStates.contains(self.state) {
          self.popPresentedTemplateToRoot()
          return
        }
        self.refreshCaptionsIfVisible(urgent: true)
      }
    }
  }

  private func popPresentedTemplateToRoot() {
    guard let interface, captionsTemplate != nil || companionsList != nil, !isPoppingToRoot else { return }
    cancelPendingCaptionsRefresh()
    let pop = UUID()
    rootPop = pop
    interface.popToRootTemplate(animated: sceneActive) { [weak self] _, _ in
      Task { @MainActor in
        guard let self, self.rootPop == pop else { return }
        self.finishPopToRoot()
      }
    }
  }

  private func refreshCaptionsIfVisible(urgent: Bool) {
    guard let info = captionsTemplate else { return }

    let nextTitle = captionsTitle()
    if nextTitle != lastCaptionsTitle {
      lastCaptionsTitle = nextTitle
      info.title = nextTitle
    }

    if lastCaptionsMuted != muted {
      lastCaptionsMuted = muted
      info.actions = buildCaptionsActions()
    }

    let nextItems = buildCaptionsItemSnapshots()
    if nextItems == lastCaptionsItems {
      cancelPendingCaptionsRefresh()
      return
    }

    let isUrgent = urgent
      || lastCaptionsItems.isEmpty
      || nextItems.count != lastCaptionsItems.count
      || nextItems.first?.title != lastCaptionsItems.first?.title
    let elapsed = ProcessInfo.processInfo.systemUptime - lastCaptionsRefreshUptime
    if isUrgent || elapsed >= Self.captionsStreamThrottleInterval {
      cancelPendingCaptionsRefresh()
      applyCaptionsItems(nextItems, to: info)
      return
    }

    if captionsRefreshTask != nil { return }
    let remaining = max(0.04, Self.captionsStreamThrottleInterval - elapsed)
    captionsRefreshTask = Task { @MainActor [weak self] in
      let nanos = UInt64(remaining * 1_000_000_000)
      try? await Task.sleep(nanoseconds: nanos)
      guard !Task.isCancelled, let self else { return }
      self.captionsRefreshTask = nil
      guard let activeInfo = self.captionsTemplate else { return }
      let latest = self.buildCaptionsItemSnapshots()
      if latest != self.lastCaptionsItems {
        self.applyCaptionsItems(latest, to: activeInfo)
      }
    }
  }

  private func applyCaptionsItems(_ snapshots: [CaptionsItemSnapshot], to info: CPInformationTemplate) {
    lastCaptionsItems = snapshots
    lastCaptionsRefreshUptime = ProcessInfo.processInfo.systemUptime
    info.items = snapshots.map { CPInformationItem(title: $0.title, detail: $0.detail) }
  }

  func setTranscript(liveDraft: String, items: [[String: String]]) {
    let trimmedDraft = liveDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedDraft == transcriptLiveDraft && items == transcriptItems {
      return
    }
    transcriptLiveDraft = trimmedDraft
    transcriptItems = items
    if captionsTemplate != nil && sceneActive {
      refreshCaptionsIfVisible(urgent: false)
    }
  }

  private func makeVoiceState(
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
      // Xcode 26's CarPlay SDK only declares the initializer without a backdrop.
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
    // Place the current state first so the freshly created CPVoiceControlTemplate
    // opens directly on `self.state` without a single-frame flash of "unavailable".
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
        guard let self, self.template === template else { return }
        self.isSettingRootTemplate = false
        if self.needsPostSetRootRender && !self.isPushedTemplateVisibleOrPopping() {
          self.needsPostSetRootRender = false
          self.render()
          return
        }
        guard success else { return }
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

    if captionsTemplate != nil && sceneActive {
      refreshCaptionsIfVisible(urgent: true)
    }
    if isPushedTemplateVisibleOrPopping() {
      if let list = companionsList, !isPoppingToRoot {
        refreshVisibleList(list, rows: rows)
      }
      if rootChanged { pendingRootRender = true }
      return
    }
    if rootChanged { render() }
  }

  // MARK: - Flat Buddies Picker (Online First, Showing Host Computer & Status)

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
    let scope = owner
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
        guard let self, self.owner == scope else {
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
    guard interface != nil else {
      completion()
      return
    }
    let inLiveCall = Self.liveCallStates.contains(state)
    if id == selected && inLiveCall {
      // Tapped the already-active buddy during a call: return cleanly without interrupting.
      completion()
      popPresentedTemplateToRoot()
      return
    }

    if inLiveCall {
      cancelPendingCaptionsRefresh()
      transcriptLiveDraft = ""
      transcriptItems = []
    }
    selected = id
    pendingRootRender = true
    command?("select:" + id)
    completion()
    popPresentedTemplateToRoot()
  }

  private func showCompanions() {
    guard let interface, sceneActive else { return }
    guard !isSettingRootTemplate, !isPoppingToRoot, !isPushingCaptions,
          companionsList == nil, captionsTemplate == nil else { return }
    let scale = carScale()
    let maxSize = CPListItem.maximumImageSize
    let ordered = orderedCompanions(companions)
    let built = buildListItems(rows: ordered, scale: scale, maxSize: maxSize)
    let list = CPListTemplate(title: label("companions"), sections: [CPListSection(items: built.items)])
    list.emptyViewTitleVariants = [label("noCompanions")]
    list.emptyViewSubtitleVariants = [label("noCompanionsHint")]
    let refreshImage = CindyCarPlayAvatar.navBarRefreshImage(scale: scale)
    refreshImage.accessibilityLabel = label("refresh")
    let scope = owner
    list.trailingNavigationBarButtons = [CPBarButton(image: refreshImage) { [weak self] _ in
      guard let self, self.owner == scope else { return }
      self.command?("refresh")
    }]
    companionsList = list
    companionItems = built.itemsById
    companionSignatures = built.signaturesById
    interface.pushTemplate(list, animated: true) { [weak self] success, _ in
      guard !success else { return }
      Task { @MainActor in
        guard let self, self.companionsList === list else { return }
        self.finishPopToRoot()
      }
    }
  }

  private func finishPopToRoot() {
    rootPop = nil
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    clearCaptionsPresentationState()
    if pendingRootRender {
      render()
    }
  }

  nonisolated func templateDidAppear(_ aTemplate: CPTemplate, animated: Bool) {
    Task { @MainActor in
      if aTemplate === self.template, aTemplate === self.interface?.topTemplate {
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
    let scope = owner
    let image = CindyCarPlayAvatar.actionButtonImage(kind: kind, scale: scale)
    image.accessibilityLabel = label(labelKey)
    return CPButton(image: image) { [weak self] _ in
      guard let self, self.owner == scope, self.sceneActive else { return }
      if requiresReady && !self.ready { return }
      self.command?(action)
    }
  }

  func setMuted(_ nextMuted: Bool) {
    guard nextMuted != muted else { return }
    muted = nextMuted
    if captionsTemplate != nil && sceneActive {
      refreshCaptionsIfVisible(urgent: true)
    }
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
      cancelPendingCaptionsRefresh()
      transcriptLiveDraft = ""
      transcriptItems = []
      if muted {
        muted = false
        pendingRootRender = true
      }
      if captionsTemplate != nil {
        popPresentedTemplateToRoot()
      } else if pendingRootRender && !isPushedTemplateVisibleOrPopping() {
        render()
        return
      }
    }

    if let template, changed || template.activeStateIdentifier != next {
      template.activateVoiceControlState(withIdentifier: next)
      updateNavigationBars(for: template, activeState: next)
    }

    if nowInLiveCall && captionsTemplate != nil && sceneActive {
      refreshCaptionsIfVisible(urgent: true)
    }
  }

  func connectionSnapshot() -> [String: Bool] {
    ["connected": template != nil, "active": sceneActive]
  }

  func setSceneActive(_ active: Bool) {
    let wasActive = sceneActive
    sceneActive = active
    // Switching to Apple Maps or the CarPlay Home screen fires sceneWillResignActive while
    // CarPlay stays connected; keep active voice calls alive and only pause caption timers.
    if !active {
      cancelPendingCaptionsRefresh()
    } else if !wasActive {
      if captionsTemplate != nil {
        if Self.liveCallStates.contains(state) {
          refreshCaptionsIfVisible(urgent: true)
        } else {
          popPresentedTemplateToRoot()
        }
      } else if pendingRootRender && !isPushedTemplateVisibleOrPopping() {
        render()
      }
    }
    connectionChanged?(connectionSnapshot())
  }

  func attachOwner(
    _ scope: String,
    command: @escaping (String) -> Void,
    connectionChanged: @escaping ([String: Bool]) -> Void
  ) {
    let changed = owner != scope
    if let previous = owner, changed {
      detachOwner(previous)
    }
    owner = scope
    self.command = command
    self.connectionChanged = connectionChanged
    guard changed else { return }
    // Rebuild existing buttons so their handlers belong to the new scope.
    if isPushedTemplateVisibleOrPopping() {
      pendingRootRender = true
    } else {
      render()
    }
  }

  func detachOwner(_ scope: String) {
    guard owner == scope else { return }
    owner = nil
    command = nil
    connectionChanged = nil
    // The head unit may still have a picker or captions on screen while the phone switches accounts.
    transcriptLiveDraft = ""
    transcriptItems = []
    muted = false
    configure([], selected: "", reason: "signIn")
    lastSelectedSignature = ""
    if let list = companionsList {
      refreshVisibleList(list, rows: [])
    }
    refreshCaptionsIfVisible(urgent: true)
    update("unavailable")
    popPresentedTemplateToRoot()
    CindyCarPlayAvatar.clearCache()
  }

  func disconnect() {
    clearCaptionsPresentationState()
    template = nil
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    rootPop = nil
    pendingRootRender = false
    isSettingRootTemplate = false
    needsPostSetRootRender = false
    muted = false
    ready = false
    state = "unavailable"
    transcriptLiveDraft = ""
    transcriptItems = []
    CindyCarPlayAvatar.clearCache()
    interface?.delegate = nil
    interface = nil
    sceneActive = false
    // Emit connection=false only; JS ends CarPlay-owned calls and keeps unlocked
    // phone-origin calls alive, whereas "cancel" is reserved for explicit End Call taps.
    connectionChanged?(connectionSnapshot())
  }
}

@available(iOS 26.4, *)
@objc(CindyCarPlaySceneDelegate)
public final class CindyCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
  public func templateApplicationScene(_ scene: CPTemplateApplicationScene,
                                      didConnect interfaceController: CPInterfaceController) {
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
