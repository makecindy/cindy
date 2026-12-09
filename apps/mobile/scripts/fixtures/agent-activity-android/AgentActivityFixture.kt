package app.cindy.agentactivity

import org.json.JSONObject

fun main() {
  check(!AgentActivityStateModel.isRemoteVersionOlder("9007199254740993", ""))
  check(AgentActivityStateModel.isRemoteVersionOlder("9007199254740992", "9007199254740993"))
  check(!AgentActivityStateModel.isRemoteVersionOlder("9007199254740993", "9007199254740993"))
  check(!AgentActivityStateModel.isRemoteVersionOlder("9007199254740994", "9007199254740993"))

  check(!AgentActivityStateModel.isRemoteUpdateStale("42", 1000L, "", -1L))
  check(AgentActivityStateModel.isRemoteUpdateStale("41", 2000L, "42", 1000L))
  check(AgentActivityStateModel.isRemoteUpdateStale("42", 1000L, "42", 1000L))
  check(AgentActivityStateModel.isRemoteUpdateStale("42", 999L, "42", 1000L))
  check(!AgentActivityStateModel.isRemoteUpdateStale("42", 1001L, "42", 1000L))
  check(!AgentActivityStateModel.isRemoteUpdateStale("43", 500L, "42", 1000L))

  check(AgentActivityStateModel.computeRemainingFreshnessMs(1_000_000L, 1_000.0) == null)
  check(AgentActivityStateModel.computeRemainingFreshnessMs(1_000_000L, 999.0) == null)
  check(AgentActivityStateModel.computeRemainingFreshnessMs(1_000_000L, 1_060.0) == 60_000L)
  check(AgentActivityStateModel.evaluateExpiry(1_000_000L, 1_060.0, alreadyStale = false, cancelAtMs = null, graceMs = 20_000L) == ExpiryAction.FRESH)
  check(AgentActivityStateModel.evaluateExpiry(1_060_000L, 1_060.0, alreadyStale = false, cancelAtMs = null, graceMs = 20_000L) == ExpiryAction.MARK_STALE)
  check(AgentActivityStateModel.evaluateExpiry(1_065_000L, 0.0, alreadyStale = true, cancelAtMs = 1_080_000L, graceMs = 20_000L) == ExpiryAction.FRESH)
  check(AgentActivityStateModel.evaluateExpiry(1_080_000L, 0.0, alreadyStale = true, cancelAtMs = 1_080_000L, graceMs = 20_000L) == ExpiryAction.EXPIRE_CANCEL)
  check(AgentActivityStateModel.evaluateExpiry(1_080_000L, 1_060.0, alreadyStale = false, cancelAtMs = null, graceMs = 20_000L) == ExpiryAction.EXPIRE_CANCEL)

  check(AgentActivityStateModel.sanitizeDeepLinkUrl("cindy:///sessions/abc?deviceId=mac") == "cindy:///sessions/abc?deviceId=mac")
  check(AgentActivityStateModel.sanitizeDeepLinkUrl("cindycn:///") == "cindycn:///")
  check(AgentActivityStateModel.sanitizeDeepLinkUrl("https://evil.example/sessions/abc") == null)
  check(AgentActivityStateModel.sanitizeDeepLinkUrl("cindy:///settings") == null)

  val terminalOnly = JSONObject()
    .put("status", "completed")
    .put("title", "Finished")
    .put("detail", "Done")
    .put("count", 1)
    .put("runningCount", 0)
    .put("attentionCount", 0)
    .put("url", "cindy:///sessions/s1?deviceId=mac")
    .put("staleDetail", "Waiting")
  check(AgentActivityStateModel.parseContent(terminalOnly) == null)

  val runningJson = JSONObject()
    .put("status", "running")
    .put("title", "Implement Android 16")
    .put("detail", "Working")
    .put("count", 1)
    .put("runningCount", 1)
    .put("attentionCount", 0)
    .put("url", "cindy:///sessions/s1?deviceId=mac")
    .put("staleDetail", "Waiting for update")
  val running = AgentActivityStateModel.parseContent(runningJson)!!
  val runningPres = AgentActivityStateModel.buildPresentation(running, stale = false)
  check(runningPres.title == "Implement Android 16")
  check(runningPres.text == "Working")
  check(runningPres.shortCriticalText == "Working")
  check(runningPres.isIndeterminateProgress)

  val mixedJson = JSONObject()
    .put("status", "attention")
    .put("title", "Approve patch")
    .put("detail", "Needs your confirmation")
    .put("count", 3)
    .put("runningCount", 2)
    .put("attentionCount", 1)
    .put("url", "cindycn:///sessions/s2?deviceId=mac")
    .put("staleDetail", "Waiting")
    .put("labels", JSONObject().put("attention", "Needs your confirmation").put("running", "Working").put("stale", "Waiting"))
  val mixed = AgentActivityStateModel.parseContent(mixedJson)!!
  val mixedPres = AgentActivityStateModel.buildPresentation(mixed, stale = false)
  check(mixedPres.text == "Needs your confirmation 1 · Working 2")
  check(mixedPres.shortCriticalText == "1·2")
  check(!mixedPres.isIndeterminateProgress)

  val stalePres = AgentActivityStateModel.buildPresentation(running, stale = true)
  check(stalePres.text == "Waiting for update")
  check(stalePres.shortCriticalText == "…")
  check(!stalePres.isIndeterminateProgress)

  val remoteEnd = JSONObject()
    .put("category", "live-activity")
    .put("schemaVersion", 1)
    .put("event", "end")
    .put("recipientId", "u1")
    .put("accountScope", "[\"https://example.test\",\"u1\"]")
    .put("version", "42")
    .put("timestamp", 1000)
    .put("state", JSONObject.NULL)
  val parsedEnd = AgentActivityStateModel.parseRemoteEnvelope(remoteEnd.toString())!!
  check(parsedEnd.event == "end" && parsedEnd.state == null && parsedEnd.version == "42")

  println("AgentActivityStateModel: native ongoing/version/presentation/deep-link checks passed")
}
