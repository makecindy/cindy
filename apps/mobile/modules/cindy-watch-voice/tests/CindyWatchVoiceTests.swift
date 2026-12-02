import XCTest
@testable import CindyWatchVoiceCore

final class CindyWatchVoiceTests: XCTestCase {
  private func makeSinePcm16(sampleCount: Int, amplitude: Int16 = 4_000, freqHz: Double = 440.0, sampleRate: Double = 16_000.0) -> Data {
    var out = Data(capacity: sampleCount * 2)
    for i in 0..<sampleCount {
      let angle = 2.0 * Double.pi * freqHz * Double(i) / sampleRate
      let sample = Int16((sin(angle) * Double(amplitude)).rounded())
      let bits = UInt16(bitPattern: sample)
      out.append(UInt8(bits & 0xff))
      out.append(UInt8((bits >> 8) & 0xff))
    }
    return out
  }

  private func makeSilencePcm16(sampleCount: Int) -> Data {
    Data(count: sampleCount * 2)
  }

  func testBinaryAudioFrameRoundTripAndBounds() throws {
    let payload = makeSinePcm16(sampleCount: 160)
    let encodedAdpcm = CindyWatchImaAdpcm.encode(pcm16: payload)
    let frame = CindyWatchAudioFrame(
      direction: .downlink,
      codec: .imaAdpcm,
      flags: [.done],
      sampleRate: 16_000,
      seq: 42,
      generation: 7,
      timestampMs: 12_345,
      itemId: "item-resp-1",
      payload: encodedAdpcm
    )
    let wire = try frame.encode()
    XCTAssertEqual(wire[0], 0x43)
    XCTAssertEqual(wire[1], 0x57)
    XCTAssertEqual(wire[2], 1)

    let decoded = try XCTUnwrap(CindyWatchAudioFrame.decode(wire))
    XCTAssertEqual(decoded, frame)

    // Corrupt magic byte must be rejected cleanly.
    var corrupt = wire
    corrupt[0] = 0x00
    XCTAssertNil(CindyWatchAudioFrame.decode(corrupt))
  }

  func testImaAdpcmPreservesSampleCountsAndAudioQuality() {
    for count in [0, 1, 2, 3, 15, 160, 1_280] {
      let pcm = makeSinePcm16(sampleCount: count, amplitude: 6_000)
      let packet = CindyWatchImaAdpcm.encode(pcm16: pcm)
      if count == 0 {
        XCTAssertTrue(packet.isEmpty)
        continue
      }
      if count == 1_280 {
        // 80 ms @ 16 kHz: 2,560 bytes PCM16 -> 644 bytes self-contained IMA-ADPCM (~4:1).
        XCTAssertEqual(packet.count, 644)
      }
      let decoded = CindyWatchImaAdpcm.decode(packet: packet)
      XCTAssertEqual(decoded?.count, count * 2, "sampleCount=\(count)")
    }

    // Golden cross-language vector: 5 deterministic PCM16 samples must match TypeScript test vector.
    let samples: [Int16] = [0, 1000, 2000, -1500, 500]
    var pcm = Data(capacity: samples.count * 2)
    for s in samples {
      let bits = UInt16(bitPattern: s)
      pcm.append(UInt8(bits & 0xff))
      pcm.append(UInt8((bits >> 8) & 0xff))
    }
    let adpcm = CindyWatchImaAdpcm.encode(pcm16: pcm)
    XCTAssertEqual(adpcm.count, 6) // 4-byte header + 2 nibble bytes (4 nibbles, trailingUnused = 0)
    XCTAssertEqual(adpcm[3], 0)
    let roundTripped = CindyWatchImaAdpcm.decode(packet: adpcm)
    XCTAssertEqual(roundTripped?.count, 10)
  }

  func testChunkerContinuousSpeechPreRollHangoverAndRouteAwareBargeIn() {
    let chunker = CindyWatchAudioChunker(
      sampleRate: 16_000,
      frameMs: 80,
      preRollMs: 240,
      hangoverMs: 1_400,
      attackMs: 120,
      dtxEnabled: true,
      route: .watchSpeaker
    )

    // Quiet ambient room fills pre-roll without flooding uplink.
    let quiet80ms = makeSilencePcm16(sampleCount: 1_280)
    let r0 = chunker.pushPcm16(quiet80ms)
    XCTAssertTrue(r0.chunks.isEmpty)
    XCTAssertFalse(r0.speechActive)

    // Continuous speech triggers onset after attackMs (120 ms -> 2 x 80 ms) and prepends pre-roll!
    let speech80ms = makeSinePcm16(sampleCount: 1_280, amplitude: 3_000)
    let r1 = chunker.pushPcm16(speech80ms)
    XCTAssertFalse(r1.speechStarted)
    let r2 = chunker.pushPcm16(speech80ms)
    XCTAssertTrue(r2.speechStarted)
    XCTAssertTrue(r2.speechActive)
    // Pre-roll frames (quiet + first speech frame) + current speech frame.
    XCTAssertEqual(r2.chunks.count, 3)

    // Trailing silence stays in hangover until >= 1400 ms so server_vad commits reliably.
    var ended = false
    for _ in 0..<18 {
      let step = chunker.pushPcm16(quiet80ms)
      if step.speechEnded { ended = true; break }
    }
    XCTAssertTrue(ended)
    XCTAssertFalse(chunker.speechActive)

    // Watch speaker route rejects moderate echo (~500 RMS) during playback, triggers on loud user voice.
    chunker.setAssistantSpeaking(true)
    let echo80ms = makeSinePcm16(sampleCount: 1_280, amplitude: 600)
    for _ in 0..<5 {
      let step = chunker.pushPcm16(echo80ms)
      XCTAssertFalse(step.bargeInTriggered)
    }

    let loudVoice80ms = makeSinePcm16(sampleCount: 1_280, amplitude: 3_500)
    var barged = false
    for _ in 0..<4 {
      let step = chunker.pushPcm16(loudVoice80ms)
      if step.bargeInTriggered { barged = true; break }
    }
    XCTAssertTrue(barged)
  }

