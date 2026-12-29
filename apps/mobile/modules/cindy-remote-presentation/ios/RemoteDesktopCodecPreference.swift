import WebRTC

enum RemoteDesktopCodecPreference {
  static func hardwareFirst(_ codecs: [RTCRtpCodecCapability]) -> [RTCRtpCodecCapability] {
    func rank(_ codec: RTCRtpCodecCapability) -> Int {
      if codec.name.caseInsensitiveCompare("H265") == .orderedSame { return 0 }
      if codec.name.caseInsensitiveCompare("H264") == .orderedSame {
        return codec.parameters["packetization-mode"] == "1" ? 1 : 2
      }
      return 3
    }
    return codecs.enumerated()
      .sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }
      .map(\.element)
  }

  @discardableResult
  static func apply(to transceiver: RTCRtpTransceiver?, capabilities: [RTCRtpCodecCapability]) -> Bool {
    guard let transceiver,
          capabilities.contains(where: {
            $0.name.caseInsensitiveCompare("H265") == .orderedSame ||
              $0.name.caseInsensitiveCompare("H264") == .orderedSame
          })
    else { return false }
    do { try transceiver.setCodecPreferences(hardwareFirst(capabilities), error: ()); return true }
    catch { return false }
  }
}
