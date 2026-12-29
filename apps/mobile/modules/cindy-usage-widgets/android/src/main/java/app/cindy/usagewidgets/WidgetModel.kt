package app.cindy.usagewidgets

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.DateFormat
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale

private val antigravitySourceId = Regex(
  "(?:^|:)acp-plugin:(?:_root__|_ns__[a-z0-9-]+__)?(?:agy|agy-acp|agy-plugin|cindy-antigravity-acp|cindy-antigravity-plugin|antigravity):(?:agy|antigravity)(?:~[^:]+)?(?::account:[^:]+)?$",
  RegexOption.IGNORE_CASE,
)

private val pluginSourceId = Regex("(?:^|:)acp-plugin:[^:]+:[^:~]+(?:~[^:]+)?(?::account:[^:]+)?$", RegexOption.IGNORE_CASE)

private fun isLegacyGoogleGeminiPluginName(raw: String?): Boolean {
  val normalized = raw?.trim()?.lowercase(Locale.ROOT) ?: return false
  return normalized == "antigravity" ||
    normalized.startsWith("antigravity · ") ||
    normalized == "google gemini" ||
    normalized.startsWith("google gemini · ")
}

fun widgetDisplayLogo(id: String, name: String, logo: String?, detailTitle: String? = null): String? {
  val legacy = (isLegacyGoogleGeminiPluginName(name) || isLegacyGoogleGeminiPluginName(detailTitle)) &&
    pluginSourceId.containsMatchIn(id)
  return if (antigravitySourceId.containsMatchIn(id) || legacy) "google" else logo
}

class WidgetSource(json: JSONObject) {
  val id: String = json.getString("id")
  val kind: String = json.getString("kind")
  val name: String = json.getString("name")
  val logo: String? = json.nullableString("logo")
  val displayLogo: String? get() = widgetDisplayLogo(id, name, logo, detail?.title)
  val monogram: String = json.optString("monogram")
  val value: String? = json.nullableString("value")
  val unit: String? = json.nullableString("unit")
  val label: String? = json.nullableString("label")
  val level: String = json.optString("level", "normal")
  val fill: Double = json.optDouble("fill", 0.0)
  val cycleFill: Double? = if (json.has("cycleFill") && !json.isNull("cycleFill")) json.optDouble("cycleFill").takeIf { it.isFinite() } else null
  val reserve: Boolean = json.optBoolean("reserve", false)
  val emphasized: Boolean = json.optBoolean("emphasized", false)
  val whenText: String = json.optString("when")
  val resetsAtMs: Double? = if (json.has("resetsAtMs") && !json.isNull("resetsAtMs")) json.getDouble("resetsAtMs") else null
  val stale: Boolean = json.optBoolean("stale", false)
  val unusedAtReset: Boolean = json.optBoolean("unusedAtReset", false)
  val accountCount: Int = json.optInt("accountCount", 1)
  val countLabel: String? get() = if (accountCount > 1) "×$accountCount" else null
  val detail: WidgetDetail? = json.optJSONObject("detail")?.let(::WidgetDetail)
  val sourceId: String? = json.nullableString("sourceId")
  val children: List<WidgetSource> = json.optJSONArray("children").objects().map(::WidgetSource)
  val pickerSubtitle: String?
    get() = children.map { it.name }.filter { it.isNotEmpty() }.takeIf { it.isNotEmpty() }?.joinToString(" · ") ?: countLabel

  fun nodes(matches: (WidgetSource) -> Boolean): List<WidgetSource> =
    (if (matches(this)) listOf(this) else emptyList()) + children.flatMap { it.nodes(matches) }

  val hasStableIdentity: Boolean get() = children.isNotEmpty() || (sourceId ?: id).startsWith("share:")

  fun hiddenBy(ids: Set<String>): Boolean = id in ids || (children.isNotEmpty() && children.all { it.hiddenBy(ids) })
}

class WidgetRing(json: JSONObject) {
  val fraction: Double = json.optDouble("fraction", 0.0)
  val color: String = json.optString("color")
}

