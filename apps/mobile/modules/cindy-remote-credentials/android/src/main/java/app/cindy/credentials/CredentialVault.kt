package app.cindy.credentials

import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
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
 * full binding. A biometric secret uses a key bound to strong biometrics and invalidated by
 * new enrollment (iOS `biometryCurrentSet`); the successful prompt unlocks the actual cipher.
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
      tag.language in listOf("es", "fr", "de", "id") -> tag.language
      else -> "en"
    }
    return catalog.getJSONObject(language)
  }

  /** Strong biometrics only, matching iOS Face ID; device-credential fallback would weaken the setting. */
  private suspend fun authenticate(cipher: Cipher, locale: String): Cipher {
    val current = activity() ?: throw CredentialFailure("CREDENTIAL_UNAVAILABLE")
    requireCredential(prompt == null && dialog == null, "CREDENTIAL_AUTHENTICATION_BUSY")
    requireCredential(biometricAvailable(), "CREDENTIAL_SAVED_READ_DENIED")
    val labels = labels(locale)
    return suspendCancellableCoroutine { continuation ->
      lateinit var value: BiometricPrompt
      value = BiometricPrompt(current, ContextCompat.getMainExecutor(current), object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          if (prompt === value) prompt = null
          if (!continuation.isActive) return
          val unlocked = result.cryptoObject?.cipher
          if (unlocked === cipher) continuation.resume(unlocked)
          else continuation.resumeWithException(CredentialFailure("CREDENTIAL_SAVED_READ_FAILED"))
        }
        override fun onAuthenticationError(code: Int, message: CharSequence) {
          if (prompt === value) prompt = null
          if (continuation.isActive) continuation.resumeWithException(CredentialFailure(when (code) {
            BiometricPrompt.ERROR_CANCELED, BiometricPrompt.ERROR_USER_CANCELED,
            BiometricPrompt.ERROR_NEGATIVE_BUTTON -> "CREDENTIAL_CANCELLED"
            BiometricPrompt.ERROR_LOCKOUT, BiometricPrompt.ERROR_LOCKOUT_PERMANENT,
            BiometricPrompt.ERROR_NO_BIOMETRICS, BiometricPrompt.ERROR_HW_NOT_PRESENT,
            BiometricPrompt.ERROR_HW_UNAVAILABLE -> "CREDENTIAL_SAVED_READ_DENIED"
            else -> "CREDENTIAL_SAVED_READ_FAILED"
          }))
        }
      })
      prompt = value
      val info = BiometricPrompt.PromptInfo.Builder().setTitle(labels.getString("biometric"))
        .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        .setNegativeButtonText(labels.getString("cancel")).build()
      continuation.invokeOnCancellation { current.runOnUiThread { value.cancelAuthentication() } }
      value.authenticate(info, BiometricPrompt.CryptoObject(cipher))
    }
  }

  suspend fun read(binding: String, locale: String): ByteArray {
    // Like iOS "when passcode set" items: removing the screen lock makes the secret unusable.
    if (!deviceSecure) throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING")
    val raw = try { readBounded(file(binding)) }
      catch (_: FileNotFoundException) { throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING") }
      catch (_: Exception) { throw CredentialFailure("CREDENTIAL_SAVED_READ_FAILED") }
    try {
      val value = JSONObject(String(raw, Charsets.UTF_8))
      val key = store.getKey(alias(binding), null) as? SecretKey
        ?: throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING")
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      try { cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, decode64(value.getString("iv")))) }
      catch (_: KeyPermanentlyInvalidatedException) {
        // A new biometric enrollment invalidated the key; the secret cannot be recovered.
        runCatching { forget(binding) }
        throw CredentialFailure("CREDENTIAL_SAVED_PASSWORD_MISSING")
      }
      cipher.updateAAD(binding.toByteArray())
      // The successful CryptoObject operates on the real secret, not a boolean gate.
      val unlocked = if (requiresAuthentication(key)) authenticate(cipher, locale) else cipher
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
        if (biometric) {
          builder.setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true)
          if (Build.VERSION.SDK_INT >= 30) builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
          else @Suppress("DEPRECATION") builder.setUserAuthenticationValidityDurationSeconds(-1)
        }
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(builder.build()) }.generateKey()
      }
      val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
        init(Cipher.ENCRYPT_MODE, key); updateAAD(binding.toByteArray())
      }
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

  private fun requiresAuthentication(key: SecretKey): Boolean {
    val info = SecretKeyFactory.getInstance(key.algorithm, "AndroidKeyStore").getKeySpec(key, KeyInfo::class.java) as KeyInfo
    return info.isUserAuthenticationRequired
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
