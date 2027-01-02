package app.cindy.agentnet

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.Promise
import java.util.concurrent.Executors
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.UUID

class CindyAgentNetModule : Module() {
  companion object { init { System.loadLibrary("cindy_agent_net_bridge") } }
  private val lock = Any()
  private val handles = mutableMapOf<String, Long>()
  private var destroyed = false
  private val lan = mutableMapOf<String, AgentNetLan>()
  private external fun nativeCreate(input: ByteArray): Long
  private external fun nativeCommand(id: Long, input: ByteArray): String?
  private external fun nativeIo(id: Long, input: ByteArray): ByteArray?
  private external fun nativeDestroy(id: Long)
  private external fun nativePump(id: Long): Long
  private external fun nativeWaiter(id: Long): Long
  private external fun nativeWait(waiter: Long, timeoutMs: Int): Int
  private external fun nativeWaiterFree(waiter: Long)
  private inner class Pump(private val id: String, private val waiter: Long) : Thread("cindy-agent-net-pump") {
    @Volatile var closed = false
    private val signal = Object()
    private val backoffSignal = Object()
    private val spinGuard = PumpSpinGuard()
    private var work = false
    override fun run() {
      try {
        runAgentNetPumpLoop(
          isClosed = { closed || isInterrupted },
          isWorkPending = { synchronized(signal) { work } },
          waitForSocket = { timeoutMs -> nativeWait(waiter, timeoutMs) },
          pumpEngine = {
            synchronized(lock) {
              val handle = handles[id]
              if (destroyed || closed || handle == null) -1L else nativePump(handle)
            }
          },
          notifyWork = { synchronized(signal) { work = true; signal.notifyAll() } },
          sleepBackoff = { delayMs ->
            if (delayMs > 0L) {
              synchronized(backoffSignal) {
                if (!closed) {
                  try { backoffSignal.wait(delayMs) } catch (_: InterruptedException) { Thread.currentThread().interrupt() }
                }
              }
            }
          },
          guard = spinGuard,
        )
      } finally {
        closed = true
        nativeWaiterFree(waiter)
        synchronized(backoffSignal) { backoffSignal.notifyAll() }
        synchronized(signal) { signal.notifyAll() }
      }
    }
    fun await(maxMs: Int): Boolean {
      spinGuard.reset()
      synchronized(backoffSignal) { backoffSignal.notifyAll() }
      return synchronized(signal) {
        if (!work && !closed) signal.wait(maxMs.coerceIn(1, 60_000).toLong())
        val had = work
        work = false
        had
      }
    }
    fun kick() {
      spinGuard.reset()
      synchronized(backoffSignal) { backoffSignal.notifyAll() }
      synchronized(signal) { work = true; signal.notifyAll() }
    }
    fun close() {
      closed = true
      synchronized(backoffSignal) { backoffSignal.notifyAll() }
      synchronized(signal) { signal.notifyAll() }
    }
  }
  private val pumps = java.util.concurrent.ConcurrentHashMap<String, Pump>()
  private val waitThreads = Executors.newCachedThreadPool()
  private fun executeOnWaitThreads(promise: Promise, task: Runnable) {
    submitWaitTask(
      executor = waitThreads,
      isDestroyed = { synchronized(lock) { destroyed } },
      task = task,
      onRejected = {
        promise.reject(CodedException("AGENT_NET_ENGINE_CLOSED", "AGENT_NET_ENGINE_CLOSED", null))
      },
    )
  }
  private fun waitForWork(id: String, maxMs: Int): Boolean {
    var ready = false
    val pump = synchronized(lock) {
      val handle = handles[id]
      if (destroyed || handle == null) return false
      val state = nativePump(handle)
      if (state < 0) failure("AGENT_NET_COMMAND_FAILED")
      ready = state and 1L == 1L
      pumps[id]?.takeUnless { it.closed } ?: run {
        val waiter = nativeWaiter(handle)
        if (waiter == 0L) failure("AGENT_NET_COMMAND_FAILED")
        Pump(id, waiter).also { pumps[id] = it; it.start() }
      }
    }
    return ready || pump.await(maxMs)
  }
  private fun io(id: String, input: ByteArray, waitMs: Int, kick: Boolean): ByteArray {
    if (input.size > 4 * 1024 * 1024) failure("AGENT_NET_COMMAND_TOO_LARGE")
    if (waitMs > 0 && !waitForWork(id, waitMs)) return ByteArray(0)
    return synchronized(lock) {
      if (destroyed) failure("AGENT_NET_ENGINE_CLOSED")
      val handle = handles[id] ?: failure("AGENT_NET_ENGINE_CLOSED")
      val output = nativeIo(handle, input) ?: failure("AGENT_NET_COMMAND_FAILED")
      if (kick && nativePump(handle).let { it >= 0 && it and 1L == 1L }) pumps[id]?.kick()
      output
    }
  }
  private fun failure(code: String): Nothing = throw CodedException(code, code, null)
  private fun input(value: String): ByteArray = value.toByteArray(Charsets.UTF_8).also {
    if (it.size > 2 * 1024 * 1024) failure("AGENT_NET_COMMAND_TOO_LARGE")
  }
  override fun definition() = ModuleDefinition {
    Name("CindyAgentNet")
    Function("beginNotificationScope") {
      AgentNetNotifications.begin(appContext.reactContext ?: failure("AGENT_NET_CONTEXT_UNAVAILABLE"))
    }
    Function("notificationScope") {
      AgentNetNotifications.scope(appContext.reactContext ?: failure("AGENT_NET_CONTEXT_UNAVAILABLE"))
    }
    Function("openNotification") { link: String ->
      AgentNetNotifications.open(appContext.reactContext ?: failure("AGENT_NET_CONTEXT_UNAVAILABLE"), link)
    }
    AsyncFunction("configureNotifications") { ticket: String, raw: String ->
      AgentNetNotifications.configure(appContext.reactContext ?: failure("AGENT_NET_CONTEXT_UNAVAILABLE"), ticket, raw)
    }
    Events("onLanService")
    AsyncFunction("startLan") { port: Int, raw: String ->
      if (port !in 1..65535 || lan.size >= 8 || synchronized(lock) { destroyed }) failure("AGENT_NET_DISCOVERY_LIMIT")
      val context = appContext.reactContext ?: failure("AGENT_NET_CONTEXT_UNAVAILABLE")
      val txt = lanText(raw)
      UUID.randomUUID().toString().also { id -> lan[id] = AgentNetLan(context, id, port, txt) { sendEvent("onLanService", it) } }
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("updateLan") { id: String, raw: String -> lan[id]?.update(lanText(raw)); Unit }.runOnQueue(Queues.MAIN)
    AsyncFunction("withdrawLan") { id: String -> lan[id]?.withdraw(); Unit }.runOnQueue(Queues.MAIN)
    AsyncFunction("stopLan") { id: String -> lan.remove(id)?.close(); Unit }.runOnQueue(Queues.MAIN)
    AsyncFunction("localIpAddresses") { promise: Promise ->
      submitWaitTask(
        executor = waitThreads,
        isDestroyed = { synchronized(lock) { destroyed } },
        task = Runnable { promise.resolve(enumerateLocalIpAddresses()) },
        onRejected = { promise.resolve(emptyList<String>()) },
      )
    }
    AsyncFunction("resolveHost") { host: String, promise: Promise ->
      submitWaitTask(
        executor = waitThreads,
        isDestroyed = { synchronized(lock) { destroyed } },
        task = Runnable { promise.resolve(resolveIpv4Host(host)) },
        onRejected = { promise.resolve(null) },
      )
    }
    AsyncFunction("create") { options: String ->
      synchronized(lock) {
        if (destroyed || handles.size >= 16) failure("AGENT_NET_ENGINE_LIMIT")
        val handle = nativeCreate(input(options))
        if (handle == 0L) failure("AGENT_NET_CREATE_FAILED")
        UUID.randomUUID().toString().also { handles[it] = handle }
      }
    }
    AsyncFunction("command") { id: String, command: String ->
      synchronized(lock) {
        if (destroyed) failure("AGENT_NET_ENGINE_CLOSED")
        val handle = handles[id] ?: failure("AGENT_NET_ENGINE_CLOSED")
        nativeCommand(handle, input(command)) ?: failure("AGENT_NET_COMMAND_FAILED")
      }
    }
    AsyncFunction("wait") { id: String, maxMs: Int, promise: Promise ->
      executeOnWaitThreads(promise) {
        try { promise.resolve(waitForWork(id, maxMs)) }
        catch (error: CodedException) { promise.reject(error) }
        catch (_: Throwable) { promise.reject(CodedException("AGENT_NET_COMMAND_FAILED", "AGENT_NET_COMMAND_FAILED", null)) }
      }
    }
    AsyncFunction("io") { id: String, input: ByteArray, waitMs: Int, kick: Boolean, promise: Promise ->
      val run = Runnable {
        try { promise.resolve(io(id, input, waitMs, kick)) }
        catch (error: CodedException) { promise.reject(error) }
        catch (_: Throwable) { promise.reject(CodedException("AGENT_NET_COMMAND_FAILED", "AGENT_NET_COMMAND_FAILED", null)) }
      }
      if (waitMs > 0) executeOnWaitThreads(promise, run) else run.run()
    }
    Function("kick") { id: String -> pumps[id]?.kick(); Unit }
    AsyncFunction("destroy") { id: String ->
      synchronized(lock) { pumps.remove(id)?.close(); handles.remove(id)?.let { nativeDestroy(it) }; Unit }
    }
    OnDestroy {
      Handler(Looper.getMainLooper()).post { lan.values.forEach { it.close() }; lan.clear() }
      synchronized(lock) {
        destroyed = true
        pumps.values.forEach { it.close() }
        pumps.clear()
        handles.values.forEach { nativeDestroy(it) }
        handles.clear()
      }
      waitThreads.shutdown()
    }
  }
  private fun lanText(raw: String): Map<String, String> {
    if (raw.length > 2048) failure("AGENT_NET_INVALID_DISCOVERY_RECORD")
    val json = try { JSONObject(raw) } catch (_: Exception) { failure("AGENT_NET_INVALID_DISCOVERY_RECORD") }
    if (json.length() > 8) failure("AGENT_NET_INVALID_DISCOVERY_RECORD")
    return json.keys().asSequence().associateWith { key ->
      val value = json.get(key)
      if (key.length > 8 || value !is String || value.length > 200 || value.any { it.code > 127 }) failure("AGENT_NET_INVALID_DISCOVERY_RECORD")
      value
    }
  }
  private fun enumerateLocalIpAddresses(): List<String> {
    val results = ArrayList<String>()
    val seen = HashSet<String>()
    try {
      val interfaces = NetworkInterface.getNetworkInterfaces() ?: return results
      while (interfaces.hasMoreElements()) {
        val iface = interfaces.nextElement()
        val usable = try { iface.isUp && !iface.isLoopback } catch (_: Throwable) { false }
        if (!usable) continue
        val ifName = (iface.name ?: "").lowercase()
        val isTunnel = ifName.startsWith("tun") || ifName.startsWith("utun") || ifName.startsWith("ipsec")
        val addrs = iface.inetAddresses
        while (addrs.hasMoreElements()) {
          val addr = addrs.nextElement()
          if (addr.isLoopbackAddress || addr.isAnyLocalAddress || addr.isLinkLocalAddress || addr.isMulticastAddress) continue
          val raw = addr.hostAddress ?: continue
          val ip = raw.substringBefore('%')
          val ok = when (addr) {
            is Inet4Address -> ip != "0.0.0.0" && !ip.startsWith("127.") && !ip.startsWith("169.254.")
            is Inet6Address -> {
              val lower = ip.lowercase()
              val firstGroup = lower.substringBefore(':')
              val isUla = firstGroup.length == 4 && (firstGroup.startsWith("fc") || firstGroup.startsWith("fd"))
              lower != "::" && lower != "::1" && !lower.startsWith("::ffff:") && !lower.startsWith("ff")
                && !lower.startsWith("fe8") && !lower.startsWith("fe9") && !lower.startsWith("fea") && !lower.startsWith("feb")
                && !(isTunnel && isUla)
            }
            else -> false
          }
          if (ok && seen.add(ip)) {
            results.add(ip)
            if (results.size >= 16) return results
          }
        }
      }
    } catch (_: Throwable) { }
    return results
  }
  private fun resolveIpv4Host(host: String): String? {
    if (host.isEmpty() || host.length > 253) return null
    return try {
      InetAddress.getAllByName(host).firstOrNull { it is Inet4Address }?.hostAddress
    } catch (_: Throwable) {
      null
    }
  }
}
