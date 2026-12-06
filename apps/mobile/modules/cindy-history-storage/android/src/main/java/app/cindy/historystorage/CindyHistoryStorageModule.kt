package app.cindy.historystorage

import android.content.Context
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.xmlpull.v1.XmlPullParser
import java.io.File

private const val ANDROID_NS = "http://schemas.android.com/apk/res/android"

private data class ManifestBackupConfig(
  val fullBackupResId: Int = 0,
  val fullBackupContentFalse: Boolean = false,
  val dataExtractionResId: Int = 0,
)

/**
 * Verifies at runtime against the compiled `AndroidManifest.xml` that the active Android Auto
 * Backup and device-transfer rules exclude `files/history-views-v1` (e.g. `expo-secure-store`'s
 * include-only `sharedpref` rules which omit `domain="file"` and `domain="root"`).
 */
class CindyHistoryStorageModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyHistoryStorage")

    AsyncFunction("excludeFromBackup") { uriString: String ->
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
        ?: return@AsyncFunction false
      if (!areFilesExcludedFromBackup(context)) return@AsyncFunction false

      val path = if (uriString.startsWith("file://")) Uri.parse(uriString).path else uriString
      if (path.isNullOrEmpty()) return@AsyncFunction false

      val filesRoot = context.filesDir.canonicalFile
      val target = File(path).canonicalFile
      val rootPrefix = filesRoot.path.trimEnd(File.separatorChar) + File.separatorChar
      if (!target.path.startsWith(rootPrefix) || target.path.length <= rootPrefix.length) {
        return@AsyncFunction false
      }
      val relative = target.path.removePrefix(rootPrefix)
      if (relative != HistoryBackupRulesVerifier.HISTORY_DIR &&
        !relative.startsWith(HistoryBackupRulesVerifier.HISTORY_DIR + File.separatorChar)
      ) {
        return@AsyncFunction false
      }
      if (!target.exists() && !target.mkdirs()) return@AsyncFunction false
      target.isDirectory
    }
  }

  private fun readManifestBackupConfig(context: Context): ManifestBackupConfig? {
    // Enumerate asset cookies starting at 1 and pick the base APK manifest matching our
    // packageName with no `split` attribute; the cookie-less overload can hit a split APK
    // (AAB config split) or WebView APK manifest that lacks our <application> backup attributes.
    val expectedPackage = context.packageName
    for (cookie in 1..64) {
      val parser = try {
        context.assets.openXmlResourceParser(cookie, "AndroidManifest.xml")
      } catch (_: Throwable) {
        continue
      }
      try {
        var matchedBaseManifest = false
        var event = parser.eventType
        while (event != XmlPullParser.END_DOCUMENT) {
          if (event == XmlPullParser.START_TAG) {
            if (parser.name == "manifest") {
              val pkg = parser.getAttributeValue(null, "package")
              val split = parser.getAttributeValue(null, "split")
              matchedBaseManifest = (pkg == expectedPackage) && split.isNullOrEmpty()
              if (!matchedBaseManifest) break
            } else if (matchedBaseManifest && parser.name == "application") {
              val fullBackupResId = parser.getAttributeResourceValue(ANDROID_NS, "fullBackupContent", 0)
              val fullBackupContentFalse = fullBackupResId == 0 &&
                !parser.getAttributeBooleanValue(ANDROID_NS, "fullBackupContent", true)
              val dataExtractionResId = parser.getAttributeResourceValue(ANDROID_NS, "dataExtractionRules", 0)
              return ManifestBackupConfig(
                fullBackupResId = fullBackupResId,
                fullBackupContentFalse = fullBackupContentFalse,
                dataExtractionResId = dataExtractionResId,
              )
            }
          }
          event = parser.next()
        }
      } catch (_: Throwable) {
        // Ignore malformed/unrelated APK cookies and continue scanning.
      } finally {
        parser.close()
      }
    }
    return null
  }

  private fun areFilesExcludedFromBackup(context: Context): Boolean {
    val manifest = readManifestBackupConfig(context) ?: return false
    val allowBackup = (context.applicationInfo.flags and ApplicationInfo.FLAG_ALLOW_BACKUP) != 0
    return HistoryBackupRulesVerifier.isBackupExcludedForSdk(
      sdkInt = Build.VERSION.SDK_INT,
      allowBackup = allowBackup,
      fullBackupContentFalse = manifest.fullBackupContentFalse,
      legacyRulesExclude = {
        if (manifest.fullBackupResId == 0) {
          false
        } else {
          parseResourceXml(context, manifest.fullBackupResId) {
            HistoryBackupRulesVerifier.legacyBackupXmlExcludesHistoryDir(it)
          }
        }
      },
      dataExtractionRulesExclude = {
        if (manifest.dataExtractionResId == 0) {
          false
        } else {
          parseResourceXml(context, manifest.dataExtractionResId) {
            HistoryBackupRulesVerifier.dataExtractionXmlExcludesHistoryDir(it)
          }
        }
      },
    )
  }

  private fun parseResourceXml(
    context: Context,
    xmlResId: Int,
    evaluator: (XmlPullParser) -> Boolean,
  ): Boolean {
    return try {
      val parser = context.resources.getXml(xmlResId)
      try {
        evaluator(parser)
      } finally {
        parser.close()
      }
    } catch (_: Throwable) {
      false
    }
  }
}
