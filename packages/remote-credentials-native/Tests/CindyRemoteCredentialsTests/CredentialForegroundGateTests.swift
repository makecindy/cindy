import XCTest
@testable import CindyRemoteCredentials

final class CredentialForegroundGateTests: XCTestCase {
  // Unit: entering a protected read while the OS prompt dismisses used to fail
  // on its first inactive sample. The completion-only tests do not cover admission.
  @MainActor func testOnlyTheCurrentOperationCanWaitForForeground() async throws {
    typealias State = CredentialForegroundGate.State
    for (next, current, expected) in [(State.active, true, nil as CredentialError?),
      (.background, true, .applicationInactive), (.inactive, true, .applicationInactive),
      (.active, false, .cancelled)] {
      var state = State.inactive, isCurrent = true, seconds = 0.0
      do {
        try await CredentialForegroundGate.waitForActive(isCurrent: { isCurrent }, state: { state },
          now: { seconds }, pause: { state = next; isCurrent = current; seconds += 1 })
        XCTAssertNil(expected)
      } catch { XCTAssertEqual(error as? CredentialError, expected) }
      XCTAssertEqual(seconds, next == .inactive ? 2 : 1)
    }
  }
  @MainActor func testCompletedBiometricsMayContinueWhileForegroundOverlayIsInactive() throws {
    XCTAssertNoThrow(try CredentialForegroundGate.require(isCurrent: true, state: .inactive))
    XCTAssertNoThrow(try CredentialForegroundGate.require(isCurrent: true, state: .active))
  }
  @MainActor func testBackgroundNeverContinues() {
    XCTAssertThrowsError(try CredentialForegroundGate.require(isCurrent: true, state: .background)) {
      XCTAssertEqual($0 as? CredentialError, .cancelled)
    }
  }
  @MainActor func testChangedOwnerOrSessionCannotContinueEvenInForeground() {
    for state in [CredentialForegroundGate.State.active, .inactive, .background] {
      XCTAssertThrowsError(try CredentialForegroundGate.require(isCurrent: false, state: state)) {
        XCTAssertEqual($0 as? CredentialError, .cancelled)
      }
    }
  }
}
