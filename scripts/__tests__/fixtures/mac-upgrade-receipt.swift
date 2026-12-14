import Foundation

@main struct ArchiveContract {
    static func main() throws {
        let id = UUID().uuidString.lowercased(), digest = String(repeating:"a", count:64)
        var job = ["round":"safe","candidate":"new","baseline":"old","baselineVersion":"1.0.0","candidateVersion":"2.0.0","zipSha256":digest,"zipBytes":"1"]
        let old: Row = ["ownerHash":digest,"executableHash":digest,"pid":1,"hostPid":3,"instance":id,"generation":0,"started":"1.2","version":"1.0.0","commit":"old","attachedSeq":10]
        let next = old.merging(["attachedSeq":10,"pid":2,"started":"2.3","version":"2.0.0","commit":"new"]) { _,new in new }
        let evidence: Row = ["deferredCategory":"conversation","applyCount":1,"applyClickId":id,"oldPid":1,"newPid":2,
                             "hostPid":3,"instance":id,"version":"2.0.0","pushSeq":11]
        let result: Row = ["challenge":id,"transfer":["manifests":1,"downloads":1,"size":1,"sha256":digest,"private":"sentinel"],
                           "status":"passed","round":"safe","old":old,"next":next,"oldExit":["pid":1,"cause":"self","started":"1.2"],"evidence":evidence]
        func archive(_ row: Row, _ challenges: Set<String> = []) throws -> String {
            let data = try JSONSerialization.data(withJSONObject:["job":job,"result":row])
            let value = try validatedArchive(data,job:job,answered:challenges)
            return String(decoding:try JSONSerialization.data(withJSONObject:value),as:UTF8.self)
        }
        let changes: [(String,String,Any?)] = [("transfer","sha256",String(repeating:"b",count:64)),("transfer","size",2),
                                    ("old","version","3.0.0"),("old","attachedSeq",1000),("old","attachedSeq",nil)]
        for (section,key,value) in changes {
            var changed = result, row = result[section] as! Row
            row[key] = value
            changed[section] = row
            precondition((try? archive(changed,[id])) == nil)
        }
        var downgrade = result
        downgrade["old"] = old.merging(["version":"3.0.0"]) { _,new in new }
        job["baselineVersion"] = "3.0.0"
        precondition((try? archive(downgrade,[id])) == nil)
        job["baselineVersion"] = "1.0.0"
        let failure = try archive(["status":"failed","reason":"window-not-ready"])
        precondition(failure.contains("window-not-ready"))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(id)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let output = directory.appendingPathComponent("receipt.json")
        try writeHostFailure(to: output, job: job, failure: .receiptTimeout)
        let hostReceipt = try Data(contentsOf: output)
        let envelope = try JSONSerialization.jsonObject(with: hostReceipt) as? Row
        precondition(envelope?.count == 2 && envelope?["job"] as? [String:String] == job)
        precondition(envelope?["result"] as? [String:String] == ["status":"failed","reason":"host-vm-receipt-timeout"])
        let overwrite = try? writeHostFailure(to: output, job: job, failure: .invalidReceipt)
        precondition(overwrite == nil)
        let preserved = try Data(contentsOf: output)
        precondition(preserved == hostReceipt)
        let sanitized = try archive(result,[id])
        precondition(!sanitized.contains("sentinel") && sanitized.contains(digest))
        precondition((try? archive(result)) == nil)
        for key in ["challenge","transfer","old","next","oldExit","evidence","round"] {
            var incomplete = result
            incomplete.removeValue(forKey:key)
            precondition((try? archive(incomplete,[id])) == nil)
        }
        for (key, value) in [("instance","other" as Any),("pid",1),("commit","old"),("attachedSeq",11)] {
            var changed = result
            changed["next"] = next.merging([key:value]) { _,new in new }
            precondition((try? archive(changed,[id])) == nil)
        }
    }
}
