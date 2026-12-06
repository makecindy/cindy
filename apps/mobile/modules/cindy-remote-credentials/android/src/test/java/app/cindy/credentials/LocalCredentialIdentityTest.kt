package app.cindy.credentials

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * Trust boundary of Android automatic unlock (docs/remote-desktop-credentials.md, "Automatic
 * first setup and trust"): a host descriptor is accepted only for the expected device,
 * account and region, and a saved pin never accepts a replacement key. Unit tier (JVM).
 * Byte compatibility with Swift is covered by the opt-in `AndroidInteropTests`.
 */
class LocalCredentialIdentityTest {
  private fun key(): JSONObject = KeyPairGenerator.getInstance("EC").run {
    initialize(ECGenParameterSpec("secp256r1")); publicJwk(generateKeyPair().public as ECPublicKey)
  }
  private fun rejected(block: () -> Unit) {
    try { block(); fail("expected rejection") }
    catch (error: CredentialFailure) { assertEquals("CREDENTIAL_INVALID_IDENTITY", error.fixedCode) }
  }

  @Test
  fun descriptorBindsDeviceAccountRegionAndVersion() {
    val publicKey = key()
    val text = LocalCredentialIdentity.encode("mac/1", "account", "global", publicKey)
    val decoded = LocalCredentialIdentity.decode(text, "mac/1", "account", "global")
    assertEquals(canonical(publicKey), canonical(decoded.publicKey))
    val offCurve = JSONObject(publicKey.toString()).put("y", publicKey.getString("x"))
    for (attempt in listOf<() -> Unit>(
      { LocalCredentialIdentity.decode(text, "other-mac", "account", "global") },
      { LocalCredentialIdentity.decode(text, "mac/1", "other-account", "global") },
      { LocalCredentialIdentity.decode(text, "mac/1", "account", "cn") },
      { LocalCredentialIdentity.decode(text.replace("\"version\":1", "\"version\":2"), "mac/1", "account", "global") },
      { LocalCredentialIdentity.decode(text.replace(publicKey.getString("y"), offCurve.getString("y")), "mac/1", "account", "global") },
      { LocalCredentialIdentity.decode(text + " ".repeat(4096), "mac/1", "account", "global") },
      { LocalCredentialIdentity.decode("", "mac/1", "account", "global") },
    )) rejected(attempt)
  }

  @Test
  fun savedPinRejectsMissingOrReplacedHostKey() {
    val pinned = key()
    LocalCredentialIdentity.requirePin(JSONObject(pinned.toString()), pinned)
    rejected { LocalCredentialIdentity.requirePin(null, pinned) }
    rejected { LocalCredentialIdentity.requirePin(key(), pinned) }
  }
}
