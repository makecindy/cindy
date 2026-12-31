import AVFoundation
import NaturalLanguage

@MainActor
final class CindyCarPlayReader: NSObject, AVSpeechSynthesizerDelegate {
  private let speaker = AVSpeechSynthesizer()
  private var active: AVSpeechUtterance?
  private var onEnd: (() -> Void)?

  func read(_ text: String, onEnd: @escaping () -> Void) {
    stop()
    let phrase = AVSpeechUtterance(string: String(text.prefix(50)))
    if let language = NLLanguageRecognizer.dominantLanguage(for: phrase.speechString) {
      let code = language == .simplifiedChinese ? "zh-CN" : language == .traditionalChinese ? "zh-TW" : language.rawValue
      phrase.voice = AVSpeechSynthesisVoice(language: code)
    }
    active = phrase
    self.onEnd = onEnd
    speaker.delegate = self
    speaker.usesApplicationAudioSession = false
    speaker.speak(phrase)
  }

  func stop() {
    active = nil
    onEnd = nil
    speaker.stopSpeaking(at: .immediate)
  }

  private func finish(_ utterance: AVSpeechUtterance) {
    guard active === utterance else { return }
    let completion = onEnd
    active = nil
    onEnd = nil
    completion?()
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    Task { @MainActor in self.finish(utterance) }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    Task { @MainActor in self.finish(utterance) }
  }
}
