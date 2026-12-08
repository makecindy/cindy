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

  @objc private func beginShortcut(_ sender: UIKeyCommand) {
    guard shortcutEnabled, releaseTimer == nil, hasFocusedInput(self), let input = GCKeyboard.coalesced?.keyboardInput else { return }
    startedAt = ProcessInfo.processInfo.systemUptime
    onVoiceShortcut(["phase": "down"])
    let timer = Timer(timeInterval: 0.01, repeats: true) { [weak self, weak input] _ in
      guard let self else { return }
      guard let input, GCKeyboard.coalesced?.keyboardInput === input, self.window?.isKeyWindow == true,
            self.window?.windowScene?.activationState == .foregroundActive, self.hasFocusedInput(self) else {
        self.finish(cancelled: true)
        return
      }
      let pressed = { (code: GCKeyCode) in input.button(forKeyCode: code)?.isPressed == true }
      if !pressed(.spacebar) {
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

  private func finish(cancelled: Bool, waitForSpaceRelease: Bool = false) {
    if !waitForSpaceRelease {
      releaseTimer?.invalidate()
      releaseTimer = nil
    }
    guard let startedAt else { return }
    self.startedAt = nil
    onVoiceShortcut(["phase": cancelled ? "cancel" : "up",
                     "duration": (ProcessInfo.processInfo.systemUptime - startedAt) * 1000])
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { finish(cancelled: true) }
  }
}
