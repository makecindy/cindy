import WebRTC

/// An iPhone decodes H.264 with VideoToolbox hardware; VP8, VP9 and AV1 are decoded in
/// software, which costs battery and heat during a long session and converts every frame
/// before display. Hosts answer in the viewer's offer order, so the viewer offers H.264
/// first (packetization-mode 1 before 0). Every other codec, including RTX, RED and FEC,
/// keeps its relative order: a host without H.264 negotiates exactly as before.
enum RemoteDesktopCodecPreference {
  static func hardwareFirst(_ codecs: [RTCRtpCodecCapability]) -> [RTCRtpCodecCapability] {
    func rank(_ codec: RTCRtpCodecCapability) -> Int {
      guard codec.name.caseInsensitiveCompare("H264") == .orderedSame else { return 2 }
      return codec.parameters["packetization-mode"] == "1" ? 0 : 1
    }
    return codecs.enumerated()
      .sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }
      .map(\.element)
  }

  /// Preferences are advisory: an engine that rejects them keeps its default offer.
  @discardableResult
  static func apply(to transceiver: RTCRtpTransceiver?, capabilities: [RTCRtpCodecCapability]) -> Bool {
    guard let transceiver, capabilities.contains(where: { $0.name.caseInsensitiveCompare("H264") == .orderedSame })
    else { return false }
    // The SDK keeps a deprecated non-throwing `setCodecPreferences(_:)`, so Swift imports the
    // error-reporting selector with a placeholder `error: ()` argument.
    do { try transceiver.setCodecPreferences(hardwareFirst(capabilities), error: ()); return true }
    catch { return false }
  }
}
