import SwiftUI
import UIKit

@objc(KeyboardViewController)
final class KeyboardViewController: UIInputViewController {
  private let bridge = VoiceKeyboardBridge()
  private var hostingController: UIHostingController<VoiceKeyboardView>?
  private var heightConstraint: NSLayoutConstraint?
  private var lastDocumentIdentifier: UUID?

  private static let collapsedHeight: CGFloat = 236
  private static let expandedHeight: CGFloat = 344

  override func viewDidLoad() {
    super.viewDidLoad()
    configureBridgeCallbacks()

    let rootView = VoiceKeyboardView(bridge: bridge)
    let hosting = UIHostingController(rootView: rootView)
    hosting.view.backgroundColor = .clear
    hosting.view.translatesAutoresizingMaskIntoConstraints = false
    addChild(hosting)
    view.addSubview(hosting.view)
    NSLayoutConstraint.activate([
      hosting.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      hosting.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      hosting.view.topAnchor.constraint(equalTo: view.topAnchor),
      hosting.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
    hosting.didMove(toParent: self)
    hostingController = hosting

    let constraint = view.heightAnchor.constraint(equalToConstant: Self.collapsedHeight)
    constraint.priority = .required
    constraint.isActive = true
    heightConstraint = constraint
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    syncInputState(includeInputModeSwitchKey: false)
    bridge.startObserving()
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    syncInputState(includeInputModeSwitchKey: true)
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    if bridge.isExpanded {
      bridge.cancelVoiceCapture()
    }
    bridge.stopObserving()
  }

  override func textDidChange(_ textInput: (any UITextInput)?) {
    super.textDidChange(textInput)
    syncInputState(includeInputModeSwitchKey: view.window != nil)
  }

  private func syncInputState(includeInputModeSwitchKey: Bool) {
    let currentDocumentId = textDocumentProxy.documentIdentifier
    if let previous = lastDocumentIdentifier, previous != currentDocumentId {
      if bridge.isExpanded {
        bridge.cancelVoiceCapture()
      }
      bridge.invalidateUndo()
    }
    lastDocumentIdentifier = currentDocumentId

    bridge.hasFullAccess = hasFullAccess
    if includeInputModeSwitchKey {
      bridge.needsInputModeSwitchKey = needsInputModeSwitchKey
    }
    let before = textDocumentProxy.documentContextBeforeInput ?? ""
    bridge.hasTextToTranslate = !before.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    bridge.validateUndoContext(contextBefore: before)
  }

  private func configureBridgeCallbacks() {
    bridge.onInsertText = { [weak self] text in
      self?.textDocumentProxy.insertText(text)
      self?.syncInputState(includeInputModeSwitchKey: false)
    }
    bridge.onReplaceBeforeCursor = { [weak self] deleteCount, replacement in
      guard let self else { return }
      for _ in 0..<max(0, deleteCount) {
        self.textDocumentProxy.deleteBackward()
      }
      if !replacement.isEmpty {
        self.textDocumentProxy.insertText(replacement)
      }
      self.syncInputState(includeInputModeSwitchKey: false)
    }
    bridge.onDeleteBackward = { [weak self] in
      self?.textDocumentProxy.deleteBackward()
      self?.syncInputState(includeInputModeSwitchKey: false)
    }
    bridge.onInsertNewline = { [weak self] in
      self?.textDocumentProxy.insertText("\n")
      self?.syncInputState(includeInputModeSwitchKey: false)
    }
    bridge.onAdvanceInputMode = { [weak self] in
      self?.advanceToNextInputMode()
    }
    bridge.onReadContextBefore = { [weak self] maxLength in
      guard let before = self?.textDocumentProxy.documentContextBeforeInput, !before.isEmpty else {
        return ""
      }
      if before.count <= maxLength { return before }
      return String(before.suffix(maxLength))
    }
    bridge.onReadSelectedText = { [weak self] in
      self?.textDocumentProxy.selectedText ?? ""
    }
    bridge.onOpenHostArmURL = { [weak self] url in
      self?.openHostURL(url)
    }
    bridge.onExpansionChanged = { [weak self] expanded in
      guard let self else { return }
      let targetHeight = expanded ? Self.expandedHeight : Self.collapsedHeight
      self.heightConstraint?.constant = targetHeight
      UIView.animate(withDuration: 0.14) {
        self.view.layoutIfNeeded()
      }
    }
  }

  private func openHostURL(_ url: URL) {
    if openURLViaResponderChain(url) {
      return
    }
    extensionContext?.open(url, completionHandler: nil)
  }

  @discardableResult
  private func openURLViaResponderChain(_ url: URL) -> Bool {
    var responder: UIResponder? = self
    while let current = responder {
      if let application = current as? UIApplication {
        application.open(url, options: [:], completionHandler: nil)
        return true
      }
      responder = current.next
    }
    return false
  }
}
