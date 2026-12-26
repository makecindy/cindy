import ExpoModulesCore

public class CindyHtmlPreviewModule: Module {
  private var servers: [String: HtmlSnapshotServer] = [:]
  private var appServers: [String: HtmlSnapshotServer] = [:]
  private let queue = DispatchQueue(label: "cindy.html-preview")
  private var foreground = true

  public func definition() -> ModuleDefinition {
    Name("CindyHtmlPreview")
    Events("resourceRequest", "resourceClosed", "previewLost")
    Constant("appHostAvailable") { true }
    Constant("retainsPreviewOnBackground") { true }
    View(HtmlAppHost.self) {
      ViewName("AppHost")
      Prop("surfaceId") { (view, id: String) in view.surfaceId = id }
    }
    View(HtmlAppSlot.self) {
      ViewName("AppSlot")
      Prop("surfaceId") { (view, id: String) in view.surfaceId = id }
    }
    AsyncFunction("startApp") { (root: String, entry: String, token: String, csp: String, files: [[String]], promise: Promise) in
      do {
        guard self.foreground, self.appServers.count < 16, self.appServers[token] == nil,
          let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
          URL(fileURLWithPath: root).resolvingSymlinksInPath().path.hasPrefix(cache.appendingPathComponent("mcp-apps").resolvingSymlinksInPath().path + "/")
        else { throw HtmlSnapshotServer.Failure.invalid }
        let server = try HtmlSnapshotServer(root: root, entry: entry, token: token, csp: csp, files: files, queue: self.queue)
        self.appServers[token] = server
        server.start { result in
          switch result {
          case .success(let url): promise.resolve(url)
          case .failure:
            self.appServers.removeValue(forKey: token)?.stop()
            promise.reject("HTML_PREVIEW_START_FAILED", "Unable to start App resource")
          }
        }
      } catch { promise.reject("HTML_PREVIEW_START_FAILED", "Unable to start App resource") }
    }.runOnQueue(queue)
    AsyncFunction("start") { (root: String, entry: String, token: String, csp: String, files: [[String]], promise: Promise) in
      do {
        guard self.foreground, self.servers.count < 4, self.servers[token] == nil,
          let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
          URL(fileURLWithPath: root).resolvingSymlinksInPath().path.hasPrefix(cache.resolvingSymlinksInPath().path + "/")
        else { throw HtmlSnapshotServer.Failure.invalid }
        let server = try HtmlSnapshotServer(root: root, entry: entry, token: token, csp: csp, files: files, queue: self.queue)
        self.startPreview(server, token: token, promise: promise)
      } catch { promise.reject("HTML_PREVIEW_START_FAILED", "Unable to start HTML preview") }
    }.runOnQueue(queue)
    AsyncFunction("startOnDemand") { (root: String, entry: String, token: String, csp: String, promise: Promise) in
      do {
        guard self.foreground, self.servers.count < 4, self.servers[token] == nil,
          let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
          URL(fileURLWithPath: root).resolvingSymlinksInPath().path.hasPrefix(cache.resolvingSymlinksInPath().path + "/")
        else { throw HtmlSnapshotServer.Failure.invalid }
        let server = try HtmlSnapshotServer(root: root, entry: entry, token: token, csp: csp, files: [], queue: self.queue,
          onRequest: { [weak self] id, path in self?.sendEvent("resourceRequest", ["token": token, "id": id, "path": path]) },
          onClose: { [weak self] id in self?.sendEvent("resourceClosed", ["token": token, "id": id]) })
        self.startPreview(server, token: token, promise: promise)
      } catch { promise.reject("HTML_PREVIEW_START_FAILED", "Unable to start HTML preview") }
    }.runOnQueue(queue)
    AsyncFunction("resolveRequest") { (token: String, id: String, filename: String, mime: String, status: Int) -> Bool in
      self.servers[token]?.resolve(id, filename: filename, mime: mime, status: status) ?? false
    }.runOnQueue(queue)
    AsyncFunction("stop") { (token: String) in
      self.servers.removeValue(forKey: token)?.stop()
      self.appServers.removeValue(forKey: token)?.stop()
    }.runOnQueue(queue)
    OnAppEntersBackground { self.queue.async {
      self.foreground = false
      self.servers.values.forEach { $0.setPaused(true) }
      let tokens = Array(self.appServers.keys)
      self.queue.asyncAfter(deadline: .now() + 1) {
        for token in tokens { self.appServers.removeValue(forKey: token)?.stop() }
      }
    } }
    OnAppEntersForeground { self.queue.async {
      self.foreground = true
      Array(self.servers.values).forEach { $0.setPaused(false) }
    } }
    OnDestroy { self.queue.async { self.stopAll() } }
  }

  private func startPreview(_ server: HtmlSnapshotServer, token: String, promise: Promise) {
    servers[token] = server
    server.start { result in
      switch result {
      case .success(let url):
        server.onLost = { [weak self] in
          self?.servers.removeValue(forKey: token)
          self?.sendEvent("previewLost", ["token": token])
        }
        promise.resolve(url)
      case .failure:
        self.servers.removeValue(forKey: token)?.stop()
        promise.reject("HTML_PREVIEW_START_FAILED", "Unable to start HTML preview")
      }
    }
  }

  private func stopAll() {
    let active = Array(servers.values) + Array(appServers.values)
    servers.removeAll()
    appServers.removeAll()
    active.forEach { $0.stop() }
  }
}
