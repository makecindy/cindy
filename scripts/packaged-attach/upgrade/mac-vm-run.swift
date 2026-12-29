import CryptoKit
import Darwin
import Foundation
import Virtualization

@available(macOS 15.0, *)
#if !UPGRADE_RECEIPT_TEST
@main
#endif
struct UpgradeRunner {
    struct Retained: Decodable { let commit, version: String; let zipSha256: String?; let zipBytes: Int? }
    struct Config: Decodable {
        let artifacts: [String:Retained]
        let disk, diskSHA256, auxiliary, auxiliarySHA256, hardware, identifier, privateParent, privateKey: String
    }
    static func file(_ name: String) -> URL { URL(fileURLWithPath: name) }

    @MainActor static func main() async { do { try await run() } catch { exit(1) } }

    @MainActor static func run() async throws {
        let args = Array(CommandLine.arguments.dropFirst())
        guard args.count == 7, ProcessInfo.processInfo.environment["CINDY_DEDICATED_VM_RUNNER"] == "1",
              ["safe", "continuity", "updater-retry", "manual-reopen"].contains(args[0]),
              [args[1], args[2], args[5]].allSatisfy({ $0.range(of: "^[0-9a-f]{40}$", options: .regularExpression) != nil }),
              [args[3], args[4]].allSatisfy({ $0.range(of: "^[1-9][0-9]*$", options: .regularExpression) != nil })
        else { throw CocoaError(.validationMissingMandatoryProperty) }
        let vm: MacUpgradeImageWitness
        let pins: [String:String]
        do {
            let cfg = try JSONDecoder().decode(Config.self, from: Data(contentsOf: file("/Library/Application Support/CindyUpgrade/host.json")))
            guard let old = cfg.artifacts[args[3]], let next = cfg.artifacts[args[4]], let sha = next.zipSha256, let bytes = next.zipBytes
            else { throw CocoaError(.fileReadNoSuchFile) }
            try require(old.commit == args[2] && next.commit == args[1] && bytes > 0 && newerBuild(old.version, next.version))
            pins = ["baselineVersion":old.version, "candidateVersion":next.version, "zipBytes":String(bytes),
                    "zipSha256":try field(["sha":sha], "sha", "[0-9a-f]{64}")]
            vm = try makeVM(cfg)
        } catch {
            let missing: Bool
            switch error { case DecodingError.keyNotFound, DecodingError.valueNotFound: missing = true
            default: missing = (error as NSError).domain == NSCocoaErrorDomain && (error as NSError).code == NSFileReadNoSuchFileError }
            let preflight: [String: Any] = ["round": args[0], "candidate": args[1], "baseline": args[2],
                "artifact": args[3], "candidateArtifact": args[4], "driver": args[5],
                "result": ["status": missing ? "blocked" : "failed", "reason": missing ? "dedicated-host-input-missing" : "host-preflight-failed"]]
            try JSONSerialization.data(withJSONObject: preflight).write(to: file(args[6]), options: .withoutOverwriting)
            exit(missing ? 4 : 5)
        }
        let mailbox = vm.directory.appendingPathComponent("mailbox"), nonce = UUID().uuidString.lowercased()
        let job = ["nonce": nonce, "round": args[0], "candidate": args[1], "baseline": args[2], "artifact": args[3],
                   "candidateArtifact": args[4], "driver": args[5], "tag": vm.tag].merging(pins) { _, pin in pin }
        defer { try? FileManager.default.removeItem(at: vm.directory) }
        let archive: Row
        var failure = HostRunFailure.start
        do {
            let request = try JSONSerialization.data(withJSONObject: job)
            try request.write(to: mailbox.appendingPathComponent("round.json"), options: .atomic)
            try await vm.machine.start()
            failure = .observation
            let clock = ContinuousClock(), end = clock.now.advanced(by: .seconds(1200))
            let receipt = mailbox.appendingPathComponent("result-" + nonce)
            while !FileManager.default.fileExists(atPath: receipt.path) {
                try vm.answerPendingChallenges()
                guard clock.now < end else {
                    failure = .receiptTimeout
                    throw CocoaError(.userCancelled)
                }
                try await Task.sleep(for: .milliseconds(100))
            }
            failure = .stop
            try await vm.machine.stop()
            failure = .invalidReceipt
            let fd = open(receipt.path, O_NOFOLLOW | O_NONBLOCK | O_RDONLY)
            guard fd >= 0 else { throw CocoaError(.fileReadUnknown) }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1, info.st_size <= 32768,
                  let data = try handle.read(upToCount: 32769), data.count == info.st_size else { throw CocoaError(.fileReadCorruptFile) }
            archive = try validatedArchive(data, job: job, answered: vm.answered)
        } catch {
            try? writeHostFailure(to: file(args[6]), job: job, failure: failure)
            if vm.machine.canStop { try? await vm.machine.stop() }
            throw error
        }
        try JSONSerialization.data(withJSONObject: archive).write(to: file(args[6]), options: .withoutOverwriting)
        if (archive["result"] as? Row)?["status"] as? String != "passed" { throw CocoaError(.validationMissingMandatoryProperty) }
    }

