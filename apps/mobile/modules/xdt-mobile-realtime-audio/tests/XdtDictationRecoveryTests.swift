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

  func testVoiceCallStartupEngineConfigurationChangeRecoversBeforeFailing() {
    var state = XdtDictationRecoveryState(maxConfigRecoveryAttempts: 2)
    let reason = XdtDictationRecoveryState.routeConfigChangedReason

    let startupAction = state.handleEngineConfigurationChange(
      isCapturing: true,
      ownedVoiceProcessing: true,
      matchesCurrentEngine: true,
      engineIsRunning: false
    )
    XCTAssertEqual(startupAction, .recoverVoiceCall(reason: reason))
    XCTAssertEqual(
      state.beginVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        reason: reason
      ),
      .proceed
    )
    XCTAssertEqual(state.configRecoveryAttempts, 1)
    state.advanceBaseForNextEngine(resetFirstChunkBudget: false)

    let secondAction = state.handleEngineConfigurationChange(
      isCapturing: true,
      ownedVoiceProcessing: true,
      matchesCurrentEngine: true,
      engineIsRunning: false
    )
    XCTAssertEqual(secondAction, .recoverVoiceCall(reason: reason))
    XCTAssertEqual(
      state.beginVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        reason: reason
      ),
      .proceed
    )
    XCTAssertEqual(state.configRecoveryAttempts, 2)
    state.advanceBaseForNextEngine(resetFirstChunkBudget: false)

    let thirdAction = state.handleEngineConfigurationChange(
      isCapturing: true,
      ownedVoiceProcessing: true,
      matchesCurrentEngine: true,
      engineIsRunning: false
    )
    XCTAssertEqual(thirdAction, .recoverVoiceCall(reason: reason))
    XCTAssertFalse(state.standardCaptureActive)
    for expectedAttempts in 0...2 {
      XCTAssertEqual(
        state.beginVoiceCallRecovery(
          isCapturing: true,
          ownedVoiceProcessing: true,
          reason: reason
        ),
        .proceed
      )
      XCTAssertTrue(state.standardCaptureActive)
      XCTAssertEqual(state.configRecoveryAttempts, expectedAttempts)
      state.advanceBaseForNextEngine(resetFirstChunkBudget: false)
    }
    XCTAssertEqual(
      state.beginVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        reason: reason
      ),
      .fail(reason: reason)
    )
    XCTAssertEqual(state.configRecoveryAttempts, 2)

    state.reset()
    XCTAssertFalse(state.standardCaptureActive)
    XCTAssertEqual(
      state.beginVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        reason: reason
      ),
      .proceed
    )
    XCTAssertEqual(state.configRecoveryAttempts, 1)
    XCTAssertEqual(
      state.beginVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: false,
        reason: reason
      ),
      .ignore
    )
    XCTAssertEqual(
      state.beginVoiceCallRecovery(
        isCapturing: false,
        ownedVoiceProcessing: true,
        reason: reason
      ),
      .ignore
    )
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
        reason: reason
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

  func testStandardCaptureFallbackIsUsedOnceAndRunsWithoutVoiceProcessing() {
    var state = XdtDictationRecoveryState(maxConfigRecoveryAttempts: 2)

    XCTAssertTrue(state.fallBackToStandardCapture())
    XCTAssertTrue(
      state.canContinueVoiceCallRecovery(
        isCapturing: true,
        ownedVoiceProcessing: true,
        voiceProcessingActive: false,
        allowCarRouteFallback: false
      )
    )
    XCTAssertFalse(state.fallBackToStandardCapture())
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
