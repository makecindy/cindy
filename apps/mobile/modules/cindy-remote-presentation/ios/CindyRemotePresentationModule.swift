import ExpoModulesCore
import UIKit
import AVFoundation
import AudioToolbox
import UniformTypeIdentifiers
import WebRTC

public class CindyRemotePresentationModule: Module {
  private var previousAudio: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
  private lazy var keyboardFeedback = RemoteKeyboardFeedback()
  private lazy var agentNetRtc = AgentNetRtcBridge { [weak self] event in self?.sendEvent("onAgentNetRtc", event) }
  public func definition() -> ModuleDefinition {
    Name("CindyRemotePresentation")
    Events("onAgentNetRtc")
    AsyncFunction("rtcOffer") { (id: String, servers: [[String: Any]], promise: Promise) in
      self.agentNetRtc.offer(id, servers) { sdp in
        if let sdp { promise.resolve(sdp) } else { promise.reject("RTC_OFFER_FAILED", "RTC offer unavailable") }
      }
    }.runOnQueue(agentNetRtc.queue)
    AsyncFunction("rtcOfferWithPolicy") { (id: String, servers: [[String: Any]], iceTransportPolicy: String, promise: Promise) in
      self.agentNetRtc.offer(id, servers, iceTransportPolicy) { sdp in
        if let sdp { promise.resolve(sdp) } else { promise.reject("RTC_OFFER_FAILED", "RTC offer unavailable") }
      }
    }.runOnQueue(agentNetRtc.queue)
    AsyncFunction("rtcAnswer") { (id: String, sdp: String, promise: Promise) in
      self.agentNetRtc.answer(id, sdp) { ok in
        if ok { promise.resolve() } else { promise.reject("RTC_ANSWER_FAILED", "RTC answer unavailable") }
      }
    }.runOnQueue(agentNetRtc.queue)
    Function("rtcSend") { (id: String, frame: Data) -> Bool in
      self.agentNetRtc.send(id, frame)
    }
    Function("rtcClose") { (id: String) in self.agentNetRtc.close(id) }
    Function("rtcSuspend") { (scope: String) in self.agentNetRtc.suspend(scope) }
    Function("rtcSetUploadState") { (id: String, state: String) -> Bool in
      self.agentNetRtc.setUploadState(id, state)
    }
    Function("thermalState") { () -> String in
      switch ProcessInfo.processInfo.thermalState {
      case .nominal: return "nominal"
      case .fair: return "fair"
      case .serious: return "serious"
      case .critical: return "critical"
      @unknown default: return "unknown"
      }
    }
    OnAppEntersBackground { self.agentNetRtc.setBackground(true) }
    OnAppEntersForeground { self.agentNetRtc.setBackground(false) }
    OnDestroy { self.agentNetRtc.suspend() }
    AsyncFunction("keyFeedback") {
      guard UIApplication.shared.applicationState == .active else { return }
      self.keyboardFeedback.play()
    }.runOnQueue(.main)
    AsyncFunction("keyFeedbackForSkin") { (skin: String, code: String) in
      guard UIApplication.shared.applicationState == .active else { return }
      self.keyboardFeedback.play(skin: skin, code: code)
    }.runOnQueue(.main)
    AsyncFunction("clipboardVersion") { () -> String in
      try RemoteClipboard.foreground()
      return String(UIPasteboard.general.changeCount)
    }.runOnQueue(.main)
    AsyncFunction("syncClipboard") { (json: String, version: String) -> String in
      try RemoteClipboard.foreground()
      guard String(UIPasteboard.general.changeCount) == version else {
        throw RemoteClipboard.failure("CLIPBOARD_CHANGED")
      }
      try RemoteClipboard.write(json, expectedVersion: version)
      return String(UIPasteboard.general.changeCount)
    }.runOnQueue(.main)
    Constants(["nativeVideo": true])
    View(RemoteDesktopVideoView.self) {
      Events("onMessage")
      Prop("inlineVisible") { (view: RemoteDesktopVideoView, visible: Bool) in
        view.inlineVisible = visible
      }
      AsyncFunction("receive") { (view: RemoteDesktopVideoView, message: [String: Any]) in
        view.receive(message)
      }
      AsyncFunction("sendInput") { (view: RemoteDesktopVideoView, message: [String: Any]) -> Bool in
        view.sendInput(message)
      }
      AsyncFunction("sendRequest") { (view: RemoteDesktopVideoView, message: [String: Any]) -> Bool in
        view.sendRequest(message)
      }
    }
    AsyncFunction("readClipboard") { () -> String in
      try RemoteClipboard.read()
    }.runOnQueue(.main)
    AsyncFunction("writeClipboard") { (json: String) in
      try RemoteClipboard.write(json)
    }.runOnQueue(.main)
    AsyncFunction("rotate") { (landscape: Bool, promise: Promise) in
      guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
        .first(where: { $0.activationState == .foregroundActive }) else {
        promise.reject("NO_SCENE", "No active screen"); return
      }
      scene.windows.first(where: { $0.isKeyWindow })?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
      var settled = false
      scene.requestGeometryUpdate(.iOS(interfaceOrientations: landscape ? .landscapeRight : .portrait)) { error in
        if !settled { settled = true; promise.reject("ROTATION_FAILED", error.localizedDescription) }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
        if !settled {
          settled = true
          if scene.interfaceOrientation.isLandscape == landscape { promise.resolve(nil) }
          else { promise.reject("ROTATION_FAILED", "Screen orientation did not change") }
        }
      }
    }.runOnQueue(.main)
    AsyncFunction("playback") { (enabled: Bool) in
      let session = AVAudioSession.sharedInstance()
      if enabled {
        if self.previousAudio == nil { self.previousAudio = (session.category, session.mode, session.categoryOptions) }
        let configuration = RTCAudioSessionConfiguration()
        configuration.category = AVAudioSession.Category.playback.rawValue
        configuration.mode = AVAudioSession.Mode.moviePlayback.rawValue
        configuration.categoryOptions = [.mixWithOthers]
        RTCAudioSessionConfiguration.setWebRTC(configuration)
        try session.setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
        try session.setActive(true)
      } else if let previous = self.previousAudio {
        if session.category == .playback && session.mode == .moviePlayback
          && session.categoryOptions == [.mixWithOthers] {
          try session.setActive(false, options: .notifyOthersOnDeactivation)
          try session.setCategory(previous.0, mode: previous.1, options: previous.2)
        }
        self.previousAudio = nil
      }
    }.runOnQueue(.main)
  }
}

