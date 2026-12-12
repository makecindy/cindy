import ExpoModulesCore
import GameController
import UIKit

public class CindyComposerKeyboardModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyComposerKeyboard")
    View(ComposerKeyboardView.self) {
      Events("onVoiceShortcut")
      Prop("shortcutEnabled") { (view: ComposerKeyboardView, enabled: Bool) in
        view.shortcutEnabled = enabled
      }
    }
  }
}

final class ComposerKeyboardView: ExpoView {
  let onVoiceShortcut = EventDispatcher()
  private static weak var observingView: ComposerKeyboardView?
  private static let shortcutCodes: Set<GCKeyCode> = [.spacebar, .leftControl, .rightControl, .leftShift, .rightShift]
  private var restoreKeyboardHandler: (() -> Void)?
  private var releaseTimer: Timer?
  private var startedAt: TimeInterval?
  var shortcutEnabled = false {
    didSet {
      if !shortcutEnabled { finish(cancelled: true) }
      if oldValue != shortcutEnabled { UIMenuSystem.main.setNeedsRebuild() }
    }
  }

  override var keyCommands: [UIKeyCommand]? {
    guard shortcutEnabled else { return super.keyCommands }
    let shortcut = UIKeyCommand(input: " ", modifierFlags: [.control, .shift], action: #selector(beginShortcut(_:)))
    shortcut.wantsPriorityOverSystemBehavior = true
    shortcut.allowsAutomaticLocalization = false
    return (super.keyCommands ?? []) + [shortcut]
  }

  private func hasExtraKey(_ input: GCKeyboardInput) -> Bool {
    let shortcutButtons = Self.shortcutCodes.compactMap { input.button(forKeyCode: $0) }
    return input.buttons.values.contains { button in
      button.isPressed && !shortcutButtons.contains(where: { $0 === button })
    }
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(beginShortcut(_:)) {
      guard shortcutEnabled, hasFocusedInput(self), let input = GCKeyboard.coalesced?.keyboardInput else { return false }
      return !hasExtraKey(input)
    }
    return super.canPerformAction(action, withSender: sender)
  }

  @objc private func beginShortcut(_ sender: UIKeyCommand) {
    guard shortcutEnabled, releaseTimer == nil, hasFocusedInput(self), let input = GCKeyboard.coalesced?.keyboardInput else { return }
    guard !hasExtraKey(input) else { return }
    Self.observingView?.finish(cancelled: true)
    Self.observingView = self
    let start = ProcessInfo.processInfo.systemUptime
    startedAt = start
    let extraKeyDown = DispatchSemaphore(value: 0)
    let previous = input.keyChangedHandler
    input.keyChangedHandler = { [weak self] keyboard, button, code, pressed in
      previous?(keyboard, button, code, pressed)
      guard pressed, !ComposerKeyboardView.shortcutCodes.contains(code) else { return }
      extraKeyDown.signal()
      DispatchQueue.main.async { [weak self] in
        guard let self, self.startedAt == start else { return }
        guard self.window?.isKeyWindow == true, self.window?.windowScene?.activationState == .foregroundActive,
              self.hasFocusedInput(self) else {
          self.finish(cancelled: true)
          return
        }
        self.finish(cancelled: false, waitForSpaceRelease: true, interrupted: true)
      }
    }
    restoreKeyboardHandler = { [weak input] in input?.keyChangedHandler = previous }
    onVoiceShortcut(["phase": "down"])
    let timer = Timer(timeInterval: 0.01, repeats: true) { [weak self, weak input] _ in
      guard let self else { return }
      guard let input, GCKeyboard.coalesced?.keyboardInput === input, self.window?.isKeyWindow == true,
            self.window?.windowScene?.activationState == .foregroundActive, self.hasFocusedInput(self) else {
        self.finish(cancelled: true)
        return
      }
      let pressed = { (code: GCKeyCode) in input.button(forKeyCode: code)?.isPressed == true }
      let spacePressed = pressed(.spacebar)
      if self.startedAt != nil && (extraKeyDown.wait(timeout: .now()) == .success || self.hasExtraKey(input)) {
        self.finish(cancelled: false, waitForSpaceRelease: spacePressed, interrupted: true)
      } else if !spacePressed {
        self.finish(cancelled: false)
      } else if !(pressed(.leftControl) || pressed(.rightControl)) ||
                  !(pressed(.leftShift) || pressed(.rightShift)) {
        self.finish(cancelled: false, waitForSpaceRelease: true)
      }
    }
    releaseTimer = timer
    RunLoop.main.add(timer, forMode: .common)
  }

  private func hasFocusedInput(_ view: UIView) -> Bool {
    view.isFirstResponder || view.subviews.contains(where: hasFocusedInput)
  }

  private func finish(cancelled: Bool, waitForSpaceRelease: Bool = false, interrupted: Bool = false) {
    restoreKeyboardHandler?()
    restoreKeyboardHandler = nil
    if Self.observingView === self { Self.observingView = nil }
    if !waitForSpaceRelease {
      releaseTimer?.invalidate()
      releaseTimer = nil
    }
    guard let startedAt else { return }
    self.startedAt = nil
    if interrupted {
      onVoiceShortcut(["phase": "interrupt"])
    } else {
      onVoiceShortcut(["phase": cancelled ? "cancel" : "up",
                       "duration": (ProcessInfo.processInfo.systemUptime - startedAt) * 1000])
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { finish(cancelled: true) }
  }
}
