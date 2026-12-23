import Foundation

@main
enum IncomingShareOpenFileTest {
  static func main() throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("cindy-open-file-test-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    let sandbox = root.appendingPathComponent("sandbox", isDirectory: true)
    let docs = sandbox.appendingPathComponent("Documents", isDirectory: true)
    let inbox = docs.appendingPathComponent("Inbox", isDirectory: true)
    let library = sandbox.appendingPathComponent("Library", isDirectory: true)
    let appGroup = root.appendingPathComponent("group", isDirectory: true)
    let external = root.appendingPathComponent("external", isDirectory: true)
    for dir in [inbox, library, appGroup, external] {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    let privateRoots = [sandbox, appGroup]

    let inboxPdf = inbox.appendingPathComponent("quarterly report 100%.pdf")
    try Data("%PDF-1.7 inbox".utf8).write(to: inboxPdf)
    var writtenSnapshot: Data?
    let inboxOutcome = IncomingShareOpenFileIntake.importFile(
      from: inboxPdf,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { encoded in
      writtenSnapshot = try IncomingShareSlot.makeSnapshot(encoded)
    }
    guard case .success(let copiedPdf) = inboxOutcome else {
      fatalError("Expected inbox PDF import to succeed, got \(inboxOutcome)")
    }
    precondition(copiedPdf.deletingLastPathComponent().lastPathComponent.hasPrefix("cindy-share-"))
    precondition(copiedPdf.lastPathComponent == "quarterly report 100%.pdf")
    let copiedBytes = try Data(contentsOf: copiedPdf)
    precondition(copiedBytes == Data("%PDF-1.7 inbox".utf8))
    precondition(!FileManager.default.fileExists(atPath: inboxPdf.path), "Inbox copy must be cleaned after import")
    let snapObj = try JSONSerialization.jsonObject(with: writtenSnapshot!) as! [String: Any]
    let payloads = snapObj["payloads"] as! [[String: Any]]
    precondition(payloads.count == 1)
    precondition(payloads[0]["type"] as? String == "file")
    precondition(payloads[0]["mimeType"] as? String == "application/pdf")
    precondition(payloads[0]["value"] as? String == copiedPdf.absoluteString)

    let pngBytes = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")!
    let externalImage = external.appendingPathComponent("screenshot_no_ext")
    try pngBytes.write(to: externalImage)
    var imagePayloads: [[String: Any]] = []
    let imageOutcome = IncomingShareOpenFileIntake.importFile(
      from: externalImage,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { encoded in
      imagePayloads = try JSONSerialization.jsonObject(with: encoded) as! [[String: Any]]
    }
    guard case .success(let copiedImage) = imageOutcome else {
      fatalError("Expected external image import to succeed, got \(imageOutcome)")
    }
    precondition(copiedImage.lastPathComponent == "screenshot_no_ext.png")
    precondition(FileManager.default.fileExists(atPath: externalImage.path), "External file must never be deleted")
    precondition(imagePayloads.count == 1)
    precondition(imagePayloads[0]["type"] as? String == "image")
    precondition(imagePayloads[0]["mimeType"] as? String == "image/png")

    let secretFile = library.appendingPathComponent("secret.plist")
    try Data("top-secret".utf8).write(to: secretFile)
    let beforePrivateCount = (try FileManager.default.contentsOfDirectory(atPath: appGroup.path)).count
    let privateOutcome = IncomingShareOpenFileIntake.importFile(
      from: secretFile,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { _ in fatalError("Private file must not write snapshot") }
    precondition(privateOutcome == .failed("disallowed_uri"))

    let symlinkInInbox = inbox.appendingPathComponent("escape.plist")
    try FileManager.default.createSymbolicLink(at: symlinkInInbox, withDestinationURL: secretFile)
    let symlinkOutcome = IncomingShareOpenFileIntake.importFile(
      from: symlinkInInbox,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { _ in fatalError("Inbox symlink to private file must not write snapshot") }
    precondition(symlinkOutcome == .failed("disallowed_uri"))

    let folderURL = external.appendingPathComponent("nested-folder", isDirectory: true)
    try FileManager.default.createDirectory(at: folderURL, withIntermediateDirectories: true)
    let dirOutcome = IncomingShareOpenFileIntake.importFile(
      from: folderURL,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { _ in fatalError("Directory must not write snapshot") }
    precondition(dirOutcome == .failed("not_regular_file"))

    let httpsOutcome = IncomingShareOpenFileIntake.importFile(
      from: URL(string: "https://example.invalid/report.pdf")!,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { _ in fatalError("Non-file URL must not write snapshot") }
    precondition(httpsOutcome == .failed("disallowed_scheme"))

    let externalBig = external.appendingPathComponent("big.txt")
    try Data("0123456789".utf8).write(to: externalBig)
    let budgetOutcome = IncomingShareOpenFileIntake.importFile(
      from: externalBig,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox,
      maxCopyBytes: 5
    ) { _ in fatalError("Oversized file must not write snapshot") }
    precondition(budgetOutcome == .failed("copy_budget_exceeded"))

    let spaceOutcome = IncomingShareOpenFileIntake.importFile(
      from: externalBig,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox,
      availableBytes: { IncomingShareOpenFileIntake.minFreeBytes + 4 }
    ) { _ in fatalError("Low-space copy must not write snapshot") }
    precondition(spaceOutcome == .failed("copy_budget_exceeded"))

    let slotFailInbox = inbox.appendingPathComponent("keep-on-slot-fail.txt")
    try Data("keep".utf8).write(to: slotFailInbox)
    let slotFailOutcome = IncomingShareOpenFileIntake.importFile(
      from: slotFailInbox,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { _ in throw POSIXError(.EIO) }
    precondition(slotFailOutcome == .failed("slot_write_failed"))
    precondition(FileManager.default.fileExists(atPath: slotFailInbox.path), "Inbox file must remain if slot write fails")

    var sawCoordinator = false
    var clearedCoordinator = false
    let slotCancelOutcome = IncomingShareOpenFileIntake.importFile(
      from: externalBig,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox,
      onCoordinatorChange: { coordinator in
        if coordinator != nil { sawCoordinator = true }
        else { clearedCoordinator = true }
      }
    ) { _ in throw POSIXError(.ECANCELED) }
    precondition(slotCancelOutcome == .failed("cancelled"))
    precondition(sawCoordinator && clearedCoordinator)

    let afterFailCount = (try FileManager.default.contentsOfDirectory(atPath: appGroup.path)).count
    precondition(afterFailCount == beforePrivateCount, "Failed imports must roll back created share directories")

    let gate = IncomingShareOpenFileGate()
    var cancelCallbackFired = false
    let staleToken = gate.begin {
      cancelCallbackFired = true
    }
    var staleSnapshotWritten = false
    let accountSwitchOutcome = IncomingShareOpenFileIntake.importFile(
      from: externalBig,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox,
      isCancelled: { staleToken.isCancelled }
    ) { encoded in
      gate.invalidatePending()
      try staleToken.check()
      _ = try IncomingShareSlot.makeSnapshot(encoded)
      staleSnapshotWritten = true
    }
    staleToken.finish()
    precondition(accountSwitchOutcome == .failed("cancelled"))
    precondition(cancelCallbackFired, "Pending import must receive cancellation callback on account boundary")
    precondition(!staleSnapshotWritten, "Stale import must not commit snapshot after account boundary")
    let afterAccountCancelCount = (try FileManager.default.contentsOfDirectory(atPath: appGroup.path)).count
    precondition(afterAccountCancelCount == beforePrivateCount, "Account-cancelled import must roll back copied share directory")

    var newerCancelFired = false
    let newerToken = gate.begin {
      newerCancelFired = true
    }
    var newerSnapshotWritten = false
    let newerOutcome = IncomingShareOpenFileIntake.importFile(
      from: externalBig,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox,
      isCancelled: { newerToken.isCancelled }
    ) { encoded in
      try newerToken.check()
      _ = try IncomingShareSlot.makeSnapshot(encoded)
      newerSnapshotWritten = true
    }
    newerToken.finish()
    guard case .success = newerOutcome else {
      fatalError("Expected import started after account boundary to succeed, got \(newerOutcome)")
    }
    precondition(newerSnapshotWritten)
    precondition(!newerCancelFired)
    gate.invalidatePending()
    precondition(!newerCancelFired, "Finished import token must not receive later invalidation callbacks")

    precondition(IncomingShareOpenFileIntake.sanitizeFileName("../a/b\u{0007}c.txt") == "b_c.txt")
    precondition(IncomingShareOpenFileIntake.sanitizeFileName("..").count == 36)

    print("PASS: iOS open-file intake copies Inbox and external files, enforces sandbox/budget boundaries, cancels on account change, and rolls back on failure")
  }
}
