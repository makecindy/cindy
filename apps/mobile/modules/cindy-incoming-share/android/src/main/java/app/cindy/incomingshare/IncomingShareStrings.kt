package app.cindy.incomingshare

import android.content.Context
import org.json.JSONObject
import java.util.Locale

/**
 * Loads localized native share feedback strings from incoming-share/strings.json
 * (shared single source of truth with the iOS Share Extension).
 */
object IncomingShareStrings {
  const val ASSET_PATH = "incoming-share/incoming-share-strings.json"

  private val FALLBACK_EN = mapOf(
    "receivedTitle" to "Content received",
    "receivedMessage" to "Open Cindy manually to continue.",
    "failedTitle" to "Couldn’t receive this share",
    "failedMessage" to "Try sharing again from the original app.",
    "done" to "Close Share",
    "tooManyTitle" to "Too many items",
    "tooManyMessage" to "Share up to 20 items at a time. Return to the source app and select fewer items.",
    "receiving" to "Receiving shared content…",
    "cancel" to "Cancel",
  )

  @Volatile
  private var cachedTables: Map<String, Map<String, String>>? = null

  fun parseStringsJson(json: String): Map<String, Map<String, String>> {
    val root = JSONObject(json)
    val tables = mutableMapOf<String, Map<String, String>>()
    val locales = root.keys()
    while (locales.hasNext()) {
      val locale = locales.next()
      val obj = root.optJSONObject(locale) ?: continue
      val entries = mutableMapOf<String, String>()
      val keys = obj.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        entries[key] = obj.optString(key, "")
      }
      tables[locale] = entries
    }
    return tables
  }

  fun resolveLocaleKey(locale: Locale, available: Set<String>): String {
    val language = locale.language.lowercase(Locale.ROOT)
    val country = locale.country.uppercase(Locale.ROOT)
    val script = locale.script
    if (language == "zh") {
      val traditional = script.equals("Hant", ignoreCase = true) ||
        country in setOf("TW", "HK", "MO")
      val candidate = if (traditional) "zh-Hant" else "zh-Hans"
      if (candidate in available) return candidate
    }
    if (country.isNotEmpty()) {
      val regional = "$language-$country"
      if (regional in available) return regional
    }
    if (language == "pt") {
      val candidate = if (country == "BR") "pt-BR" else "pt-PT"
      if (candidate in available) return candidate
    }
    if (language in available) return language
    return "en"
  }

  fun get(
    tables: Map<String, Map<String, String>>,
    locale: Locale,
    key: String,
  ): String {
    val resolved = resolveLocaleKey(locale, tables.keys)
    return tables[resolved]?.get(key)?.takeIf { it.isNotEmpty() }
      ?: tables["en"]?.get(key)?.takeIf { it.isNotEmpty() }
      ?: FALLBACK_EN[key]
      ?: key
  }

  fun get(context: Context, key: String, locale: Locale = Locale.getDefault()): String {
    val tables = cachedTables ?: loadTables(context).also { cachedTables = it }
    return get(tables, locale, key)
  }

  private fun loadTables(context: Context): Map<String, Map<String, String>> = try {
    val raw = context.assets.open(ASSET_PATH).bufferedReader(Charsets.UTF_8).use { it.readText() }
    parseStringsJson(raw)
  } catch (_: Exception) {
    mapOf("en" to FALLBACK_EN)
  }
}
