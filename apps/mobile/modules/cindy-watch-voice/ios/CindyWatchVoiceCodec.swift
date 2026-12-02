import Foundation

public enum CindyWatchVoiceConstants {
  public static let protocolVersion: UInt8 = 1
  public static let frameHeaderBytes = 24
  public static let maxItemIdBytes = 128
  public static let maxPayloadBytes = 16_000
  public static let maxPacketBytes = 16_384
  public static let magic0: UInt8 = 0x43 // 'C'
  public static let magic1: UInt8 = 0x57 // 'W'
}

public enum CindyWatchAudioDirection: UInt8, Sendable, Equatable {
  case uplink = 0
  case downlink = 1
}

public enum CindyWatchAudioCodec: UInt8, Sendable, Equatable {
  case pcm16 = 0
  case imaAdpcm = 1

  public var wireName: String {
    switch self {
    case .pcm16: return "pcm16"
    case .imaAdpcm: return "ima_adpcm"
    }
  }

  public init?(wireName: String) {
    switch wireName {
    case "pcm16": self = .pcm16
    case "ima_adpcm": self = .imaAdpcm
    default: return nil
    }
  }
}

public struct CindyWatchAudioFlags: OptionSet, Sendable, Equatable {
  public let rawValue: UInt8
  public init(rawValue: UInt8) { self.rawValue = rawValue }

  public static let speechActive = CindyWatchAudioFlags(rawValue: 0x01)
  public static let done = CindyWatchAudioFlags(rawValue: 0x02)
  public static let bargeIn = CindyWatchAudioFlags(rawValue: 0x04)
  public static let silenceDtx = CindyWatchAudioFlags(rawValue: 0x08)
}

public enum CindyWatchFrameError: Error, Equatable {
  case unsupportedVersion
  case invalidSampleRate
  case itemIdTooLong
  case payloadTooLarge
  case packetTooLarge
  case invalidPayloadAlignment
}

/// Binary audio frame for WatchConnectivity `sendMessageData`, matching
/// `apps/mobile/src/watch-voice/protocol.ts` byte-for-byte.
public struct CindyWatchAudioFrame: Sendable, Equatable {
  public let version: UInt8
  public let direction: CindyWatchAudioDirection
  public let codec: CindyWatchAudioCodec
  public let flags: CindyWatchAudioFlags
  public let sampleRate: UInt16
  public let seq: UInt32
  public let generation: UInt32
  public let timestampMs: UInt32
  public let itemId: String
  public let payload: Data

  public init(
    version: UInt8 = CindyWatchVoiceConstants.protocolVersion,
    direction: CindyWatchAudioDirection,
    codec: CindyWatchAudioCodec,
    flags: CindyWatchAudioFlags = [],
    sampleRate: UInt16,
    seq: UInt32,
    generation: UInt32,
    timestampMs: UInt32,
    itemId: String = "",
    payload: Data
  ) {
    self.version = version
    self.direction = direction
    self.codec = codec
    self.flags = flags
    self.sampleRate = sampleRate
    self.seq = seq
    self.generation = generation
    self.timestampMs = timestampMs
    self.itemId = itemId
    self.payload = payload
  }

