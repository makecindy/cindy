package app.cindy.agentactivity

import org.json.JSONObject

data class CompanionPortrait(
  val hue: String,
  val glyph: String,
  val glyphIsInitial: Boolean,
  val imageJpeg: String?,
)

data class AgentActivityLabels(
  val attention: String,
  val running: String,
  val stale: String,
)

data class AgentActivityContent(
  val status: String,
  val title: String,
  val detail: String,
  val count: Int,
  val runningCount: Int,
  val attentionCount: Int,
  val url: String,
  val staleDetail: String,
  val confirmedAtSec: Double?,
  val companion: CompanionPortrait?,
  val labels: AgentActivityLabels?,
) {
  val freshnessSeconds: Long
    get() = if (runningCount > 0 || status == "running") 15L * 60L else 60L * 60L

  val ongoingTotal: Int
    get() = maxOf(runningCount + attentionCount, if (status == "attention" || status == "running") maxOf(1, count) else 0)

  val isOngoing: Boolean
    get() = (status == "attention" || status == "running") && ongoingTotal > 0
}

data class LocalActivityEnvelope(
  val accountId: String,
  val state: AgentActivityContent,
)

data class RemoteActivityEnvelope(
  val event: String,
  val recipientId: String,
  val accountScope: String,
  val version: String,
  val timestampSec: Long,
  val staleAtSec: Long?,
  val state: AgentActivityContent?,
)

enum class ExpiryAction {
  FRESH,
  MARK_STALE,
  EXPIRE_CANCEL,
}

data class LiveUpdatePresentation(
  val title: String,
  val text: String,
  val shortCriticalText: String,
  val isIndeterminateProgress: Boolean,
  val deepLinkUrl: String?,
)

object AgentActivityStateModel {
  private val ALLOWED_SCHEMES = setOf("cindy", "cindycn", "cindydev")
  private val VERSION_PATTERN = Regex("0|[1-9][0-9]*")
  private val HUE_PATTERN = Regex("^[a-z]{1,16}$")

  fun isRemoteVersionOlder(candidate: String, previous: String): Boolean {
    if (previous.isEmpty()) return false
    if (!VERSION_PATTERN.matches(candidate) || !VERSION_PATTERN.matches(previous)) return true
    return candidate.length < previous.length || (candidate.length == previous.length && candidate < previous)
  }

  fun isRemoteUpdateStale(
    candidateVersion: String,
    candidateTimestampSec: Long,
    previousVersion: String,
    previousTimestampSec: Long,
  ): Boolean {
    if (previousVersion.isEmpty()) return false
    if (isRemoteVersionOlder(candidateVersion, previousVersion)) return true
    return candidateVersion == previousVersion && candidateTimestampSec <= previousTimestampSec
  }

  fun isForegroundObservationOlderThanRemote(
    observedAtMs: Long,
    lastRemoteTimestampSec: Long,
    lastRemoteReceivedAtMs: Long,
  ): Boolean {
    val remoteBoundaryMs = maxOf(
      if (lastRemoteTimestampSec >= 0L) lastRemoteTimestampSec * 1000L else Long.MIN_VALUE,
      if (lastRemoteReceivedAtMs > 0L) lastRemoteReceivedAtMs else Long.MIN_VALUE,
    )
    if (remoteBoundaryMs == Long.MIN_VALUE) return false
    return observedAtMs < remoteBoundaryMs
  }

  fun computeRemainingFreshnessMs(nowMs: Long, staleAtSec: Double): Long? {
    if (!staleAtSec.isFinite() || staleAtSec <= 0.0) return null
    val remaining = (staleAtSec * 1000.0).toLong() - nowMs
    return remaining.takeIf { it > 0L }
  }

  fun evaluateExpiry(
    nowMs: Long,
    staleAtSec: Double?,
    alreadyStale: Boolean,
    cancelAtMs: Long?,
    graceMs: Long,
  ): ExpiryAction {
    if (alreadyStale) {
      return if (cancelAtMs != null && nowMs < cancelAtMs) ExpiryAction.FRESH else ExpiryAction.EXPIRE_CANCEL
    }
    if (staleAtSec == null || !staleAtSec.isFinite()) return ExpiryAction.FRESH
    val staleAtMs = (staleAtSec * 1000.0).toLong()
    if (nowMs < staleAtMs) return ExpiryAction.FRESH
    if (nowMs >= staleAtMs + graceMs.coerceAtLeast(0L)) return ExpiryAction.EXPIRE_CANCEL
    return ExpiryAction.MARK_STALE
  }