private final class RemoteKeyboardFeedback {
  private let impact = UIImpactFeedbackGenerator(style: .light)
  private var sounds: [String: SystemSoundID] = [:]

  init() {
    let bundleURL = Bundle.main.url(forResource: "CindyRemoteFeedback", withExtension: "bundle")
      ?? Bundle(for: CindyRemotePresentationModule.self)
        .url(forResource: "CindyRemoteFeedback", withExtension: "bundle")
    if let bundleURL, let bundle = Bundle(url: bundleURL) {
      for name in ["macbook-key", "macbook-space", "classic-key", "macii-key", "powerbook-key", "thinkpad-key"] {
        guard let url = bundle.url(forResource: name, withExtension: "wav") else { continue }
        var sound: SystemSoundID = 0
        if AudioServicesCreateSystemSoundID(url as CFURL, &sound) == noErr {
          sounds[name] = sound
        }
      }
    }
    impact.prepare()
  }

  func play(skin: String = "modern", code: String = "") {
    let name: String
    switch skin {
    case "classic", "compact", "edge": name = "classic-key"
    case "macii": name = "macii-key"
    case "powerbook": name = "powerbook-key"
    case "thinkpad": name = "thinkpad-key"
    default: name = code == "Space" ? "macbook-space" : "macbook-key"
    }
    if let sound = sounds[name] { AudioServicesPlaySystemSound(sound) }
    impact.impactOccurred()
    impact.prepare()
  }

  deinit {
    for sound in sounds.values { AudioServicesDisposeSystemSoundID(sound) }
  }
}

