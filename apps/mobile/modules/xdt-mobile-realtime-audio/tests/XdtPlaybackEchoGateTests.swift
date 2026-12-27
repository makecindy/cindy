import XCTest
@testable import XdtRealtimeAudioRecovery

final class XdtPlaybackEchoGateTests: XCTestCase {
  func testSilencesQueuedPlaybackAndItsTailOnly() {
    var gate = XdtPlaybackEchoGate()
    gate.isEnabled = true
    XCTAssertFalse(gate.shouldSilence(capturedAtMs: 900, durationMs: 40))

    gate.playbackQueued(atMs: 1_000, durationMs: 200)
    gate.playbackQueued(atMs: 1_050, durationMs: 200)

    XCTAssertFalse(gate.shouldSilence(capturedAtMs: 950, durationMs: 40))
    XCTAssertTrue(gate.shouldSilence(capturedAtMs: 980, durationMs: 40))
    XCTAssertTrue(gate.shouldSilence(capturedAtMs: 1_690, durationMs: 40))
    XCTAssertFalse(gate.shouldSilence(capturedAtMs: 1_700, durationMs: 40))
  }

  func testStoppedPlaybackReleasesTheMicrophoneSooner() {
    var gate = XdtPlaybackEchoGate()
    gate.isEnabled = true
    gate.playbackQueued(atMs: 1_000, durationMs: 5_000)
    gate.playbackStopped(atMs: 1_500)

    XCTAssertTrue(gate.shouldSilence(capturedAtMs: 1_590, durationMs: 40))
    XCTAssertFalse(gate.shouldSilence(capturedAtMs: 1_600, durationMs: 40))

    gate.playbackQueued(atMs: 3_000, durationMs: 100)
    XCTAssertFalse(gate.shouldSilence(capturedAtMs: 2_900, durationMs: 40))
    XCTAssertTrue(gate.shouldSilence(capturedAtMs: 3_050, durationMs: 40))
  }

  func testPlaybackSampleRateFallsBackOutsideTheSupportedRange() {
    for supported in [8_000.0, 24_000, 48_000] {
      XCTAssertEqual(XdtPlaybackEchoGate.normalizedPlaybackSampleRate(supported, fallback: 16_000), supported)
    }
    for unsupported in [-1.0, 0, 7_999, 48_001, 96_000, .infinity, .nan] {
      XCTAssertEqual(XdtPlaybackEchoGate.normalizedPlaybackSampleRate(unsupported, fallback: 16_000), 16_000)
      XCTAssertEqual(XdtPlaybackEchoGate.normalizedPlaybackSampleRate(unsupported), 24_000)
    }
  }

  func testDisabledGateNeverSilences() {
    var gate = XdtPlaybackEchoGate()
    gate.playbackQueued(atMs: 1_000, durationMs: 1_000)
    XCTAssertFalse(gate.shouldSilence(capturedAtMs: 1_100, durationMs: 40))

    gate.isEnabled = true
    XCTAssertTrue(gate.shouldSilence(capturedAtMs: 1_100, durationMs: 40))
    gate.reset()
    XCTAssertFalse(gate.shouldSilence(capturedAtMs: 1_100, durationMs: 40))
  }
}