  fun sanitizeDeepLinkUrl(url: String?): String? {
    val trimmed = url?.trim() ?: return null
    if (trimmed.isEmpty() || trimmed.length > 1024) return null
    if (trimmed.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) return null
    val schemeIndex = trimmed.indexOf("://")
    if (schemeIndex <= 0) return null
    val scheme = trimmed.substring(0, schemeIndex).lowercase()
    if (scheme !in ALLOWED_SCHEMES) return null
    val remainder = trimmed.substring(schemeIndex + 3)
    if (remainder.isEmpty() || remainder == "/") return trimmed
    if (remainder.startsWith("/sessions/") || remainder.startsWith("sessions/")) return trimmed
    return null
  }

  fun parseContent(obj: JSONObject?): AgentActivityContent? {
    if (obj == null) return null
    val status = obj.optString("status", "")
    if (status != "attention" && status != "running") return null
    val title = obj.optString("title", "").trim()
    val detail = obj.optString("detail", "").trim()
    val count = obj.optInt("count", 0).coerceAtLeast(0)
    val runningCount = obj.optInt("runningCount", 0).coerceAtLeast(0)
    val attentionCount = obj.optInt("attentionCount", 0).coerceAtLeast(0)
    val url = obj.optString("url", "")
    val staleDetail = obj.optString("staleDetail", "").trim()
    val confirmedAtSec = if (obj.has("confirmedAt") && !obj.isNull("confirmedAt")) {
      val value = obj.optDouble("confirmedAt", Double.NaN)
      if (value.isFinite() && value >= 0.0) value else null
    } else null
    val companion = if (status == "attention") parseCompanion(obj.optJSONObject("companion")) else null
    val labels = parseLabels(obj.optJSONObject("labels"))
    val content = AgentActivityContent(
      status = status,
      title = title,
      detail = detail,
      count = count,
      runningCount = runningCount,
      attentionCount = attentionCount,
      url = url,
      staleDetail = staleDetail,
      confirmedAtSec = confirmedAtSec,
      companion = companion,
      labels = labels,
    )
    return if (content.isOngoing) content else null
  }

  fun parseLocalEnvelope(json: String?): LocalActivityEnvelope? {
    if (json.isNullOrBlank()) return null
    val root = try { JSONObject(json) } catch (_: Exception) { return null }
    val accountId = root.optString("accountId", "")
    if (accountId.isEmpty()) return null
    val state = parseContent(root.optJSONObject("state")) ?: return null
    return LocalActivityEnvelope(accountId = accountId, state = state)
  }

  fun parseForegroundState(json: String?): AgentActivityContent? {
    if (json.isNullOrBlank()) return null
    val root = try { JSONObject(json) } catch (_: Exception) { return null }
    return parseContent(root)
  }

  fun parseRemoteEnvelope(json: String?): RemoteActivityEnvelope? {
    if (json.isNullOrBlank()) return null
    val root = try { JSONObject(json) } catch (_: Exception) { return null }
    if (root.optString("category", "") != "live-activity") return null
    if (root.optInt("schemaVersion", 0) != 1) return null
    val event = root.optString("event", "")
    if (event != "update" && event != "end") return null
    val version = root.optString("version", "")
    if (!VERSION_PATTERN.matches(version)) return null
    val accountScope = root.optString("accountScope", "")
    if (accountScope.isEmpty()) return null
    val recipientId = root.optString("recipientId", "")
    val timestampSec = root.optLong("timestamp", -1L)
    if (timestampSec < 0L) return null
    val staleAtSec = if (root.has("staleAt") && !root.isNull("staleAt")) {
      val value = root.optLong("staleAt", -1L)
      if (value >= 0L) value else null
    } else null
    val state = if (event == "update") parseContent(root.optJSONObject("state")) else null
    return RemoteActivityEnvelope(
      event = event,
      recipientId = recipientId,
      accountScope = accountScope,
      version = version,
      timestampSec = timestampSec,
      staleAtSec = staleAtSec,
      state = state,
    )
  }

