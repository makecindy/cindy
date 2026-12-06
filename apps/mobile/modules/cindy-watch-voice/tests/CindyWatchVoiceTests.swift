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
    let goldenPacket = Data([0x00, 0x00, 0x00, 0x00, 0x77, 0x7f])
    XCTAssertEqual(CindyWatchImaAdpcm.encode(pcm16: pcm), goldenPacket)
    XCTAssertEqual(CindyWatchImaAdpcm.decode(packet: goldenPacket), Data([0, 0, 11, 0, 41, 0, 234, 255, 114, 0]))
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

  func testControlSnapshotsRoundTripThroughPropertyList() throws {
    let idle = CindyWatchControlPayload.propertyList([
      "type": "snapshot",
      "call": NSNull(),
      "companions": [["id": "cindy", "hostName": NSNull()]],
    ])
    let live = CindyWatchControlPayload.propertyList([
      "type": "call_state",
      "call": ["callId": "call-1", "reconnecting": NSNull(), "muted": false],
    ])
    for payload in [idle, live] {
      let data = try PropertyListSerialization.data(fromPropertyList: payload, format: .binary, options: 0)
      let decoded = try XCTUnwrap(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
      XCTAssertEqual(decoded["type"] as? String, payload["type"] as? String)
    }
    XCTAssertNil(idle["call"])
    let companion = try XCTUnwrap((idle["companions"] as? [[String: Any]])?.first)
    XCTAssertEqual(companion["id"] as? String, "cindy")
    XCTAssertNil(companion["hostName"])
    let call = try XCTUnwrap(live["call"] as? [String: Any])
    XCTAssertEqual(call["callId"] as? String, "call-1")
    XCTAssertEqual(call["muted"] as? Bool, false)
    XCTAssertNil(call["reconnecting"])
  }

  func testPhoneHangupStopsInterruptedCallAndNextCallStartsAtItsOwnGeneration() {
    let core = CindyWatchSessionCore(initial: CindyWatchSessionSnapshot(phoneProximity: .nearbyReachable))
    _ = core.requestStartCall()
    XCTAssertTrue(core.applyEmptyPhoneSnapshot().isEmpty)
    _ = core.applyPhoneCallState(callId: "first", phase: .listening, muted: false, playbackGeneration: 4)
    XCTAssertTrue(core.handleAudioInterruptionBegan().contains(.stopCapture))
    XCTAssertFalse(core.shouldAcceptDownlink(generation: 4))
    XCTAssertTrue(core.handleAudioInterruptionEnded(shouldResume: true).contains(.startCapture))
    XCTAssertTrue(core.shouldAcceptDownlink(generation: 4))
    _ = core.handleAudioInterruptionBegan()
    let stopped = core.applyEmptyPhoneSnapshot()
    XCTAssertTrue(stopped.contains(.stopCapture))
    XCTAssertTrue(stopped.contains(.stopPlayback))
    XCTAssertNil(core.state.callId)
    XCTAssertEqual(core.state.phase, .idle)
    XCTAssertTrue(core.handleAudioInterruptionEnded(shouldResume: true).isEmpty)

    _ = core.requestStartCall()
    XCTAssertTrue(core.applyPhoneCallState(callId: "second", phase: .listening, muted: false, playbackGeneration: 1).contains(.stopPlayback))
    XCTAssertTrue(core.shouldAcceptDownlink(generation: 1))
    XCTAssertFalse(core.shouldAcceptDownlink(generation: 4))
    _ = core.handleProximityChanged(.awayStandalone)
    XCTAssertFalse(core.shouldAcceptDownlink(generation: 1))
    XCTAssertTrue(core.handleProximityChanged(.nearbyReachable).contains(.startCapture))
    XCTAssertTrue(core.shouldAcceptDownlink(generation: 1))
  }

  func testPhoneAudioSnapshotNeverStartsWatchMicrophone() {
    let core = CindyWatchSessionCore(initial: CindyWatchSessionSnapshot(phoneProximity: .nearbyReachable))
    let actions = core.applyPhoneCallState(
      callId: "phone", phase: .listening, muted: false, playbackGeneration: 1, audioMode: .phoneAudio
    )
    XCTAssertFalse(actions.contains(.startCapture))
    XCTAssertFalse(core.shouldStreamUplink())
    XCTAssertFalse(core.shouldAcceptDownlink(generation: 1))
  }

  func testJitterKeepsEmptyCompletionMarkerUntilScheduledAudioFinishes() throws {
    let jitter = CindyWatchPlaybackJitterBuffer()
    XCTAssertTrue(jitter.enqueue(CindyWatchAudioFrame(
      direction: .downlink, codec: .pcm16, flags: [], sampleRate: 16_000,
      seq: 0, generation: 1, timestampMs: 0, itemId: "reply", payload: makeSilencePcm16(sampleCount: 1_280)
    )))
    XCTAssertTrue(jitter.enqueue(CindyWatchAudioFrame(
      direction: .downlink, codec: .pcm16, flags: [.done], sampleRate: 16_000,
      seq: 1, generation: 1, timestampMs: 80, itemId: "reply", payload: Data()
    )))
    XCTAssertFalse(try XCTUnwrap(jitter.pullNext()).finished)
    XCTAssertNil(jitter.pullNext(allowEmptyEnd: false))
    let end = try XCTUnwrap(jitter.pullNext(allowEmptyEnd: true))
    XCTAssertTrue(end.finished)
    XCTAssertEqual(end.playedMs, 80)
  }

  func testJitterPreservesBurstUntilPlaybackAndRejectsOverflowWithoutDroppingFrames() throws {
    let jitter = CindyWatchPlaybackJitterBuffer(maxQueuedMs: 2_000)
    let payload = makeSilencePcm16(sampleCount: 1_280)
    for sequence in 0..<26 {
      let accepted = jitter.enqueue(CindyWatchAudioFrame(
        direction: .downlink, codec: .pcm16, flags: [], sampleRate: 16_000,
        seq: UInt32(sequence), generation: 1, timestampMs: UInt32(sequence * 80),
        itemId: "reply", payload: payload
      ))
      XCTAssertEqual(accepted, sequence < 25)
    }
    XCTAssertTrue(jitter.overflowed)
    for sequence in 0..<25 {
      let next = try XCTUnwrap(jitter.pullNext())
      XCTAssertEqual(next.chunk.seq, UInt32(sequence))
      XCTAssertEqual(next.playedMs, (sequence + 1) * 80)
    }
    XCTAssertNil(jitter.pullNext())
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

  func testAudioInterruptionWithoutResumePausesAndOneTapResumes() {
    let core = CindyWatchSessionCore(
      initial: CindyWatchSessionSnapshot(phoneProximity: .nearbyReachable)
    )
    _ = core.requestStartCall(audioMode: .watchAudio)
    _ = core.applyPhoneCallState(callId: "call-int", phase: .listening, muted: false, playbackGeneration: 1)

    _ = core.handleAudioInterruptionBegan()
    XCTAssertTrue(core.state.audioInterrupted)
    XCTAssertFalse(core.shouldStreamUplink())

    let ended = core.handleAudioInterruptionEnded(shouldResume: false)
    XCTAssertEqual(core.state.phase, .paused)
    XCTAssertTrue(core.state.canResumeAfterInterruption)
    XCTAssertNil(core.state.callId)
    XCTAssertTrue(ended.contains(.sendEndCall(callId: "call-int", reason: "audio_interrupted")))

    let resumed = core.requestResumeCall()
    XCTAssertEqual(core.state.phase, .connecting)
    XCTAssertFalse(core.state.canResumeAfterInterruption)
    XCTAssertTrue(resumed.contains(.cancelPhoneReconnectGrace))
  }

  func testDigitalCrownVolumeClampingAndDeduplication() {
    let core = CindyWatchSessionCore()
    XCTAssertEqual(core.state.outputVolume, 1.0)
    XCTAssertEqual(core.setOutputVolume(0.65), [.setOutputVolume(0.65)])
    XCTAssertEqual(core.state.outputVolume, 0.65)
    XCTAssertTrue(core.setOutputVolume(0.65).isEmpty)
    XCTAssertEqual(core.setOutputVolume(1.8), [.setOutputVolume(1.0)])
    XCTAssertEqual(core.setOutputVolume(-0.2), [.setOutputVolume(0.0)])
    XCTAssertTrue(core.setOutputVolume(.nan).isEmpty)
  }

  func testApprovalQueueDedupeAndHighRiskAlwaysAllowGuard() throws {
    let queue = CindyWatchApprovalQueue()
    let normal = CindyWatchApprovalCardModel(
      requestId: "req-normal",
      sessionId: "s1",
      deviceId: "mac",
      sessionTitle: "Build App",
      toolName: "Bash",
      title: "Run tests",
      detail: "pnpm test",
      riskSummary: nil,
      canAlwaysAllow: true
    )
    let highRisk = CindyWatchApprovalCardModel(
      requestId: "req-risk",
      sessionId: "s1",
      deviceId: "mac",
      sessionTitle: "Build App",
      toolName: "Bash",
      title: "Delete files",
      detail: "rm -rf /tmp/foo",
      riskSummary: "High risk destructive command",
      canAlwaysAllow: true
    )
    XCTAssertTrue(queue.replace(with: [normal, highRisk]))
    XCTAssertFalse(highRisk.canAlwaysAllow)

    // First submission succeeds; duplicate rapid tap is rejected.
    let first = try XCTUnwrap(queue.beginSubmit(requestId: "req-normal", decision: .alwaysAllow))
    XCTAssertEqual(first.decision, .alwaysAllow)
    XCTAssertNil(queue.beginSubmit(requestId: "req-normal", decision: .alwaysAllow))

    // High-risk request downgrades `.alwaysAllow` to `.allowOnce` defensively.
    let riskSubmit = try XCTUnwrap(queue.beginSubmit(requestId: "req-risk", decision: .alwaysAllow))
    XCTAssertEqual(riskSubmit.decision, .allowOnce)

    queue.finishSubmit(requestId: "req-normal", remove: true)
    XCTAssertEqual(queue.items.map(\.requestId), ["req-risk"])
  }

  func testSessionApprovalFollowsLiveQueueAcrossSubmissionAndRefresh() {
    let queue = CindyWatchApprovalQueue()
    func approval(requestId: String, deviceId: String) -> CindyWatchApprovalCardModel {
      CindyWatchApprovalCardModel(
        requestId: requestId,
        sessionId: "shared-session",
        deviceId: deviceId,
        sessionTitle: "Build App",
        toolName: "Bash",
        title: "Run tests",
        detail: "pnpm test",
        riskSummary: nil,
        canAlwaysAllow: false
      )
    }
    let local = approval(requestId: "local-request", deviceId: "local-mac")
    let other = approval(requestId: "other-request", deviceId: "other-mac")
    queue.replace(with: [other, local])

    XCTAssertEqual(queue.firstPending(deviceId: local.deviceId, sessionId: local.sessionId), local)
    XCTAssertNotNil(queue.beginSubmit(requestId: local.requestId, decision: .allowOnce))
    queue.finishSubmit(requestId: local.requestId, remove: false)
    XCTAssertEqual(queue.firstPending(deviceId: local.deviceId, sessionId: local.sessionId), local)

    XCTAssertNotNil(queue.beginSubmit(requestId: local.requestId, decision: .allowOnce))
    queue.finishSubmit(requestId: local.requestId, remove: true)
    XCTAssertNil(queue.firstPending(deviceId: local.deviceId, sessionId: local.sessionId))
    XCTAssertEqual(queue.firstPending(deviceId: other.deviceId, sessionId: other.sessionId), other)

    queue.replace(with: [])
    XCTAssertNil(queue.firstPending(deviceId: other.deviceId, sessionId: other.sessionId))
  }

  func testStandaloneCredentialLifecycleExpiryRefreshAndRevocation() throws {
    let storage = CindyWatchMemoryCredentialStore()
    let manager = CindyWatchStandaloneAuthManager(storage: storage)
    let nowMs: Int64 = 1_700_000_000_000
    XCTAssertFalse(manager.status(nowMs: nowMs).provisioned)

    let cred = CindyWatchStandaloneCredential(
      accountId: "user-1",
      realm: "global",
      relayWsUrl: "wss://relay.example.com/api/device-link/ws",
      accessToken: "jwt-access-token",
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 60 * 60 * 1_000,
      primaryDeviceId: "mac-1",
      knownHosts: [CindyWatchStandaloneHost(deviceId: "mac-1", name: "Studio Mac", online: true)]
    )
    XCTAssertTrue(manager.store(cred))
    XCTAssertTrue(manager.status(nowMs: nowMs).valid)
    XCTAssertFalse(cred.needsProximityRefresh(nowMs: nowMs))
    XCTAssertTrue(cred.needsProximityRefresh(nowMs: nowMs + 50 * 60 * 1_000))
    XCTAssertNil(manager.validCredential(nowMs: nowMs + 60 * 60 * 1_000))

    // Reloading from the same backing store restores persisted credential.
    let reloaded = CindyWatchStandaloneAuthManager(storage: storage)
    XCTAssertEqual(reloaded.currentCredential()?.accountId, "user-1")

    // Standalone mode activates when iPhone is away and standaloneReady is true.
    let core = CindyWatchSessionCore(
      initial: CindyWatchSessionSnapshot(phoneProximity: .awayStandalone, standaloneReady: false)
    )
    XCTAssertEqual(core.state.transportMode, .offline)
    _ = core.setStandaloneReady(true)
    XCTAssertEqual(core.state.transportMode, .standaloneDirect)
    _ = core.requestStartCall(audioMode: .phoneAudio)
    // Standalone mode enforces watchAudio (phone is away).
    XCTAssertEqual(core.state.phase, .connecting)
    XCTAssertEqual(core.state.audioMode, .watchAudio)

    // Mismatched account revocation is ignored; matching account clears Keychain.
    XCTAssertFalse(reloaded.revoke(matchingAccountId: "other-user"))
    XCTAssertNotNil(reloaded.currentCredential())
    XCTAssertTrue(reloaded.revoke(matchingAccountId: "user-1"))
    XCTAssertNil(reloaded.currentCredential())
    XCTAssertFalse(reloaded.status(nowMs: nowMs).provisioned)
  }

  func testDeviceLinkWireEnvelopeEncodeDecode() throws {
    let hello = try XCTUnwrap(CindyWatchDeviceLinkWire.encodeHello(deviceName: "Apple Watch", appVersion: "0.2.0"))
    let decodedHello = try XCTUnwrap(CindyWatchDeviceLinkWire.decodeEnvelope(hello))
    XCTAssertEqual(decodedHello["v"] as? Int, 1)
    XCTAssertEqual(decodedHello["kind"] as? String, "hello")
    let payload = try XCTUnwrap(decodedHello["payload"] as? [String: Any])
    XCTAssertEqual(payload["platform"] as? String, "watchos")
    XCTAssertEqual(payload["remoteControlEnabled"] as? Bool, false)

    let invoke = try XCTUnwrap(
      CindyWatchDeviceLinkWire.encodeInvoke(
        id: "inv-1",
        dst: "mac-1",
        channel: "maker:resolve-interaction",
        args: ["req-1", ["kind": "permission", "behavior": "allow"]]
      )
    )
    let decodedInvoke = try XCTUnwrap(CindyWatchDeviceLinkWire.decodeEnvelope(invoke))
    XCTAssertEqual(decodedInvoke["kind"] as? String, "invoke")
    XCTAssertEqual(decodedInvoke["dst"] as? String, "mac-1")

    // Wrong protocol version must be rejected.
    XCTAssertNil(CindyWatchDeviceLinkWire.decodeEnvelope("{\"v\":99,\"kind\":\"hello\"}"))
  }
}