  public func encode() throws -> Data {
    guard version == CindyWatchVoiceConstants.protocolVersion else {
      throw CindyWatchFrameError.unsupportedVersion
    }
    guard sampleRate >= 8_000 && sampleRate <= 48_000 else {
      throw CindyWatchFrameError.invalidSampleRate
    }
    let itemIdData = Data(itemId.utf8)
    guard itemIdData.count <= CindyWatchVoiceConstants.maxItemIdBytes else {
      throw CindyWatchFrameError.itemIdTooLong
    }
    guard payload.count <= CindyWatchVoiceConstants.maxPayloadBytes else {
      throw CindyWatchFrameError.payloadTooLarge
    }
    let isDtx = flags.contains(.silenceDtx)
    if codec == .pcm16 && payload.count % 2 != 0 {
      throw CindyWatchFrameError.invalidPayloadAlignment
    }
    if codec == .imaAdpcm && !isDtx && !payload.isEmpty && payload.count < 4 {
      throw CindyWatchFrameError.invalidPayloadAlignment
    }
    let total = CindyWatchVoiceConstants.frameHeaderBytes + itemIdData.count + payload.count
    guard total <= CindyWatchVoiceConstants.maxPacketBytes else {
      throw CindyWatchFrameError.packetTooLarge
    }

    var out = Data(capacity: total)
    out.append(CindyWatchVoiceConstants.magic0)
    out.append(CindyWatchVoiceConstants.magic1)
    out.append(version)
    out.append(direction.rawValue)
    out.append(codec.rawValue)
    out.append(flags.rawValue)
    appendBigEndian(sampleRate, to: &out)
    appendBigEndian(seq, to: &out)
    appendBigEndian(generation, to: &out)
    appendBigEndian(timestampMs, to: &out)
    appendBigEndian(UInt16(itemIdData.count), to: &out)
    appendBigEndian(UInt16(payload.count), to: &out)
    out.append(itemIdData)
    out.append(payload)
    return out
  }

  public static func decode(_ data: Data) -> CindyWatchAudioFrame? {
    guard data.count >= CindyWatchVoiceConstants.frameHeaderBytes,
          data.count <= CindyWatchVoiceConstants.maxPacketBytes else {
      return nil
    }
    let bytes = [UInt8](data)
    guard bytes[0] == CindyWatchVoiceConstants.magic0,
          bytes[1] == CindyWatchVoiceConstants.magic1,
          bytes[2] == CindyWatchVoiceConstants.protocolVersion,
          let direction = CindyWatchAudioDirection(rawValue: bytes[3]),
          let codec = CindyWatchAudioCodec(rawValue: bytes[4]) else {
      return nil
    }
    let flags = CindyWatchAudioFlags(rawValue: bytes[5])
    let sampleRate = readBigEndianUInt16(bytes, at: 6)
    guard sampleRate >= 8_000 && sampleRate <= 48_000 else { return nil }
    let seq = readBigEndianUInt32(bytes, at: 8)
    let generation = readBigEndianUInt32(bytes, at: 12)
    let timestampMs = readBigEndianUInt32(bytes, at: 16)
    let itemIdLen = Int(readBigEndianUInt16(bytes, at: 20))
    let payloadLen = Int(readBigEndianUInt16(bytes, at: 22))
    guard itemIdLen <= CindyWatchVoiceConstants.maxItemIdBytes,
          payloadLen <= CindyWatchVoiceConstants.maxPayloadBytes,
          CindyWatchVoiceConstants.frameHeaderBytes + itemIdLen + payloadLen == bytes.count else {
      return nil
    }
    let isDtx = flags.contains(.silenceDtx)
    if codec == .pcm16 && payloadLen % 2 != 0 { return nil }
    if codec == .imaAdpcm && !isDtx && payloadLen > 0 && payloadLen < 4 { return nil }

    let itemStart = CindyWatchVoiceConstants.frameHeaderBytes
    let payloadStart = itemStart + itemIdLen
    let itemId: String
    if itemIdLen > 0 {
      guard let decoded = String(bytes: bytes[itemStart..<payloadStart], encoding: .utf8) else {
        return nil
      }
      itemId = decoded
    } else {
      itemId = ""
    }
    let payload = Data(bytes[payloadStart..<(payloadStart + payloadLen)])
    return CindyWatchAudioFrame(
      version: bytes[2],
      direction: direction,
      codec: codec,
      flags: flags,
      sampleRate: sampleRate,
      seq: seq,
      generation: generation,
      timestampMs: timestampMs,
      itemId: itemId,
      payload: payload
    )
  }

  private static func readBigEndianUInt16(_ bytes: [UInt8], at offset: Int) -> UInt16 {
    (UInt16(bytes[offset]) << 8) | UInt16(bytes[offset + 1])
  }

