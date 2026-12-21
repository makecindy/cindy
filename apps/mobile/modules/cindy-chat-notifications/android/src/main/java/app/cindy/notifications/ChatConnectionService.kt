package app.cindy.notifications

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

internal fun submitIfActive(
  executor: ExecutorService,
  isClosed: () -> Boolean,
  task: () -> Unit,
): Boolean {
  if (isClosed() || executor.isShutdown) return false
  return try {
    executor.execute {
      if (!isClosed()) task()
    }
    true
  } catch (_: RejectedExecutionException) {
    false
  }
}

internal fun handleChatServiceStart(
  isStopAction: Boolean,
  hasConfig: Boolean,
  isPaused: Boolean,
  promoteForeground: () -> Boolean,
  markPaused: () -> Unit,
  clearState: () -> Unit,
  stopCleanly: () -> Unit,
  startRefresh: () -> Unit,
) {
  if (isStopAction) {
    promoteForeground()
    markPaused()
    clearState()
    stopCleanly()
    return
  }
  val promoted = promoteForeground()
  if (!promoted || !hasConfig || isPaused) {
    if (!promoted) clearState()
    stopCleanly()
    return
  }
  startRefresh()
}

internal data class ChatConnection(val owner: String, val actor: String, val base: String, val token: String,
  val title: String, val stopLabel: String, val preview: Boolean, val language: String = "en",
  val taskBase: String = "", val taskUser: String = "") {
  fun sameTransport(other: ChatConnection) =
    owner == other.owner && base == other.base && actor == other.actor && token == other.token
}

