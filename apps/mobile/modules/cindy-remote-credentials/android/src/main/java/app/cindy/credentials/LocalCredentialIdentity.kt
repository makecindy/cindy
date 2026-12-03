package app.cindy.credentials

import org.json.JSONObject

/**
 * Public identity material only; mirrors `LocalCredentialIdentity.swift`. Delivery over
 * the account-authenticated connection does not establish trust by itself: the signed
 * handshake proves key possession and a saved pin must match on every later connection.
 */
internal object LocalCredentialIdentity {
  private val realms = setOf("global", "cn")
  private fun validName(value: String) = value.isNotEmpty() && value.toByteArray(Charsets.UTF_8).size <= 512

  /** Byte-identical to Swift's `JSONEncoder` with `.sortedKeys` (which escapes `/`). */
  fun encode(device: String, membership: String, realm: String, publicKey: JSONObject): String {
    requireCredential(validName(device) && validName(membership) && realm in realms, "CREDENTIAL_INVALID_IDENTITY")
    validatedJwk(publicKey)
    val key = "{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":${jsonString(publicKey.getString("x"), true)}," +
      "\"y\":${jsonString(publicKey.getString("y"), true)}}"
    return "{\"device\":${jsonString(device, true)},\"membership\":${jsonString(membership, true)}," +
      "\"publicKey\":$key,\"realm\":${jsonString(realm, true)},\"version\":1}"
  }

  /** The host's descriptor must name the expected device, account and region. */
  fun decode(text: String, device: String, membership: String, realm: String): VerifiedIdentity {
    try {
      requireCredential(text.toByteArray(Charsets.UTF_8).size <= 4096 && validName(device) && validName(membership) &&
        realm in realms, "CREDENTIAL_INVALID_IDENTITY")
      val value = JSONObject(text)
      val version = value.opt("version")
      requireCredential((version is Int && version == 1) || (version is Long && version == 1L), "CREDENTIAL_INVALID_IDENTITY")
      requireCredential(value.opt("device") == device && value.opt("membership") == membership &&
        value.opt("realm") == realm, "CREDENTIAL_INVALID_IDENTITY")
      // Like Swift's Codable key, only the four public coordinates are retained.
      val raw = value.getJSONObject("publicKey")
      val publicKey = json("kty" to raw.getString("kty"), "crv" to raw.getString("crv"),
        "x" to raw.getString("x"), "y" to raw.getString("y"))
      validatedJwk(publicKey)
      return VerifiedIdentity(device, membership, realm, publicKey)
    } catch (_: CredentialFailure) {
      throw CredentialFailure("CREDENTIAL_INVALID_IDENTITY")
    } catch (_: Exception) {
      throw CredentialFailure("CREDENTIAL_INVALID_IDENTITY")
    }
  }

  /** A changed host key fails closed; it is never silently replaced. */
  fun requirePin(pin: JSONObject?, publicKey: JSONObject) {
    requireCredential(pin != null && canonical(pin) == canonical(publicKey), "CREDENTIAL_INVALID_IDENTITY")
  }
}
