import XCTest
@testable import XdtRealtimeAudioRecovery

final class XdtDictationRecoveryTests: XCTestCase {
  func testFirstChunkWatchdogRecoversOnceThenFailsWhenStillSilent() {
    var state = XdtDictationRecoveryState()

    let firstAction = state.handleFirstChunkWatchdog(
      isCapturing: true,
      ownedVoiceProcessing: false
    )
    XCTAssertEqual(
      firstAction,
      .recover(
        reason: XdtDictationRecoveryState.noAudioFramesReason,
        forceReactivate: true,
        countAgainstConfigLimit: false
      )
    )
    XCTAssertEqual(
      state.beginDictationRecovery(
        isCapturing: true,
        ownedVoiceProcessing: false,
        reason: XdtDictationRecoveryState.noAudioFramesReason,
        countAgainstConfigLimit: false
      ),
      .proceed
    )
    state.advanceBaseForNextEngine(resetFirstChunkBudget: false)
    XCTAssertEqual(state.chunkIndexBase, 0)
    XCTAssertEqual(state.configRecoveryAttempts, 0)

    let secondAction = state.handleFirstChunkWatchdog(
      isCapturing: true,
      ownedVoiceProcessing: false
    )
    XCTAssertEqual(secondAction, .fail(reason: XdtDictationRecoveryState.noAudioFramesReason))
  }

  func testMidRecordingRouteSwitchProtectsRebuiltEngineAndPreservesMonotonicIndices() {
    var state = XdtDictationRecoveryState()

    XCTAssertTrue(state.recordDeliveredChunk(effectiveIndex: state.chunkIndexBase + 0))
    XCTAssertFalse(state.recordDeliveredChunk(effectiveIndex: state.chunkIndexBase + 1))
    XCTAssertEqual(state.highestChunkIndex, 1)
    XCTAssertEqual(
      state.handleFirstChunkWatchdog(isCapturing: true, ownedVoiceProcessing: false),
      .ignore
    )

    XCTAssertTrue(
      state.shouldRecoverOnRouteChange(
        isCapturing: true,
        ownedVoiceProcessing: false,
        engineIsRunning: false
      )
    )
    XCTAssertEqual(
      state.beginDictationRecovery(
        isCapturing: true,
        ownedVoiceProcessing: false,
        reason: XdtDictationRecoveryState.routeConfigChangedReason,
        countAgainstConfigLimit: true
      ),
      .proceed
    )
    state.advanceBaseForNextEngine(resetFirstChunkBudget: true)
    XCTAssertEqual(state.chunkIndexBase, 2)
    XCTAssertEqual(state.highestChunkIndex, 1)
    XCTAssertFalse(state.currentEngineReceivedChunk)

    XCTAssertFalse(state.recordDeliveredChunk(effectiveIndex: 1))
    XCTAssertFalse(state.currentEngineReceivedChunk)

    let silentAfterSwitch = state.handleFirstChunkWatchdog(
      isCapturing: true,
      ownedVoiceProcessing: false
    )
    XCTAssertEqual(
      silentAfterSwitch,
      .recover(
        reason: XdtDictationRecoveryState.noAudioFramesReason,
        forceReactivate: true,
        countAgainstConfigLimit: false
      )
    )
    state.advanceBaseForNextEngine(resetFirstChunkBudget: false)
    XCTAssertEqual(state.chunkIndexBase, 2)

    let rebuiltFirstIndex = state.chunkIndexBase + 0
    XCTAssertEqual(rebuiltFirstIndex, 2)
    XCTAssertTrue(state.recordDeliveredChunk(effectiveIndex: rebuiltFirstIndex))
    XCTAssertEqual(state.highestChunkIndex, 2)
    XCTAssertEqual(
      state.handleFirstChunkWatchdog(isCapturing: true, ownedVoiceProcessing: false),
      .ignore
    )
  }

  func testHealthyOrStaleEngineConfigurationChangeIsIgnored() {
    let state = XdtDictationRecoveryState()

    XCTAssertEqual(
      state.handleEngineConfigurationChange(
        isCapturing: true,
        ownedVoiceProcessing: false,
        matchesCurrentEngine: true,
        engineIsRunning: true
      ),
      .ignore
    )
    XCTAssertEqual(
      state.handleEngineConfigurationChange(
        isCapturing: true,
        ownedVoiceProcessing: false,
        matchesCurrentEngine: false,
        engineIsRunning: false
      ),
      .ignore
    )
    XCTAssertEqual(
      state.handleEngineConfigurationChange(
        isCapturing: true,
        ownedVoiceProcessing: false,
        matchesCurrentEngine: true,
        engineIsRunning: false
      ),
      .recoverDictation(reason: XdtDictationRecoveryState.routeConfigChangedReason)
    )
  }

