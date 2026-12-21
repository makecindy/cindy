package app.cindy.agentnet

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.Promise
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.RandomAccessFile
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.security.MessageDigest
import java.util.UUID

class CindyAgentNetModule : Module() {
  companion object {
    private const val MAX_MEDIA_ENCRYPT_BYTES = 1024 * 1024
    private const val MAX_MEDIA_FILE_BYTES = 2L * 1024L * 1024L * 1024L
    private const val MAX_HASH_FILE_BYTES = 9_007_199_254_740_991L
    private const val MAX_HASH_BYTES = 16 * 1024 * 1024
    private const val SHA256_FILE_CHUNK_BYTES = 256 * 1024
    init { System.loadLibrary("cindy_agent_net_bridge") }
  }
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
    private var work = false
    override fun run() {
      var waitMs = 0L
      try {
        while (!closed) {
          if (waitMs > 0) nativeWait(waiter, waitMs.toInt())
          val state = synchronized(lock) {
            val handle = handles[id]
            if (destroyed || closed || handle == null) -1L else nativePump(handle)
          }
          if (state < 0) break
          if (state and 1L == 1L) synchronized(signal) { work = true; signal.notifyAll() }
          waitMs = (state shr 1).coerceIn(1L, 250L)
        }
      } finally {
        closed = true
        nativeWaiterFree(waiter)
        synchronized(signal) { signal.notifyAll() }
      }
    }
    fun await(maxMs: Int): Boolean = synchronized(signal) {
      if (!work && !closed) signal.wait(maxMs.coerceIn(1, 60_000).toLong())
      val had = work
      work = false
      had
    }
    fun kick() = synchronized(signal) { work = true; signal.notifyAll() }
  }
  private class HashTask {
    val started = AtomicBoolean(false)
    val cancelled = AtomicBoolean(false)
    fun tryStart(): Boolean = !cancelled.get() && started.compareAndSet(false, true) && !cancelled.get()
  }
  private val pumps = java.util.concurrent.ConcurrentHashMap<String, Pump>()
  private val hashTasks = java.util.concurrent.ConcurrentHashMap<String, HashTask>()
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
  private fun runAsync(promise: Promise, work: () -> Any) {
    try {
      waitThreads.execute {
        try { promise.resolve(work()) }
        catch (error: CodedException) { promise.reject(error) }
        catch (_: Throwable) { promise.reject(CodedException("AGENT_NET_COMMAND_FAILED", "AGENT_NET_COMMAND_FAILED", null)) }
      }
    } catch (_: Throwable) {
      promise.reject(CodedException("AGENT_NET_ENGINE_CLOSED", "AGENT_NET_ENGINE_CLOSED", null))
    }
  }
  private fun parseFile(rawUri: String): File {
    if (!rawUri.startsWith("file://")) failure("AGENT_NET_INVALID_FILE_URI")
    val parsed = Uri.parse(rawUri)
    if (parsed.scheme != "file") failure("AGENT_NET_INVALID_FILE_URI")
    val path = parsed.path ?: failure("AGENT_NET_INVALID_FILE_URI")
    if (path.isEmpty()) failure("AGENT_NET_INVALID_FILE_URI")
    return File(path)
  }
  private fun readFileSlice(rawUri: String, offset: Double, length: Int): ByteArray {
    if (!offset.isFinite() || offset < 0.0 || Math.rint(offset) != offset || offset > MAX_MEDIA_FILE_BYTES.toDouble()
      || length <= 0 || length > MAX_MEDIA_ENCRYPT_BYTES) {
      failure("INVALID_MEDIA_CHUNK")
    }
    val start = offset.toLong()
    val file = parseFile(rawUri)
    val buffer = ByteArray(length)
    RandomAccessFile(file, "r").use { raf ->
      val fileSize = raf.length()
      if (start > fileSize || fileSize - start < length.toLong()) failure("MEDIA_SOURCE_CHANGED")
      raf.seek(start)
      var total = 0
      while (total < length) {
        val read = raf.read(buffer, total, length - total)
        if (read <= 0) break
        total += read
      }
      if (total != length) failure("MEDIA_SOURCE_CHANGED")
    }
    return buffer
  }
  private fun mediaEncryptPlain(id: String, sessionId: Int, plain: ByteArray): ByteArray {
    if (sessionId <= 0 || plain.isEmpty() || plain.size > MAX_MEDIA_ENCRYPT_BYTES) failure("INVALID_MEDIA_CHUNK")
    val encoded = Base64.encodeToString(plain, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
    val commandBytes = "{\"op\":\"mediaEncrypt\",\"id\":$sessionId,\"data\":\"$encoded\"}".toByteArray(Charsets.UTF_8)
    if (commandBytes.size > 2 * 1024 * 1024) failure("AGENT_NET_COMMAND_TOO_LARGE")
    val rawResult = synchronized(lock) {
      if (destroyed) failure("AGENT_NET_ENGINE_CLOSED")
      val handle = handles[id] ?: failure("AGENT_NET_ENGINE_CLOSED")
      nativeCommand(handle, commandBytes) ?: failure("AGENT_NET_COMMAND_FAILED")
    }
    val json = try { JSONObject(rawResult) } catch (_: Exception) { failure("AGENT_NET_COMMAND_FAILED") }
    if (!json.optBoolean("ok", false)) {
      val code = json.optString("code", "").ifEmpty { "AGENT_NET_NATIVE_COMMAND_FAILED" }
      failure(code)
    }
    val value = json.optString("value", "")
    if (value.isEmpty()) failure("INVALID_MEDIA_CHUNK")
    return try {
      Base64.decode(value, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
    } catch (_: IllegalArgumentException) {
      failure("INVALID_MEDIA_CHUNK")
    }
  }
  private fun hashFileSha256(
    rawUri: String,
    expectedSize: Double,
    cancelled: AtomicBoolean? = null,
  ): Map<String, Any> {
    if (cancelled?.get() == true) failure("AGENT_NET_HASH_CANCELLED")
    if (!expectedSize.isFinite() || expectedSize <= 0.0 || Math.rint(expectedSize) != expectedSize
      || expectedSize > MAX_HASH_FILE_BYTES.toDouble()) {
      failure("AGENT_NET_INVALID_FILE_SIZE")
    }
    val targetSize = expectedSize.toLong()
    val file = parseFile(rawUri)
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(SHA256_FILE_CHUNK_BYTES)
    var totalRead = 0L
    FileInputStream(file).use { stream ->
      while (totalRead < targetSize) {
        if (cancelled?.get() == true) failure("AGENT_NET_HASH_CANCELLED")
        val toRead = minOf(buffer.size.toLong(), targetSize - totalRead).toInt()
        val read = stream.read(buffer, 0, toRead)
        if (read <= 0) break
        digest.update(buffer, 0, read)
        totalRead += read.toLong()
      }
    }
    if (cancelled?.get() == true) failure("AGENT_NET_HASH_CANCELLED")
    val hex = bytesToHex(digest.digest())
    return mapOf("sha256" to hex, "bytesRead" to totalRead.toDouble())
  }
  private fun bytesToHex(bytes: ByteArray): String {
    val digits = "0123456789abcdef"
    val out = CharArray(bytes.size * 2)
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xff
      out[i * 2] = digits[v ushr 4]
      out[i * 2 + 1] = digits[v and 0x0f]
    }
    return String(out)
  }
  private fun digestBytes(algorithm: String, data: ByteArray): ByteArray {
    if (data.size > MAX_HASH_BYTES) failure("AGENT_NET_COMMAND_TOO_LARGE")
    return MessageDigest.getInstance(algorithm).digest(data)
  }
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
    AsyncFunction("mediaEncryptBytes") { id: String, sessionId: Int, data: ByteArray, promise: Promise ->
      runAsync(promise) { mediaEncryptPlain(id, sessionId, data) }
    }
    AsyncFunction("mediaEncryptFileChunk") { id: String, sessionId: Int, uri: String, offset: Double, length: Int, promise: Promise ->
      runAsync(promise) {
        val plain = readFileSlice(uri, offset, length)
        mediaEncryptPlain(id, sessionId, plain)
      }
    }
    AsyncFunction("sha256File") { uri: String, expectedSize: Double, promise: Promise ->
      runAsync(promise) { hashFileSha256(uri, expectedSize) }
    }
    Function("beginSha256File") {
      synchronized(lock) {
        if (destroyed) failure("AGENT_NET_HASH_CANCELLED")
        UUID.randomUUID().toString().also { hashTasks[it] = HashTask() }
      }
    }
    AsyncFunction("sha256FileCancellable") { taskId: String, uri: String, expectedSize: Double, promise: Promise ->
      val task = synchronized(lock) {
        if (destroyed) {
          null
        } else {
          val registered = hashTasks[taskId]
          if (registered != null && registered.tryStart()) {
            registered
          } else {
            if (registered != null) hashTasks.remove(taskId, registered)
            null
          }
        }
      }
      if (task == null) {
        promise.reject(CodedException("AGENT_NET_HASH_CANCELLED", "AGENT_NET_HASH_CANCELLED", null))
      } else {
        try {
          waitThreads.execute {
            try {
              promise.resolve(hashFileSha256(uri, expectedSize, task.cancelled))
            } catch (error: CodedException) {
              promise.reject(error)
            } catch (_: Throwable) {
              promise.reject(CodedException("AGENT_NET_COMMAND_FAILED", "AGENT_NET_COMMAND_FAILED", null))
            } finally {
              hashTasks.remove(taskId, task)
            }
          }
        } catch (_: Throwable) {
          hashTasks.remove(taskId, task)
          promise.reject(CodedException("AGENT_NET_ENGINE_CLOSED", "AGENT_NET_ENGINE_CLOSED", null))
        }
      }
    }
    Function("cancelSha256File") { taskId: String ->
      val task = synchronized(lock) { hashTasks.remove(taskId) }
      task?.cancelled?.set(true)
      Unit
    }
    AsyncFunction("sha256Bytes") { data: ByteArray, promise: Promise ->
      runAsync(promise) { digestBytes("SHA-256", data) }
    }
    AsyncFunction("md5Bytes") { data: ByteArray, promise: Promise ->
      runAsync(promise) { digestBytes("MD5", data) }
    }
    Function("kick") { id: String -> pumps[id]?.kick(); Unit }
    AsyncFunction("destroy") { id: String ->
      synchronized(lock) { pumps.remove(id)?.closed = true; handles.remove(id)?.let { nativeDestroy(it) }; Unit }
    }
    OnDestroy {
      Handler(Looper.getMainLooper()).post { lan.values.forEach { it.close() }; lan.clear() }
      synchronized(lock) {
        destroyed = true
        hashTasks.values.forEach { it.cancelled.set(true) }
        hashTasks.clear()
        pumps.values.forEach { it.closed = true }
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
