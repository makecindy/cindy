package app.cindy.credentials

import org.json.JSONObject

internal object LocalCredentialIdentity {
  private val realms = setOf("global", "cn")
  private fun validName(value: String) = value.isNotEmpty() && value.toByteArray(Charsets.UTF_8).size <= 512

  fun encode(device: String, membership: String, realm: String, publicKey: JSONObject): String {
    requireCredential(validName(device) && validName(membership) && realm in realms, "CREDENTIAL_INVALID_IDENTITY")
    validatedJwk(publicKey)
    val key = "{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":${jsonString(publicKey.getString("x"), true)}," +
      "\"y\":${jsonString(publicKey.getString("y"), true)}}"
    return "{\"device\":${jsonString(device, true)},\"membership\":${jsonString(membership, true)}," +
      "\"publicKey\":$key,\"realm\":${jsonString(realm, true)},\"version\":1}"
  }

  fun decode(text: String, device: String, membership: String, realm: String): VerifiedIdentity {
    try {
      requireCredential(text.toByteArray(Charsets.UTF_8).size <= 4096 && validName(device) && validName(membership) &&
        realm in realms, "CREDENTIAL_INVALID_IDENTITY")
      val value = JSONObject(text)
      val version = value.opt("version")
      requireCredential((version is Int && version == 1) || (version is Long && version == 1L), "CREDENTIAL_INVALID_IDENTITY")
      requireCredential(value.opt("device") == device && value.opt("membership") == membership &&
        value.opt("realm") == realm, "CREDENTIAL_INVALID_IDENTITY")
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

  fun requirePin(pin: JSONObject?, publicKey: JSONObject) {
    requireCredential(pin != null && canonical(pin) == canonical(publicKey), "CREDENTIAL_INVALID_IDENTITY")
  }
}
