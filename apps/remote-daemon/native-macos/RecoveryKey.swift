import Foundation
import Security

guard CommandLine.arguments.count == 3,
      let caller = DesktopInputCaller.authenticate(resourceName: "cindy-recovery-key") else { exit(1) }
let account = CommandLine.arguments[1]
guard account.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { exit(1) }
let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "Cindy Remote Desktop",
    kSecAttrAccount as String: account,
    kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail
]
var result: CFTypeRef?
let status = SecItemCopyMatching(query.merging([kSecReturnData as String: true]) { _, new in new } as CFDictionary, &result)
if status == errSecSuccess, let data = result as? Data, data.count == 32 {
    guard caller.code() != nil else { exit(1) }
    print(data.base64EncodedString())
} else if status == errSecItemNotFound && CommandLine.arguments[2] == "create" {
    var key = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, key.count, &key) == errSecSuccess else { exit(1) }
    let data = Data(key)
    let item = query.merging([kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]) { _, new in new }
    guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { exit(1) }
    guard caller.code() != nil else { exit(1) }
    print(data.base64EncodedString())
} else {
    exit(1)
}
