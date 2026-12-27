// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "XdtRealtimeAudioRecovery",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "XdtRealtimeAudioRecovery",
      path: "ios",
      exclude: [
        "XdtAudioCapture.h",
        "XdtAudioCapture.m",
        "XdtMobileRealtimeAudioModule.swift",
        "XdtMobileRealtimeAudio.podspec",
      ],
      sources: [
        "XdtDictationRecoveryState.swift",
      ]
    ),
    .testTarget(
      name: "XdtDictationRecoveryTests",
      dependencies: ["XdtRealtimeAudioRecovery"],
      path: "tests"
    ),
    .testTarget(
      name: "XdtAudioCaptureTests",
      path: "capture-tests",
      linkerSettings: [.linkedFramework("AVFoundation")]
    ),
  ]
)
