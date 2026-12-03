package app.cindy.credentials

import android.content.Context
import android.os.SystemClock
import androidx.fragment.app.FragmentActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyPair
import java.security.interfaces.ECPublicKey

/**
 * Narrow bridge surface; mirrors `MobileCredentialClient.swift`. Passwords only enter
 * through the native form or a protected vault read, and only encrypted packets leave.
 * Serialized on Main. Trust comes from the host descriptor delivered over the account
 * connection plus the pin saved at explicit setup: no identity service, HTTP or polling.
 */
internal class MobileCredentialClient(context: Context, activity: () -> FragmentActivity?,
  private val invalidated: (String) -> Unit) {
  private data class Owner(val realm: String, val member: String, val authDevice: String)
  private class Session(val local: VerifiedIdentity, val remote: VerifiedIdentity,
    val channel: CredentialChannel, val controller: ControllerCredentialSession,
    val setup: Boolean, val savedOnly: Boolean, val biometric: Boolean,
    val preferenceKey: String, var savedBinding: JSONObject?) {
    val handle = uuid()
    var usedSaved = false
    var locale = "en"
    /** Exactly the iOS `CredentialBinding`; an unchanged saved binding keeps its protection version. */
    fun binding(account: JSONObject): JSONObject {
      val value = json("realm" to local.realm, "membership" to local.membership, "controller" to local.id,
        "target" to remote.id, "targetThumbprint" to remote.thumbprint, "systemRecord" to account.getString("recordID"))
      val saved = savedBinding ?: return value
      val unversioned = JSONObject(saved.toString()).apply { remove("protectionVersion") }
      if (canonical(unversioned) == canonical(value) && saved.has("protectionVersion"))
        value.put("protectionVersion", saved.getString("protectionVersion"))
      return value
    }
  }
  private val installation by lazy { CredentialInstallation(context) }
  private val vaultHolder = lazy { CredentialVault(context, installation, activity) }
  private val vault by vaultHolder
  private var owner: Owner? = null
  private var epoch = 0L
  private var key: KeyPair? = null
  private var session: Session? = null
  private var operationPending = false
  var foreground = true

  private fun settingsKey(realm: String, member: String, authDevice: String, target: String): String {
    requireCredential(realm in setOf("global", "cn") && listOf(member, authDevice, target).all {
      it.isNotEmpty() && it.toByteArray(Charsets.UTF_8).size <= 512 }, "CREDENTIAL_INVALID_IDENTITY")
    return digest(canonical(JSONArray(listOf(realm, member, authDevice, target))).toByteArray(Charsets.UTF_8))
  }

  fun savedSettings(realm: String, member: String, authDevice: String, target: String): Map<String, Boolean> {
    val value = vault.settings(settingsKey(realm, member, authDevice, target))
    val autoUnlock = value?.targetPublicKey != null && vault.contains(canonical(value.binding))
    return mapOf("biometricAvailable" to vault.biometricAvailable(), "autoUnlock" to autoUnlock,
      "biometricVerification" to (autoUnlock && value?.biometric == true),
      "biometricPreferred" to (value?.biometric ?: true))
  }

  /** Offline: deletes only the password. The non-secret host pin and preference remain. */
  fun forgetSaved(realm: String, member: String, authDevice: String, target: String) {
    close()
    val value = vault.settings(settingsKey(realm, member, authDevice, target)) ?: return
    vault.forget(canonical(value.binding))
  }

  /** Re-encrypts the same secret under a new protection version, then replaces settings. */
  suspend fun changeBiometric(realm: String, member: String, authDevice: String, target: String,
    enabled: Boolean, locale: String) {
    requireCredential(foreground && !operationPending, "CREDENTIAL_CANCELLED")
    val key = settingsKey(realm, member, authDevice, target)
    val settings = vault.settings(key) ?: throw CredentialFailure("CREDENTIAL_UNAVAILABLE")
    if (settings.biometric == enabled) return
    requireCredential(!enabled || vault.biometricAvailable(), "CREDENTIAL_UNAVAILABLE")
    operationPending = true
    val generation = epoch
    try {
      // Disabling verifies through the current biometric key; enabling verifies while encrypting.
      val secret = vault.read(canonical(settings.binding), locale)
      try {
        requireCredential(epoch == generation && foreground, "CREDENTIAL_CANCELLED")
        val binding = JSONObject(settings.binding.toString()).put("protectionVersion", uuid())
        vault.store(secret, canonical(binding), enabled, locale)
        if (epoch != generation || !foreground) {
          runCatching { vault.forget(canonical(binding)) }
          throw CredentialFailure("CREDENTIAL_CANCELLED")
        }
        try { vault.setSettings(key, SavedUnlockSettings(settings.targetPublicKey, binding, enabled)) }
        catch (error: Exception) { runCatching { vault.forget(canonical(binding)) }; throw error }
        runCatching { vault.forget(canonical(settings.binding)) }
      } finally { secret.fill(0) }
    } finally { operationPending = false }
  }

  suspend fun configure(realm: String, member: String, authDevice: String, token: String): String {
    requireCredential(realm in setOf("global", "cn") && member.isNotEmpty() && authDevice.isNotEmpty(), "CREDENTIAL_INVALID_IDENTITY")
    val next = Owner(realm, member, authDevice)
    if (owner != next) { reset(); owner = next }
    val generation = epoch
    // Keystore generation can take a moment on first use; keep it off the UI thread.
    val signing = key ?: withContext(Dispatchers.IO) { installation.key(realm) }
    requireCredential(owner == next && epoch == generation, "CREDENTIAL_CANCELLED")
    key = signing
    return LocalCredentialIdentity.encode(authDevice, member, realm, publicJwk(signing.public as ECPublicKey))
  }
  fun updateToken(realm: String, member: String, token: String) {
    requireCredential(owner?.realm == realm && owner?.member == member, "CREDENTIAL_CANCELLED")
  }
  /** The identity-directory experiment is not deployed; headers are unavailable as on iOS. */
  fun headers(): Map<String, String> = throw CredentialFailure("CREDENTIAL_UNAVAILABLE")

  fun begin(target: String, descriptor: String = "", setup: Boolean = false, savedOnly: Boolean = false,
    biometric: Boolean = false): Map<String, String> {
    requireCredential(foreground, "CREDENTIAL_UNAVAILABLE")
    val owner = owner ?: throw CredentialFailure("CREDENTIAL_UNAVAILABLE")
    val key = key ?: throw CredentialFailure("CREDENTIAL_UNAVAILABLE")
    close()
    val publicKey = publicJwk(key.public as ECPublicKey)
    val local = VerifiedIdentity(owner.authDevice, owner.member, owner.realm, publicKey)
    val remote = LocalCredentialIdentity.decode(descriptor, target, owner.member, owner.realm)
    val preferenceKey = settingsKey(owner.realm, owner.member, owner.authDevice, target)
    val saved = vault.settings(preferenceKey)
    if (savedOnly || saved?.targetPublicKey != null) LocalCredentialIdentity.requirePin(saved?.targetPublicKey, remote.publicKey)
    requireCredential(setup || savedOnly, "CREDENTIAL_UNAVAILABLE")
    if (setup && biometric) requireCredential(vault.biometricAvailable(), "CREDENTIAL_UNAVAILABLE")
    val channel = CredentialChannel(local, remote, key, SystemClock::elapsedRealtime)
    val state = Session(local, remote, channel, ControllerCredentialSession(channel, saveAfterVerification = true),
      setup, savedOnly, biometric, preferenceKey, saved?.binding)
    session = state
    return mapOf("handle" to state.handle, "offer" to channel.offer(),
      "descriptor" to LocalCredentialIdentity.encode(owner.authDevice, owner.member, owner.realm, publicKey))
  }

  fun accept(handle: String, offer: String): String {
    val state = current(handle); state.channel.accept(offer); return state.controller.ready()
  }

  suspend fun receive(handle: String, ciphertext: String): String {
    val state = current(handle)
    try {
      val result = when (val received = state.controller.receive(ciphertext)) {
        is ControllerCredentialSession.Received.Ignored -> json("kind" to "ignored")
        is ControllerCredentialSession.Received.Ready -> json("kind" to "ready", "account" to received.account.getString("name"),
          "target" to state.remote.id, "saved" to vault.contains(canonical(state.binding(received.account))))
        is ControllerCredentialSession.Received.Authenticated -> {
          val secret = received.secretToSave
          if (secret != null) try { save(state, secret) } finally { secret.fill(0) }
          val account = state.controller.account
          if (!received.accepted && state.usedSaved && account != null) vault.forget(canonical(state.binding(account)))
          json("kind" to "authenticated", "accepted" to received.accepted)
        }
        is ControllerCredentialSession.Received.Response -> json("kind" to "response", "id" to received.id,
          "body" to received.body, "success" to received.success, "saved" to false)
      }
      return canonical(result)
    } catch (error: Exception) {
      if (session === state) close()
      if (error is CancellationException) throw error
      throw (error as? CredentialFailure) ?: CredentialFailure("CREDENTIAL_INVALID_MESSAGE")
    }
  }

  /** Saves the verified password with the exact pinned host key; replaces any previous secret. */
  private suspend fun save(state: Session, secret: ByteArray) {
    val account = state.controller.account ?: throw CredentialFailure("CREDENTIAL_INVALID_IDENTITY")
    val previous = vault.settings(state.preferenceKey)
    val binding = state.binding(account).put("protectionVersion", uuid())
    val text = canonical(binding)
    vault.store(secret, text, state.biometric, state.locale)
    if (session !== state) { runCatching { vault.forget(text) }; throw CredentialFailure("CREDENTIAL_CANCELLED") }
    try { vault.setSettings(state.preferenceKey, SavedUnlockSettings(state.remote.publicKey, binding, state.biometric)) }
    catch (error: Exception) { runCatching { vault.forget(text) }; throw error }
    if (previous != null) runCatching { vault.forget(canonical(previous.binding)) }
    state.savedBinding = binding
  }

  suspend fun password(handle: String, saved: Boolean, locale: String, theme: String): String {
    val state = current(handle); state.channel.requireConfirmed()
    requireCredential(foreground, "CREDENTIAL_APPLICATION_INACTIVE")
    val account = state.controller.account ?: throw CredentialFailure("CREDENTIAL_UNAVAILABLE")
    requireCredential(!operationPending, "CREDENTIAL_AUTHENTICATION_BUSY")
    operationPending = true
    state.locale = locale
    val generation = epoch
    fun check() {
      requireCredential(session === state && epoch == generation && foreground, "CREDENTIAL_CANCELLED")
      current(handle)
    }
    try {
      if (state.savedOnly && !saved) {
        val previous = state.savedBinding
        if (previous != null && canonical(previous) != canonical(state.binding(account)))
          throw CredentialFailure("CREDENTIAL_SAVED_BINDING_CHANGED")
        throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING")
      }
      if (saved) {
        try {
          val secret = vault.read(canonical(state.binding(account)), locale)
          try {
            check()
            state.usedSaved = true
            return state.controller.authenticate(secret, remember = false)
          } finally { secret.fill(0) }
        } catch (error: Exception) {
          if (session !== state) throw CredentialFailure("CREDENTIAL_CANCELLED")
          if (state.savedOnly || error is CancellationException) throw error
          // An unavailable or invalidated vault falls back to manual entry; cancellation never re-prompts.
          if ((error as? CredentialFailure)?.fixedCode !in fallbackCodes) throw error
          state.channel.requireConfirmed()
        }
      }
      check()
      val (secret, remember) = vault.enter(account.getString("name"), state.remote.id, locale, theme, state.setup)
      try {
        check()
        state.usedSaved = false
        return state.controller.authenticate(secret, remember = state.setup || remember)
      } finally { secret.fill(0) }
    } finally { operationPending = false }
  }

  fun authenticationStatus(handle: String): String = current(handle).controller.authenticationStatus()
  fun request(handle: String, body: String): Map<String, String> {
    val (id, ciphertext) = current(handle).controller.request(body)
    return mapOf("id" to id, "ciphertext" to ciphertext)
  }
  fun abandon(handle: String, id: String) { current(handle).controller.abandonRequest(id) }
  fun forget(handle: String) {
    val state = current(handle)
    val account = state.controller.account ?: throw CredentialFailure("CREDENTIAL_INVALID_IDENTITY")
    vault.forget(canonical(state.binding(account)))
  }
  fun end(handle: String): String? {
    val state = session ?: return null
    if (state.handle != handle) return null
    val packet = runCatching { state.channel.seal(ByteArray(0), "revoke") }.getOrNull()
    close(); return packet
  }
  fun close(handle: String) { if (session?.handle == handle) close() }
  fun close() {
    val state = session; epoch++; session = null
    runIsolated { state?.controller?.close() }
    runIsolated { cancelInitializedVault(vaultHolder.isInitialized()) { vault.cancel() } }
    if (state != null) runIsolated { invalidated(state.handle) }
  }
  fun reset() { try { close() } finally { owner = null; key = null } }
  fun destroy() { reset() }
  private fun current(handle: String): Session {
    val state = session
    requireCredential(state != null && state.handle == handle, "CREDENTIAL_INVALID_IDENTITY")
    state!!.channel.active()
    return state
  }
  companion object {
    private val fallbackCodes = setOf("CREDENTIAL_UNAVAILABLE", "CREDENTIAL_SAVED_PASSWORD_MISSING",
      "CREDENTIAL_SAVED_READ_DENIED", "CREDENTIAL_SAVED_INTERACTION_REQUIRED", "CREDENTIAL_SAVED_READ_FAILED")
  }
}
