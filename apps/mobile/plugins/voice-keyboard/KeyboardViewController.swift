import SwiftUI
import UIKit

@objc(KeyboardViewController)
final class KeyboardViewController: UIInputViewController {
  private let bridge = VoiceKeyboardBridge()
  private var hostingController: UIHostingController<VoiceKeyboardView>?
  private var heightConstraint: NSLayoutConstraint?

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
    syncInputState()
    bridge.startObserving()
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    if bridge.isRecording {
      bridge.cancelVoiceCapture()
    }
    bridge.stopObserving()
  }

  override func textDidChange(_ textInput: (any UITextInput)?) {
    super.textDidChange(textInput)
    syncInputState()
  }

  private func syncInputState() {
    bridge.hasFullAccess = hasFullAccess
    bridge.needsInputModeSwitchKey = needsInputModeSwitchKey
    let before = textDocumentProxy.documentContextBeforeInput ?? ""
    bridge.hasTextToTranslate = !before.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private func configureBridgeCallbacks() {
    bridge.onInsertText = { [weak self] text in
      self?.textDocumentProxy.insertText(text)
      self?.syncInputState()
    }
    bridge.onReplaceBeforeCursor = { [weak self] deleteCount, replacement in
      guard let self else { return }
      for _ in 0..<max(0, deleteCount) {
        self.textDocumentProxy.deleteBackward()
      }
      if !replacement.isEmpty {
        self.textDocumentProxy.insertText(replacement)
      }
      self.syncInputState()
    }
    bridge.onDeleteBackward = { [weak self] in
      self?.textDocumentProxy.deleteBackward()
      self?.syncInputState()
    }
    bridge.onInsertNewline = { [weak self] in
      self?.textDocumentProxy.insertText("\n")
      self?.syncInputState()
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
    extensionContext?.open(url) { [weak self] opened in
      guard !opened else { return }
      Task { @MainActor [weak self] in
        self?.openURLViaResponderChain(url)
      }
    }
  }

  private func openURLViaResponderChain(_ url: URL) {
    var responder: UIResponder? = self
    let selector = NSSelectorFromString("openURL:")
    while let current = responder {
      if current.responds(to: selector) {
        _ = current.perform(selector, with: url)
        return
      }
      responder = current.next
    }
  }
}
