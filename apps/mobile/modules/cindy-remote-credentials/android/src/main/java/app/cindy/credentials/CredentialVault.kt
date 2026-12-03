package app.cindy.credentials

import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.UserNotAuthenticatedException
import android.text.InputType
import android.util.AtomicFile
import android.view.ContextThemeWrapper
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Non-secret per-target settings: the exact host key pinned at setup, the binding of the
 * current secret and the biometric preference. Mirrors `SavedUnlockSettings` on iOS.
 */
internal class SavedUnlockSettings(val targetPublicKey: JSONObject?, val binding: JSONObject, val biometric: Boolean)

/**
 * Only native credential transactions use this vault; read/store are never Expo functions.
 * Secrets are AES-GCM encrypted with a non-exportable Android Keystore key whose AAD is the
 * full binding. Every key requires the secure screen lock, so removing it destroys the secret.
 * A biometric secret uses a key bound to strong biometrics and invalidated by new enrollment
 * (iOS `biometryCurrentSet`); the successful prompt unlocks the actual cipher. Otherwise a
 * recent screen unlock authorizes the key, and an expired window asks for the screen lock.
 * Files live in `noBackupFilesDir`, so a restored or new installation never adopts them.
 */
internal class CredentialVault(private val context: Context, private val installation: CredentialInstallation,
  private val activity: () -> FragmentActivity?) {
  private var dialog: AlertDialog? = null
  private var prompt: BiometricPrompt? = null
  private val store get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
  private fun alias(binding: String) = "cindy.remote.vault.${installation.id}.${digest(binding.toByteArray())}"
  private fun file(binding: String) = AtomicFile(File(installation.root, "secret-${digest(binding.toByteArray())}"))
  private fun settingsFile(key: String) = AtomicFile(File(installation.root, "settings-$key"))
  private val deviceSecure: Boolean get() = context.getSystemService(KeyguardManager::class.java)?.isDeviceSecure == true

  fun biometricAvailable(): Boolean =
    BiometricManager.from(context).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) ==
      BiometricManager.BIOMETRIC_SUCCESS

  fun settings(key: String): SavedUnlockSettings? {
    val raw = try { readBounded(settingsFile(key)) } catch (_: FileNotFoundException) { return null }
    try {
      val value = JSONObject(String(raw, Charsets.UTF_8))
      val binding = value.getJSONObject("binding")
      requireCredential(binding.keys().asSequence().all { binding.get(it) is String } &&
        listOf("realm", "membership", "controller", "target", "targetThumbprint", "systemRecord").all { binding.has(it) })
      val pin = if (value.isNull("targetPublicKey")) null else value.getJSONObject("targetPublicKey").also { validatedJwk(it) }
      requireCredential(value.get("biometric") is Boolean)
      return SavedUnlockSettings(pin, binding, value.getBoolean("biometric"))
    } catch (_: Exception) { throw CredentialFailure("CREDENTIAL_UNAVAILABLE") }
  }

  fun setSettings(key: String, value: SavedUnlockSettings) {
    write(settingsFile(key), canonical(json("targetPublicKey" to value.targetPublicKey, "binding" to value.binding,
      "biometric" to value.biometric)).toByteArray(Charsets.UTF_8))
  }

  /** A presentation hint only; the protected read still decides. */
  fun contains(binding: String) = file(binding).baseFile.isFile && runCatching { store.containsAlias(alias(binding)) }.getOrDefault(false)

  fun forget(binding: String) {
    file(binding).delete()
    try { store.deleteEntry(alias(binding)) } catch (_: Exception) { throw CredentialFailure("CREDENTIAL_UNAVAILABLE") }
  }

  fun cancel() {
    val oldDialog = dialog; dialog = null; oldDialog?.cancel()
    val oldPrompt = prompt; prompt = null; oldPrompt?.cancelAuthentication()
  }

  private fun labels(locale: String): JSONObject {
    val catalog = context.assets.open("credentials.json").bufferedReader().use { JSONObject(it.readText()) }
    val tag = java.util.Locale.forLanguageTag(locale.replace('_', '-'))
    val language = when {
      locale.startsWith("zh-TW", true) || locale.startsWith("zh-HK", true) || locale.contains("Hant", true) -> "zh-TW"
      locale.startsWith("zh", true) -> "zh-CN"
      locale.startsWith("ja", true) -> "ja"
      locale.startsWith("ko", true) -> "ko"
      tag.language == "pt" -> if (tag.country == "BR") "pt-BR" else "pt-PT"
      tag.language in listOf("es", "fr", "de", "id", "it") -> tag.language
      else -> "en"
    }
    return catalog.getJSONObject(language)
  }

  /** Strong biometrics only, matching iOS Face ID; device-credential fallback would weaken the setting. */
  private suspend fun authenticate(cipher: Cipher, locale: String): Cipher {
    requireCredential(biometricAvailable(), "CREDENTIAL_SAVED_READ_DENIED")
    val unlocked = showPrompt(locale, BiometricManager.Authenticators.BIOMETRIC_STRONG, BiometricPrompt.CryptoObject(cipher))
      ?.cryptoObject?.cipher
    return if (unlocked === cipher) unlocked else throw CredentialFailure("CREDENTIAL_SAVED_READ_FAILED")
  }

  /**
   * Refreshes the lock-screen window of a non-biometric key with the system PIN, pattern,
   * password or strong biometric. Before API 30 the support library cannot combine strong
   * biometrics with the device credential; if a weak biometric does not authorize the key,
   * the retried operation fails closed.
   */
  private suspend fun confirmDeviceLock(locale: String) {
    showPrompt(locale, if (Build.VERSION.SDK_INT >= 30)
      BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL
      else BiometricManager.Authenticators.BIOMETRIC_WEAK or BiometricManager.Authenticators.DEVICE_CREDENTIAL, null)
  }

  /** Runs a Keystore cipher initialization, asking for the screen lock once when its window has expired. */
  private suspend fun initialize(locale: String, init: () -> Unit) {
    try { init(); return } catch (_: UserNotAuthenticatedException) { }
    confirmDeviceLock(locale)
    try { init() } catch (_: UserNotAuthenticatedException) { throw CredentialFailure("CREDENTIAL_SAVED_READ_DENIED") }
  }

  private suspend fun showPrompt(locale: String, authenticators: Int,
    crypto: BiometricPrompt.CryptoObject?): BiometricPrompt.AuthenticationResult? {
    val current = activity() ?: throw CredentialFailure("CREDENTIAL_UNAVAILABLE")
    requireCredential(prompt == null && dialog == null, "CREDENTIAL_AUTHENTICATION_BUSY")
    val labels = labels(locale)
    return suspendCancellableCoroutine { continuation ->
      lateinit var value: BiometricPrompt
      value = BiometricPrompt(current, ContextCompat.getMainExecutor(current), object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          if (prompt === value) prompt = null
          if (continuation.isActive) continuation.resume(result)
        }
        override fun onAuthenticationError(code: Int, message: CharSequence) {
          if (prompt === value) prompt = null
          if (continuation.isActive) continuation.resumeWithException(CredentialFailure(when (code) {
            BiometricPrompt.ERROR_CANCELED, BiometricPrompt.ERROR_USER_CANCELED,
            BiometricPrompt.ERROR_NEGATIVE_BUTTON -> "CREDENTIAL_CANCELLED"
            BiometricPrompt.ERROR_LOCKOUT, BiometricPrompt.ERROR_LOCKOUT_PERMANENT,
            BiometricPrompt.ERROR_NO_BIOMETRICS, BiometricPrompt.ERROR_HW_NOT_PRESENT,
            BiometricPrompt.ERROR_HW_UNAVAILABLE, BiometricPrompt.ERROR_NO_DEVICE_CREDENTIAL -> "CREDENTIAL_SAVED_READ_DENIED"
            else -> "CREDENTIAL_SAVED_READ_FAILED"
          }))
        }
      })
      prompt = value
      val builder = BiometricPrompt.PromptInfo.Builder().setTitle(labels.getString("biometric"))
        .setAllowedAuthenticators(authenticators)
      // A device-credential prompt supplies its own cancel action and rejects a negative button.
      if (authenticators and BiometricManager.Authenticators.DEVICE_CREDENTIAL == 0) builder.setNegativeButtonText(labels.getString("cancel"))
      continuation.invokeOnCancellation { current.runOnUiThread { value.cancelAuthentication() } }
      if (crypto == null) value.authenticate(builder.build()) else value.authenticate(builder.build(), crypto)
    }
  }

  suspend fun read(binding: String, locale: String): ByteArray {
    // Fast path only; the key itself is what makes a removed screen lock permanent.
    if (!deviceSecure) throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING")
    val raw = try { readBounded(file(binding)) }
      catch (_: FileNotFoundException) { throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING") }
      catch (_: Exception) { throw CredentialFailure("CREDENTIAL_SAVED_READ_FAILED") }
    try {
      val value = JSONObject(String(raw, Charsets.UTF_8))
      val key = store.getKey(alias(binding), null) as? SecretKey
        ?: throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING")
      // Every saved secret uses a lock-screen-bound key; anything else is not ours to trust.
      val window = authenticationWindow(key) ?: run {
        runCatching { forget(binding) }
        throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING")
      }
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      try { initialize(locale) { cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, decode64(value.getString("iv")))) } }
      catch (_: KeyPermanentlyInvalidatedException) {
        // The screen lock was removed or reset, or a biometric key saw a new enrollment:
        // the secret is gone for good, like an iOS passcode-protected item.
        runCatching { forget(binding) }
        throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING")
      }
      cipher.updateAAD(binding.toByteArray())
      // The successful CryptoObject operates on the real secret, not a boolean gate.
      val unlocked = if (window <= 0) authenticate(cipher, locale) else cipher
      return unlocked.doFinal(decode64(value.getString("ciphertext"))).also {
        requireCredential(it.isNotEmpty() && it.size <= 4096, "CREDENTIAL_SAVED_READ_FAILED")
      }
    } catch (error: CredentialFailure) {
      throw if (error.fixedCode == "CREDENTIAL_INVALID_MESSAGE") CredentialFailure("CREDENTIAL_SAVED_READ_FAILED") else error
    } catch (error: CancellationException) { throw error }
      catch (_: AEADBadTagException) { throw CredentialFailure("CREDENTIAL_SAVED_READ_FAILED") }
      catch (_: Exception) { throw CredentialFailure("CREDENTIAL_SAVED_READ_FAILED") }
  }

  /** Writes a fresh binding. The previous secret stays readable until the caller replaces settings. */
  suspend fun store(secret: ByteArray, binding: String, biometric: Boolean, locale: String) {
    requireCredential(secret.isNotEmpty() && secret.size <= 4096 && deviceSecure &&
      (!biometric || biometricAvailable()), "CREDENTIAL_UNAVAILABLE")
    val alias = alias(binding)
    try {
      val key = withContext(Dispatchers.IO) {
        val keyStore = store
        if (keyStore.containsAlias(alias)) keyStore.deleteEntry(alias)
        val builder = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
          .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
          .setKeySize(256)
        // Both keys require a secure screen lock, so removing or resetting it invalidates them
        // irreversibly (iOS `WhenPasscodeSetThisDeviceOnly`). Without biometric verification a
        // recent screen unlock authorizes the key for a short window and no prompt appears.
        builder.setUserAuthenticationRequired(true)
        if (biometric) {
          builder.setInvalidatedByBiometricEnrollment(true)
          if (Build.VERSION.SDK_INT >= 30) builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
          else @Suppress("DEPRECATION") builder.setUserAuthenticationValidityDurationSeconds(-1)
        } else if (Build.VERSION.SDK_INT >= 30) {
          builder.setUserAuthenticationParameters(LOCK_WINDOW_SECONDS,
            KeyProperties.AUTH_DEVICE_CREDENTIAL or KeyProperties.AUTH_BIOMETRIC_STRONG)
        } else @Suppress("DEPRECATION") builder.setUserAuthenticationValidityDurationSeconds(LOCK_WINDOW_SECONDS)
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(builder.build()) }.generateKey()
      }
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      initialize(locale) { cipher.init(Cipher.ENCRYPT_MODE, key) }
      cipher.updateAAD(binding.toByteArray())
      val encrypted = (if (biometric) authenticate(cipher, locale) else cipher).doFinal(secret)
      write(file(binding), canonical(json("iv" to url64(cipher.iv), "ciphertext" to url64(encrypted))).toByteArray())
    } catch (error: Throwable) {
      runCatching { forget(binding) }
      throw when (error) {
        is CancellationException -> error
        is CredentialFailure -> if (error.fixedCode == "CREDENTIAL_CANCELLED") error else CredentialFailure("CREDENTIAL_UNAVAILABLE")
        else -> CredentialFailure("CREDENTIAL_UNAVAILABLE")
      }
    }
  }

  /** Null without user authentication; zero or less when every use needs biometrics. */
  private fun authenticationWindow(key: SecretKey): Int? {
    val info = SecretKeyFactory.getInstance(key.algorithm, "AndroidKeyStore").getKeySpec(key, KeyInfo::class.java) as KeyInfo
    return if (info.isUserAuthenticationRequired) info.userAuthenticationValidityDurationSeconds else null
  }

  private companion object {
    /** How long a screen unlock authorizes a non-biometric secret before the system asks again. */
    const val LOCK_WINDOW_SECONDS = 600
  }

  private fun readBounded(target: AtomicFile): ByteArray = target.openRead().use { input ->
    val bytes = ByteArray(8193)
    var count = 0
    while (count < bytes.size) {
      val read = input.read(bytes, count, bytes.size - count)
      if (read < 0) break
      count += read
    }
    requireCredential(count in 1..8192, "CREDENTIAL_SAVED_READ_FAILED"); bytes.copyOf(count)
  }

  private fun write(target: AtomicFile, bytes: ByteArray) {
    val stream = try { target.startWrite() } catch (_: Exception) { throw CredentialFailure("CREDENTIAL_UNAVAILABLE") }
    try { stream.write(bytes); target.finishWrite(stream) }
    catch (_: Exception) { target.failWrite(stream); throw CredentialFailure("CREDENTIAL_UNAVAILABLE") }
  }

  /** Setup always saves after verification, so the optional "remember" switch is hidden. */
  suspend fun enter(account: String, target: String, locale: String, theme: String, saveRequired: Boolean): Pair<ByteArray, Boolean> {
    val current = activity() ?: throw CredentialFailure("CREDENTIAL_UNAVAILABLE")
    requireCredential(dialog == null && prompt == null, "CREDENTIAL_AUTHENTICATION_BUSY")
    val labels = labels(locale)
    val themed = ContextThemeWrapper(current, if (theme == "dark") android.R.style.Theme_Material_Dialog_Alert
      else android.R.style.Theme_Material_Light_Dialog_Alert)
    val field = EditText(themed).apply {
      inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
      imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
      hint = labels.getString("password"); setSingleLine(true)
      if (Build.VERSION.SDK_INT >= 26) importantForAutofill = android.view.View.IMPORTANT_FOR_AUTOFILL_NO
      filters = arrayOf(android.text.InputFilter.LengthFilter(4096))
    }
    val remember = CheckBox(themed).apply { text = labels.getString("remember"); minHeight = (48 * resources.displayMetrics.density).toInt() }
    val column = LinearLayout(themed).apply {
      orientation = LinearLayout.VERTICAL
      val spacing = (24 * resources.displayMetrics.density).toInt(); setPadding(spacing, 0, spacing, 0)
      addView(TextView(themed).apply { text = "$account\n$target" })
      addView(field)
      if (!saveRequired) addView(remember)
      addView(TextView(themed).apply { text = labels.getString("explanation") })
    }
    return suspendCancellableCoroutine { continuation ->
      val value = AlertDialog.Builder(themed).setTitle(labels.getString("title")).setView(column)
        .setPositiveButton(labels.getString("verify"), null)
        .setNegativeButton(labels.getString("cancel")) { _, _ ->
          field.text.clear(); if (continuation.isActive) continuation.resumeWithException(CredentialFailure("CREDENTIAL_CANCELLED"))
        }.create()
      dialog = value
      value.setOnCancelListener { field.text.clear(); if (continuation.isActive) continuation.resumeWithException(CredentialFailure("CREDENTIAL_CANCELLED")) }
      value.setOnDismissListener { field.text.clear(); if (dialog === value) dialog = null }
      continuation.invokeOnCancellation { current.runOnUiThread { value.cancel() } }
      value.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
      value.setOnShowListener {
        value.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        value.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
          if (!continuation.isActive || field.text.isEmpty()) return@setOnClickListener
          val secret = field.text.toString().toByteArray(Charsets.UTF_8)
          if (secret.size > 4096 || secret.contains(0)) { secret.fill(0); return@setOnClickListener }
          field.text.clear(); continuation.resume(secret to (saveRequired || remember.isChecked)); value.dismiss()
        }
        field.requestFocus(); value.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE)
      }
      value.show()
    }
  }
}