  private func changeDuringCall(
    _ state: inout XdtDictationRecoveryState,
    at now: TimeInterval
  ) -> XdtDictationRecoveryDecision? {
    guard case .recoverVoiceCall(let reason) = state.handleEngineConfigurationChange(
      isCapturing: true,
      ownedVoiceProcessing: true,
      matchesCurrentEngine: true,
      engineIsRunning: false,
      now: now
    ) else { return nil }
    return state.beginVoiceCallRecovery(isCapturing: true, ownedVoiceProcessing: true, reason: reason, now: now)
  }

  func testVoiceCallKeepsRestartingThroughRepeatedChangesUntilTheDeadline() {
    var state = XdtDictationRecoveryState(maxVoiceCallRestarts: 20)
    let reason = XdtDictationRecoveryState.routeConfigChangedReason
    state.beginVoiceCallStartup(now: 100)

    for step in 0..<10 {
      XCTAssertEqual(changeDuringCall(&state, at: 100.1 + Double(step) * 0.1), .proceed)
    }
    XCTAssertEqual(state.configRecoveryAttempts, 0)
    XCTAssertEqual(changeDuringCall(&state, at: 103.2), .fail(reason: reason))

    state.reset()
    XCTAssertEqual(changeDuringCall(&state, at: 200), .proceed)
    XCTAssertEqual(
      state.beginVoiceCallRecovery(isCapturing: true, ownedVoiceProcessing: false, reason: reason, now: 200),
      .ignore
    )
    XCTAssertEqual(
      state.beginVoiceCallRecovery(isCapturing: false, ownedVoiceProcessing: true, reason: reason, now: 200),
      .ignore
    )
  }

  func testVoiceCallRestartsAreLimitedPerRecovery() {
    var state = XdtDictationRecoveryState(maxVoiceCallRestarts: 5)
    state.beginVoiceCallStartup(now: 10)
    for step in 0..<5 {
      XCTAssertEqual(changeDuringCall(&state, at: 10 + Double(step) * 0.05), .proceed)
    }
    XCTAssertEqual(
      changeDuringCall(&state, at: 10.3),
      .fail(reason: XdtDictationRecoveryState.routeConfigChangedReason)
    )
    state.endVoiceCallRecovery()
    XCTAssertEqual(changeDuringCall(&state, at: 20), .proceed)
  }

  func testFirstFrameWaitStartsAtTheLastEngineStartAndEnds() throws {
    var state = XdtDictationRecoveryState(voiceCallFirstFrameSeconds: 0.5)
    XCTAssertNil(state.remainingFirstFrameWait(now: 3))
    state.recordVoiceCallEngineStart(now: 1)
    state.recordVoiceCallEngineStart(now: 2.9)
    XCTAssertEqual(try XCTUnwrap(state.remainingFirstFrameWait(now: 3)), 0.4, accuracy: 0.001)
    XCTAssertNil(state.remainingFirstFrameWait(now: 3.4001))
    state.endVoiceCallRecovery()
    XCTAssertNil(state.remainingFirstFrameWait(now: 3))
  }

  func testVoiceCallRebuildsAreLimitedAndDoNotExtendTheDeadline() {
    var state = XdtDictationRecoveryState(maxConfigRecoveryAttempts: 2)
    XCTAssertEqual(changeDuringCall(&state, at: 10), .proceed)
    let deadline = state.voiceCallRecoveryDeadline
    XCTAssertTrue(state.beginVoiceCallRebuild())
    state.advanceBaseForNextEngine(resetFirstChunkBudget: false)
    XCTAssertEqual(changeDuringCall(&state, at: 11), .proceed)
    XCTAssertTrue(state.beginVoiceCallRebuild())
    XCTAssertFalse(state.beginVoiceCallRebuild())
    XCTAssertEqual(state.voiceCallRecoveryDeadline, deadline)
  }

