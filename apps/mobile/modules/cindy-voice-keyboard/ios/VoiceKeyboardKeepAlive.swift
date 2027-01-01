import AVFoundation
import Foundation
import OSLog

final class VoiceKeyboardKeepAlive {
  private let queue = DispatchQueue(label: "com.xd.cindy.voice-keyboard.keepalive")
  private let logger = Logger(subsystem: "app.cindy.voice-keyboard", category: "keepalive")
  private var player: AVAudioPlayer?
  private var expiryWorkItem: DispatchWorkItem?
  private var armedUntilMs: Double = 0
  private var captureActive = false

  var onExpired: (() -> Void)?

  func currentArmedUntilMs() -> Double {
    queue.sync {
      let nowMs = Date().timeIntervalSince1970 * 1000
      if armedUntilMs <= nowMs {
        armedUntilMs = 0
      }
      return armedUntilMs
    }
  }

  func arm(durationSeconds: TimeInterval) -> Double {
    queue.sync {
      let clamped = max(60, min(durationSeconds, 3600))
      if !captureActive && !startSilentLoopLocked() {
        expiryWorkItem?.cancel()
        expiryWorkItem = nil
        armedUntilMs = 0
        stopSilentLoopLocked(deactivateSession: false)
        return 0
      }
      let expiresAt = Date().timeIntervalSince1970 * 1000 + clamped * 1000
      armedUntilMs = expiresAt
      scheduleExpiryLocked(after: clamped)
      return expiresAt
    }
  }

  func disarm() {
    queue.sync {
      expiryWorkItem?.cancel()
      expiryWorkItem = nil
      armedUntilMs = 0
      captureActive = false
      stopSilentLoopLocked(deactivateSession: true)
    }
  }

  func setCaptureActive(_ active: Bool) {
    queue.sync {
      captureActive = active
      if active {
        stopSilentLoopLocked(deactivateSession: false)
      } else {
        let nowMs = Date().timeIntervalSince1970 * 1000
        if armedUntilMs > nowMs && !startSilentLoopLocked() {
          expiryWorkItem?.cancel()
          expiryWorkItem = nil
          armedUntilMs = 0
          stopSilentLoopLocked(deactivateSession: false)
          let callback = onExpired
          DispatchQueue.main.async {
            callback?()
          }
        }
      }
    }
  }

  private func scheduleExpiryLocked(after seconds: TimeInterval) {
    expiryWorkItem?.cancel()
    let item = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.expiryWorkItem = nil
      let nowMs = Date().timeIntervalSince1970 * 1000
      if self.armedUntilMs > nowMs + 500 {
        return
      }
      self.armedUntilMs = 0
      if !self.captureActive {
        self.stopSilentLoopLocked(deactivateSession: true)
      }
      let callback = self.onExpired
      DispatchQueue.main.async {
        callback?()
      }
    }
    expiryWorkItem = item
    queue.asyncAfter(deadline: .now() + seconds, execute: item)
  }

  private func startSilentLoopLocked() -> Bool {
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
      try session.setActive(true)
    } catch {
      let nsError = error as NSError
      logger.error(
        "voice_keyboard_keepalive_start_failed stage=audio_session domain=\(nsError.domain, privacy: .public) code=\(nsError.code, privacy: .public)"
      )
      return false
    }
    if player == nil {
      do {
        let created = try AVAudioPlayer(data: Self.makeSilentWavData())
        created.numberOfLoops = -1
        created.volume = 0.0001
        created.prepareToPlay()
        player = created
      } catch {
        let nsError = error as NSError
        logger.error(
          "voice_keyboard_keepalive_start_failed stage=player_init domain=\(nsError.domain, privacy: .public) code=\(nsError.code, privacy: .public)"
        )
        return false
      }
    }
    if player?.isPlaying != true {
      guard player?.play() == true else {
        logger.error("voice_keyboard_keepalive_start_failed stage=player_play code=play_returned_false")
        return false
      }
    }
    return true
  }

  private func stopSilentLoopLocked(deactivateSession: Bool) {
    player?.stop()
    player = nil
    if deactivateSession {
      let session = AVAudioSession.sharedInstance()
      if session.category == .playback {
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
      }
    }
  }

  private static func makeSilentWavData(sampleRate: UInt32 = 8000, durationSeconds: UInt32 = 1) -> Data {
    let numChannels: UInt16 = 1
    let bitsPerSample: UInt16 = 16
    let numSamples = sampleRate * durationSeconds
    let dataSize = numSamples * UInt32(numChannels) * UInt32(bitsPerSample / 8)
    let riffSize = 36 + dataSize
    let byteRate = sampleRate * UInt32(numChannels) * UInt32(bitsPerSample / 8)
    let blockAlign = numChannels * (bitsPerSample / 8)

    var data = Data()
    data.append(contentsOf: [0x52, 0x49, 0x46, 0x46])
    appendLittleEndian(&data, riffSize)
    data.append(contentsOf: [0x57, 0x41, 0x56, 0x45])
    data.append(contentsOf: [0x66, 0x6D, 0x74, 0x20])
    appendLittleEndian(&data, UInt32(16))
    appendLittleEndian(&data, UInt16(1))
    appendLittleEndian(&data, numChannels)
    appendLittleEndian(&data, sampleRate)
    appendLittleEndian(&data, byteRate)
    appendLittleEndian(&data, blockAlign)
    appendLittleEndian(&data, bitsPerSample)
    data.append(contentsOf: [0x64, 0x61, 0x74, 0x61])
    appendLittleEndian(&data, dataSize)
    data.append(Data(count: Int(dataSize)))
    return data
  }

  private static func appendLittleEndian<T: FixedWidthInteger>(_ data: inout Data, _ value: T) {
    var little = value.littleEndian
    withUnsafeBytes(of: &little) { bytes in
      data.append(contentsOf: bytes)
    }
  }
}