    @MainActor static func makeVM(_ cfg: Config) throws -> MacUpgradeImageWitness {
        for name in [cfg.hardware, cfg.identifier, cfg.privateKey, cfg.disk, cfg.auxiliary, cfg.privateParent] {
            guard FileManager.default.fileExists(atPath: name) else { throw CocoaError(.fileReadNoSuchFile) }
        }
        guard let hardware = try VZMacHardwareModel(dataRepresentation: Data(contentsOf: file(cfg.hardware))),
              let identifier = try VZMacMachineIdentifier(dataRepresentation: Data(contentsOf: file(cfg.identifier)))
        else { throw CocoaError(.fileReadCorruptFile) }
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(contentsOf: file(cfg.privateKey)))
        return try MacUpgradeImageWitness(seed: .init(disk: file(cfg.disk), diskSHA256: cfg.diskSHA256,
            auxiliary: file(cfg.auxiliary), auxiliarySHA256: cfg.auxiliarySHA256, hardware: hardware, identifier: identifier),
            privateParent: file(cfg.privateParent), key: key)
    }
}

typealias Row = [String: Any]

enum HostRunFailure: String {
    case start = "host-vm-start-failed"
    case observation = "host-vm-observation-failed"
    case receiptTimeout = "host-vm-receipt-timeout"
    case stop = "host-vm-stop-failed"
    case invalidReceipt = "host-guest-receipt-invalid"
}

func writeHostFailure(to output: URL, job: [String:String], failure: HostRunFailure) throws {
    let archive: Row = ["job": job, "result": ["status": "failed", "reason": failure.rawValue]]
    try JSONSerialization.data(withJSONObject: archive).write(to: output, options: .withoutOverwriting)
}