class ChatConnectionService : Service() {
  companion object {
    @Volatile private var configuration: ChatConnection? = null
    @Volatile var running = false; private set
    @Volatile var refreshRequested: ((Boolean) -> Unit)? = null
    @Volatile private var authParked = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private var configurationChanged: (() -> Unit)? = null
    internal fun requestRefresh(force: Boolean) {
      if (force) authParked = true
      mainHandler.post { refreshRequested?.invoke(force) }
    }
    internal fun markAuthParked() {
      authParked = true
    }
    internal fun onRefreshListenerAttached() {
      if (authParked) requestRefresh(true)
    }
    internal fun configure(value: ChatConnection) {
      if (configuration == value) return
      if (configuration?.token != value.token) authParked = false
      configuration = value; configurationChanged?.invoke()
    }
    fun clear() { configuration = null; running = false; authParked = false }
    private const val TAG = "ChatConnectionService"
    private const val CHANNEL = "chat-background"
    private const val ID = 7041
    private const val STOP = "app.cindy.notifications.STOP"
  }
  private val handler = Handler(Looper.getMainLooper())
  private val executor = Executors.newSingleThreadExecutor()
  private val http = OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
    .pingInterval(25, TimeUnit.SECONDS).callTimeout(25, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).build()
  private var socket: WebSocket? = null
  private val tasks by lazy { TaskNotificationConnection(this) }
  @Volatile private var active: ChatConnection? = null
  @Volatile private var stopped = false
  @Volatile private var failedAuthToken: String? = null
  private var retry = 1000L
  private var cursor = Instant.now().minusSeconds(60).toString()
  private var cursorId = "00000000-0000-0000-0000-000000000000"
  private var drainPending = false
  private fun executeIfActive(task: () -> Unit): Boolean = submitIfActive(executor, { stopped }, task)
  private fun scheduleDrain() {
    handler.post {
      if (stopped || drainPending) return@post
      drainPending = true
      handler.postDelayed({
        drainPending = false
        active?.takeIf { current(it) }?.let { config ->
          executeIfActive { try { drain(config) } catch (_: Exception) { socket?.close(1000, "Reconnect") } }
        }
      }, 2000)
    }
  }
  private val refresh = object : Runnable {
    override fun run() {
      if (stopped) return
      refreshRequested?.invoke(false)
      val next = configuration
      if (next == null) { stopSelf(); return }
      if (next != active) {
        if (failedAuthToken != null && failedAuthToken != next.token) failedAuthToken = null
        tasks.configure(next)
        executeIfActive { connect(next) }
      }
      handler.postDelayed(this, 60000)
    }
  }
  override fun onBind(intent: Intent?): IBinder? = null
  override fun onCreate() {
    super.onCreate(); running = true
    configurationChanged = { handler.removeCallbacks(refresh); handler.post(refresh) }
  }
  private fun promoteToForeground(config: ChatConnection?): Boolean {
    return try {
      val title = config?.title?.takeIf { it.isNotBlank() }
        ?: packageManager.getApplicationLabel(applicationInfo).toString()
      val manager = getSystemService(NotificationManager::class.java)
      if (Build.VERSION.SDK_INT >= 26) {
        manager?.createNotificationChannel(NotificationChannel(CHANNEL, title, NotificationManager.IMPORTANCE_LOW))
      }
      val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
        PendingIntent.getActivity(this, ID, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      }
      val builder = NotificationCompat.Builder(this, CHANNEL)
        .setSmallIcon(android.R.drawable.stat_notify_chat)
        .setContentTitle(title)
        .setContentIntent(open)
        .setOngoing(true)
        .setSilent(true)
      if (config != null) {
        val stop = PendingIntent.getService(
          this,
          ID,
          Intent(this, ChatConnectionService::class.java).setAction(STOP),
          PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        builder.addAction(0, config.stopLabel, stop)
      }
      ServiceCompat.startForeground(
        this,
        ID,
        builder.build(),
        if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
      )
      true
    } catch (error: Exception) {
      Log.w(TAG, "stage=start-foreground error=${error.javaClass.simpleName}")
      false
    }
  }
  private fun stopSelfCleanly(startId: Int) {
    handler.removeCallbacks(refresh)
    runCatching {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    }
    stopSelf(startId)
  }
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val config = configuration
    val prefs = getSharedPreferences("cindy-chat-background", MODE_PRIVATE)
    handleChatServiceStart(
      isStopAction = intent?.action == STOP,
      hasConfig = config != null,
      isPaused = prefs.getBoolean("paused", false),
      promoteForeground = { promoteToForeground(config) },
      markPaused = { prefs.edit().putBoolean("paused", true).apply() },
      clearState = { clear() },
      stopCleanly = { stopSelfCleanly(startId) },
      startRefresh = { running = true; handler.removeCallbacks(refresh); handler.post(refresh) },
    )
    return START_NOT_STICKY
  }
  override fun onDestroy() {
    stopped = true; running = false; active = null; configurationChanged = null; tasks.close()
    handler.removeCallbacksAndMessages(null); socket?.cancel(); socket = null
    http.dispatcher.cancelAll(); executor.shutdownNow()
    runCatching { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
    super.onDestroy()
  }
  private fun current(config: ChatConnection) = !stopped && configuration?.owner == config.owner &&
    active?.sameTransport(config) == true
  private fun get(config: ChatConnection, path: String): String {
    check(current(config))
    http.newCall(Request.Builder().url(config.base + "/v1" + path).header("Authorization", "Bearer ${config.token}").header("Accept-Language", config.language).build()).execute().use { response ->
      if (response.code == 401) {
        failedAuthToken = config.token
        requestRefresh(true)
      }
      check(response.isSuccessful) { "CHAT_REQUEST_FAILED" }
      val body = response.body ?: throw Exception("CHAT_EMPTY_RESPONSE")
      val output = java.io.ByteArrayOutputStream()
      val input = body.byteStream(); val buffer = ByteArray(8192)
      while (true) {
        val count = input.read(buffer); if (count < 0) break
        check(output.size() + count <= 512 * 1024)
        output.write(buffer, 0, count)
      }
      val bytes = output.toByteArray()
      check(current(config))
      return String(bytes, Charsets.UTF_8)
    }
  }
  private fun connect(config: ChatConnection) {
    if (stopped || configuration?.owner != config.owner) return
    val old = active
    val sameTransport = old != null && socket != null && old.sameTransport(config)
    if (sameTransport) {
      active = config
      return
    }
    active = config
    socket?.cancel()
    socket = null
    if (config.base.isEmpty() || config.actor.isEmpty()) return
    if (failedAuthToken == config.token) {
      markAuthParked()
      return
    }
    if (old?.owner != config.owner) { cursor = Instant.now().minusSeconds(60).toString(); cursorId = "00000000-0000-0000-0000-000000000000" }
    val request = Request.Builder().url(config.base.replaceFirst("https:", "wss:") + "/v1/ws").build()
    socket = http.newWebSocket(request, object : WebSocketListener() {
      override fun onOpen(ws: WebSocket, response: Response) {
        if (!current(config)) { ws.cancel(); return }
        ws.send(JSONObject().put("type", "auth").put("token", config.token).toString())
      }
      override fun onMessage(ws: WebSocket, text: String) {
        if (!current(config) || text.length > 512 * 1024) return
        executeIfActive {
          try {
            if (!current(config)) return@executeIfActive
            val frame = JSONObject(text)
            when (frame.optString("type")) {
              "ready" -> {
                check(frame.getString("actorId") == config.actor)
                failedAuthToken = null
                ws.send(JSONObject().put("type", "subscribe").put("scope", "actor:${config.actor}").put("after", "0").toString())
                retry = 1000; scheduleDrain()
              }
              "changes" -> {
                scheduleDrain()
                ws.send(JSONObject().put("type", "ack").put("scope", frame.getString("scope")).put("cursor", frame.getString("cursor")).toString())
              }
              "scope_error" -> {
                val head = frame.optJSONObject("error")?.optJSONObject("details")?.optString("head")
                if (!head.isNullOrBlank()) {
                  scheduleDrain()
                  ws.send(JSONObject().put("type", "subscribe").put("scope", "actor:${config.actor}").put("after", head).toString())
                } else ws.close(1000, "Reconnect")
              }
              "error" -> {
                val errCode = frame.optJSONObject("error")?.optString("code") ?: ""
                if (errCode.contains("AUTH", ignoreCase = true) || errCode.contains("TOKEN", ignoreCase = true) || errCode.contains("UNAUTH", ignoreCase = true)) {
                  failedAuthToken = config.token
                }
                requestRefresh(true)
                ws.close(1000, "Reconnect")
              }
            }
          } catch (_: Exception) { ws.close(1000, "Reconnect") }
        }
      }
      override fun onClosed(ws: WebSocket, code: Int, reason: String) {
        if (socket === ws) socket = null
        reconnect(config)
      }
      override fun onFailure(ws: WebSocket, error: Throwable, response: Response?) {
        if (socket === ws) socket = null
        if (response?.code == 401) {
          failedAuthToken = config.token
          requestRefresh(true)
        }
        reconnect(config)
      }
    })
  }
  private fun reconnect(config: ChatConnection) {
    if (!current(config)) return
    if (failedAuthToken == config.token) {
      markAuthParked()
      return
    }
    val delay = retry; retry = minOf(retry * 2, 30000)
    handler.postDelayed({ configuration?.takeIf { current(config) }?.let { next -> executeIfActive { connect(next) } } }, delay)
  }
  private fun drain(config: ChatConnection) {
    for (page in 0 until 10) {
      val query = okhttp3.HttpUrl.Builder().scheme("https").host("cursor.invalid").addQueryParameter("after", cursor).addQueryParameter("afterId", cursorId).build().encodedQuery
      val rows = JSONArray(get(config, "/push/inbox?$query"))
      for (i in 0 until rows.length()) {
        if (!current(config)) return
        val row = rows.getJSONObject(i); val payload = row.getJSONObject("payload")
        if (!config.preview) { payload.remove("body"); payload.remove("sender"); payload.remove("senderName") }
        ChatDelivery.receive(this, mapOf("tag" to payload.getString("collapseId"), "title" to payload.getString("title"),
          "message" to payload.optString("body"), "body" to payload.toString(), "channelId" to "chat-messages"))
        cursor = row.getString("cursor"); cursorId = row.getString("id")
      }
      if (rows.length() < 100) return
    }
  }
}