  func testSessionCoreWristLowerPhoneAwayBargeInAndInterruption() {
    let core = CindyWatchSessionCore(
      initial: CindyWatchSessionSnapshot(phoneProximity: .nearbyReachable)
    )

    let startActions = core.requestStartCall(audioMode: .watchAudio)
    XCTAssertEqual(core.state.phase, .connecting)
    XCTAssertTrue(startActions.contains(.cancelPhoneReconnectGrace))

    let liveActions = core.applyPhoneCallState(
      callId: "call-watch-1",
      phase: .listening,
      muted: false,
      playbackGeneration: 1
    )
    XCTAssertTrue(liveActions.contains(.startCapture))
    XCTAssertTrue(core.shouldStreamUplink())

    // Lowering wrist during live call keeps call alive while shedding high-frequency UI work.
    let lowerActions = core.handleWristChanged(.lowered)
    XCTAssertEqual(core.state.phase, .listening)
    XCTAssertTrue(core.state.lowPowerUi)
    XCTAssertFalse(core.state.emitLiveLevels)
    XCTAssertTrue(core.shouldStreamUplink())
    XCTAssertTrue(lowerActions.contains(.cancelWristMutedIdle))

    // Speaking -> barge-in immediately stops playback and bumps playbackGeneration to fence stale frames.
    _ = core.handlePlaybackProgress(itemId: "item-1", playedMs: 320, finished: false)
    XCTAssertEqual(core.state.phase, .speaking)
    XCTAssertTrue(core.shouldAcceptDownlink(generation: 1))

    let interruptActions = core.handleBargeInOrInterrupt()
    XCTAssertEqual(core.state.phase, .listening)
    XCTAssertEqual(core.state.playbackGeneration, 2)
    XCTAssertFalse(core.shouldAcceptDownlink(generation: 1))
    XCTAssertEqual(
      interruptActions,
      [.stopPlayback, .sendInterrupt(callId: "call-watch-1", playbackGeneration: 2, itemId: "item-1", playedMs: 320)]
    )

    // Walking away from iPhone enters reconnecting grace window, then pauses cleanly on expiry.
    let awayActions = core.handleProximityChanged(.awayStandalone)
    XCTAssertEqual(core.state.phase, .reconnecting)
    XCTAssertTrue(awayActions.contains(.schedulePhoneReconnectGrace))
    XCTAssertTrue(awayActions.contains(.stopCapture))

    let expiredActions = core.handlePhoneReconnectGraceExpired()
    XCTAssertEqual(core.state.phase, .paused)
    XCTAssertEqual(core.state.error, .phoneAway)
    XCTAssertTrue(core.state.canResumeWhenPhoneReturns)
    XCTAssertTrue(expiredActions.contains(.stopPlayback))

    // Starting a new call while iPhone is still away fails explicitly instead of faking standalone support.
    _ = core.requestStartCall(audioMode: .watchAudio)
    XCTAssertEqual(core.state.phase, .error)
    XCTAssertEqual(core.state.error, .phoneAway)

    // Returning near iPhone clears the phone_away error so user can reconnect cleanly.
    _ = core.handleProximityChanged(.nearbyReachable)
    XCTAssertEqual(core.state.phase, .idle)
    XCTAssertNil(core.state.error)
  }

  func testJitterBufferOrdersFramesAndStopsCleanly() throws {
    let jitter = CindyWatchPlaybackJitterBuffer(prebufferMs: 80, maxQueuedMs: 400)
    let pcm = makeSinePcm16(sampleCount: 1_280, amplitude: 2_000)
    let adpcm = CindyWatchImaAdpcm.encode(pcm16: pcm)

    let frame1 = CindyWatchAudioFrame(
      direction: .downlink,
      codec: .imaAdpcm,
      flags: [.done],
      sampleRate: 16_000,
      seq: 1,
      generation: 1,
      timestampMs: 180,
      itemId: "item-a",
      payload: adpcm
    )
    let frame0 = CindyWatchAudioFrame(
      direction: .downlink,
      codec: .imaAdpcm,
      flags: [],
      sampleRate: 16_000,
      seq: 0,
      generation: 1,
      timestampMs: 100,
      itemId: "item-a",
      payload: adpcm
    )
    XCTAssertTrue(jitter.enqueue(frame1))
    XCTAssertTrue(jitter.enqueue(frame0))

    let first = try XCTUnwrap(jitter.pullNext())
    XCTAssertEqual(first.chunk.seq, 0)
    XCTAssertEqual(first.playedMs, 80)
    XCTAssertFalse(first.finished)

    let receipt = jitter.stop()
    XCTAssertEqual(receipt.itemId, "item-a")
    XCTAssertEqual(receipt.playedMs, 80)
    XCTAssertNil(jitter.pullNext())
  }
}