private func require(_ condition: Bool) throws {
    if !condition { throw CocoaError(.fileReadCorruptFile) }
}
private func integer(_ row: Row, _ key: String, min: Int = 0) throws -> Int {
    guard let number = row[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          let value = Int(number.stringValue), value >= min else { throw CocoaError(.fileReadCorruptFile) }
    return value
}
private func flag(_ row: Row, _ key: String) throws -> Bool {
    guard let n = row[key] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { throw CocoaError(.fileReadCorruptFile) }
    return n.boolValue
}
private func field(_ row: Row, _ key: String, _ pattern: String) throws -> String {
    guard let value = row[key] as? String, value.range(of: pattern, options: .regularExpression) == value.startIndex..<value.endIndex,
          !value.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
    return value
}

private func newerBuild(_ before: String, _ after: String) throws -> Bool {
    func parts(_ value: String) throws -> ([Int], [Substring]) {
        let core = #"(0|[1-9][0-9]*)"#, id = #"[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*"#
        _ = try field(["v":value], "v", core+"\\."+core+"\\."+core+"(?:-"+id+")?(?:\\+"+id+")?")
        let precedence = value.prefix { $0 != "+" }.split(separator:"-", maxSplits:1)
        let numbers = precedence[0].split(separator:".").compactMap { Int($0) }
        let pre = precedence.count == 2 ? precedence[1].split(separator:".") : []
        try require(numbers.count == 3 && !pre.contains { $0.count > 1 && $0.first == "0" && $0.allSatisfy(\.isNumber) })
        return (numbers, pre)
    }
    let (a, x) = try parts(before), (b, y) = try parts(after)
    if a != b { return a.lexicographicallyPrecedes(b) }
    if x.isEmpty || y.isEmpty { return !x.isEmpty && y.isEmpty }
    for (left, right) in zip(x,y) where left != right {
        let ln = left.allSatisfy(\.isNumber), rn = right.allSatisfy(\.isNumber)
        if ln != rn { return ln }
        if ln && left.count != right.count { return left.count < right.count }
        return left < right
    }
    return x.count < y.count
}

func validatedArchive(_ data: Data, job: [String:String], answered: Set<String>) throws -> Row {
    guard let envelope = try JSONSerialization.jsonObject(with: data) as? Row, envelope["job"] as? [String:String] == job,
          let r = envelope["result"] as? Row, let status = r["status"] as? String else { throw CocoaError(.fileReadCorruptFile) }
    if status == "blocked" || status == "failed" {
        let reasons = ["image-instrumentation","gui-test-disabled","macos-required","dedicated-image-config","guest-driver-revision-or-tag",
            "immutable-candidates","dedicated-image-or-mailbox","guest-observer-unavailable","dedicated-guest-mailbox","aqua-user","test-installation",
            "unpinned-policy-or-image","live-image-witness","guest-generation-or-image","external-transport","host-resources","launch-scope-changed",
            "launch-isolation-unproven","native-round-failed","window-not-ready"]
        let reason = r["reason"] as? String ?? ""
        return ["job": job, "result": ["status": status, "reason": reasons.contains(reason) ? reason : "guest-observation-unavailable"]]
    }
    guard status == "passed", let round = job["round"], r["round"] as? String == round,
          let challenge = r["challenge"] as? String, answered.contains(challenge),
          let t = r["transfer"] as? Row, let old = r["old"] as? Row, let next = r["next"] as? Row,
          let exit = r["oldExit"] as? Row, let e = r["evidence"] as? Row else { throw CocoaError(.fileReadCorruptFile) }
    let transfer: Row = try ["downloads": integer(t,"downloads",min:1), "manifests": integer(t,"manifests",min:1),
                             "size": integer(t,"size",min:1), "sha256": field(t,"sha256","[0-9a-f]{64}")]
    try require(t["sha256"] as? String == job["zipSha256"] && String(integer(t,"size",min:1)) == job["zipBytes"])
    let oldPid = try integer(old,"pid",min:1), newPid = try integer(next,"pid",min:1), host = try integer(old,"hostPid",min:1)
    let born = try field(old,"started","[0-9]{1,13}\\.[0-9]{1,6}"), successor = try field(next,"started","[0-9]{1,13}\\.[0-9]{1,6}")
    guard let version = next["version"] as? String, let previous = old["version"] as? String
    else { throw CocoaError(.fileReadCorruptFile) }
    let owner = try field(old,"ownerHash","[a-f0-9]{64}"), executable = try field(old,"executableHash","[a-f0-9]{64}")
    try require(next["ownerHash"] as? String == owner && next["executableHash"] as? String == executable)
    let instance = try field(old,"instance","[a-f0-9-]{36}"), gen = try integer(old,"generation")
    try require(UUID(uuidString: instance) != nil && Set([oldPid,newPid,host]).count == 3)
    try require(previous == job["baselineVersion"] && version == job["candidateVersion"] && newerBuild(previous, version))
    try require(old["commit"] as? String == job["baseline"] && next["commit"] as? String == job["candidate"] && next["instance"] as? String == instance)
    try require(integer(next,"hostPid") == host && integer(next,"generation") == gen && integer(exit,"pid") == oldPid)
    try require(exit["started"] as? String == born && exit["cause"] as? String == "self")
    let h = (round == "continuity" ? e["handoff"] as? Row : e["continuity"] as? Row) ?? [:]
    let handoff = round == "safe" ? e : h
    let push = try integer(handoff,"pushSeq",min:1)
    try require(integer(handoff,"oldPid") == oldPid && integer(handoff,"newPid") == newPid && integer(handoff,"hostPid") == host)
    let oldSeq = try integer(old,"attachedSeq"), newSeq = try integer(next,"attachedSeq")
    try require(handoff["instance"] as? String == instance && oldSeq <= newSeq && newSeq < push)
    var business: Row = ["pushSeq": push]
    switch round {
    case "safe":
        let category = try field(e,"deferredCategory","companion|conversation|background-command|scheduled-task|generation|subtask")
        guard let id = e["applyClickId"] as? String, let click = UUID(uuidString:id) else { throw CocoaError(.fileReadCorruptFile) }
        try require(integer(e,"applyCount") == 1 && e["version"] as? String == version)
        business.merge(["category":category,"click":click.uuidString,"applyCount":1]) { _,n in n }
    case "continuity":
        let ready = try integer(e,"readySeq"), first = try integer(e,"firstSeq"), barrier = try integer(e,"beforeAnswer")
        let resolved = try integer(e,"resolvedSeq"), end = try integer(e,"end")
        try require(ready < first && first < barrier && barrier < resolved && resolved < end)
        try require(integer(e,"requests") == 1 && integer(e,"dismissed") == 1 && integer(e,"effects") == 1)
        try require(integer(h,"heldCommits") == 1 && integer(h,"queuedCommits") == 1 && integer(h,"generation") == gen)
        try require(h["commit"] as? String == job["candidate"] && h["oldStarted"] as? String == born && h["newStarted"] as? String == successor)
        try require(h["checkpoints"] as? [String] == ["before","old-exit","model-release","new-attached","settled"])
        guard let runtime = UUID(uuidString:e["runtime"] as? String ?? "") else { throw CocoaError(.fileReadCorruptFile) }
        let session = try field(h,"modelSession","[A-Za-z0-9_.:-]{1,256}"), queued = try field(h,"queuedSession","[A-Za-z0-9_.:-]{1,256}")
        try require(session != queued && h["oldVersion"] as? String == previous && h["newVersion"] as? String == version)
        _ = try field(h,"modelRequest","[A-Za-z0-9_.:-]{1,256}")
        business["runtime"] = runtime.uuidString
        business.merge(["cursor":[ready,first,barrier,resolved,end],"requests":1,"resolved":1,"effects":1,"heldCommits":1,"queuedCommits":1]) { _,n in n }
    case "updater-retry","manual-reopen":
        guard e["status"] as? String == round, h["version"] as? String == version, let attempts = e["attempts"] as? [Row],
              (2...3).contains(attempts.count), let last = attempts.last else { throw CocoaError(.fileReadCorruptFile) }
        let manual = round == "manual-reopen", codes = try attempts.map { try integer($0,"openExit") }
        try require(last["source"] as? String == (manual ? "user":"updater") && flag(last,"processObserved") && flag(last,"windowReady"))
        try require(codes.allSatisfy { $0 <= 255 } && (codes[0] > 0 ? attempts.count == (manual ? 3:2) : manual && attempts.count == 2))
        for a in attempts.dropLast() { try require(a["source"] as? String == "updater" && !flag(a,"processObserved") && !flag(a,"windowReady")) }
        guard let snapshots = h["snapshots"] as? [String], snapshots.count == 3, Set(snapshots).count == 1,
              let observedExit = h["oldExit"] as? Row else { throw CocoaError(.fileReadCorruptFile) }
        try require(integer(observedExit,"pid") == oldPid && observedExit["started"] as? String == born && observedExit["cause"] as? String == "self")
        business["snapshotSHA256"] = try field(["hash":snapshots[0]],"hash","[a-f0-9]{64}")
        let request = try field(h,"requestId","[A-Za-z0-9_.:-]{1,256}")
        business["requestSHA256"] = SHA256.hash(data: Data(request.utf8)).map { String(format:"%02x",$0) }.joined()
        business["openExitCodes"] = codes
    default: throw CocoaError(.fileReadCorruptFile)
    }
    let result: Row = ["status":status,"round":round,"challenge":challenge,"transfer":transfer,"hostPid":host,"instance":instance,
        "generation":gen,"ownerSHA256":owner,"executableSHA256":executable,"oldExit":["pid":oldPid,"started":born,"cause":"self","version":previous],
        "newWindow":["pid":newPid,"started":successor,"version":version],"attachedSeq":[oldSeq,newSeq],"business":business]
    return ["job":job,"result":result]
}