  private static func readBigEndianUInt32(_ bytes: [UInt8], at offset: Int) -> UInt32 {
    (UInt32(bytes[offset]) << 24)
      | (UInt32(bytes[offset + 1]) << 16)
      | (UInt32(bytes[offset + 2]) << 8)
      | UInt32(bytes[offset + 3])
  }

  private func appendBigEndian(_ value: UInt16, to data: inout Data) {
    data.append(UInt8((value >> 8) & 0xff))
    data.append(UInt8(value & 0xff))
  }

  private func appendBigEndian(_ value: UInt32, to data: inout Data) {
    data.append(UInt8((value >> 24) & 0xff))
    data.append(UInt8((value >> 16) & 0xff))
    data.append(UInt8((value >> 8) & 0xff))
    data.append(UInt8(value & 0xff))
  }
}

/// Self-contained 4-bit IMA-ADPCM codec matching `apps/mobile/src/watch-voice/codec.ts` bit-for-bit.
public enum CindyWatchImaAdpcm {
  private static let indexTable: [Int] = [
    -1, -1, -1, -1, 2, 4, 6, 8,
    -1, -1, -1, -1, 2, 4, 6, 8,
  ]

  private static let stepTable: [Int] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
    19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
    130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
    337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
    876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
    2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
    5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
    15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
  ]

  private static func clampInt16(_ value: Int) -> Int {
    min(32_767, max(-32_768, value))
  }

  private static func clampStepIndex(_ index: Int) -> Int {
    min(88, max(0, index))
  }

  public static func encode(pcm16: Data, initialStepIndex: Int = 0) -> Data {
    let sampleCount = pcm16.count / 2
    guard sampleCount > 0 else { return Data() }
    let bytes = [UInt8](pcm16)

    func readSample(_ idx: Int) -> Int {
      let lo = UInt16(bytes[idx * 2])
      let hi = UInt16(bytes[idx * 2 + 1])
      return Int(Int16(bitPattern: lo | (hi << 8)))
    }

    var predictor = readSample(0)
    var stepIndex = clampStepIndex(initialStepIndex)
    let remaining = sampleCount - 1
    let nibbleBytes = (remaining + 1) / 2
    let trailingUnused: UInt8 = (remaining % 2 == 1) ? 1 : 0

    var out = Data(capacity: 4 + nibbleBytes)
    let pBits = UInt16(bitPattern: Int16(predictor))
    out.append(UInt8(pBits & 0xff))
    out.append(UInt8((pBits >> 8) & 0xff))
    out.append(UInt8(stepIndex))
    out.append(trailingUnused)

    var lowNibble: UInt8 = 0
    var hasLow = false

    if sampleCount > 1 {
      for i in 1..<sampleCount {
        let sample = readSample(i)
        let step = stepTable[stepIndex]
        var diff = sample - predictor
        var nibble = 0
        if diff < 0 {
          nibble = 8
          diff = -diff
        }

        var delta = step >> 3
        if diff >= step {
          nibble |= 4
          diff -= step
          delta += step
        }
        if diff >= (step >> 1) {
          nibble |= 2
          diff -= step >> 1
          delta += step >> 1
        }
        if diff >= (step >> 2) {
          nibble |= 1
          delta += step >> 2
        }

        predictor = clampInt16((nibble & 8) != 0 ? predictor - delta : predictor + delta)
        stepIndex = clampStepIndex(stepIndex + indexTable[nibble])

        if !hasLow {
          lowNibble = UInt8(nibble & 0x0f)
          hasLow = true
        } else {
          out.append(lowNibble | (UInt8(nibble & 0x0f) << 4))
          hasLow = false
        }
      }
      if hasLow {
        out.append(lowNibble)
      }
    }

    return out
  }

  public static func decode(packet: Data) -> Data? {
    if packet.isEmpty { return Data() }
    guard packet.count >= 4 else { return nil }
    let bytes = [UInt8](packet)

    let pBits = UInt16(bytes[0]) | (UInt16(bytes[1]) << 8)
    var predictor = Int(Int16(bitPattern: pBits))
    var stepIndex = Int(bytes[2])
    let trailingUnused = Int(bytes[3])
    guard stepIndex <= 88, trailingUnused == 0 || trailingUnused == 1 else {
      return nil
    }
    let nibbleBytes = bytes.count - 4
    if nibbleBytes == 0 && trailingUnused == 1 { return nil }
    let sampleCount = 1 + nibbleBytes * 2 - trailingUnused

    var out = Data(capacity: sampleCount * 2)
    func appendSample(_ s: Int) {
      let bits = UInt16(bitPattern: Int16(clampInt16(s)))
      out.append(UInt8(bits & 0xff))
      out.append(UInt8((bits >> 8) & 0xff))
    }

    appendSample(predictor)

    for byteIdx in 4..<bytes.count {
      let packed = bytes[byteIdx]
      let low = Int(packed & 0x0f)
      let high = Int((packed >> 4) & 0x0f)
      let isLastByte = (byteIdx == bytes.count - 1)
      let nibbles = (isLastByte && trailingUnused == 1) ? [low] : [low, high]

      for nibble in nibbles {
        let step = stepTable[stepIndex]
        var delta = step >> 3
        if (nibble & 4) != 0 { delta += step }
        if (nibble & 2) != 0 { delta += step >> 1 }
        if (nibble & 1) != 0 { delta += step >> 2 }
        predictor = clampInt16((nibble & 8) != 0 ? predictor - delta : predictor + delta)
        stepIndex = clampStepIndex(stepIndex + indexTable[nibble])
        appendSample(predictor)
      }
    }
    return out
  }
}

