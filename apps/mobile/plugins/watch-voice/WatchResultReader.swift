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
  private var currentUtterance: AVSpeechUtterance?
  private var outputIDs: Set<String> = []

  override init() {
    super.init()
    synthesizer.delegate = self
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(routeChanged), name: AVAudioSession.routeChangeNotification, object: nil)
    center.addObserver(self, selector: #selector(interrupted), name: AVAudioSession.interruptionNotification, object: nil)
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
    currentUtterance = nil
    outputIDs.removeAll()
    isSpeaking = false
    synthesizer.stopSpeaking(at: .immediate)
    releaseSession()
  }

  private var headphoneOutputs: Set<String> {
    let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
    let supported: Set<AVAudioSession.Port> = [.headphones, .bluetoothA2DP, .bluetoothLE, .bluetoothHFP]
    guard outputs.allSatisfy({ supported.contains($0.portType) }) else { return [] }
    return Set(outputs.map(\.uid))
  }

  @objc private nonisolated func routeChanged() {
    Task { @MainActor in
      guard self.currentUtterance != nil, self.outputIDs != self.headphoneOutputs else { return }
      self.stop()
      self.failed = true
    }
  }

  @objc private nonisolated func interrupted() {
    Task { @MainActor in self.stop() }
  }

  private func begin(_ text: String, request: UUID) async {
    guard requestId == request else { return }
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .spokenAudio, policy: .longFormAudio)
      let activated = try await session.activate(options: [])
      guard requestId == request else {
        if requestId == nil && session.category == .playback { releaseSession() }
        return
      }
      outputIDs = headphoneOutputs
      guard activated, !outputIDs.isEmpty else { throw CancellationError() }
    } catch {
      guard requestId == request else { return }
      stop()
      failed = true
      return
    }
    let utterance = AVSpeechUtterance(string: text)
    let language = NLLanguageRecognizer.dominantLanguage(for: text)?.rawValue
    utterance.voice = language.flatMap(AVSpeechSynthesisVoice.init(language:)) ?? AVSpeechSynthesisVoice(
      language: AVSpeechSynthesisVoice.currentLanguageCode()
    )
    currentUtterance = utterance
    synthesizer.speak(utterance)
  }

  private func releaseSession() {
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private nonisolated func completed(_ utterance: AVSpeechUtterance) {
    let id = ObjectIdentifier(utterance)
    Task { @MainActor in
      guard let current = self.currentUtterance, ObjectIdentifier(current) == id else { return }
      self.currentUtterance = nil
      self.outputIDs.removeAll()
      self.requestId = nil
      self.isSpeaking = false
      self.releaseSession()
    }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    completed(utterance)
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    completed(utterance)
  }
}
#endif
