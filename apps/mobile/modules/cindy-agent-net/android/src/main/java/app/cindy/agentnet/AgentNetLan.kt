package app.cindy.agentnet

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper

internal class LanResolveQueue<T : Any> {
  private val peers = linkedMapOf<String, T>()
  private val pending = linkedSetOf<String>()

  fun found(name: String, peer: T) {
    if (peers.size >= 128 && name !in peers) return
    peers[name] = peer
    pending.add(name)
  }
  fun lost(name: String) {
    peers.remove(name)
    pending.remove(name)
  }
  fun refresh() {
    for (name in peers.keys.take(4)) {
      val peer = peers.remove(name) ?: continue
      peers[name] = peer
      pending.add(name)
    }
  }
  fun next(): Pair<String, T>? {
    val name = pending.firstOrNull() ?: return null
    pending.remove(name)
    return name to peers.getValue(name)
  }
  fun current(name: String, peer: T) = peers[name] === peer
  fun clear() { pending.clear(); peers.clear() }
}

class AgentNetLan(context: Context, private val id: String, private val port: Int,
  txt: Map<String, String>, private val emit: (Map<String, Any>) -> Unit) {
  private val manager = context.getSystemService(Context.NSD_SERVICE) as NsdManager
  private val main = Handler(Looper.getMainLooper())
  private var closed = false
  private var desired: Map<String, String>? = txt
  private var advertised = txt
  private var registration: NsdManager.RegistrationListener? = null
  private var registered = false
  private var unregistering = false
  private val peers = LanResolveQueue<NsdServiceInfo>()
  private var resolving = false
  private val discovery = object : NsdManager.DiscoveryListener {
    override fun onDiscoveryStarted(type: String) {}
    override fun onDiscoveryStopped(type: String) {}
    override fun onStartDiscoveryFailed(type: String, code: Int) {}
    override fun onStopDiscoveryFailed(type: String, code: Int) {}
    override fun onServiceFound(info: NsdServiceInfo) { main.post {
      if (!closed && info.serviceName.startsWith("cindy-") && info.serviceName.length <= 128 && info.serviceName != "cindy-$id") {
        peers.found(info.serviceName, info); resolveNext()
      }
    } }
    override fun onServiceLost(info: NsdServiceInfo) { main.post { peers.lost(info.serviceName) } }
  }
  init {
    register()
    try { manager.discoverServices("_cindy-agentnet._udp.", NsdManager.PROTOCOL_DNS_SD, discovery) }
    catch (_: Exception) { close() }
  }
  fun update(txt: Map<String, String>) {
    if (closed) return
    desired = txt
    if (registered && advertised != desired) unregister() else register()
    peers.refresh()
    resolveNext()
  }
  fun withdraw() {
    desired = null
    unregister()
  }
  private fun register() {
    if (closed || registration != null) return
    advertised = desired ?: return
    val info = NsdServiceInfo().apply {
      serviceName = "cindy-$id"; serviceType = "_cindy-agentnet._udp."; setPort(this@AgentNetLan.port)
      advertised.forEach { (key, value) -> setAttribute(key, value) }
    }
    val listener = object : NsdManager.RegistrationListener {
      override fun onServiceRegistered(info: NsdServiceInfo) { main.post {
        if (registration === this) { registered = true; if (closed || advertised != desired) unregister() }
      } }
      override fun onRegistrationFailed(info: NsdServiceInfo, code: Int) { main.post {
        if (registration === this) { registration = null; registered = false; if (!closed && desired != null) main.postDelayed({ register() }, 1000) }
      } }
      override fun onServiceUnregistered(info: NsdServiceInfo) { main.post {
        if (registration === this) { registration = null; registered = false; unregistering = false; register() }
      } }
      override fun onUnregistrationFailed(info: NsdServiceInfo, code: Int) { main.post { unregistering = false } }
    }
    registration = listener
    try { manager.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener) }
    catch (_: Exception) { registration = null; registered = false }
  }
  private fun unregister() {
    val listener = registration ?: return
    if (!registered || unregistering) return
    unregistering = true
    try { manager.unregisterService(listener) } catch (_: Exception) { unregistering = false }
  }
  @Suppress("DEPRECATION")
  private fun resolveNext() {
    if (closed || resolving) return
    val (name, info) = peers.next() ?: return
    resolving = true
    val listener = object : NsdManager.ResolveListener {
      override fun onResolveFailed(service: NsdServiceInfo, code: Int) { main.post { resolving = false; resolveNext() } }
      override fun onServiceResolved(service: NsdServiceInfo) { main.post {
        if (!closed && peers.current(name, info)) deliver(service)
        resolving = false; resolveNext()
      } }
    }
    try { manager.resolveService(info, listener) } catch (_: Exception) { resolving = false; main.post { resolveNext() } }
  }
  @Suppress("DEPRECATION")
  private fun deliver(info: NsdServiceInfo) {
    val attributes = info.attributes
    if (attributes.size > 8 || info.port !in 1..65535 || attributes.any { it.key.length > 8 || it.value.size > 200
        || it.value.any { byte -> byte.toInt() !in 0..127 } }) return
    val txt = attributes.mapValues { String(it.value, Charsets.US_ASCII) }
    val addresses = if (Build.VERSION.SDK_INT >= 34) info.hostAddresses else listOfNotNull(info.host)
    emit(mapOf("id" to id, "port" to info.port, "addresses" to addresses.take(16).mapNotNull { it.hostAddress }, "txt" to txt))
  }
  fun close() {
    if (closed) return
    closed = true; desired = null; peers.clear()
    try { manager.stopServiceDiscovery(discovery) } catch (_: Exception) {}
    unregister()
  }
}