class WidgetLegend(json: JSONObject) {
  val label: String = json.optString("label")
  val color: String = json.optString("color")
}

class WidgetDetail(json: JSONObject) {
  val title: String = json.optString("title")
  val plan: String = json.optString("plan")
  val rings: List<WidgetRing> = json.optJSONArray("rings").objects().map(::WidgetRing)
  val bigValue: String = json.optString("bigValue")
  val bigUnit: String? = json.nullableString("bigUnit")
  val bigColor: String? = json.nullableString("bigColor")
  val bigCompact: Boolean = json.optBoolean("bigCompact", false)
  val bigCaption: String = json.optString("bigCaption")
  val legend: List<WidgetLegend> = json.optJSONArray("legend").objects().map(::WidgetLegend)
}

class WidgetDay(json: JSONObject) {
  val money: List<Double> = json.optJSONArray("money").doubles()
  val paid: Double = json.optDouble("paid", 0.0)
  val tokens: List<Double> = json.optJSONArray("tokens").doubles()
  val models: List<Double>? = json.optJSONArray("models")?.doubles()
  val modelTokens: List<Double>? = json.optJSONArray("modelTokens")?.doubles()
  val acpEstimate = (json.opt("acpEstimate") as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0 }
  val acpPaid = (json.opt("acpPaid") as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0 }
  val hasAcpValue = acpEstimate != null || acpPaid != null
  val hasMissingEstimate = json.opt("acpMissingPrice") as? Boolean
    ?: (!hasAcpValue && (tokens.getOrNull(4) ?: 0.0) > 0)
  val total: Double get() = money.sum() + (acpEstimate ?: 0.0) + (acpPaid ?: 0.0)
  val totalTokens: Double get() = tokens.sum()
}

class WidgetModel(json: JSONObject) {
  val name: String = json.optString("name")
  val harness: String = json.optString("harness")
}

class WidgetUsage(json: JSONObject) {
  val scope: String = json.optString("scope", "all")
  val days: List<String> = json.optJSONArray("days").strings()
  val daily: List<WidgetDay> = json.optJSONArray("daily").objects().map(::WidgetDay)
  val models: List<WidgetModel>? = json.optJSONArray("models")?.objects()?.map(::WidgetModel)
}

class WidgetSnapshot(private val json: JSONObject, sources: List<WidgetSource>? = null) {
  val generatedAtMs: Double = json.optDouble("generatedAtMs", 0.0)
  val updatedAtMs: Double? = if (json.has("updatedAtMs") && !json.isNull("updatedAtMs")) json.getDouble("updatedAtMs") else null
  val locale: String = json.optString("locale", "en")
  val moneySymbol: String = json.optString("moneySymbol", "$")
  val sources: List<WidgetSource> = sources ?: json.optJSONArray("sources").objects().map(::WidgetSource)
  val usage: WidgetUsage = WidgetUsage(json.getJSONObject("usage"))
  val strings: Map<String, String> = json.optJSONObject("strings")?.let { strings ->
    strings.keys().asSequence().associateWith { strings.getString(it) }
  } ?: emptyMap()

  fun overviewSources(): List<WidgetSource> {
    val routing = json.optJSONObject("routing") ?: return emptyList()
    val selected = routing.optJSONArray("scopes").objects().firstOrNull {
      it.optString("id") == routing.optString("defaultScope")
    }
    return selected?.optJSONArray("sources").objects().map(::WidgetSource)
  }

  fun groupedSources(): List<WidgetSource>? {
    val overview = overviewSources().ifEmpty { return null }
    val accounts = sources.map { it.id }.toSet()
    return overview.takeIf { rows -> rows.none { it.sourceId == null && it.children.isEmpty() && it.id !in accounts } }
  }

  fun pickerSources(): List<WidgetSource> = groupedSources() ?: sources

  fun detailed(row: WidgetSource): WidgetSource {
    if (row.detail != null || row.children.isNotEmpty()) return row
    return sources.firstOrNull { it.id == row.sourceId && it.detail != null } ?: row
  }

