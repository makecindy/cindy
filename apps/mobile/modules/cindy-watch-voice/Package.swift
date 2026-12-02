// swift-tools-version: 5.9
import PackageDescription

// Host-side Swift unit tests for the shared Watch voice binary framing, IMA-ADPCM
// codec, VAD/barge-in chunker, jitter buffer, and session state machine.
let package = Package(
  name: "CindyWatchVoiceCore",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "CindyWatchVoiceCore",
      path: "ios",
      exclude: [
        "CindyWatchVoiceModule.swift",
        "CindyWatchVoice.podspec",
      ],
      sources: [
        "CindyWatchVoiceCodec.swift",
        "CindyWatchVoiceSessionState.swift",
        "CindyWatchVoiceStandalone.swift",
      ]
    ),
    .testTarget(
      name: "CindyWatchVoiceTests",
      dependencies: ["CindyWatchVoiceCore"],
      path: "tests"
    ),
  ]
)
