package app.cindy.credentials

import com.nimbusds.jose.util.Base64
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.util.UUID

/**
 * Native-only credential transaction; mirrors `ControllerCredentialSession.swift`. The
 * bridge transports ciphertext and desktop results but can never assert that a password
 * succeeded or should be saved. Pure JVM so it can be exercised against the Swift host.
 */
internal class ControllerCredentialSession(private val channel: CredentialChannel,
  private val saveAfterVerification: Boolean) {
  sealed class Received {
    object Ignored : Received()
    class Ready(val account: JSONObject) : Received()
    /** [secretToSave] is a copy owned by the caller, present only after host verification. */
    class Authenticated(val accepted: Boolean, val secretToSave: ByteArray?) : Received()
    class Response(val id: String, val body: String, val success: Boolean) : Received()
  }
  private class PendingAttempt(val id: String, val account: JSONObject, var secretToSave: ByteArray?)
  var account: JSONObject? = null; private set
  private var pending: PendingAttempt? = null
  private var authorized = false
  private val commands = mutableMapOf<String, String>()
  private val abandoned = ArrayDeque<String>()

  fun ready(): String = channel.seal(ByteArray(0), "ready")

  /** Called only with native password UI input or an actual protected vault read. */
  fun authenticate(password: ByteArray, remember: Boolean): String {
    channel.requireConfirmed()
    val account = account
    requireCredential(account != null && pending == null && !authorized && password.isNotEmpty() &&
      password.size <= 4096 && !password.contains(0) && validUtf8(password))
    val id = uuid()
    val packet = channel.seal(canonical(json("id" to id, "account" to account,
      "password" to b64(password))).toByteArray(Charsets.UTF_8), "authenticate")
    pending = PendingAttempt(id, account!!, if (remember) password.copyOf() else null)
    return packet
  }

  /** A transport retry sends only this query, never the password again. */
  fun authenticationStatus(): String {
    val pending = pending ?: throw CredentialFailure("CREDENTIAL_INVALID_MESSAGE")
    return channel.seal(canonical(json("id" to pending.id)).toByteArray(Charsets.UTF_8), "authentication-status")
  }

  fun request(body: String): Pair<String, String> {
    channel.requireConfirmed()
    val op = try { JSONObject(body).optString("op") } catch (_: Exception) { "" }
    requireCredential(authorized && commands.size < 64 && op in operations)
    val id = uuid()
    val ciphertext = channel.seal(canonical(json("id" to id,
      "payload" to b64(body.toByteArray(Charsets.UTF_8)))).toByteArray(Charsets.UTF_8), "request")
    commands[id] = op
    return id to ciphertext
  }

  fun receive(ciphertext: String): Received {
    val (purpose, bytes) = channel.open(ciphertext)
    val text = try { String(bytes, Charsets.UTF_8) } finally { bytes.fill(0) }
    return when (purpose) {
      "ready" -> {
        val value = try { JSONObject(text) } catch (_: Exception) { throw CredentialFailure("CREDENTIAL_INVALID_IDENTITY") }
        val recordID = value.optString("recordID"); val name = value.optString("name")
        requireCredential(account == null && text.toByteArray(Charsets.UTF_8).size <= 1024 &&
          runCatching { UUID.fromString(recordID) }.isSuccess && name.isNotEmpty() &&
          name.toByteArray(Charsets.UTF_8).size <= 256 && name.none { it.isISOControl() }, "CREDENTIAL_INVALID_IDENTITY")
        json("recordID" to recordID, "name" to name).also { account = it }.let { Received.Ready(it) }
      }
      "authentication-result" -> {
        val attempt = pending
        val value = try { JSONObject(text) } catch (_: Exception) { throw CredentialFailure("CREDENTIAL_INVALID_IDENTITY") }
        requireCredential(attempt != null && value.optString("id") == attempt.id &&
          value.optJSONObject("account")?.let { canonical(it) } == canonical(attempt.account) &&
          value.opt("accepted") is Boolean, "CREDENTIAL_INVALID_IDENTITY")
        val accepted = value.getBoolean("accepted")
        authorized = accepted
        if (!accepted) { pending = null; attempt!!.secretToSave?.fill(0) }
        if (!value.isNull("failure")) {
          // A host-side fixed failure (for example an unavailable lock screen) is not a
          // password rejection: it is surfaced as that code and never forgets a secret.
          val failure = value.opt("failure") as? String
          requireCredential(!accepted && failure in failures)
          throw CredentialFailure(failure!!)
        }
        var secret: ByteArray? = null
        if (accepted && saveAfterVerification) {
          pending = null
          secret = attempt!!.secretToSave
          attempt.secretToSave = null
        }
        Received.Authenticated(accepted, secret)
      }
      "response" -> {
        requireCredential(authorized)
        val value = try { JSONObject(text) } catch (_: Exception) { throw CredentialFailure("CREDENTIAL_INVALID_MESSAGE") }
        val id = value.optString("id")
        if (abandoned.remove(id)) return Received.Ignored
        commands.remove(id) ?: throw CredentialFailure("CREDENTIAL_INVALID_MESSAGE")
        requireCredential(value.opt("success") is Boolean)
        val body = try { String(Base64(value.getString("payload")).decode(), Charsets.UTF_8) }
          catch (_: Exception) { throw CredentialFailure("CREDENTIAL_INVALID_MESSAGE") }
        Received.Response(id, body, value.getBoolean("success"))
      }
      else -> throw CredentialFailure("CREDENTIAL_INVALID_MESSAGE")
    }
  }

  fun abandonRequest(id: String) {
    if (commands.remove(id) != null) {
      abandoned.addLast(id)
      if (abandoned.size > 256) abandoned.removeFirst()
    }
  }

  fun close() {
    pending?.secretToSave?.fill(0); pending = null; account = null; authorized = false
    commands.clear(); abandoned.clear(); channel.close()
  }

  companion object {
    private val operations = setOf("capabilities", "permissions", "start", "heartbeat", "stop", "frame", "control",
      "presentation", "input", "offer", "ice", "clipboard", "clipboardContent", "displayModes", "resolution")
    /** Every fixed `CredentialError` code the Swift and Linux hosts may report. */
    private val failures = setOf("CREDENTIAL_INVALID_MESSAGE", "CREDENTIAL_UNAVAILABLE",
      "CREDENTIAL_APPLICATION_INACTIVE", "CREDENTIAL_AUTHENTICATION_BUSY", "CREDENTIAL_SAVED_PASSWORD_MISSING",
      "CREDENTIAL_SAVED_BINDING_CHANGED", "CREDENTIAL_SAVED_READ_DENIED", "CREDENTIAL_SAVED_INTERACTION_REQUIRED",
      "CREDENTIAL_SAVED_READ_FAILED", "CREDENTIAL_EXPIRED", "CREDENTIAL_CANCELLED",
      "CREDENTIAL_ACCESSIBILITY_REQUIRED", "CREDENTIAL_UNLOCK_UNAVAILABLE", "CREDENTIAL_INVALID_IDENTITY")
    private fun validUtf8(bytes: ByteArray) = try {
      Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)); true
    } catch (_: CharacterCodingException) { false }
  }
}