  fun withSources(sources: List<WidgetSource>) = WidgetSnapshot(json, sources)
}

class AccountKey(val id: String, val logo: String?, val name: String) {
  constructor(source: WidgetSource) : this(source.id, source.logo, source.name)

  val encoded: String get() = listOf(id, logo ?: "", name).joinToString(SEPARATOR)

  companion object {
    private const val SEPARATOR = "\u001F"

    fun decode(encoded: String): AccountKey {
      val parts = encoded.split(SEPARATOR)
      return AccountKey(parts[0], parts.getOrNull(1)?.ifEmpty { null }, if (parts.size > 2) parts.drop(2).joinToString(SEPARATOR) else "")
    }

    private fun matches(key: AccountKey, sources: List<WidgetSource>, accounts: List<WidgetSource>): List<Pair<WidgetSource, WidgetSource>> {
      fun occurrences(matches: (WidgetSource) -> Boolean) =
        sources.flatMap { top -> top.nodes(matches).map { top to it } }.sortedBy { it.first.id != it.second.id }
      val resembles = { source: WidgetSource -> source.logo == key.logo && source.name == key.name }
      val identifies = { source: WidgetSource -> source.id == key.id && (source.hasStableIdentity || resembles(source)) }
      occurrences(identifies).takeIf { it.isNotEmpty() }?.let { return it }
      val account = accounts.firstOrNull(identifies) ?: accounts.firstOrNull(resembles)
      if (account != null) occurrences { (it.sourceId ?: it.id) == account.id }.takeIf { it.isNotEmpty() }?.let { return it }
      val backed = accounts.map { it.id }.toSet()
      return occurrences { it.children.isEmpty() && (it.sourceId ?: it.id) !in backed && resembles(it) }
    }

    fun of(row: WidgetSource, accounts: List<WidgetSource>): AccountKey =
      row.sourceId?.takeIf { row.children.isEmpty() }?.let { id -> accounts.firstOrNull { it.id == id } }?.let(::AccountKey) ?: AccountKey(row)

    fun entry(encoded: String, sources: List<WidgetSource>, accounts: List<WidgetSource>): WidgetSource? =
      matches(decode(encoded), sources, accounts).firstOrNull()?.takeIf { it.first === it.second }?.first

    fun matched(encoded: String, sources: List<WidgetSource>, accounts: List<WidgetSource>): WidgetSource? =
      matches(decode(encoded), sources, accounts).firstOrNull()?.second

    fun matching(keys: List<String>, sources: List<WidgetSource>, accounts: List<WidgetSource>): List<WidgetSource> =
      keys.mapNotNull { matches(decode(it), sources, accounts).firstOrNull()?.first }.distinctBy { it.id }

    fun covers(encoded: String, source: WidgetSource, sources: List<WidgetSource>, accounts: List<WidgetSource>): Boolean =
      matches(decode(encoded), sources, accounts).any { it.first.id == source.id }

    fun leaves(encoded: String, sources: List<WidgetSource>, accounts: List<WidgetSource>): Set<String> {
      val key = decode(encoded)
      return (matches(key, sources, accounts) + matches(key, accounts, accounts))
        .flatMap { (_, node) -> node.nodes { it.children.isEmpty() } }
        .flatMap { leaf -> listOfNotNull(leaf.id, leaf.sourceId ?: leaf.id) }
        .toSet()
    }

    fun matchingLeaves(encoded: String, pool: List<WidgetSource>, tree: List<WidgetSource>, accounts: List<WidgetSource>): List<WidgetSource> {
      val key = decode(encoded)
      val ids = (matches(key, tree, accounts) + matches(key, pool, accounts))
        .flatMap { (_, node) -> node.nodes { it.children.isEmpty() } }
        .flatMap { leaf -> listOfNotNull(leaf.id, leaf.sourceId) }
        .toSet()
      return pool.filter { it.id in ids || (it.sourceId ?: it.id) in ids }
    }

    fun unhide(keys: MutableList<String>, source: WidgetSource, sources: List<WidgetSource>, accounts: List<WidgetSource>) {
      val before = hidden(keys, sources, accounts)
      keys.removeAll { covers(it, source, sources, accounts) }
      val after = hidden(keys, sources, accounts)
      sources.filter { it.id != source.id && it.id in before && it.id !in after }.forEach { keys.add(of(it, accounts).encoded) }
    }

    fun hidden(keys: List<String>, sources: List<WidgetSource>, accounts: List<WidgetSource>): Set<String> {
      val ids = keys.flatMap { key -> matches(decode(key), sources, accounts).map { it.second.id } }.toSet()
      return sources.filter { it.hiddenBy(ids) }.map { it.id }.toSet()
    }
  }
}

