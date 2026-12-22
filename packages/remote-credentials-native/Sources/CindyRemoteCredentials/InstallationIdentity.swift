import Foundation
import Security

public enum InstallationIdentity {
  public static func loadOrCreate(installation: UUID, realm: IdentityRealm) throws -> IdentityKey {
    #if os(macOS)
    let version = "v2.login-keychain"
    #else
    let version = "v1"
    #endif
    let tag = Data("cindy.remote.identity.\(version).\(realm.rawValue).\(installation.uuidString.lowercased())".utf8)
    var query: [CFString: Any] = [
      kSecClass: kSecClassKey, kSecAttrApplicationTag: tag,
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeyClass: kSecAttrKeyClassPrivate, kSecReturnRef: true,
    ]
    #if !os(macOS)
    query[kSecUseDataProtectionKeychain] = true
    #endif
    var value: CFTypeRef?
    let result = SecItemCopyMatching(query as CFDictionary, &value)
    if result == errSecSuccess {
      guard let value, CFGetTypeID(value) == SecKeyGetTypeID() else { throw CredentialError.unavailable }
      return try IdentityKey(key: value as! SecKey)
    }
    #if os(iOS) && !targetEnvironment(simulator)
    let flags: SecAccessControlCreateFlags = .privateKeyUsage
    #else
    let flags: SecAccessControlCreateFlags = []
    #endif
    guard result == errSecItemNotFound,
      let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        flags, nil) else { throw CredentialError.unavailable }
    var attributes: [CFString: Any] = [
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits: 256,
      kSecUseDataProtectionKeychain: true,
      kSecPrivateKeyAttrs: [kSecAttrIsPermanent: true, kSecAttrApplicationTag: tag,
        kSecAttrAccessControl: access] as [CFString: Any],
    ]
    #if os(iOS) && !targetEnvironment(simulator)
    attributes[kSecAttrTokenID] = kSecAttrTokenIDSecureEnclave
    #endif
    #if os(macOS)
    var trusted: SecTrustedApplication?
    var keyAccess: SecAccess?
    guard SecTrustedApplicationCreateFromPath(nil, &trusted) == errSecSuccess,
      let trusted,
      SecAccessCreate("Cindy remote desktop identity" as CFString, [trusted] as CFArray, &keyAccess) == errSecSuccess,
      let keyAccess else { throw CredentialError.unavailable }
    attributes.removeValue(forKey: kSecUseDataProtectionKeychain)
    attributes[kSecAttrIsExtractable] = false
    attributes[kSecAttrIsSensitive] = true
    attributes[kSecPrivateKeyAttrs] = [kSecAttrIsPermanent: true, kSecAttrApplicationTag: tag,
      kSecAttrIsExtractable: false, kSecAttrAccess: keyAccess] as [CFString: Any]
    #endif
    var error: Unmanaged<CFError>?
    guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
      if let error, CFErrorGetCode(error.takeRetainedValue()) == errSecDuplicateItem,
        SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess,
        let value, CFGetTypeID(value) == SecKeyGetTypeID() {
        return try IdentityKey(key: value as! SecKey)
      }
      throw CredentialError.unavailable
    }
    return try IdentityKey(key: key)
  }
}
