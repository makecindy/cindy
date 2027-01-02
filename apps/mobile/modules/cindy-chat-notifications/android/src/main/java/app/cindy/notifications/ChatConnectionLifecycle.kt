package app.cindy.notifications

import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicLong

internal data class ChatConnection(
  val owner: String,
  val actor: String,
  val base: String,
  val token: String,
  val title: String,
  val stopLabel: String,
  val preview: Boolean,
  val language: String = "en",
  val taskBase: String = "",
  val taskUser: String = "",
) {
  fun sameTransport(other: ChatConnection) =
    owner == other.owner && base == other.base && actor == other.actor && token == other.token
}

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

internal class ChatReconnectBackoff(
  private val now: () -> Long,
  private val random: () -> Double = Math::random,
) {
  internal class Connection {
    internal var readyAt: Long? = null
    internal var drained = false
    internal var closeCode: Int? = null
    internal var resumeRequested = false
    internal var ended = false
  }

  private var owner: String? = null
  private var current: Connection? = null
  private var step = INITIAL_DELAY_MS
  private var waiting = false
  private var resumeNext = false
  private var networkResumedAt: Long? = null

  @Synchronized fun connecting(nextOwner: String): Connection {
    current?.let(::ended)
    if (owner != nextOwner) reset()
    owner = nextOwner
    waiting = false
    return Connection().also {
      it.resumeRequested = resumeNext
      resumeNext = false
      current = it
    }
  }

  @Synchronized fun ready(connection: Connection) {
    if (connection === current && connection.readyAt == null) connection.readyAt = now()
  }

  @Synchronized fun readyConnection(): Connection? = current?.takeIf { it.readyAt != null }

  @Synchronized fun drained(connection: Connection) {
    if (connection === current) connection.drained = true
  }

  @Synchronized fun closing(connection: Connection, code: Int) {
    if (connection === current) connection.closeCode = code
  }

  @Synchronized fun ended(connection: Connection) {
    if (connection !== current || connection.ended) return
    connection.ended = true
    if (connection.drained && connection.readyAt?.let { now() - it >= STABLE_MS } == true) reset()
  }

  @Synchronized fun disconnected(connection: Connection): Long? {
    if (connection !== current) return null
    ended(connection)
    current = null
    waiting = true
    val restarting = connection.closeCode == SERVICE_RESTART_CLOSE_CODE
    val base = if (connection.resumeRequested && !restarting) INITIAL_DELAY_MS else step
    val delay = between(base / 2, base)
    step = minOf(step * 2, MAX_DELAY_MS)
    return if (restarting) {
      maxOf(delay, between(SERVICE_RESTART_MIN_DELAY_MS, SERVICE_RESTART_MAX_DELAY_MS))
    } else {
      delay
    }
  }

  @Synchronized fun resume(): Boolean {
    if (!waiting) {
      current?.resumeRequested = true
      return false
    }
    waiting = false
    resumeNext = true
    return true
  }

  @Synchronized fun networkAvailable(): Boolean {
    if (step == INITIAL_DELAY_MS || (!waiting && current == null)) return false
    if (networkResumedAt?.let { now() - it < NETWORK_RESUME_INTERVAL_MS } == true) return false
    networkResumedAt = now()
    return resume()
  }

  private fun reset() {
    step = INITIAL_DELAY_MS
    networkResumedAt = null
  }

  private fun between(min: Long, max: Long) = min + (random() * (max - min)).toLong()

  private companion object {
    const val INITIAL_DELAY_MS = 1_000L
    const val MAX_DELAY_MS = 30_000L
    const val STABLE_MS = 10_000L
    const val NETWORK_RESUME_INTERVAL_MS = 30_000L
    const val SERVICE_RESTART_CLOSE_CODE = 1012
    const val SERVICE_RESTART_MIN_DELAY_MS = 1_000L
    const val SERVICE_RESTART_MAX_DELAY_MS = 10_000L
  }
}

internal class ChatConnectionServiceState {
  @Volatile var configuration: ChatConnection? = null
    private set
  @Volatile var running: Boolean = false
    private set
  @Volatile var authParked: Boolean = false
    private set
  private val startGeneration = AtomicLong(0L)

  internal var onConfigurationChanged: (() -> Unit)? = null
  private var stopDeliveredStart: (() -> Unit)? = null

  fun configure(value: ChatConnection) {
    if (configuration == value) return
    if (configuration?.token != value.token) authParked = false
    configuration = value
    onConfigurationChanged?.invoke()
  }

  fun markAuthParked() {
    authParked = true
  }

  fun onServiceCreated(onChanged: () -> Unit) {
    running = true
    onConfigurationChanged = onChanged
  }

  fun onServiceDestroyed() {
    running = false
    onConfigurationChanged = null
    stopDeliveredStart = null
  }

  fun onStartDelivered(stop: () -> Unit) {
    stopDeliveredStart = stop
  }

  fun stopIfStartDelivered() {
    stopDeliveredStart?.invoke()
  }

  fun stop() {
    clear()
    stopIfStartDelivered()
  }

  fun clear() {
    configuration = null
    running = false
    authParked = false
    startGeneration.incrementAndGet()
  }

  fun startForegroundServiceIfNeeded(
    isPaused: Boolean,
    hasWindowFocus: Boolean,
    startService: (Long) -> Unit,
    onStartFailure: (Exception) -> Unit,
  ): Boolean {
    if (isPaused || running) return false
    check(hasWindowFocus) { "CHAT_OPEN_APP_REQUIRED" }
    val generation = startGeneration.incrementAndGet()
    return try {
      startService(generation)
      true
    } catch (error: IllegalStateException) {
      onStartFailure(error)
      clearAfterStartFailure(generation)
      false
    } catch (error: SecurityException) {
      onStartFailure(error)
      clearAfterStartFailure(generation)
      false
    }
  }

  fun handleStartCommand(
    isStopAction: Boolean,
    intentGeneration: Long,
    isPaused: Boolean,
    promoteForeground: (ChatConnection?) -> Boolean,
    markPaused: () -> Unit,
    stopCleanly: () -> Unit,
    startRefresh: () -> Unit,
  ) {
    val config = configuration
    if (isStopAction) {
      promoteForeground(config)
      markPaused()
      clear()
      stopCleanly()
      return
    }
    val promoted = promoteForeground(config)
    if (!promoted || config == null || isPaused) {
      if (!promoted) {
        clearAfterStartFailure(intentGeneration)
      } else {
        running = false
      }
      stopCleanly()
      return
    }
    running = true
    startRefresh()
  }

  private fun clearAfterStartFailure(intentGeneration: Long) {
    val supersededByQueuedStart = intentGeneration > 0L && startGeneration.get() > intentGeneration
    if (supersededByQueuedStart) {
      running = false
    } else {
      clear()
    }
  }
}

internal fun resolveChatSocketErrorCode(nestedCode: String?, topLevelCode: String?): String =
  nestedCode?.takeIf { it.isNotBlank() } ?: topLevelCode?.takeIf { it.isNotBlank() } ?: ""

internal fun isChatSocketAuthErrorCode(code: String?): Boolean {
  val normalized = code ?: return false
  return normalized.contains("AUTH", ignoreCase = true)
    || normalized.contains("TOKEN", ignoreCase = true)
    || normalized.contains("UNAUTH", ignoreCase = true)
}

internal fun handleChatSocketError(
  errCode: String?,
  token: String,
  onAuthFailure: (String) -> Unit,
  closeForReconnect: () -> Unit,
) {
  if (isChatSocketAuthErrorCode(errCode)) {
    onAuthFailure(token)
  }
  closeForReconnect()
}