sealed class WidgetState {
  class Snapshot(val receivedAtMs: Double, val deviceName: String, val snapshot: WidgetSnapshot) : WidgetState()
  object UpdateDesktop : WidgetState()
  object Empty : WidgetState()

  val snapshotOrNull: WidgetSnapshot? get() = (this as? Snapshot)?.snapshot

  fun arranged(pinned: List<String>, hidden: List<String>, allSubscriptions: Boolean = false): Pair<WidgetState, Int>? {
    if (this !is Snapshot) return null
    val overview = snapshot.overviewSources()
    if (allSubscriptions) {
      val accounts = snapshot.sources
      val flat = accounts.filter { it.kind == "subscription" }.ifEmpty {
        if (pinned.isEmpty() && hidden.isEmpty()) return null
        accounts
      }
      val tree = overview.ifEmpty { accounts }
      val hiddenLeaves = hidden.flatMap { encoded ->
        AccountKey.leaves(encoded, tree, accounts) + AccountKey.leaves(encoded, flat, accounts)
      }.toSet()
      val shown = flat.filter { it.id !in hiddenLeaves && (it.sourceId ?: it.id) !in hiddenLeaves }
      val pinnedKeys = pinned.flatMap { AccountKey.matchingLeaves(it, flat, tree, accounts) }.map { it.id }.distinct()
      val first = pinnedKeys.mapNotNull { id -> shown.firstOrNull { it.id == id } }
      val firstIds = first.map { it.id }.toSet()
      val rows = first + shown.filter { it.id !in firstIds }
      return Snapshot(receivedAtMs, deviceName, snapshot.withSources(if (rows.size == 1) rows.map(snapshot::detailed) else rows)) to first.size
    }
    val overviewState = if (overview.isEmpty()) null else Snapshot(receivedAtMs, deviceName, snapshot.withSources(overview)) to 0
    if (pinned.isEmpty() && hidden.isEmpty()) return overviewState
    val sources = snapshot.groupedSources() ?: snapshot.sources
    val hiddenIds = AccountKey.hidden(hidden, sources, snapshot.sources)
    val first = AccountKey.matching(pinned, sources, snapshot.sources).filter { it.id !in hiddenIds }
    val firstIds = first.map { it.id }.toSet()
    val shown = first + sources.filter { it.id !in hiddenIds && it.id !in firstIds }
    if ((first.isEmpty() && hiddenIds.isEmpty()) || shown.isEmpty()) return overviewState
    return Snapshot(receivedAtMs, deviceName, snapshot.withSources(if (shown.size == 1) shown.map(snapshot::detailed) else shown)) to first.size
  }

  companion object {
    fun parse(json: JSONObject?): WidgetState {
      if (json == null) return Empty
      return try {
        when (json.optString("kind")) {
          "snapshot" -> Snapshot(
            json.getDouble("receivedAtMs"), json.optString("deviceName"), WidgetSnapshot(json.getJSONObject("snapshot")),
          )
          "update-desktop" -> UpdateDesktop
          else -> Empty
        }
      } catch (_: Exception) {
        Empty
      }
    }
  }
}

class WidgetStore(json: JSONObject) {
  class Computer(val id: String, val name: String)

  val autoDeviceId: String? = json.nullableString("autoDeviceId")
  val computers: List<Computer> = json.optJSONArray("computers").objects().map { Computer(it.getString("id"), it.optString("name")) }
  private val usualDeviceId: String? = json.optJSONObject("automatic")?.nullableString("deviceId")
  private val states: JSONObject = json.optJSONObject("states") ?: JSONObject()

