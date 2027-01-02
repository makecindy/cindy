import Foundation

@main
enum IncomingShareOpenFileTest {
  static func verifySystemTempInbox() throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("cindy-open-file-tmp-inbox-test-" + UUID().uuidString, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let sandbox = root.appendingPathComponent("sandbox", isDirectory: true)
    let inbox = sandbox.appendingPathComponent("Documents/Inbox", isDirectory: true)
    let library = sandbox.appendingPathComponent("Library", isDirectory: true)
    let appGroup = root.appendingPathComponent("group", isDirectory: true)
    let external = root.appendingPathComponent("external", isDirectory: true)
    for dir in [inbox, library, appGroup, external] {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    let secretFile = library.appendingPathComponent("secret.plist")
    try Data("top-secret".utf8).write(to: secretFile)

    let tmp = sandbox.appendingPathComponent("tmp", isDirectory: true)
    let tmpInbox = IncomingShareOpenFileIntake.systemTempInboxDir(temporaryDirectory: tmp, bundleIdentifier: "app.cindy")!
    precondition(tmpInbox.lastPathComponent == "app.cindy-Inbox")
    precondition(tmpInbox.deletingLastPathComponent().standardizedFileURL == tmp.standardizedFileURL)
    for invalid in [nil, "", ".", "..", "../Library"] as [String?] {
      precondition(IncomingShareOpenFileIntake.systemTempInboxDir(temporaryDirectory: tmp, bundleIdentifier: invalid) == nil)
    }
    let tmpOther = tmp.appendingPathComponent("other-cache", isDirectory: true)
    let tmpSibling = tmp.appendingPathComponent("app.cindy-Inbox-other", isDirectory: true)
    for dir in [tmpInbox, tmpOther, tmpSibling] {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    let tmpPrivateRoots = [sandbox, tmp, appGroup]
    func importFromTmp(
      _ url: URL,
      write: (Data) throws -> Void = { _ in fatalError("Private file must not write snapshot") }
    ) -> IncomingShareOpenFileIntake.Outcome {
      IncomingShareOpenFileIntake.importFile(
        from: url,
        containerDir: appGroup,
        privateRoots: tmpPrivateRoots,
        tempInboxDir: tmpInbox,
        allowedInboxDir: inbox,
        writeSnapshot: write
      )
    }

    let tmpInboxPdf = tmpInbox.appendingPathComponent("airdrop report.pdf")
    try Data("%PDF-1.7 tmp inbox".utf8).write(to: tmpInboxPdf)
    var tmpSnapshot: Data?
    let tmpInboxOutcome = importFromTmp(tmpInboxPdf) { encoded in
      tmpSnapshot = try IncomingShareSlot.makeSnapshot(encoded)
    }
    guard case .success(let copiedTmpPdf) = tmpInboxOutcome else {
      fatalError("Expected tmp/<bundle>-Inbox PDF import to succeed, got \(tmpInboxOutcome)")
    }
    let copiedTmpBytes = try Data(contentsOf: copiedTmpPdf)
    precondition(copiedTmpBytes == Data("%PDF-1.7 tmp inbox".utf8))
    precondition(!FileManager.default.fileExists(atPath: tmpInboxPdf.path), "tmp Inbox copy must be cleaned after import")
    let tmpPayloads = (try JSONSerialization.jsonObject(with: tmpSnapshot!) as! [String: Any])["payloads"] as! [[String: Any]]
    precondition(tmpPayloads.count == 1)
    precondition(tmpPayloads[0]["mimeType"] as? String == "application/pdf")
    precondition(tmpPayloads[0]["value"] as? String == copiedTmpPdf.absoluteString)

    let tmpSlotFail = tmpInbox.appendingPathComponent("keep-on-slot-fail.pdf")
    try Data("%PDF keep".utf8).write(to: tmpSlotFail)
    precondition(importFromTmp(tmpSlotFail) { _ in throw POSIXError(.EIO) } == .failed("slot_write_failed"))
    precondition(FileManager.default.fileExists(atPath: tmpSlotFail.path), "tmp Inbox copy must remain if slot write fails")

    let tmpLoose = tmp.appendingPathComponent("loose.pdf")
    let tmpOtherFile = tmpOther.appendingPathComponent("cached.pdf")
    let tmpSiblingFile = tmpSibling.appendingPathComponent("lookalike.pdf")
    for file in [tmpLoose, tmpOtherFile, tmpSiblingFile] {
      try Data("%PDF private".utf8).write(to: file)
    }
    let traversal = URL(fileURLWithPath: tmpInbox.path + "/../loose.pdf")
    let tmpInboxEscape = tmpInbox.appendingPathComponent("escape.plist")
    try FileManager.default.createSymbolicLink(at: tmpInboxEscape, withDestinationURL: secretFile)
    for privateURL in [tmpLoose, tmpOtherFile, tmpSiblingFile, traversal, tmpInboxEscape, secretFile] {
      precondition(importFromTmp(privateURL) == .failed("disallowed_uri"), "Must reject \(privateURL.path)")
    }
    for kept in [tmpLoose, tmpOtherFile, tmpSiblingFile, secretFile] {
      precondition(FileManager.default.fileExists(atPath: kept.path), "Rejected private file must never be deleted")
    }

    let linkedSandbox = root.appendingPathComponent("linked-sandbox", isDirectory: true)
    let linkedTmp = linkedSandbox.appendingPathComponent("tmp", isDirectory: true)
    let linkedDocs = linkedSandbox.appendingPathComponent("Documents", isDirectory: true)
    for dir in [linkedTmp, linkedDocs] {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    let linkedTmpInbox = linkedTmp.appendingPathComponent("app.cindy-Inbox", isDirectory: true)
    let linkedDocsInbox = linkedDocs.appendingPathComponent("Inbox", isDirectory: true)
    try FileManager.default.createSymbolicLink(at: linkedTmpInbox, withDestinationURL: library)
    try FileManager.default.createSymbolicLink(at: linkedDocsInbox, withDestinationURL: library)
    precondition(IncomingShareOpenFileIntake.trustedInboxDir(linkedTmpInbox) == nil)
    precondition(IncomingShareOpenFileIntake.trustedInboxDir(tmpInbox) != nil)
    for source in [secretFile, linkedTmpInbox.appendingPathComponent("secret.plist"), linkedDocsInbox.appendingPathComponent("secret.plist")] {
      let outcome = IncomingShareOpenFileIntake.importFile(
        from: source,
        containerDir: appGroup,
        privateRoots: [sandbox, linkedSandbox, appGroup],
        tempInboxDir: linkedTmpInbox,
        allowedInboxDir: linkedDocsInbox
      ) { _ in fatalError("Symlinked Inbox root must not widen the allowlist") }
      precondition(outcome == .failed("disallowed_uri"), "Must reject \(source.path) through symlinked Inbox root")
    }
    precondition(FileManager.default.fileExists(atPath: secretFile.path), "Symlinked Inbox root must never delete private files")

    let externalOriginal = external.appendingPathComponent("in-place.pdf")
    try Data("%PDF in place".utf8).write(to: externalOriginal)
    guard case .success = importFromTmp(externalOriginal, write: { _ in }) else {
      fatalError("Expected in-place external import to succeed")
    }
    precondition(FileManager.default.fileExists(atPath: externalOriginal.path), "In-place original must never be deleted")

    print("PASS: iOS open-file intake accepts the system tmp/<bundle>-Inbox copy and still rejects other tmp, Library and traversal paths")
  }

  static func main() throws {
    try verifySystemTempInbox()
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
    precondition(afterAccountCancelCount == beforePrivateCount, "Cancelled import on account boundary must roll back copied directory")

    var finishedCallbackFired = false
    let freshToken = gate.begin {
      finishedCallbackFired = true
    }
    let freshOutcome = IncomingShareOpenFileIntake.importFile(
      from: externalBig,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox,
      isCancelled: { freshToken.isCancelled }
    ) { encoded in
      try freshToken.check()
      _ = try IncomingShareSlot.makeSnapshot(encoded)
    }
    freshToken.finish()
    guard case .success(let freshCopied) = freshOutcome else {
      fatalError("Expected new-generation import after invalidatePending to succeed, got \(freshOutcome)")
    }
    try? FileManager.default.removeItem(at: freshCopied.deletingLastPathComponent())
    gate.invalidatePending()
    precondition(!finishedCallbackFired, "Completed token must not receive cancellation callback on later invalidation")

    let reusedInbox = inbox.appendingPathComponent("A file.txt")
    try Data("first document".utf8).write(to: reusedInbox)
    let reusedFailOutcome = IncomingShareOpenFileIntake.importFile(
      from: reusedInbox,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { _ in throw POSIXError(.EIO) }
    precondition(reusedFailOutcome == .failed("slot_write_failed"))
    try FileManager.default.removeItem(at: reusedInbox)
    try Data("a different second document".utf8).write(to: reusedInbox)
    let reusedSuccessOutcome = IncomingShareOpenFileIntake.importFile(
      from: reusedInbox,
      containerDir: appGroup,
      privateRoots: privateRoots,
      allowedInboxDir: inbox
    ) { _ in }
    guard case .success = reusedSuccessOutcome else {
      fatalError("Expected the replacement file at the reused Inbox path to import, got \(reusedSuccessOutcome)")
    }

    let failures = IncomingShareOpenFileFailureNotice()
    var updates = 0
    IncomingShareOpenFileIntake.report(inboxOutcome, to: failures) { updates += 1 }
    precondition(updates == 1, "A successful import must still notify the app")
    precondition(!failures.consume(), "A successful import must not raise the failure notice")
    IncomingShareOpenFileIntake.report(inboxOutcome, backgroundTimeExpired: true, to: failures) { updates += 1 }
    precondition(!failures.consume(), "A successful import stays silent even if background time ends afterwards")
    IncomingShareOpenFileIntake.report(slotCancelOutcome, to: failures) { updates += 1 }
    precondition(!failures.consume(), "An explicitly cancelled import stays silent, like Android")
    IncomingShareOpenFileIntake.report(slotCancelOutcome, backgroundTimeExpired: true, to: failures) { updates += 1 }
    precondition(failures.consume(), "An import stopped because iOS ended background time must be reported")

    IncomingShareOpenFileIntake.report(privateOutcome, to: failures) { updates += 1 }
    IncomingShareOpenFileIntake.report(slotFailOutcome, to: failures) { updates += 1 }
    precondition(updates == 6, "A failed import must wake the app so it can show the notice")
    precondition(failures.consume(), "Two failures in a row must be reported to the app")
    precondition(!failures.consume(), "Two failures in a row are shown only once")

    IncomingShareOpenFileIntake.report(privateOutcome, to: failures) { updates += 1 }
    IncomingShareOpenFileIntake.report(inboxOutcome, to: failures) { updates += 1 }
    precondition(failures.consume(), "A file at another path opening successfully must not hide an unshown failure")
    precondition(!failures.consume(), "A consumed failure must not be shown again")

    IncomingShareOpenFileIntake.report(reusedFailOutcome, to: failures) { updates += 1 }
    IncomingShareOpenFileIntake.report(reusedSuccessOutcome, to: failures) { updates += 1 }
    precondition(failures.consume(), "A different file imported at the same Inbox path must not hide an unshown failure")

    IncomingShareOpenFileIntake.report(privateOutcome, to: failures) { updates += 1 }
    IncomingShareOpenFileIntake.report(slotCancelOutcome, to: failures) { updates += 1 }
    precondition(failures.consume(), "A later explicit cancel keeps an unshown earlier failure")

    IncomingShareOpenFileIntake.report(inboxOutcome, to: failures) { updates += 1 }
    IncomingShareOpenFileIntake.report(slotCancelOutcome, to: failures) { updates += 1 }
    precondition(!failures.consume(), "Only successes and explicit cancels never raise the failure notice")

    precondition(IncomingShareOpenFileIntake.sanitizeFileName("../a/b\u{0007}c.txt") == "b_c.txt")
    precondition(IncomingShareOpenFileIntake.sanitizeFileName("..").count == 36)

    print("PASS: iOS open-file intake copies Inbox and external files, enforces sandbox/budget boundaries, and rolls back on failure")
  }
}
