import ApplicationServices
import Foundation

enum SyntheticWindow {
    static func verify() {
        var counts = [Int]()
        for (main, role, minimized) in [(false, kAXStandardWindowSubrole, false), (true, kAXDialogSubrole, false),
                                         (true, kAXStandardWindowSubrole, true), (true, kAXStandardWindowSubrole, false)] {
            var valueReads = 0
            let fields: [String: Any] = [kAXMainAttribute: main, kAXRoleAttribute: kAXWindowRole,
                                        kAXSubroleAttribute: role, kAXMinimizedAttribute: minimized, kAXValueAttribute: "marker"]
            func attribute(_ key: String) -> Any? {
                if key == kAXValueAttribute { valueReads += 1 }
                return fields[key]
            }
            _ = qualifiedWindowEvidence(attribute: attribute, read: { attribute(kAXValueAttribute) as? String })
            counts.append(valueReads)
        }
        print(counts)
    }
}