  func testVoiceCallRecoversFromAChangeRightAfterItsFirstAudio() {
    var state = XdtDictationRecoveryState()
    state.beginVoiceCallStartup(now: 50)
    _ = state.recordDeliveredChunk(effectiveIndex: 0)
    XCTAssertEqual(changeDuringCall(&state, at: 50.1), .proceed)
    _ = state.recordDeliveredChunk(effectiveIndex: 1)
    XCTAssertEqual(changeDuringCall(&state, at: 53.05), .proceed)
    state.endVoiceCallRecovery()
    XCTAssertNil(changeDuringCall(&state, at: 60))
  }

  func testVoiceCallRecoveryRejectsEngineStartedWithoutVoiceProcessing() {
    var state = XdtDictationRecoveryState(maxConfigRecoveryAttempts: 2)
    let reason = XdtDictationRecoveryState.routeConfigChangedReason

    XCTAssertEqual(
      state.handleEngineConfigurationChange(
        isCapturing: true,
        ownedVoiceProcessing: true,
        matchesCurrentEngine: true,
        engineIsRunning: false
      ),
      .recoverVoiceCall(reason: reason)
    )
    XCTAssertEqual(
      state.beginVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        reason: reason,
        now: 0
      ),
      .proceed
    )
    state.advanceBaseForNextEngine(resetFirstChunkBudget: false)

    XCTAssertFalse(
      state.canContinueVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        voiceProcessingActive: false,
        allowCarRouteFallback: false
      )
    )
    XCTAssertTrue(
      state.canContinueVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        voiceProcessingActive: true,
        allowCarRouteFallback: false
      )
    )
    XCTAssertTrue(
      state.canContinueVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        voiceProcessingActive: false,
        allowCarRouteFallback: true
      )
    )
    XCTAssertFalse(
      state.canContinueVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: false,
        voiceProcessingActive: true,
        allowCarRouteFallback: false
      )
    )
    XCTAssertFalse(
      state.canContinueVoiceCallRecovery(
        isCapturing: false,
        ownedVoiceProcessing: true,
        voiceProcessingActive: true,
        allowCarRouteFallback: false
      )
    )
  }

  func testVoiceCallEngineConfigurationChangeAfterAudioFailsWithoutRecovery() {
    var state = XdtDictationRecoveryState(maxConfigRecoveryAttempts: 2)
    _ = state.recordDeliveredChunk(effectiveIndex: state.chunkIndexBase)

    XCTAssertEqual(
      state.handleEngineConfigurationChange(
        isCapturing: true,
        ownedVoiceProcessing: true,
        matchesCurrentEngine: true,
        engineIsRunning: false
      ),
      .failVoiceCall(reason: XdtDictationRecoveryState.routeConfigChangedReason)
    )
  }

  func testConfigRecoveryEnforcesRetryBudgetAndResetsAfterStop() {
    var state = XdtDictationRecoveryState(maxConfigRecoveryAttempts: 2)

    XCTAssertEqual(
      state.beginDictationRecovery(
        isCapturing: true,
        ownedVoiceProcessing: false,
        reason: XdtDictationRecoveryState.routeConfigChangedReason,
        countAgainstConfigLimit: true
      ),
      .proceed
    )
    XCTAssertEqual(
      state.beginDictationRecovery(
        isCapturing: true,
        ownedVoiceProcessing: false,
        reason: XdtDictationRecoveryState.routeConfigChangedReason,
        countAgainstConfigLimit: true
      ),
      .proceed
    )
    XCTAssertEqual(
      state.beginDictationRecovery(
        isCapturing: true,
        ownedVoiceProcessing: false,
        reason: XdtDictationRecoveryState.routeConfigChangedReason,
        countAgainstConfigLimit: true
      ),
      .fail(reason: XdtDictationRecoveryState.routeConfigChangedReason)
    )

    state.reset()
    XCTAssertEqual(
      state.handleFirstChunkWatchdog(isCapturing: false, ownedVoiceProcessing: false),
      .ignore
    )
    XCTAssertEqual(
      state.beginDictationRecovery(
        isCapturing: false,
        ownedVoiceProcessing: false,
        reason: XdtDictationRecoveryState.routeConfigChangedReason,
        countAgainstConfigLimit: true
      ),
      .ignore
    )
    XCTAssertFalse(
      state.shouldRecoverOnRouteChange(
        isCapturing: false,
        ownedVoiceProcessing: false,
        engineIsRunning: false
      )
    )
  }
}