enum RemoteClipboard {
  static let limit = RemoteClipboardSize.limit
  static func failure(_ code: String) -> NSError {
    NSError(domain: "CindyClipboard", code: 1, userInfo: [NSLocalizedDescriptionKey: code])
  }
  static func foreground() throws {
    guard UIApplication.shared.applicationState == .active else { throw failure("DESKTOP_LEASE_EXPIRED") }
  }
  static func read() throws -> String {
    try foreground()
    let board = UIPasteboard.general
    let version = board.changeCount
    guard board.numberOfItems > 0 else { throw failure("CLIPBOARD_EMPTY") }
    guard board.numberOfItems == 1 else { throw failure("CLIPBOARD_UNSUPPORTED") }
    let mayHaveSupported =
      board.hasStrings || board.hasImages || board.hasURLs ||
      board.types.contains("public.html") || board.types.contains("public.rtf")
    guard mayHaveSupported else { throw failure("CLIPBOARD_UNSUPPORTED") }
    let items = board.items
    guard version == board.changeCount else { throw failure("CLIPBOARD_CHANGED") }
    guard !items.isEmpty else { throw failure("PASTE_DENIED") }
    guard items.count == 1 else { throw failure("CLIPBOARD_UNSUPPORTED") }
    let item = items[0]
    guard !item.isEmpty else { throw failure("PASTE_DENIED") }
    let image = board.hasImages ? board.image : nil
    if image == nil && item.keys.contains(where: { UTType($0)?.conforms(to: .fileURL) == true }) {
      throw failure("CLIPBOARD_UNSUPPORTED")
    }
    var result: [String: String] = [:]
    func string(_ type: String) throws -> String? {
      if let string = item[type] as? String {
        guard RemoteClipboardSize.accepts(string) else { throw failure("CLIPBOARD_TOO_LONG") }
        return string.isEmpty ? nil : string
      }
      if let data = item[type] as? Data {
        guard RemoteClipboardSize.acceptsUTF8Bytes(data) else { throw failure("CLIPBOARD_TOO_LONG") }
        guard let string = String(data: data, encoding: .utf8) else { throw failure("CLIPBOARD_UNSUPPORTED") }
        guard RemoteClipboardSize.accepts(string) else { throw failure("CLIPBOARD_TOO_LONG") }
        return string.isEmpty ? nil : string
      }
      return nil
    }
    for type in ["public.utf8-plain-text", "public.text", "public.plain-text"] {
      if let text = try string(type) { result["text"] = text; break }
    }
    result["html"] = try string("public.html")
    result["rtf"] = try string("public.rtf")
    if let raw = item["public.url"] {
      let url = (raw as? URL) ?? (raw as? String).flatMap(URL.init(string:))
      if let url = url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
        result["url"] = url.absoluteString
      } else if image == nil {
        throw failure("CLIPBOARD_UNSUPPORTED")
      }
    }
    if let image = image {
      guard (image.images?.count ?? 1) <= 1 else { throw failure("CLIPBOARD_UNSUPPORTED") }
      guard RemoteClipboardSize.acceptsImage(
        width: Double(image.size.width * image.scale), height: Double(image.size.height * image.scale)
      ) else {
        throw failure("CLIPBOARD_TOO_LONG")
      }
      if let bitmap = image.cgImage,
        !RemoteClipboardSize.acceptsImage(width: Double(bitmap.width), height: Double(bitmap.height)) {
        throw failure("CLIPBOARD_TOO_LONG")
      }
      guard let png = image.pngData() else { throw failure("CLIPBOARD_UNSUPPORTED") }
      guard png.count <= RemoteClipboardSize.imageBytes else { throw failure("CLIPBOARD_TOO_LONG") }
      result["png"] = png.base64EncodedString()
    }
    guard !result.isEmpty else { throw failure("CLIPBOARD_UNSUPPORTED") }
    try foreground()
    guard version == board.changeCount else { throw failure("CLIPBOARD_CHANGED") }
    let data = try JSONSerialization.data(withJSONObject: result)
    let json = String(data: data, encoding: .utf8)!
    guard RemoteClipboardSize.accepts(json) else { throw failure("CLIPBOARD_TOO_LONG") }
    return json
  }

  static func write(_ json: String, expectedVersion: String? = nil) throws {
    try foreground()
    guard RemoteClipboardSize.accepts(json) else { throw failure("CLIPBOARD_TOO_LONG") }
    guard let data = json.data(using: .utf8),
      let content = try JSONSerialization.jsonObject(with: data) as? [String: String],
      !content.isEmpty,
      content.keys.allSatisfy({ ["text", "html", "rtf", "url", "png"].contains($0) })
    else { throw failure("CLIPBOARD_UNSUPPORTED") }
    var item: [String: Any] = [:]
    if let text = content["text"] { item["public.utf8-plain-text"] = text }
    if let html = content["html"] { item["public.html"] = Data(html.utf8) }
    if let rtf = content["rtf"] { item["public.rtf"] = Data(rtf.utf8) }
    if let string = content["url"] {
      guard let url = URL(string: string), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else {
        throw failure("CLIPBOARD_UNSUPPORTED")
      }
      item["public.url"] = url
    }
    if let encoded = content["png"] {
      guard encoded.utf8.count <= ((RemoteClipboardSize.imageBytes + 2) / 3) * 4 else {
        throw failure("CLIPBOARD_TOO_LONG")
      }
      guard let png = Data(base64Encoded: encoded), png.count >= 24,
        Array(png.prefix(8)) == [137, 80, 78, 71, 13, 10, 26, 10] else { throw failure("CLIPBOARD_UNSUPPORTED") }
      guard png.count <= RemoteClipboardSize.imageBytes else { throw failure("CLIPBOARD_TOO_LONG") }
      let width = png[16..<20].reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
      let height = png[20..<24].reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
      guard RemoteClipboardSize.acceptsImage(width: Double(width), height: Double(height)) else {
        throw failure("CLIPBOARD_TOO_LONG")
      }
      guard UIImage(data: png) != nil else { throw failure("CLIPBOARD_UNSUPPORTED") }
      item["public.png"] = png
    }
    try foreground()
    if let expectedVersion = expectedVersion, String(UIPasteboard.general.changeCount) != expectedVersion {
      throw failure("CLIPBOARD_CHANGED")
    }
    UIPasteboard.general.setItems([item], options: [:])
  }
}
