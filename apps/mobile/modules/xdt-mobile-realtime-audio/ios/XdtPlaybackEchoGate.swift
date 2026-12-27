import Foundation

struct XdtPlaybackEchoGate {
  static let tailMs = 300.0
  static let stoppedTailMs = 100.0
  static let defaultPlaybackSampleRate = 24_000.0

  static func normalizedPlaybackSampleRate(
    _ sampleRate: Double,
    fallback: Double = defaultPlaybackSampleRate
  ) -> Double {
    (8_000.0...48_000.0).contains(sampleRate) ? sampleRate : fallback
  }

  var isEnabled = false
  private var playbackStartMs = 0.0
  private var playbackEndMs = -Double.infinity

  mutating func reset() {
    self = XdtPlaybackEchoGate()
  }

  mutating func playbackQueued(atMs nowMs: Double, durationMs: Double) {
    guard durationMs > 0 else { return }
    if nowMs >= playbackEndMs + Self.tailMs { playbackStartMs = nowMs }
    playbackEndMs = max(playbackEndMs, nowMs) + durationMs
  }

  mutating func playbackStopped(atMs nowMs: Double) {
    playbackEndMs = min(playbackEndMs, nowMs + Self.stoppedTailMs - Self.tailMs)
  }

  func shouldSilence(capturedAtMs: Double, durationMs: Double) -> Bool {
    isEnabled
      && capturedAtMs + durationMs > playbackStartMs
      && capturedAtMs < playbackEndMs + Self.tailMs
  }
}