public enum CindyWatchPcmEnergy {
  public static func measure(pcm16: Data) -> (rms: Double, peak: Int, level: Double) {
    let sampleCount = pcm16.count / 2
    guard sampleCount > 0 else { return (0, 0, 0) }
    let bytes = [UInt8](pcm16)
    var sumSq = 0.0
    var peak = 0
    for i in 0..<sampleCount {
      let lo = UInt16(bytes[i * 2])
      let hi = UInt16(bytes[i * 2 + 1])
      let sample = Int(Int16(bitPattern: lo | (hi << 8)))
      let absSample = sample < 0 ? -sample : sample
      if absSample > peak { peak = absSample }
      let d = Double(sample)
      sumSq += d * d
    }
    let rms = sqrt(sumSq / Double(sampleCount))
    let level = min(1.0, (rms / 32_768.0) * 3.8)
    return (rms, peak, level)
  }
}

public enum CindyWatchPcmResampler {
  public static func resampleLinear(pcm16: Data, from sourceRate: Int, to targetRate: Int) -> Data {
    guard sourceRate > 0, targetRate > 0 else { return Data() }
    let sampleCount = pcm16.count / 2
    guard sampleCount > 0 else { return Data() }
    if sourceRate == targetRate { return pcm16.prefix(sampleCount * 2) }

    let bytes = [UInt8](pcm16)
    var input = [Int](repeating: 0, count: sampleCount)
    for i in 0..<sampleCount {
      let lo = UInt16(bytes[i * 2])
      let hi = UInt16(bytes[i * 2 + 1])
      input[i] = Int(Int16(bitPattern: lo | (hi << 8)))
    }

    let outputCount = max(1, Int((Double(sampleCount) * Double(targetRate) / Double(sourceRate)).rounded()))
    var out = Data(capacity: outputCount * 2)
    let ratio = Double(sourceRate) / Double(targetRate)
    for i in 0..<outputCount {
      let pos = Double(i) * ratio
      let idx = Int(pos)
      let frac = pos - Double(idx)
      let s0 = Double(input[min(idx, sampleCount - 1)])
      let s1 = Double(input[min(idx + 1, sampleCount - 1)])
      let val = Int((s0 * (1.0 - frac) + s1 * frac).rounded())
      let clamped = Int16(min(32_767, max(-32_768, val)))
      let bits = UInt16(bitPattern: clamped)
      out.append(UInt8(bits & 0xff))
      out.append(UInt8((bits >> 8) & 0xff))
    }
    return out
  }
}
