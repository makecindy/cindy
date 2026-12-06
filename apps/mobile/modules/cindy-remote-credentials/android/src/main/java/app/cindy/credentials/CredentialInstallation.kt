package app.cindy.credentials

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import android.system.Os
import android.system.OsConstants
import android.system.ErrnoException
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.spec.ECGenParameterSpec

internal class CredentialInstallation(context: Context) {
  val id: String
  val root = File(context.noBackupFilesDir, "remote-credentials")
  init {
    requireCredential(root.isDirectory || root.mkdirs(), "CREDENTIAL_UNAVAILABLE")
    val marker = File(root, "installation")
    if (!marker.exists()) {
      val temporary = File.createTempFile("installation-", ".tmp", root)
      try {
        FileOutputStream(temporary).use { it.write(uuid().toByteArray()); it.fd.sync() }
        publishMarkerAtomically(
          publishHardLink = { Os.link(temporary.path, marker.path) },
          publishExclusive = { publishExclusiveMarker(temporary, marker) },
          errnoOf = { (it as? ErrnoException)?.errno },
        )
      } catch (error: CredentialFailure) { throw error }
        catch (_: Exception) { throw CredentialFailure("CREDENTIAL_UNAVAILABLE") }
      finally { temporary.delete() }
    }
    val attributes = try { Os.lstat(marker.path) }
      catch (_: ErrnoException) { throw CredentialFailure("CREDENTIAL_UNAVAILABLE") }
    requireCredential(OsConstants.S_ISREG(attributes.st_mode) && attributes.st_uid == android.os.Process.myUid() &&
      attributes.st_size == 36L, "CREDENTIAL_INVALID_IDENTITY")
    id = marker.readText(); requireCredential(validId(id), "CREDENTIAL_INVALID_IDENTITY")
  }
  fun key(realm: String): KeyPair {
    val alias = "cindy.remote.identity.$id.$realm"
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    if (!store.containsAlias(alias)) {
      KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
        initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
          .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
          .setDigests(KeyProperties.DIGEST_SHA256).build())
      }.generateKeyPair()
    }
    return KeyPair(store.getCertificate(alias).publicKey, store.getKey(alias, null) as PrivateKey)
  }
}

/** Appear the already-complete temp as `marker` or adopt a winner. Never create an empty dest. */
private fun publishExclusiveMarker(temporary: File, marker: File) {
  val lock = File(requireNotNull(marker.parentFile), ".installation.publish")
  if (!acquireExclusivePublishLock(lock, marker)) {
    if (marker.exists()) return
    throw CredentialFailure("CREDENTIAL_UNAVAILABLE")
  }
  try {
    if (marker.exists()) return
    Os.rename(temporary.path, marker.path)
  } catch (error: ErrnoException) {
    if (error.errno == OsConstants.EEXIST || marker.exists()) return
    throw error
  } finally {
    lock.delete()
  }
}

private fun acquireExclusivePublishLock(lock: File, marker: File): Boolean {
  if (lock.mkdir()) return true
  if (marker.exists()) return false
  if (System.currentTimeMillis() - lock.lastModified() < 10_000L || !lock.delete()) return false
  return lock.mkdir()
}