  val automaticName: String? get() = nameOf(autoDeviceId)
  val automaticStandsInFor: String? get() = if (autoDeviceId == null || usualDeviceId == autoDeviceId) null else nameOf(usualDeviceId)

  private fun nameOf(id: String?): String? =
    computers.firstOrNull { it.id == id }?.name ?: (state(id) as? WidgetState.Snapshot)?.deviceName

  fun state(deviceId: String?): WidgetState = WidgetState.parse(deviceId?.let { states.optJSONObject(it) })

  companion object {
    const val AUTO = "auto"
    private const val FILE = "usage-widget-snapshot.json"
    private const val PREFS = "cindy-usage-widgets"
    private const val PINS_KEY = "usageWidgetPins"
    private const val PIN_MAX_AGE_MS = 2L * 24 * 3600 * 1000

    fun file(context: Context): File = File(context.noBackupFilesDir, FILE)

    fun load(context: Context): WidgetStore? = try {
      val file = file(context)
      if (file.exists()) WidgetStore(JSONObject(file.readText())) else null
    } catch (_: Exception) {
      null
    }

    fun loadState(context: Context, computer: String?): WidgetState {
      val store = load(context) ?: return WidgetState.Empty
      val id = if (computer == null || computer == AUTO) store.autoDeviceId else computer
      return store.state(id)
    }

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun computerOf(context: Context, appWidgetId: Int): String = prefs(context).getString("computer.$appWidgetId", AUTO) ?: AUTO

    fun setComputer(context: Context, appWidgetId: Int, computer: String) {
      prefs(context).edit().putString("computer.$appWidgetId", computer).apply()
    }

    fun clearAccountPreferences(context: Context) {
      val prefs = prefs(context)
      val editor = prefs.edit().remove(PINS_KEY)
      for (key in prefs.all.keys) {
        if (key.startsWith("computer.") || key.startsWith("pinned.") || key.startsWith("hidden.") ||
          key.startsWith("all.") || key.startsWith("page.")) editor.remove(key)
      }
      editor.apply()
    }

    fun forget(context: Context, appWidgetId: Int) {
      prefs(context).edit().remove("computer.$appWidgetId").remove("pinned.$appWidgetId").remove("hidden.$appWidgetId")
        .remove("all.$appWidgetId").remove("page.$appWidgetId").apply()
    }

    fun allSubscriptionsOf(context: Context, appWidgetId: Int): Boolean = prefs(context).getBoolean("all.$appWidgetId", false)

    fun setAllSubscriptions(context: Context, appWidgetId: Int, value: Boolean) {
      val changed = allSubscriptionsOf(context, appWidgetId) != value
      val editor = prefs(context).edit().putBoolean("all.$appWidgetId", value)
      if (changed) editor.putInt("page.$appWidgetId", 0)
      editor.apply()
    }

    fun pageOf(context: Context, appWidgetId: Int): Int = prefs(context).getInt("page.$appWidgetId", 0).coerceAtLeast(0)

    fun advancePage(context: Context, appWidgetId: Int) {
      prefs(context).edit().putInt("page.$appWidgetId", pageOf(context, appWidgetId) + 1).apply()
    }

    fun pinnedOf(context: Context, appWidgetId: Int): List<String> = keys(context, "pinned.$appWidgetId")

    fun hiddenOf(context: Context, appWidgetId: Int): List<String> = keys(context, "hidden.$appWidgetId")

    fun setAccounts(context: Context, appWidgetId: Int, pinned: List<String>, hidden: List<String>) {
      prefs(context).edit()
        .putString("pinned.$appWidgetId", JSONArray(pinned).toString())
        .putString("hidden.$appWidgetId", JSONArray(hidden).toString())
        .apply()
    }

    private fun keys(context: Context, name: String): List<String> = try {
      JSONArray(prefs(context).getString(name, null) ?: "[]").strings()
    } catch (_: Exception) {
      emptyList()
    }

    fun recordPin(context: Context, deviceId: String) {
      val now = System.currentTimeMillis()
      val pins = pinMap(context).filterValues { now - it < PIN_MAX_AGE_MS }.toMutableMap()
      pins[deviceId] = now
      val json = JSONObject()
      pins.forEach { (key, at) -> json.put(key, at) }
      prefs(context).edit().putString(PINS_KEY, json.toString()).apply()
    }

    fun pinnedDeviceIds(context: Context): List<String> {
      val now = System.currentTimeMillis()
      return pinMap(context).filterValues { now - it < PIN_MAX_AGE_MS }.keys.sorted()
    }

    private fun pinMap(context: Context): Map<String, Long> = try {
      val json = JSONObject(prefs(context).getString(PINS_KEY, null) ?: "{}")
      json.keys().asSequence().associateWith { json.getLong(it) }
    } catch (_: Exception) {
      emptyMap()
    }
  }
}

