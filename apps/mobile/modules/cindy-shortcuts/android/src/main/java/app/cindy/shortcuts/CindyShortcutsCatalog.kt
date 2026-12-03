package app.cindy.shortcuts

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * Non-sensitive shortcuts catalog shared between Expo JS (`ShortcutsRuntimeBridge`)
 * and Android system surfaces (App Shortcuts, ShortcutConfigureActivity, Quick Settings Tiles).
 *
 * Mirrors `CindyShortcutsCatalog.swift` field-for-field so JS writes one identical JSON schema.
 */
data class ShortcutComputer(
  val id: String,
  val name: String,
  val online: Boolean,
  val platform: String,
)

data class ShortcutCompanion(
  val id: String,
  val botId: String,
  val name: String,
  val deviceId: String,
  val hostName: String,
  val hostOnline: Boolean,
  val isDefault: Boolean,
)

data class ShortcutTaskStatus(
  val waitingCount: Int,
  val unreadCount: Int,
  val runningCount: Int,
  val topTaskTitle: String?,
  val topTaskDeviceName: String?,
  val topTaskLink: String?,
)

data class ShortcutCatalogSnapshot(
  val version: Int,
  val updatedAtMs: Double,
  val accountId: String?,
  val defaultDeviceId: String?,
  val computers: List<ShortcutComputer>,
  val companions: List<ShortcutCompanion>,
  val taskStatus: ShortcutTaskStatus?,
)

object CindyShortcutsCatalog {
  const val CATALOG_FILE_NAME = "cindy-shortcuts-catalog.json"

  const val ACTION_VOICE_NEW_TASK = "app.cindy.action.VOICE_NEW_TASK"
  const val ACTION_VOICE_CALL = "app.cindy.action.VOICE_CALL"
  const val ACTION_NEW_TASK = "app.cindy.action.NEW_TASK"
  const val ACTION_OPEN_DESTINATION = "app.cindy.action.OPEN_DESTINATION"

  const val EXTRA_DEVICE_ID = "device_id"
  const val EXTRA_DEVICE_NAME = "device_name"
  const val EXTRA_COMPANION_ID = "companion_id"
  const val EXTRA_BOT_ID = "bot_id"
  const val EXTRA_DESTINATION = "destination"
  const val EXTRA_DRAFT = "draft"

  val ALLOWED_DESTINATIONS: Set<String> = setOf(
    "pending-tasks",
    "new-task",
    "remote-desktop",
    "usage",
    "automations",
    "home",
  )

  private const val MAX_ID_LENGTH = 160
  private const val MAX_LABEL_LENGTH = 160
  private const val MAX_DRAFT_LENGTH = 4000

  fun catalogFile(context: Context): File = File(context.filesDir, CATALOG_FILE_NAME)

