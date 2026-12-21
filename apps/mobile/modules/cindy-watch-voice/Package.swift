// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "CindyWatchVoiceCore",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "CindyWatchVoiceCore",
      path: "ios",
      exclude: [
        "CindyWatchVoiceModule.swift",
        "CindyWatchHandoffSubscriber.swift",
        "CindyWatchVoice.podspec",
      ],
      sources: [
        "CindyWatchHostContract.swift",
        "CindyWatchTaskCore.swift",
        "CindyWatchVoiceCodec.swift",
        "CindyWatchVoiceSessionState.swift",
        "CindyWatchVoiceStandalone.swift",
      ]
    ),
    .testTarget(
      name: "CindyWatchVoiceTests",
      dependencies: ["CindyWatchVoiceCore"],
      path: "tests",
      exclude: ["conclusion-vectors.json"]
    ),
  ]
)