private fun JSONObject.nullableString(name: String): String? =
  if (!has(name) || isNull(name)) null else optString(name).ifEmpty { null }

private fun JSONArray?.objects(): List<JSONObject> = this?.let { array -> (0 until array.length()).mapNotNull { array.optJSONObject(it) } } ?: emptyList()
private fun JSONArray?.doubles(): List<Double> = this?.let { array -> (0 until array.length()).map { array.optDouble(it, 0.0) } } ?: emptyList()
private fun JSONArray?.strings(): List<String> = this?.let { array -> (0 until array.length()).map { array.optString(it) } } ?: emptyList()

object WidgetText {
  private var table: Map<String, Map<String, String>>? = null

  private fun table(context: Context): Map<String, Map<String, String>> = table ?: synchronized(this) {
    table ?: run {
      val json = context.assets.open("usage-widgets/text.json").bufferedReader().use { JSONObject(it.readText()) }
      json.keys().asSequence().associateWith { lang ->
        val entries = json.getJSONObject(lang)
        entries.keys().asSequence().associateWith { entries.getString(it) }
      }.also { table = it }
    }
  }

  fun language(locale: Locale): String {
    val id = locale.toLanguageTag()
    return when {
      id.startsWith("zh") -> if (id.contains("Hant") || id.endsWith("TW") || id.endsWith("HK") || id.endsWith("MO")) "zh-Hant" else "zh-Hans"
      id.startsWith("ja") -> "ja"
      id.startsWith("ko") -> "ko"
      id.startsWith("de") -> "de"
      id.startsWith("es") -> "es"
      id.startsWith("fr") -> "fr"
      id.startsWith("pt") -> if (id.endsWith("PT")) "pt-PT" else "pt-BR"
      id.startsWith("id") -> "id"
      else -> "en"
    }
  }

  fun text(context: Context, key: String, locale: Locale = Locale.getDefault()): String {
    val table = table(context)
    return table[language(locale)]?.get(key) ?: table["en"]?.get(key) ?: key
  }
}

class WidgetFormat(val context: Context, val snapshot: WidgetSnapshot?, val nowMs: Long) {
  val locale: Locale = snapshot?.locale?.let(Locale::forLanguageTag) ?: Locale.getDefault()

  fun s(key: String, values: Map<String, String> = emptyMap()): String {
    var text = snapshot?.strings?.get(key) ?: WidgetText.text(context, key, locale)
    for ((name, value) in values) text = text.replace("{{$name}}", value)
    return text
  }

  fun text(key: String): String = WidgetText.text(context, key, locale)

  fun referenceValue(value: Double, missing: Boolean, hasQuote: Boolean): String {
    val formatted = if (value > 0 && value < 0.01) "<" + money(0.01) else money(value)
    return when {
      !missing -> formatted
      value > 0 || hasQuote -> "$formatted · ${text("partialEstimate")}"
      else -> text("estimateUnavailable")
    }
  }