  fun writeRaw(context: Context, json: String): Boolean {
    return try {
      val file = catalogFile(context)
      file.parentFile?.mkdirs()
      val tmp = File(file.parentFile, "${file.name}.tmp")
      tmp.writeText(json, Charsets.UTF_8)
      if (!tmp.renameTo(file)) {
        file.delete()
        if (!tmp.renameTo(file)) {
          tmp.delete()
          return false
        }
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  fun readRaw(context: Context): String? {
    return try {
      val file = catalogFile(context)
      if (file.exists()) file.readText(Charsets.UTF_8) else null
    } catch (_: Exception) {
      null
    }
  }

  fun clear(context: Context) {
    try {
      catalogFile(context).delete()
    } catch (_: Exception) {
      // Ignore deletion errors.
    }
  }

  fun load(context: Context): ShortcutCatalogSnapshot? = parse(readRaw(context))

  fun parse(raw: String?): ShortcutCatalogSnapshot? {
    if (raw.isNullOrBlank()) return null
    return try {
      val obj = JSONObject(raw)
      val computers = parseComputers(obj.optJSONArray("computers"))
      val companions = parseCompanions(obj.optJSONArray("companions"))
      val taskStatus = obj.optJSONObject("taskStatus")?.let { status ->
        ShortcutTaskStatus(
          waitingCount = status.optInt("waitingCount", 0).coerceAtLeast(0),
          unreadCount = status.optInt("unreadCount", 0).coerceAtLeast(0),
          runningCount = status.optInt("runningCount", 0).coerceAtLeast(0),
          topTaskTitle = status.optNullableString("topTaskTitle"),
          topTaskDeviceName = status.optNullableString("topTaskDeviceName"),
          topTaskLink = status.optNullableString("topTaskLink"),
        )
      }
      ShortcutCatalogSnapshot(
        version = obj.optInt("version", 1),
        updatedAtMs = obj.optDouble("updatedAtMs", 0.0),
        accountId = obj.optNullableString("accountId"),
        defaultDeviceId = obj.optNullableString("defaultDeviceId"),
        computers = computers,
        companions = companions,
        taskStatus = taskStatus,
      )
    } catch (_: Exception) {
      null
    }
  }

  private fun parseComputers(array: JSONArray?): List<ShortcutComputer> {
    if (array == null) return emptyList()
    val result = ArrayList<ShortcutComputer>(array.length())
    for (index in 0 until array.length()) {
      val item = array.optJSONObject(index) ?: continue
      val id = item.optNullableString("id") ?: continue
      val name = item.optNullableString("name") ?: id
      result.add(
        ShortcutComputer(
          id = id,
          name = name,
          online = item.optBoolean("online", false),
          platform = item.optNullableString("platform") ?: "",
        ),
      )
    }
    return result
  }

  private fun parseCompanions(array: JSONArray?): List<ShortcutCompanion> {
    if (array == null) return emptyList()
    val result = ArrayList<ShortcutCompanion>(array.length())
    for (index in 0 until array.length()) {
      val item = array.optJSONObject(index) ?: continue
      val id = item.optNullableString("id") ?: continue
      val botId = item.optNullableString("botId") ?: ""
      val name = item.optNullableString("name") ?: id
      result.add(
        ShortcutCompanion(
          id = id,
          botId = botId,
          name = name,
          deviceId = item.optNullableString("deviceId") ?: "",
          hostName = item.optNullableString("hostName") ?: "",
          hostOnline = item.optBoolean("hostOnline", false),
          isDefault = item.optBoolean("isDefault", false),
        ),
      )
    }
    return result
  }

  private fun JSONObject.optNullableString(key: String): String? {
    if (!has(key) || isNull(key)) return null
    val value = optString(key, "").trim()
    return value.ifEmpty { null }
  }

  fun primaryOnlineComputer(snapshot: ShortcutCatalogSnapshot?): ShortcutComputer? {
    if (snapshot == null) return null
    val online = snapshot.computers.filter { it.online }
    if (online.isEmpty()) return null
    val preferred = snapshot.defaultDeviceId?.let { id -> online.firstOrNull { it.id == id } }
    return preferred ?: online.first()
  }

  fun defaultCompanion(snapshot: ShortcutCatalogSnapshot?): ShortcutCompanion? {
    if (snapshot == null || snapshot.companions.isEmpty()) return null
    return snapshot.companions.firstOrNull { it.isDefault } ?: snapshot.companions.first()
  }

  fun secondaryCompanion(snapshot: ShortcutCatalogSnapshot?): ShortcutCompanion? {
    if (snapshot == null || snapshot.companions.size < 2) return null
    val primary = defaultCompanion(snapshot)
    return snapshot.companions.firstOrNull { it.id != primary?.id }
  }

  fun resolveUrlScheme(context: Context): String {
    val configured = try {
      context.getString(R.string.cindy_shortcuts_scheme).trim()
    } catch (_: Exception) {
      ""
    }
    return sanitizeScheme(configured)
  }

  fun sanitizeScheme(raw: String?): String {
    val cleaned = raw?.trim()?.lowercase() ?: ""
    if (cleaned.isNotEmpty() && cleaned.matches(Regex("^[a-z][a-z0-9+.-]{0,31}$"))) {
      return cleaned
    }
    return "cindy"
  }

  fun sanitizeParam(raw: String?, maxLength: Int = MAX_ID_LENGTH): String? {
    val trimmed = raw?.trim() ?: return null
    if (trimmed.isEmpty()) return null
    return if (trimmed.length > maxLength) trimmed.substring(0, maxLength) else trimmed
  }

  fun normalizeDestination(raw: String?): String {
    val normalized = raw?.trim()?.lowercase() ?: return "pending-tasks"
    return if (normalized in ALLOWED_DESTINATIONS) normalized else "pending-tasks"
  }

  /**
   * Builds a validated `<scheme>://shortcut/<path>?...` URI string that matches
   * `parseShortcutDeepLink` in `apps/mobile/src/shortcuts/shortcutIntent.ts`.
   * Uses pure string encoding so it is unit-testable on the host JVM without Robolectric.
   */
  fun buildDeepLinkString(
    scheme: String,
    action: String,
    deviceId: String? = null,
    deviceName: String? = null,
    companionId: String? = null,
    botId: String? = null,
    destination: String? = null,
    draft: String? = null,
    nonce: String = UUID.randomUUID().toString(),
  ): String? {
    val safeScheme = sanitizeScheme(scheme)
    val params = LinkedHashMap<String, String>()
    val routePath = when (action) {
      ACTION_VOICE_NEW_TASK -> {
        sanitizeParam(deviceId)?.takeIf { it != "auto" }?.let { params["deviceId"] = it }
        sanitizeParam(deviceName, MAX_LABEL_LENGTH)?.let { params["deviceName"] = it }
        sanitizeParam(draft, MAX_DRAFT_LENGTH)?.let { params["initialText"] = it }
        "voice-new-task"
      }
      ACTION_VOICE_CALL -> {
        sanitizeParam(companionId)?.takeIf { it != "default" }?.let { params["companionId"] = it }
        sanitizeParam(botId)?.let { params["botId"] = it }
        "voice-call"
      }
      ACTION_NEW_TASK -> {
        sanitizeParam(deviceId)?.takeIf { it != "auto" }?.let { params["deviceId"] = it }
        sanitizeParam(deviceName, MAX_LABEL_LENGTH)?.let { params["deviceName"] = it }
        sanitizeParam(draft, MAX_DRAFT_LENGTH)?.let { params["initialText"] = it }
        "new-task"
      }
      ACTION_OPEN_DESTINATION -> {
        params["destination"] = normalizeDestination(destination)
        sanitizeParam(deviceId)?.takeIf { it != "auto" }?.let { params["deviceId"] = it }
        sanitizeParam(deviceName, MAX_LABEL_LENGTH)?.let { params["deviceName"] = it }
        "open"
      }
      else -> return null
    }
    sanitizeParam(nonce)?.let { params["nonce"] = it }

    val query = params.entries.joinToString("&") { (key, value) ->
      "${percentEncode(key)}=${percentEncode(value)}"
    }
    return "$safeScheme://shortcut/$routePath?$query"
  }

  fun buildDeepLinkUri(
    context: Context,
    action: String,
    deviceId: String? = null,
    deviceName: String? = null,
    companionId: String? = null,
    botId: String? = null,
    destination: String? = null,
    draft: String? = null,
    nonce: String = UUID.randomUUID().toString(),
  ): Uri? {
    val raw = buildDeepLinkString(
      scheme = resolveUrlScheme(context),
      action = action,
      deviceId = deviceId,
      deviceName = deviceName,
      companionId = companionId,
      botId = botId,
      destination = destination,
      draft = draft,
      nonce = nonce,
    ) ?: return null
    return Uri.parse(raw)
  }

  private fun percentEncode(value: String): String {
    val bytes = value.toByteArray(Charsets.UTF_8)
    val sb = StringBuilder(bytes.size)
    for (byte in bytes) {
      val c = byte.toInt() and 0xFF
      val unreserved = (c in 'A'.code..'Z'.code) ||
        (c in 'a'.code..'z'.code) ||
        (c in '0'.code..'9'.code) ||
        c == '-'.code || c == '_'.code || c == '.'.code || c == '~'.code
      if (unreserved) {
        sb.append(c.toChar())
      } else {
        sb.append('%')
        sb.append(HEX_CHARS[(c ushr 4) and 0x0F])
        sb.append(HEX_CHARS[c and 0x0F])
      }
    }
    return sb.toString()
  }

  private val HEX_CHARS = "0123456789ABCDEF".toCharArray()
}
