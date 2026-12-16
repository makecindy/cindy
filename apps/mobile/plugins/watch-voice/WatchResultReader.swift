#if os(watchOS)
import AVFoundation
import NaturalLanguage

@MainActor
final class WatchResultReader: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
  static let shared = WatchResultReader()

  @Published private(set) var isSpeaking = false
  @Published private(set) var failed = false

  private let synthesizer = AVSpeechSynthesizer()
  private var requestId: UUID?

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  func toggle(_ text: String, callIsLive: Bool) {
    if isSpeaking {
      stop()
      return
    }
    guard !callIsLive, !text.isEmpty else { return }
    let request = UUID()
    requestId = request
    failed = false
    isSpeaking = true
    Task { await begin(text, request: request) }
  }

  func stop() {
    guard requestId != nil else { return }
    requestId = nil
    isSpeaking = false
    synthesizer.stopSpeaking(at: .immediate)
    releaseSession()
  }

  private func begin(_ text: String, request: UUID) async {
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .spokenAudio, policy: .longFormAudio)
      let activated = try await session.activate(options: [])
      guard requestId == request else { return }
      guard activated else { throw CancellationError() }
    } catch {
      guard requestId == request else { return }
      requestId = nil
      isSpeaking = false
      failed = true
      return
    }
    let utterance = AVSpeechUtterance(string: text)
    let language = NLLanguageRecognizer.dominantLanguage(for: text)?.rawValue
    utterance.voice = language.flatMap(AVSpeechSynthesisVoice.init(language:)) ?? AVSpeechSynthesisVoice(
      language: AVSpeechSynthesisVoice.currentLanguageCode()
    )
    synthesizer.speak(utterance)
  }

  private func releaseSession() {
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    Task { @MainActor in
      guard self.requestId != nil else { return }
      self.requestId = nil
      self.isSpeaking = false
      self.releaseSession()
    }
  }
}
#endif
