import Foundation
import Security
import XCTest
@testable import CarPlayCredentialAccess

// Native unit tier: actual migration with injected Keychain ports. No real credentials.
// Gap: JS tests cannot detect value-overwriting migration, broad queries or lock errors.
// Minimum failures: legacy identity while locked; refresh/delete between query and update.
final class CredentialAccessTests: XCTestCase {
  let device = "xdt.mobile.deviceId"
  func item(_ key: String, _ access: CFString = kSecAttrAccessibleWhenUnlocked) -> [String: Any] {
    [kSecAttrAccount as String: Data(key.utf8), kSecAttrGeneric as String: Data(key.utf8),
     kSecAttrAccessible as String: access, kSecAttrAccessGroup as String: "test.group"]
  }
  func testMigrationPreservesValuesAndScope() throws {
    let official = "cindy.agent-net.official.v2." + String(repeating: "a", count: 64)
    let relay = "cindy.selfHostedRelay.credential.v2." + String(repeating: "b", count: 32)
    let login = "cindy.mobile.auth.session.v1"
    let accounts = "cindy.mobile.auth.accounts.v1"
    let keys = [device, official, relay, login, accounts]
    var updates: [String] = []
    let ready = try CindyCarPlayCredentialAccess.prepare(unlocked: true, query: { query in
      XCTAssertNil(query[kSecReturnData as String])
      XCTAssertEqual(query[kSecReturnAttributes as String] as? Bool, true)
      XCTAssertEqual(query[kSecClass as String] as? String, kSecClassGenericPassword as String)
      let service = query[kSecAttrService as String] as! String
      XCTAssertTrue(["app:no-auth", "app"].contains(service))
      guard service == "app:no-auth" else { return (errSecItemNotFound, []) }
      var stringAccount = self.item(self.device)
      stringAccount[kSecAttrAccount as String] = self.device
      return (errSecSuccess, [stringAccount] + keys.dropFirst().map { self.item($0) } + [
        self.item("profile"), self.item(official + "extra"), self.item(relay + "extra")])
    }, update: { query, changes in
      let account = query[kSecAttrAccount as String]!
      let key = (account as? String) ?? String(data: account as! Data, encoding: .utf8)!
      updates.append(key)
      XCTAssertEqual(query[kSecAttrAccessGroup as String] as? String, "test.group")
      XCTAssertEqual(query[kSecAttrGeneric as String] as? Data, Data(key.utf8))
      // Only an attribute update. Refreshed payloads and removed entries stay untouched.
      XCTAssertEqual(Set(changes.keys), [kSecAttrAccessible as String])
      XCTAssertEqual(changes[kSecAttrAccessible as String] as? String,
        (key == login || key == accounts ? kSecAttrAccessibleAfterFirstUnlock : kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly) as String)
      return key == official ? errSecItemNotFound : errSecSuccess
    })
    XCTAssertTrue(ready)
    XCTAssertEqual(updates, keys)
  }
  func testLockedLegacyAndMigratedLaunch() throws {
    for migrated in [false, true] {
      let ready = try CindyCarPlayCredentialAccess.prepare(unlocked: false, query: { query in
        guard query[kSecAttrService as String] as? String == "app:no-auth" else { return (errSecItemNotFound, []) }
        return (errSecSuccess, [self.item(self.device, migrated ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly : kSecAttrAccessibleWhenUnlocked)])
      }, update: { _, _ in XCTFail("Locked launch must not migrate"); return errSecSuccess })
      XCTAssertEqual(ready, migrated)
    }
    XCTAssertFalse(try CindyCarPlayCredentialAccess.prepare(unlocked: false, query: { _ in (errSecItemNotFound, []) }))
  }
  func testFailureIsNotAnEmptyVault() throws {
    XCTAssertFalse(try CindyCarPlayCredentialAccess.prepare(unlocked: false, query: { _ in (errSecInteractionNotAllowed, []) }))
    XCTAssertThrowsError(try CindyCarPlayCredentialAccess.prepare(unlocked: true, query: { _ in (errSecMissingEntitlement, []) }))
    XCTAssertFalse(try CindyCarPlayCredentialAccess.prepare(unlocked: true,
      query: { _ in (errSecSuccess, [self.item(self.device)]) }, update: { _, _ in errSecInteractionNotAllowed }))
  }
  func testDoesNotWeakenStrongerPolicy() throws {
    XCTAssertFalse(try CindyCarPlayCredentialAccess.prepare(unlocked: true,
      query: { _ in (errSecSuccess, [self.item(self.device, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly)]) },
      update: { _, _ in XCTFail("Must preserve stronger protection"); return errSecSuccess }))
  }
}
