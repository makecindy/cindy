// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "CarPlayCredentialAccess",
  platforms: [.macOS(.v13)],
  targets: [
    .target(name: "CarPlayCredentialAccess", path: "ios",
      exclude: ["CindyCarPlayModule.swift", "CindyCarPlayBootstrap.swift", "CindyCarPlaySceneDelegate.swift",
        "CindyCarPlayAvatar.swift", "CindyCarPlay.podspec", "en.lproj", "zh-Hans.lproj", "zh-Hant.lproj"],
      sources: ["CindyCarPlayCredentialAccess.swift", "CindyCarPlayAvatarPath.swift"]),
    .testTarget(name: "CredentialAccessTests", dependencies: ["CarPlayCredentialAccess"], path: "tests"),
  ]
)