  fun buildPresentation(state: AgentActivityContent, stale: Boolean): LiveUpdatePresentation {
    val title = state.title.trim().ifEmpty { "Cindy" }
    val text = formatContentText(state, stale)
    val shortText = formatShortCriticalText(state, stale)
    return LiveUpdatePresentation(
      title = title,
      text = text,
      shortCriticalText = shortText,
      isIndeterminateProgress = !stale && state.status == "running",
      deepLinkUrl = sanitizeDeepLinkUrl(state.url),
    )
  }

  private fun formatContentText(state: AgentActivityContent, stale: Boolean): String {
    if (stale) {
      return state.staleDetail.trim().ifEmpty { state.detail.trim().ifEmpty { "Cindy" } }
    }
    val attentionCount = state.attentionCount
    val runningCount = state.runningCount
    if (attentionCount > 0 && runningCount > 0) {
      val attentionLabel = state.labels?.attention?.trim().orEmpty()
        .ifEmpty { if (state.status == "attention") state.detail.trim() else "" }
      val runningLabel = state.labels?.running?.trim().orEmpty()
        .ifEmpty { if (state.status == "running") state.detail.trim() else "" }
      if (attentionLabel.isNotEmpty() && runningLabel.isNotEmpty()) {
        return "$attentionLabel $attentionCount · $runningLabel $runningCount"
      }
      return "${state.detail.trim().ifEmpty { "Cindy" }} · $attentionCount/$runningCount"
    }
    if (attentionCount > 1 && runningCount == 0) {
      val label = state.detail.trim().ifEmpty { state.labels?.attention?.trim().orEmpty() }
      return if (label.isNotEmpty()) "$label · $attentionCount" else "$attentionCount"
    }
    if (runningCount > 1 && attentionCount == 0) {
      val label = state.detail.trim().ifEmpty { state.labels?.running?.trim().orEmpty() }
      return if (label.isNotEmpty()) "$label · $runningCount" else "$runningCount"
    }
    return state.detail.trim().ifEmpty { "Cindy" }
  }

  private fun formatShortCriticalText(state: AgentActivityContent, stale: Boolean): String {
    if (stale) {
      val label = state.staleDetail.trim()
      return if (label.isNotEmpty() && fitsStatusChip(label)) label else "…"
    }
    if (state.attentionCount > 0 && state.runningCount > 0) {
      return "${state.attentionCount}·${state.runningCount}"
    }
    if (state.ongoingTotal == 1) {
      val detail = state.detail.trim()
      if (detail.isNotEmpty() && fitsStatusChip(detail)) return detail
      return "1"
    }
    return state.ongoingTotal.toString()
  }

  private fun fitsStatusChip(text: String): Boolean {
    var codePoints = 0
    var visualUnits = 0
    var index = 0
    while (index < text.length) {
      val cp = text.codePointAt(index)
      index += Character.charCount(cp)
      codePoints += 1
      visualUnits += if (cp >= 0x1100) 2 else 1
      if (codePoints > 7 || visualUnits > 8) return false
    }
    return codePoints > 0
  }

  private fun parseCompanion(obj: JSONObject?): CompanionPortrait? {
    if (obj == null) return null
    val hue = obj.optString("hue", "")
    val glyph = obj.optString("glyph", "")
    if (!HUE_PATTERN.matches(hue) || glyph.isEmpty() || glyph.length > 32) return null
    val glyphIsInitial = obj.optBoolean("glyphIsInitial", false)
    val imageJpeg = obj.optString("imageJpeg", "").takeIf { it.isNotEmpty() && it.length <= 4096 }
    return CompanionPortrait(hue = hue, glyph = glyph, glyphIsInitial = glyphIsInitial, imageJpeg = imageJpeg)
  }

  private fun parseLabels(obj: JSONObject?): AgentActivityLabels? {
    if (obj == null) return null
    return AgentActivityLabels(
      attention = obj.optString("attention", "").trim(),
      running = obj.optString("running", "").trim(),
      stale = obj.optString("stale", "").trim(),
    )
  }
}
