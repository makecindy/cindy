import CryptoKit
import Darwin
import Foundation
import Network
import ExpoModulesCore
import CindyAgentNetNative

public final class CindyAgentNetModule: Module {
  private static let maxMediaEncryptBytes = 1024 * 1024
  private static let maxMediaFileBytes: Int64 = 2 * 1024 * 1024 * 1024
  private static let maxHashFileBytes: Int64 = 9_007_199_254_740_991
  private static let maxHashBytes = 16 * 1024 * 1024
  private static let sha256FileChunkBytes = 256 * 1024
  private let queue = DispatchQueue(label: "cindy.agent-net.native")
  private let networkMonitor = NWPathMonitor()
  private var handles: [String: OpaquePointer] = [:]
  private var destroyed = false
  private final class Pump {
    private let waiter: OpaquePointer
    private let condition = NSCondition()
    private var work = false
    private var closed = false
    init(waiter: OpaquePointer) { self.waiter = waiter }
    var isClosed: Bool { condition.lock(); defer { condition.unlock() }; return closed }
    func close() { condition.lock(); closed = true; condition.broadcast(); condition.unlock() }
    func run(_ turn: () -> Int64) {
      var waitMs: Int64 = 0
      while !isClosed {
        if waitMs > 0 { _ = cindy_agent_net_wait(waiter, UInt32(waitMs)) }
        let state = turn()
        if state < 0 { break }
        if state & 1 == 1 { condition.lock(); work = true; condition.broadcast(); condition.unlock() }
        waitMs = max(1, min(250, state >> 1))
      }
      close()
      cindy_agent_net_waiter_free(waiter)
    }
    func nextWork(_ maxMs: Int) -> Bool {
      condition.lock(); defer { condition.unlock() }
      if !work && !closed { _ = condition.wait(until: Date().addingTimeInterval(Double(max(1, min(maxMs, 60_000))) / 1000)) }
      let had = work
      work = false
      return had
    }
    func kick() { condition.lock(); work = true; condition.broadcast(); condition.unlock() }
  }
  private final class HashCancelFlag {
    private let lock = NSLock()
    private var started = false
    private var cancelled = false
    func tryStart() -> Bool {
      lock.lock(); defer { lock.unlock() }
      if started || cancelled { return false }
      started = true
      return true
    }
    func cancel() { lock.lock(); cancelled = true; lock.unlock() }
    var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelled }
  }
  private var hashTasks: [String: HashCancelFlag] = [:]
  private var hashTasksClosed = false
  private let hashTasksLock = NSLock()
  private var pumps: [String: Pump] = [:]
  private let pumpLock = NSLock()
  private func pump(_ id: String) -> Pump? { pumpLock.lock(); defer { pumpLock.unlock() }; return pumps[id] }
  private func setPump(_ id: String, _ value: Pump?) -> Pump? {
    pumpLock.lock(); defer { pumpLock.unlock() }
    let previous = pumps[id]
    pumps[id] = value
    return previous
  }
  private let waitQueue = DispatchQueue(label: "cindy.agent-net.native.wait", attributes: .concurrent)
  private var lan: [String: AgentNetLan] = [:]

  public func definition() -> ModuleDefinition {
    Name("CindyAgentNet")
    Function("beginNotificationScope") { () -> String in AgentNetNotifications.begin() }
    Function("notificationScope") { () -> String? in AgentNetNotifications.activeScope() }
    Function("openNotification") { (link: String) -> String? in
      guard let value = AgentNetNotifications.open(link), let bytes = try? JSONSerialization.data(withJSONObject: value) else { return nil }
      return String(data: bytes, encoding: .utf8)
    }
    AsyncFunction("configureNotifications") { (ticket: String, raw: String) throws in
      try AgentNetNotifications.configure(ticket, raw: raw)
    }.runOnQueue(queue)
    OnCreate { self.networkMonitor.start(queue: self.waitQueue) }
    Function("networkInterfaceType") { () -> String? in AgentNetPathType.current(self.networkMonitor.currentPath) }
    Events("onLanService")
    AsyncFunction("startLan") { (port: Int, raw: String) throws -> String in
      guard port > 0, port <= 65535, self.lan.count < 8 else { throw self.failure("AGENT_NET_DISCOVERY_LIMIT") }
      let txt = try self.lanText(raw), id = UUID().uuidString
      self.lan[id] = AgentNetLan(id: id, port: port, txt: txt) { [weak self] value in self?.sendEvent("onLanService", value) }
      return id
    }.runOnQueue(.main)
    AsyncFunction("updateLan") { (id: String, raw: String) throws in self.lan[id]?.update(try self.lanText(raw)) }.runOnQueue(.main)
    AsyncFunction("stopLan") { (id: String) in self.lan.removeValue(forKey: id)?.close() }.runOnQueue(.main)
    AsyncFunction("localIpAddresses") { () -> [String] in
      Self.enumerateLocalIpAddresses()
    }.runOnQueue(waitQueue)
    AsyncFunction("resolveHost") { (host: String, promise: Promise) in
      self.waitQueue.async { promise.resolve(Self.resolveIpv4Host(host)) }
    }
    AsyncFunction("create") { (options: String) throws -> String in
      guard !self.destroyed, self.handles.count < 16 else { throw self.failure("AGENT_NET_ENGINE_LIMIT") }
      let data = try self.input(options)
      let handle = data.withUnsafeBytes { raw in
        cindy_agent_net_create(raw.bindMemory(to: UInt8.self).baseAddress, raw.count)
      }
      guard let handle else { throw self.failure("AGENT_NET_CREATE_FAILED") }
      let id = UUID().uuidString
      self.handles[id] = handle
      return id
    }.runOnQueue(queue)
    AsyncFunction("command") { (id: String, command: String) throws -> String in
      guard !self.destroyed, let handle = self.handles[id] else { throw self.failure("AGENT_NET_ENGINE_CLOSED") }
      let data = try self.input(command)
      let result = data.withUnsafeBytes { raw in
        cindy_agent_net_command(handle, raw.bindMemory(to: UInt8.self).baseAddress, raw.count)
      }
      guard let result else { throw self.failure("AGENT_NET_COMMAND_FAILED") }
      defer { cindy_agent_net_free_string(result) }
      return String(cString: result)
    }.runOnQueue(queue)
    AsyncFunction("wait") { (id: String, maxMs: Int, promise: Promise) in
      self.waitQueue.async { promise.resolve(self.waitForWork(id, maxMs)) }
    }
    AsyncFunction("io") { (id: String, input: Data, waitMs: Int, kick: Bool, promise: Promise) in
      let run = {
        do { promise.resolve(try self.io(id, input, kick: kick)) }
        catch { promise.reject(error) }
      }
      if waitMs > 0 {
        self.waitQueue.async {
          if self.waitForWork(id, waitMs) { self.queue.async(execute: run) } else { promise.resolve(Data()) }
        }
      } else { self.queue.async(execute: run) }
    }
    AsyncFunction("mediaEncryptBytes") { (id: String, sessionId: Int, data: Data, promise: Promise) in
      self.waitQueue.async {
        do { promise.resolve(try self.mediaEncryptPlain(id, sessionId: sessionId, plain: data)) }
        catch { promise.reject(error) }
      }
    }
    AsyncFunction("mediaEncryptFileChunk") { (id: String, sessionId: Int, uri: String, offset: Double, length: Int, promise: Promise) in
      self.waitQueue.async {
        do {
          let plain = try self.readFileSlice(uri, offset: offset, length: length)
          promise.resolve(try self.mediaEncryptPlain(id, sessionId: sessionId, plain: plain))
        } catch { promise.reject(error) }
      }
    }
    AsyncFunction("sha256File") { (uri: String, expectedSize: Double, promise: Promise) in
      self.waitQueue.async {
        do { promise.resolve(try self.hashFileSha256(uri, expectedSize: expectedSize)) }
        catch { promise.reject(error) }
      }
    }
    Function("beginSha256File") { () throws -> String in
      let taskId = UUID().uuidString
      let flag = HashCancelFlag()
      self.hashTasksLock.lock()
      defer { self.hashTasksLock.unlock() }
      if self.hashTasksClosed { throw self.failure("AGENT_NET_HASH_CANCELLED") }
      self.hashTasks[taskId] = flag
      return taskId
    }
    AsyncFunction("sha256FileCancellable") { (taskId: String, uri: String, expectedSize: Double, promise: Promise) in
      self.hashTasksLock.lock()
      let flag = self.hashTasksClosed ? nil : self.hashTasks[taskId]
      let accepted = flag?.tryStart() ?? false
      if !accepted, let flag, self.hashTasks[taskId] === flag {
        self.hashTasks.removeValue(forKey: taskId)
      }
      self.hashTasksLock.unlock()
      guard accepted, let flag else {
        promise.reject(self.failure("AGENT_NET_HASH_CANCELLED"))
        return
      }
      self.waitQueue.async {
        defer {
          self.hashTasksLock.lock()
          if self.hashTasks[taskId] === flag { self.hashTasks.removeValue(forKey: taskId) }
          self.hashTasksLock.unlock()
        }
        do { promise.resolve(try self.hashFileSha256(uri, expectedSize: expectedSize, cancelFlag: flag)) }
        catch { promise.reject(error) }
      }
    }
    Function("cancelSha256File") { (taskId: String) -> Void in
      self.hashTasksLock.lock()
      let flag = self.hashTasks.removeValue(forKey: taskId)
      self.hashTasksLock.unlock()
      flag?.cancel()
    }
    AsyncFunction("sha256Bytes") { (data: Data, promise: Promise) in
      self.waitQueue.async {
        do { promise.resolve(try self.hashSha256Bytes(data)) }
        catch { promise.reject(error) }
      }
    }
    AsyncFunction("md5Bytes") { (data: Data, promise: Promise) in
      self.waitQueue.async {
        do { promise.resolve(try self.hashMd5Bytes(data)) }
        catch { promise.reject(error) }
      }
    }
    Function("kick") { (id: String) -> Void in _ = self.pump(id)?.kick() }
    AsyncFunction("destroy") { (id: String) in
      self.setPump(id, nil)?.close()
      if let handle = self.handles.removeValue(forKey: id) { cindy_agent_net_destroy(handle) }
    }.runOnQueue(queue)
    OnDestroy {
      self.networkMonitor.cancel()
      DispatchQueue.main.async {
        self.lan.values.forEach { $0.close() }; self.lan.removeAll()
      }
      self.queue.async {
        self.destroyed = true
        self.hashTasksLock.lock()
        self.hashTasksClosed = true
        let activeHashes = Array(self.hashTasks.values)
        self.hashTasks.removeAll()
        self.hashTasksLock.unlock()
        activeHashes.forEach { $0.cancel() }
        self.pumpLock.lock()
        let running = self.pumps.values
        self.pumps.removeAll()
        self.pumpLock.unlock()
        running.forEach { $0.close() }
        let active = self.handles.values
        self.handles.removeAll()
        active.forEach { cindy_agent_net_destroy($0) }
      }
    }
  }
  private func waitForWork(_ id: String, _ maxMs: Int) -> Bool {
    var ready = false
    let pump: Pump? = queue.sync {
      guard !self.destroyed, let handle = self.handles[id] else { return nil }
      let state = cindy_agent_net_pump(handle)
      if state < 0 { return nil }
      ready = state & 1 == 1
      if let existing = self.pump(id), !existing.isClosed { return existing }
      guard let waiter = cindy_agent_net_waiter(handle) else { return nil }
      let created = Pump(waiter: waiter)
      _ = self.setPump(id, created)
      let thread = Thread { [weak self] in
        created.run {
          guard let self else { return -1 }
          return self.queue.sync { () -> Int64 in
            guard !self.destroyed, !created.isClosed, let handle = self.handles[id] else { return -1 }
            return cindy_agent_net_pump(handle)
          }
        }
      }
      thread.name = "cindy-agent-net-pump"
      thread.start()
      return created
    }
    if ready { return true }
    return pump?.nextWork(maxMs) ?? false
  }
  private func io(_ id: String, _ input: Data, kick: Bool) throws -> Data {
    guard !destroyed, let handle = handles[id] else { throw failure("AGENT_NET_ENGINE_CLOSED") }
    guard !input.isEmpty, input.count <= 4 * 1024 * 1024 else { throw failure("AGENT_NET_COMMAND_TOO_LARGE") }
    var length = 0
    let result = input.withUnsafeBytes { raw in
      cindy_agent_net_io(handle, raw.bindMemory(to: UInt8.self).baseAddress, raw.count, &length)
    }
    guard let result else { throw failure("AGENT_NET_COMMAND_FAILED") }
    defer { cindy_agent_net_free_bytes(result, length) }
    let output = Data(bytes: result, count: length)
    if kick {
      let state = cindy_agent_net_pump(handle)
      if state >= 0 && state & 1 == 1 { pump(id)?.kick() }
    }
    return output
  }
  private func input(_ value: String) throws -> Data {
    guard let data = value.data(using: .utf8), data.count <= 2 * 1024 * 1024 else { throw failure("AGENT_NET_COMMAND_TOO_LARGE") }
    return data
  }
  private func lanText(_ value: String) throws -> [String: Data] {
    guard value.utf8.count <= 2048, let raw = value.data(using: .utf8),
          let txt = try JSONSerialization.jsonObject(with: raw) as? [String: String], txt.count <= 8,
          txt.allSatisfy({ $0.key.utf8.count <= 8 && $0.value.utf8.count <= 200 && $0.value.data(using: .ascii) != nil })
    else { throw failure("AGENT_NET_INVALID_DISCOVERY_RECORD") }
    return txt.mapValues { Data($0.utf8) }
  }
  private func failure(_ code: String) -> NSError {
    NSError(domain: "CindyAgentNet", code: 1, userInfo: [NSLocalizedDescriptionKey: code])
  }
  private func mediaEncryptPlain(_ id: String, sessionId: Int, plain: Data) throws -> Data {
    guard sessionId > 0, sessionId <= Int(UInt32.max), !plain.isEmpty, plain.count <= Self.maxMediaEncryptBytes else {
      throw failure("INVALID_MEDIA_CHUNK")
    }
    let encoded = Self.base64UrlEncode(plain)
    let commandData = Data("{\"op\":\"mediaEncrypt\",\"id\":\(sessionId),\"data\":\"\(encoded)\"}".utf8)
    guard commandData.count <= 2 * 1024 * 1024 else { throw failure("AGENT_NET_COMMAND_TOO_LARGE") }
    let rawJson: String = try self.queue.sync {
      guard !self.destroyed, let handle = self.handles[id] else { throw self.failure("AGENT_NET_ENGINE_CLOSED") }
      let result = commandData.withUnsafeBytes { raw in
        cindy_agent_net_command(handle, raw.bindMemory(to: UInt8.self).baseAddress, raw.count)
      }
      guard let result else { throw self.failure("AGENT_NET_COMMAND_FAILED") }
      defer { cindy_agent_net_free_string(result) }
      return String(cString: result)
    }
    guard let responseData = rawJson.data(using: .utf8),
          let object = try JSONSerialization.jsonObject(with: responseData) as? [String: Any]
    else { throw failure("AGENT_NET_COMMAND_FAILED") }
    guard (object["ok"] as? Bool) == true else {
      let code = (object["code"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "AGENT_NET_NATIVE_COMMAND_FAILED"
      throw failure(code)
    }
    guard let value = object["value"] as? String, !value.isEmpty,
          let cipher = Self.base64UrlDecode(value)
    else { throw failure("INVALID_MEDIA_CHUNK") }
    return cipher
  }
  private func readFileSlice(_ rawUri: String, offset: Double, length: Int) throws -> Data {
    guard offset.isFinite, offset >= 0, offset.rounded() == offset, offset <= Double(Self.maxMediaFileBytes),
          length > 0, length <= Self.maxMediaEncryptBytes
    else { throw failure("INVALID_MEDIA_CHUNK") }
    guard let url = Self.parseFileUrl(rawUri) else { throw failure("AGENT_NET_INVALID_FILE_URI") }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let start = UInt64(offset)
    let fileSize = try handle.seekToEnd()
    guard start <= fileSize, fileSize - start >= UInt64(length) else {
      throw failure("MEDIA_SOURCE_CHANGED")
    }
    try handle.seek(toOffset: start)
    var plain = Data()
    plain.reserveCapacity(length)
    while plain.count < length {
      guard let chunk = try handle.read(upToCount: length - plain.count), !chunk.isEmpty else {
        break
      }
      plain.append(chunk)
    }
    guard plain.count == length else { throw failure("MEDIA_SOURCE_CHANGED") }
    return plain
  }
  private func hashFileSha256(_ rawUri: String, expectedSize: Double, cancelFlag: HashCancelFlag? = nil) throws -> [String: Any] {
    if cancelFlag?.isCancelled == true { throw failure("AGENT_NET_HASH_CANCELLED") }
    guard expectedSize.isFinite, expectedSize > 0, expectedSize.rounded() == expectedSize,
          expectedSize <= Double(Self.maxHashFileBytes)
    else { throw failure("AGENT_NET_INVALID_FILE_SIZE") }
    guard let url = Self.parseFileUrl(rawUri) else { throw failure("AGENT_NET_INVALID_FILE_URI") }
    let targetSize = Int64(expectedSize)
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    var totalRead: Int64 = 0
    while totalRead < targetSize {
      if cancelFlag?.isCancelled == true { throw failure("AGENT_NET_HASH_CANCELLED") }
      let toRead = Int(min(Int64(Self.sha256FileChunkBytes), targetSize - totalRead))
      let bytesRead: Int = try autoreleasepool {
        guard let chunk = try handle.read(upToCount: toRead), !chunk.isEmpty else { return 0 }
        hasher.update(data: chunk)
        return chunk.count
      }
      if bytesRead == 0 { break }
      totalRead += Int64(bytesRead)
    }
    if cancelFlag?.isCancelled == true { throw failure("AGENT_NET_HASH_CANCELLED") }
    let digest = hasher.finalize()
    let hex = digest.map { String(format: "%02x", $0) }.joined()
    return ["sha256": hex, "bytesRead": Double(totalRead)]
  }
  private func hashSha256Bytes(_ data: Data) throws -> Data {
    guard data.count <= Self.maxHashBytes else { throw failure("AGENT_NET_COMMAND_TOO_LARGE") }
    return Data(SHA256.hash(data: data))
  }
  private func hashMd5Bytes(_ data: Data) throws -> Data {
    guard data.count <= Self.maxHashBytes else { throw failure("AGENT_NET_COMMAND_TOO_LARGE") }
    return Data(Insecure.MD5.hash(data: data))
  }
  private static func parseFileUrl(_ raw: String) -> URL? {
    guard raw.hasPrefix("file://"), let url = URL(string: raw), url.isFileURL, !url.path.isEmpty else { return nil }
    return url
  }
  private static func base64UrlEncode(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
  private static func base64UrlDecode(_ value: String) -> Data? {
    var base64 = value
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    let remainder = base64.count % 4
    if remainder == 1 { return nil }
    if remainder > 0 { base64.append(String(repeating: "=", count: 4 - remainder)) }
    return Data(base64Encoded: base64)
  }
  private static func enumerateLocalIpAddresses() -> [String] {
    var ifaddr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return [] }
    defer { freeifaddrs(first) }
    var results: [String] = []
    var seen = Set<String>()
    var ptr: UnsafeMutablePointer<ifaddrs>? = first
    while let current = ptr {
      defer { ptr = current.pointee.ifa_next }
      let flags = current.pointee.ifa_flags
      guard (flags & UInt32(IFF_UP)) != 0, (flags & UInt32(IFF_LOOPBACK)) == 0,
            let sa = current.pointee.ifa_addr else { continue }
      let ifName = current.pointee.ifa_name.map { String(cString: $0).lowercased() } ?? ""
      guard !isIgnoredLocalInterface(ifName) else { continue }
      let family = Int32(sa.pointee.sa_family)
      guard family == AF_INET || family == AF_INET6 else { continue }
      var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      guard getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
      let raw = String(cString: host)
      let ip = raw.split(separator: "%", maxSplits: 1).first.map(String.init) ?? raw
      guard isUsableLocalCandidate(ip, ipv6: family == AF_INET6, ifName: ifName), seen.insert(ip).inserted else { continue }
      results.append(ip)
      if results.count >= 16 { break }
    }
    return results
  }
  private static func isIgnoredLocalInterface(_ name: String) -> Bool {
    name.hasPrefix("awdl") || name.hasPrefix("llw") || name.hasPrefix("anpi") || name.hasPrefix("anri")
  }
  private static func isIpv6Ula(_ lower: String) -> Bool {
    guard lower.count >= 3 else { return false }
    let first = lower.split(separator: ":", maxSplits: 1).first ?? ""
    return first.count == 4 && (first.hasPrefix("fc") || first.hasPrefix("fd"))
  }
  private static func isUsableLocalCandidate(_ ip: String, ipv6: Bool, ifName: String) -> Bool {
    if ip.isEmpty { return false }
    if !ipv6 {
      return ip != "0.0.0.0" && !ip.hasPrefix("127.") && !ip.hasPrefix("169.254.")
    }
    let lower = ip.lowercased()
    if lower == "::" || lower == "::1" || lower.hasPrefix("::ffff:") || lower.hasPrefix("ff") { return false }
    if lower.hasPrefix("fe8") || lower.hasPrefix("fe9") || lower.hasPrefix("fea") || lower.hasPrefix("feb") { return false }
    if (ifName.hasPrefix("utun") || ifName.hasPrefix("tun") || ifName.hasPrefix("ipsec")) && isIpv6Ula(lower) { return false }
    return true
  }
  private static func resolveIpv4Host(_ host: String) -> String? {
    guard !host.isEmpty, host.utf8.count <= 253 else { return nil }
    var hints = addrinfo()
    hints.ai_family = AF_INET
    hints.ai_socktype = SOCK_DGRAM
    var res: UnsafeMutablePointer<addrinfo>?
    guard getaddrinfo(host, nil, &hints, &res) == 0, let first = res else { return nil }
    defer { freeaddrinfo(first) }
    var ptr: UnsafeMutablePointer<addrinfo>? = first
    while let current = ptr {
      defer { ptr = current.pointee.ai_next }
      guard let sa = current.pointee.ai_addr, Int32(sa.pointee.sa_family) == AF_INET else { continue }
      var buf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &buf, socklen_t(buf.count), nil, 0, NI_NUMERICHOST) == 0 {
        let resolved = String(cString: buf)
        if !resolved.isEmpty { return resolved }
      }
    }
    return nil
  }
}