  fun money(value: Double): String {
    val symbol = snapshot?.moneySymbol ?: "$"
    return when {
      value >= 10_000 -> symbol + String.format(Locale.US, "%.1fk", value / 1000)
      value >= 100 -> symbol + String.format(Locale.US, "%,d", Math.round(value))
      else -> symbol + String.format(Locale.US, "%.2f", value)
    }
  }

  fun tokens(value: Double): String {
    val millions = value / 1_000_000
    return when {
      millions >= 1000 -> String.format(Locale.US, "%.1fB", millions / 1000)
      millions >= 1 -> "${Math.round(millions)}M"
      value >= 1000 -> "${Math.round(value / 1000)}K"
      else -> "${Math.round(maxOf(0.0, value))}"
    }
  }

  fun whenText(source: WidgetSource, coarse: Boolean = false): String {
    val resetsAtMs = source.resetsAtMs ?: return source.whenText
    val ms = resetsAtMs - nowMs
    if (ms <= 0) return text("reset")
    val minutes = maxOf(1, (ms / 60_000).toInt())
    val d = minutes / 1440
    val h = (minutes % 1440) / 60
    val m = minutes % 60
    return when {
      d > 0 -> if (h > 0 && !coarse) s("durationShort.daysHours", mapOf("d" to "$d", "h" to "$h")) else s("durationShort.days", mapOf("d" to "$d"))
      h > 0 -> if (m > 0 && !coarse) s("durationShort.hoursMinutes", mapOf("h" to "$h", "m" to "$m")) else s("durationShort.hours", mapOf("h" to "$h"))
      else -> s("durationShort.minutes", mapOf("m" to "$m"))
    }
  }

  fun resetLevel(source: WidgetSource): String {
    val resetsAtMs = source.resetsAtMs
    if (!source.unusedAtReset || resetsAtMs == null) return "normal"
    val leftHours = (resetsAtMs - nowMs) / 3_600_000
    return when {
      leftHours <= 0 -> "normal"
      leftHours <= 6 -> "error"
      leftHours <= 24 -> "warn"
      else -> "normal"
    }
  }

  fun staleLabel(minimumHours: Double): String? {
    val updated = snapshot?.updatedAtMs ?: snapshot?.generatedAtMs ?: return null
    val seconds = maxOf(0.0, (nowMs - updated) / 1000)
    return if (seconds >= minimumHours * 3600) updatedLabel(seconds) else null
  }

  fun updatedLabel(): String {
    val updated = snapshot?.updatedAtMs ?: snapshot?.generatedAtMs ?: return ""
    return updatedLabel(maxOf(0.0, (nowMs - updated) / 1000))
  }

  private fun updatedLabel(seconds: Double): String = when {
    seconds < 60 -> s("updatedJustNow")
    seconds < 3600 -> s("updatedMinutes", mapOf("n" to "${(seconds / 60).toInt()}"))
    seconds < 86400 -> s("updatedHours", mapOf("n" to "${(seconds / 3600).toInt()}"))
    else -> s("updatedDays", mapOf("n" to "${(seconds / 86400).toInt()}"))
  }

  private fun calendar(iso: String): Calendar {
    val parts = iso.split("-").mapNotNull { it.toIntOrNull() }
    return Calendar.getInstance().apply {
      if (parts.size == 3) set(parts[0], parts[1] - 1, parts[2], 12, 0, 0) else timeInMillis = nowMs
    }
  }

  fun isToday(iso: String): Boolean {
    val day = calendar(iso)
    val today = Calendar.getInstance().apply { timeInMillis = nowMs }
    return day.get(Calendar.YEAR) == today.get(Calendar.YEAR) && day.get(Calendar.DAY_OF_YEAR) == today.get(Calendar.DAY_OF_YEAR)
  }

  private fun formatted(iso: String, skeleton: String): String {
    val pattern = android.text.format.DateFormat.getBestDateTimePattern(locale, skeleton)
    return SimpleDateFormat(pattern, locale).format(calendar(iso).time)
  }

  fun monthDay(iso: String): String = formatted(iso, "MMMd")

  fun weekdayNarrow(iso: String): String = formatted(iso, "EEEEE")

  fun weekday(iso: String): String = formatted(iso, "EEE")
}
