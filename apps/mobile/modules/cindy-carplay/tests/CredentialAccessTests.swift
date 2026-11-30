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
      XCTAssertNil(query[kSecAttrAccessible as String])
      // Only an attribute update. Refreshed payloads and removed entries stay untouched.
      XCTAssertEqual(Set(changes.keys), [kSecAttrAccessible as String])
      XCTAssertEqual(changes[kSecAttrAccessible as String] as? String,
        (key == login || key == accounts ? kSecAttrAccessibleAfterFirstUnlock : kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly) as String)
      return key == official ? errSecItemNotFound : errSecSuccess
    })
    XCTAssertTrue(ready)
    XCTAssertEqual(updates, keys)
  }
  func testDefaultProtectionOnlyAccessControlStillMigrates() throws {
    let defaultAcl = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlocked, [], nil)!
    var migrated = false
    var withDefaultAcl = item(device, kSecAttrAccessibleWhenUnlocked)
    withDefaultAcl[kSecAttrAccessControl as String] = defaultAcl
    let ready = try CindyCarPlayCredentialAccess.prepare(unlocked: true, query: { query in
      guard query[kSecAttrService as String] as? String == "app:no-auth" else { return (errSecItemNotFound, []) }
      return (errSecSuccess, [withDefaultAcl])
    }, update: { query, changes in
      migrated = true
      XCTAssertNil(query[kSecAttrAccessible as String])
      XCTAssertEqual(changes[kSecAttrAccessible as String] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
      return errSecSuccess
    })
    XCTAssertTrue(ready)
    XCTAssertTrue(migrated)

    // iOS Keychain returns `<SecAccessControlRef: ak>` / `<SecAccessControlRef: aku>` (without
    // `dacl(true)`) for items stored with only kSecAttrAccessible, which does not CFEqual a
    // freshly created SecAccessControlCreateWithFlags(..., [], ...).
    let sampleRef = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlocked, .biometryAny, nil)!
    XCTAssertTrue(CindyCarPlayCredentialAccess.isUnconstrainedAccessControl(
      sampleRef,
      accessible: kSecAttrAccessibleWhenUnlocked as String,
      describe: { _ in "<SecAccessControlRef: \(kSecAttrAccessibleWhenUnlocked as String)>" }
    ))
    XCTAssertTrue(CindyCarPlayCredentialAccess.isUnconstrainedAccessControl(
      sampleRef,
      accessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String,
      describe: { _ in "<SecAccessControlRef: \(kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)>" }
    ))
    XCTAssertFalse(CindyCarPlayCredentialAccess.isUnconstrainedAccessControl(
      sampleRef,
      accessible: kSecAttrAccessibleWhenUnlocked as String,
      describe: { _ in "<SecAccessControlRef: \(kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)>" }
    ))
    XCTAssertFalse(CindyCarPlayCredentialAccess.isUnconstrainedAccessControl(
      sampleRef,
      accessible: kSecAttrAccessibleWhenUnlocked as String,
      describe: { _ in "<SecAccessControlRef: ak;od(cup(true))>" }
    ))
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
    let constrainedFlags: [SecAccessControlCreateFlags] = [
      .biometryAny, .biometryCurrentSet, .userPresence, .devicePasscode, .applicationPassword,
    ]
    for flag in constrainedFlags {
      let acl = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlocked, flag, nil)!
      var protectedItem = item(device, kSecAttrAccessibleWhenUnlocked)
      protectedItem[kSecAttrAccessControl as String] = acl
      XCTAssertFalse(try CindyCarPlayCredentialAccess.prepare(unlocked: true,
        query: { _ in (errSecSuccess, [protectedItem]) },
        update: { _, _ in XCTFail("Must preserve constrained access control"); return errSecSuccess }))
    }
  }
  func testAvatarPathValidationEnforcesSandboxAndSize() throws {
    let fm = FileManager.default
    let base = fm.temporaryDirectory.appendingPathComponent("carplay-avatar-\(UUID().uuidString)", isDirectory: true)
    let bundleRoot = base.appendingPathComponent("App.app", isDirectory: true)
    let cachesRoot = base.appendingPathComponent("Caches", isDirectory: true)
    let siblingPrefix = base.appendingPathComponent("Caches-evil", isDirectory: true)
    let outsideRoot = base.appendingPathComponent("Outside", isDirectory: true)
    try fm.createDirectory(at: bundleRoot, withIntermediateDirectories: true)
    try fm.createDirectory(at: cachesRoot, withIntermediateDirectories: true)
    try fm.createDirectory(at: siblingPrefix, withIntermediateDirectories: true)
    try fm.createDirectory(at: outsideRoot, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: base) }

    let roots = [bundleRoot, cachesRoot]
    let validBundle = bundleRoot.appendingPathComponent("cindy.png")
    let validCache = cachesRoot.appendingPathComponent("avatar.png")
    let emptyFile = cachesRoot.appendingPathComponent("empty.png")
    let oversized = cachesRoot.appendingPathComponent("huge.png")
    let siblingFile = siblingPrefix.appendingPathComponent("spoof.png")
    let secretFile = outsideRoot.appendingPathComponent("secret.png")
    let symlinkEscape = cachesRoot.appendingPathComponent("escape.png")

    try Data([0x89, 0x50, 0x4E, 0x47]).write(to: validBundle)
    try Data([0x89, 0x50, 0x4E, 0x47]).write(to: validCache)
    try Data().write(to: emptyFile)
    try Data(count: CindyCarPlayAvatarPath.maxFileBytes + 1).write(to: oversized)
    try Data([0x89, 0x50, 0x4E, 0x47]).write(to: siblingFile)
    try Data([0x89, 0x50, 0x4E, 0x47]).write(to: secretFile)
    try fm.createSymbolicLink(at: symlinkEscape, withDestinationURL: secretFile)

    XCTAssertEqual(
      CindyCarPlayAvatarPath.validatedLocalFileURL(for: validBundle.absoluteString, allowedRoots: roots)?.path,
      validBundle.standardizedFileURL.resolvingSymlinksInPath().path
    )
    XCTAssertEqual(
      CindyCarPlayAvatarPath.validatedLocalFileURL(for: validCache.absoluteString, allowedRoots: roots)?.path,
      validCache.standardizedFileURL.resolvingSymlinksInPath().path
    )

    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: nil, allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: "   ", allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: "https://cdn.example.com/a.png", allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: "file://evil.example\(validCache.path)", allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: cachesRoot.absoluteString, allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: emptyFile.absoluteString, allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: oversized.absoluteString, allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: siblingFile.absoluteString, allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: secretFile.absoluteString, allowedRoots: roots))
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: symlinkEscape.absoluteString, allowedRoots: roots))
    let traversal = "file://" + cachesRoot.path + "/../Outside/secret.png"
    XCTAssertNil(CindyCarPlayAvatarPath.validatedLocalFileURL(for: traversal, allowedRoots: roots))
  }
}
