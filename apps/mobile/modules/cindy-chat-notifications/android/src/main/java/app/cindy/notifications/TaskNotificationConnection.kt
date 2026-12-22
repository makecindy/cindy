package app.cindy.notifications

import android.content.Context
import android.os.Build
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

internal class TaskNotificationConnection(
  private val context: Context,
  private val executor: ExecutorService = Executors.newSingleThreadExecutor(),
) {
  private val http = OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(45, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).build()
  private val wake = Object()
  @Volatile private var active: ChatConnection? = null
  @Volatile private var call: Call? = null
  @Volatile private var closed = false
  @Volatile private var failedAuthToken: String? = null

  fun configure(config: ChatConnection) {
    if (closed || executor.isShutdown || active == config) return
    if (failedAuthToken != null && failedAuthToken != config.token) {
      failedAuthToken = null
    }
    active = config; call?.cancel(); synchronized(wake) { wake.notifyAll() }
    if (!submitIfActive(executor, { closed }) { run(config) } && active === config) {
      active = null
    }
  }
  fun close() { closed = true; active = null; failedAuthToken = null; call?.cancel(); synchronized(wake) { wake.notifyAll() }; executor.shutdownNow(); http.dispatcher.cancelAll() }
  private fun current(config: ChatConnection) = !closed && active === config
  private fun run(config: ChatConnection) {
    if (!current(config)) return
    if (config.taskBase.isEmpty() || config.taskUser.isEmpty()) return
    val preferences = context.getSharedPreferences("cindy-task-notification-cursor", Context.MODE_PRIVATE)
    val cursorOwner = "${config.taskUser}:${config.taskBase}"
    if (preferences.getString("owner", "") != cursorOwner) {
      preferences.edit().clear().putString("owner", cursorOwner).apply()
    }
    var cursor = preferences.getString("cursor", "") ?: ""
    var retry = 1000L
    while (current(config)) {
      if (failedAuthToken == config.token) {
        ChatConnectionService.markAuthParked()
        try {
          synchronized(wake) {
            if (current(config) && failedAuthToken == config.token) wake.wait()
          }
        } catch (_: InterruptedException) { return }
        continue
      }
      var got401 = false
      try {
        val query = okhttp3.HttpUrl.Builder().scheme("https").host("cursor.invalid")
          .addQueryParameter("preview", if (config.preview) "1" else "0")
        if (Build.VERSION.SDK_INT >= 36) query.addQueryParameter("liveActivity", "1")
        if (cursor.matches(Regex("[0-9]{1,16}-[0-9]{1,10}"))) query.addQueryParameter("after", cursor)
        val request = Request.Builder().url(config.taskBase + "/api/device-link/push-stream?" + query.build().encodedQuery)
          .header("Authorization", "Bearer ${config.token}").header("Accept", "text/event-stream").build()
        val next = http.newCall(request); call = next
        if (!current(config)) { next.cancel(); return }
        next.execute().use { response ->
          if (response.code == 401) {
            got401 = true
            failedAuthToken = config.token
            ChatConnectionService.requestRefresh(true)
          }
          if (response.code in listOf(403, 404, 405, 429)) retry = 60_000
          check(response.isSuccessful) { "TASK_NOTIFICATION_STREAM_UNAVAILABLE" }
          failedAuthToken = null
          check(response.header("Content-Type")?.startsWith("text/event-stream") == true)
          val source = response.body?.source() ?: return
          var id = ""; var event = ""; var data = ""
          while (current(config) && !source.exhausted()) {
            val line = source.readUtf8LineStrict(32 * 1024L)
            if (line.startsWith(":")) { retry = 1000L; continue }
            when {
              line.startsWith("id: ") -> id = line.substring(4)
              line.startsWith("event: ") -> event = line.substring(7)
              line.startsWith("data: ") -> data = line.substring(6)
              line.isEmpty() -> {
                if (!current(config)) return
                if (event == "notification") {
                  val payload = JSONObject(data)
                  check(payload.optString("recipientId") == config.taskUser)
                  if (!config.preview) { payload.remove("body"); payload.remove("sender"); payload.remove("senderName") }
                  ChatDelivery.receive(context, mapOf("tag" to payload.getString("collapseId"),
                    "title" to payload.getString("title"), "message" to payload.optString("body"),
                    "body" to payload.toString(), "channelId" to "chat-messages"))
                } else if (event == "live-activity") {
                  val payload = JSONObject(data)
                  check(payload.optString("recipientId") == config.taskUser)
                  try {
                    Class.forName("app.cindy.agentactivity.AgentActivityDelivery")
                      .getMethod("applyRemote", Context::class.java, String::class.java)
                      .invoke(null, context, payload.toString())
                  } catch (_: Exception) {
                  }
                }
                if (id.matches(Regex("[0-9]{1,16}-[0-9]{1,10}")) && event in listOf("notification", "cursor")) {
                  cursor = id
                  preferences.edit().putString("cursor", cursor).apply()
                }
                id = ""; event = ""; data = ""
              }
            }
          }
        }
      } catch (_: Exception) { }
      if (!current(config)) return
      if (got401) continue
      try { synchronized(wake) { if (current(config)) wake.wait(retry + (Math.random() * 1000).toLong()) } } catch (_: InterruptedException) { return }
      retry = minOf(retry * 2, 60_000)
    }
  }
}
