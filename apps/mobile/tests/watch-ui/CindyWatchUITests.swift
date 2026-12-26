import XCTest

final class CindyWatchUITests: XCTestCase {
  private lazy var app = XCUIApplication()

  private func text(_ key: String) -> String {
    Bundle(for: CindyWatchUITests.self).localizedString(forKey: key, value: nil, table: nil)
  }

  private func launch(_ scenario: String) {
    continueAfterFailure = false
    app.launchArguments = ["-CindyWatchPreview", scenario]
    app.launch()
    let dispatch = app.buttons["watch.dispatch"]
    XCTAssertTrue(dispatch.waitForExistence(timeout: 10))
    XCTAssertEqual(dispatch.label, text("watch.dispatch.title"))
  }

  private func capture(_ name: String) {
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  private func scroll(backward: Bool) {
    let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: backward ? 0.40 : 0.76))
    let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: backward ? 0.76 : 0.40))
    start.press(forDuration: 0.05, thenDragTo: end, withVelocity: 170, thenHoldForDuration: 0.2)
  }

  @discardableResult
  private func reveal(_ button: XCUIElement, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
    let frame = app.frame
    for attempt in 0...10 {
      if button.exists, button.frame.midY < frame.maxY - 32, button.frame.midY > frame.minY,
         !button.isEnabled || button.isHittable {
        return button
      }
      if attempt < 10 { scroll(backward: button.exists && button.frame.midY <= frame.minY) }
    }
    XCTFail("Cannot reveal \(button)\n\(app.debugDescription)", file: file, line: line)
    return button
  }

  func testTaskGroupsAndCompletedResult() {
    launch("tasks")
    XCTAssertTrue(app.buttons["watch.attention"].exists)
    capture("01-home")
    for (id, bucket, shot) in [
      ("report", "watch.tasks.needsYou", "02-needs-you"),
      ("photos", "watch.tasks.running", "03-running"),
      ("trip", "watch.tasks.done", "04-done")
    ] {
      let task = reveal(app.buttons["watch.task.\(id)"])
      XCTAssertEqual(task.value as? String, text(bucket))
      capture(shot)
    }
    let trip = app.buttons["watch.task.trip"]
    let summary = trip.label
    trip.tap()
    let conclusion = app.staticTexts["watch.conclusion"]
    XCTAssertTrue(conclusion.waitForExistence(timeout: 5))
    XCTAssertFalse(conclusion.label.isEmpty)
    XCTAssertTrue(summary.contains(conclusion.label))
    capture("05-detail")
    let reply = reveal(app.buttons[text("watch.reply.continue")])
    XCTAssertFalse(reply.isEnabled)
    XCTAssertFalse(app.buttons["watch.reply.stop"].exists)
    capture("06-detail-reply")
  }

  func testRunningTaskCannotBeStoppedOffline() {
    launch("tasks")
    reveal(app.buttons["watch.task.photos"]).tap()
    XCTAssertTrue(app.staticTexts["watch.conclusion"].waitForExistence(timeout: 5))
    XCTAssertFalse(reveal(app.buttons["watch.reply.stop"]).isEnabled)
    capture("07-running-detail")
  }

  func testLowRiskApprovalIsReadOnlyOffline() {
    launch("tasks")
    app.buttons["watch.attention"].tap()
    let allow = app.buttons["watch.approval.allow"]
    XCTAssertTrue(allow.waitForExistence(timeout: 5))
    XCTAssertEqual(allow.label, text("watch.approval.allow"))
    XCTAssertFalse(app.staticTexts["watch.approval.usePhone"].exists)
    capture("08-approval")
    XCTAssertTrue(app.staticTexts["watch.interaction.offline"].exists)
    XCTAssertFalse(reveal(allow).isEnabled)
    XCTAssertFalse(reveal(app.buttons["watch.approval.deny"]).isEnabled)
  }

  func testHighRiskApprovalOffersOnlyPhoneAndDeny() {
    launch("risky")
    app.buttons["watch.attention"].tap()
    XCTAssertTrue(app.staticTexts["watch.approval.usePhone"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons[text("watch.detail.openPhone")].exists)
    XCTAssertFalse(app.buttons["watch.approval.allow"].exists)
    capture("09-approval-phone-only")
    XCTAssertFalse(reveal(app.buttons["watch.approval.deny"]).isEnabled)
    XCTAssertFalse(app.buttons["watch.approval.allow"].exists)
    capture("10-approval-deny")
  }

  func testChoiceCannotBeSubmittedOffline() {
    launch("question")
    app.buttons["watch.attention"].tap()
    XCTAssertTrue(app.staticTexts["watch.interaction.offline"].waitForExistence(timeout: 5))
    XCTAssertFalse(reveal(app.buttons["PDF"]).isEnabled)
    XCTAssertFalse(reveal(app.buttons["Markdown"]).isEnabled)
    capture("10-question-offline")
  }

  func testDispatchNeedsConfirmationAndKeepsTextWhenOffline() {
    launch("empty")
    XCTAssertTrue(app.staticTexts[text("watch.tasks.emptyTitle")].exists)
    XCTAssertFalse(app.buttons["watch.attention"].exists)
    app.buttons["watch.dispatch"].tap()
    let phrase = app.buttons["watch.phrase.summary"]
    XCTAssertTrue(phrase.waitForExistence(timeout: 5))
    let draft = phrase.label
    capture("11-dispatch")
    phrase.tap()
    let send = app.buttons["watch.dispatch.send"]
    XCTAssertTrue(send.waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts[draft].exists)
    XCTAssertFalse(app.staticTexts[text("watch.dispatch.needsPhone")].exists)
    capture("12-confirm")
    reveal(send).tap()
    XCTAssertTrue(app.staticTexts[text("watch.dispatch.needsPhone")].waitForExistence(timeout: 5))
    XCTAssertFalse(app.staticTexts["watch.dispatch.sent"].exists)
    XCTAssertTrue(app.staticTexts[draft].exists)
    XCTAssertTrue(send.isEnabled)
    capture("13-offline")
    reveal(app.buttons[text("watch.dispatch.redo")]).tap()
    XCTAssertTrue(phrase.waitForExistence(timeout: 5))
    XCTAssertFalse(send.exists)
  }

  func testDispatchSheetChecksReceiptOnForegroundReturn() {
    continueAfterFailure = false
    app.launchArguments = ["-CindyWatchPreview", "recover-dispatch"]
    app.launch()
    let send = app.buttons["watch.dispatch.send"]
    XCTAssertTrue(send.waitForExistence(timeout: 10))
    reveal(send).tap()
    let sent = app.staticTexts["watch.dispatch.sent"]
    XCTAssertFalse(sent.exists)
    XCUIDevice.shared.press(.home)
    XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.state == .runningBackgroundSuspended)
    app.activate()
    XCTAssertTrue(sent.waitForExistence(timeout: 5))
    capture("dispatch-recovered")
  }

  func testMissingReceiptIsUnconfirmedAndCanBeRetried() {
    app.launchArguments = ["-CindyWatchPreview", "unconfirmed"]
    app.launch()
    let pending = app.staticTexts[text("watch.dispatch.unconfirmed")]
    XCTAssertTrue(pending.waitForExistence(timeout: 10))
    XCTAssertFalse(app.staticTexts[text("watch.dispatch.failed")].exists)
    XCTAssertFalse(app.staticTexts["watch.dispatch.sent"].exists)
    XCTAssertTrue(reveal(app.buttons["watch.dispatch.send"]).isEnabled)
    capture("dispatch-unconfirmed")
    reveal(app.buttons[text("watch.dispatch.redo")]).tap()
    XCTAssertTrue(app.buttons["watch.phrase.summary"].waitForExistence(timeout: 5))
    XCTAssertFalse(pending.exists)
  }

  func testDeviceSelectionChangesDispatchTarget() {
    launch("empty")
    reveal(app.buttons["watch.devices"]).tap()
    let laptop = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "MacBook Pro")).element
    XCTAssertTrue(laptop.waitForExistence(timeout: 5))
    XCTAssertTrue(laptop.label.contains(text("watch.devices.offline")))
    XCTAssertTrue(app.staticTexts[text("watch.devices.online")].exists)
    XCTAssertTrue(app.buttons[text("watch.devices.wake")].exists)
    laptop.tap()
    capture("14-devices")
    launch("empty")
    app.buttons["watch.dispatch"].tap()
    app.buttons["watch.phrase.summary"].tap()
    let target = String(format: text("watch.dispatch.target %@"), "MacBook Pro")
    XCTAssertTrue(app.staticTexts[target].waitForExistence(timeout: 5))
    launch("empty")
    reveal(app.buttons["watch.devices"]).tap()
    app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Mac mini")).element.tap()
  }

  func testBriefingAsksBeforeReadingHealth() {
    launch("tasks")
    reveal(app.buttons["watch.briefing"]).tap()
    XCTAssertTrue(app.staticTexts[text("watch.tasks.running")].waitForExistence(timeout: 5))
    XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", "1")).count, 3)
    capture("15-briefing")
    reveal(app.buttons["watch.briefing.connect"])
    XCTAssertTrue(app.staticTexts[text("watch.briefing.privacy")].exists)
    capture("16-health")
  }
}
