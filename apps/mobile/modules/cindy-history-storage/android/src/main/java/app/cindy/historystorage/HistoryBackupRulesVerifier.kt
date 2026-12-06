package app.cindy.historystorage

import org.xmlpull.v1.XmlPullParser

/**
 * Pure XML backup-rules evaluator shared between the Android runtime check and JVM unit tests.
 * Verifies that `files/history-views-v1` is excluded from both cloud backup and device transfer.
 * Fails closed on unknown domains, unsafe paths (`..`, `//`), or missing sections.
 */
object HistoryBackupRulesVerifier {
  const val HISTORY_DIR = "history-views-v1"

  private val VALID_DOMAINS = setOf(
    "root",
    "file",
    "database",
    "sharedpref",
    "external",
    "device_root",
    "device_file",
    "device_database",
    "device_sharedpref",
  )

  data class RuleEntry(
    val isInclude: Boolean,
    val domain: String?,
    val path: String?,
  )

  private fun isSafePath(raw: String?): Boolean {
    if (raw == null) return true
    val trimmed = raw.trim()
    if (trimmed.contains("..") || trimmed.contains("//")) return false
    return true
  }

  private fun isValidEntry(entry: RuleEntry): Boolean {
    return entry.domain in VALID_DOMAINS && isSafePath(entry.path)
  }

  private fun normalizePath(raw: String?): String {
    var value = (raw ?: ".").trim()
    while (value.startsWith("./")) value = value.removePrefix("./")
    while (value.startsWith("/")) value = value.removePrefix("/")
    return value.trimEnd('/')
  }

  private fun coversHistoryDir(domain: String?, rawPath: String?): Boolean {
    val path = normalizePath(rawPath)
    return when (domain) {
      "file", "device_file" ->
        path.isEmpty() || path == "." || path == HISTORY_DIR || path.startsWith("$HISTORY_DIR/")
      "root", "device_root" ->
        path.isEmpty() || path == "." || path == "files" ||
          path == "files/$HISTORY_DIR" || path.startsWith("files/$HISTORY_DIR/")
      else -> false
    }
  }

  private fun excludesHistoryDir(domain: String?, rawPath: String?): Boolean {
    val path = normalizePath(rawPath)
    return when (domain) {
      "file", "device_file" ->
        path.isEmpty() || path == "." || path == HISTORY_DIR
      "root", "device_root" ->
        path.isEmpty() || path == "." || path == "files" || path == "files/$HISTORY_DIR"
      else -> false
    }
  }

  fun sectionExcludesHistoryDir(entries: List<RuleEntry>): Boolean {
    // Android discards rules with invalid domains or unsafe paths; evaluate only valid entries
    // so an invalid <include> can never flip an exclude-only section into include-only mode.
    val valid = entries.filter(::isValidEntry)
    val hasInclude = valid.any { it.isInclude }
    if (hasInclude) {
      val includesHistory = valid.any { entry ->
        entry.isInclude && coversHistoryDir(entry.domain, entry.path)
      }
      if (!includesHistory) return true
      return valid.any { entry ->
        !entry.isInclude && excludesHistoryDir(entry.domain, entry.path)
      }
    }
    return valid.any { entry ->
      !entry.isInclude && excludesHistoryDir(entry.domain, entry.path)
    }
  }

  /** Evaluates an Android <= 11 `<full-backup-content>` XML ruleset. */
  fun legacyBackupXmlExcludesHistoryDir(parser: XmlPullParser): Boolean {
    var sawRoot = false
    var inRoot = false
    val entries = mutableListOf<RuleEntry>()
    var event = parser.eventType
    while (event != XmlPullParser.END_DOCUMENT) {
      when (event) {
        XmlPullParser.START_TAG -> {
          when (parser.name) {
            "full-backup-content" -> {
              sawRoot = true
              inRoot = true
            }
            "include", "exclude" -> if (inRoot) {
              entries.add(
                RuleEntry(
                  isInclude = parser.name == "include",
                  domain = parser.getAttributeValue(null, "domain"),
                  path = parser.getAttributeValue(null, "path"),
                ),
              )
            }
          }
        }
        XmlPullParser.END_TAG -> {
          if (parser.name == "full-backup-content") inRoot = false
        }
      }
      event = parser.next()
    }
    return sawRoot && sectionExcludesHistoryDir(entries)
  }

  /**
   * Evaluates an Android 12+ `<data-extraction-rules>` XML ruleset.
   * Both `<cloud-backup>` and `<device-transfer>` must be present and each section must
   * individually exclude `files/history-views-v1`.
   */
  fun dataExtractionXmlExcludesHistoryDir(parser: XmlPullParser): Boolean {
    var sawCloudBackup = false
    var sawDeviceTransfer = false
    var currentSection: String? = null
    val cloudEntries = mutableListOf<RuleEntry>()
    val transferEntries = mutableListOf<RuleEntry>()
    var event = parser.eventType
    while (event != XmlPullParser.END_DOCUMENT) {
      when (event) {
        XmlPullParser.START_TAG -> {
          when (parser.name) {
            "cloud-backup" -> {
              sawCloudBackup = true
              currentSection = "cloud-backup"
            }
            "device-transfer" -> {
              sawDeviceTransfer = true
              currentSection = "device-transfer"
            }
            "include", "exclude" -> {
              val entry = RuleEntry(
                isInclude = parser.name == "include",
                domain = parser.getAttributeValue(null, "domain"),
                path = parser.getAttributeValue(null, "path"),
              )
              when (currentSection) {
                "cloud-backup" -> cloudEntries.add(entry)
                "device-transfer" -> transferEntries.add(entry)
              }
            }
          }
        }
        XmlPullParser.END_TAG -> {
          if (parser.name == currentSection) currentSection = null
        }
      }
      event = parser.next()
    }
    return sawCloudBackup &&
      sawDeviceTransfer &&
      sectionExcludesHistoryDir(cloudEntries) &&
      sectionExcludesHistoryDir(transferEntries)
  }

  /**
   * Android 12+ (API 31+) ignores `android:allowBackup` for device-to-device transfers, so API >= 31
   * always requires valid `<data-extraction-rules>` excluding both cloud-backup and device-transfer.
   */
  fun isBackupExcludedForSdk(
    sdkInt: Int,
    allowBackup: Boolean,
    fullBackupContentFalse: Boolean,
    legacyRulesExclude: () -> Boolean,
    dataExtractionRulesExclude: () -> Boolean,
  ): Boolean {
    if (sdkInt >= 31) {
      return dataExtractionRulesExclude()
    }
    if (!allowBackup || fullBackupContentFalse) return true
    return legacyRulesExclude()
  }
}
