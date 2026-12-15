import CryptoKit
import Foundation
import Virtualization

@available(macOS 15.0, *)
@MainActor
final class MacUpgradeImageWitness {
    struct Seed {
        let disk: URL
        let diskSHA256: String
        let auxiliary: URL
        let auxiliarySHA256: String
        let hardware: VZMacHardwareModel
        let identifier: VZMacMachineIdentifier
    }

    let machine: VZVirtualMachine
    let tag: String
    let directory: URL
    private let mailbox: URL
    private let bootDeviceCount: Int
    private let diskHash: String
    private let signingKey: Curve25519.Signing.PrivateKey
    private(set) var answered = Set<String>()

    static func clone(_ original: URL, to destination: URL, sha256: String) throws -> String {
        guard original.isFileURL, original.standardizedFileURL == original.resolvingSymlinksInPath(),
              try original.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
            throw CocoaError(.fileReadInvalidFileName)
        }
        let fd = open(original.path, O_NOFOLLOW | O_RDONLY | O_NONBLOCK)
        guard fd >= 0 else { throw CocoaError(.fileReadUnknown) }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              fclonefileat(fd, AT_FDCWD, destination.path, 0) == 0 else { throw CocoaError(.fileWriteUnknown) }
        let file = try FileHandle(forReadingFrom: destination)
        defer { try? file.close() }
        var hash = SHA256()
        while let data = try file.read(upToCount: 4 * 1024 * 1024), !data.isEmpty { hash.update(data: data) }
        let measured = hash.finalize().map { String(format: "%02x", $0) }.joined()
        guard measured == sha256 else { throw CocoaError(.fileReadCorruptFile) }
        return measured
    }

    init(seed: Seed, privateParent: URL, key: Curve25519.Signing.PrivateKey) throws {
        let fm = FileManager.default
        tag = "up-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        try VZVirtioFileSystemDeviceConfiguration.validateTag(tag)
        directory = privateParent.appendingPathComponent(tag, isDirectory: true)
        mailbox = directory.appendingPathComponent("mailbox", isDirectory: true)
        signingKey = key
        let runDirectory = directory
        guard mkdir(runDirectory.path, 0o700) == 0 else { throw CocoaError(.fileWriteUnknown) }
        var ready = false
        defer { if !ready { try? fm.removeItem(at: runDirectory) } }
        try fm.createDirectory(at: mailbox, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let disk = directory.appendingPathComponent("guest.img"), aux = directory.appendingPathComponent("aux")
        diskHash = try Self.clone(seed.disk, to: disk, sha256: seed.diskSHA256)
        _ = try Self.clone(seed.auxiliary, to: aux, sha256: seed.auxiliarySHA256)
        let config = VZVirtualMachineConfiguration()
        let platform = VZMacPlatformConfiguration()
        platform.hardwareModel = seed.hardware
        platform.machineIdentifier = seed.identifier
        platform.auxiliaryStorage = VZMacAuxiliaryStorage(url: aux)
        config.platform = platform
        config.bootLoader = VZMacOSBootLoader()
        config.cpuCount = max(4, VZVirtualMachineConfiguration.minimumAllowedCPUCount)
        config.memorySize = max(8 * 1024 * 1024 * 1024, VZVirtualMachineConfiguration.minimumAllowedMemorySize)
        config.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment: try VZDiskImageStorageDeviceAttachment(url: disk, readOnly: false))]
        let screen = VZMacGraphicsDeviceConfiguration()
        screen.displays = [VZMacGraphicsDisplayConfiguration(widthInPixels: 1440, heightInPixels: 900, pixelsPerInch: 110)]
        config.graphicsDevices = [screen]
        config.keyboards = [VZMacKeyboardConfiguration()]
        config.pointingDevices = [VZMacTrackpadConfiguration()]
        let share = VZVirtioFileSystemDeviceConfiguration(tag: tag)
        share.share = VZSingleDirectoryShare(directory: VZSharedDirectory(url: mailbox, readOnly: false))
        config.directorySharingDevices = [share]
        bootDeviceCount = config.storageDevices.count
        guard config.serialPorts.isEmpty, config.networkDevices.isEmpty, config.socketDevices.isEmpty else {
            throw CocoaError(.featureUnsupported)
        }
        try config.validate()
        machine = VZVirtualMachine(configuration: config)
        ready = true
    }

    func answerPendingChallenges() throws {
        guard machine.state == .running, machine.directorySharingDevices.count == 1,
              let device = machine.directorySharingDevices.first as? VZVirtioFileSystemDevice,
              device.tag == tag, let share = device.share as? VZSingleDirectoryShare,
              share.directory.url.standardizedFileURL == mailbox.standardizedFileURL,
              machine.networkDevices.isEmpty, machine.socketDevices.isEmpty, machine.usbControllers.isEmpty,
              machine.consoleDevices.isEmpty else { throw CocoaError(.featureUnsupported) }
        let files = try FileManager.default.contentsOfDirectory(atPath: mailbox.path)
        for file in files where file.hasPrefix("ask-") {
            let nonce = String(file.dropFirst(4))
            guard UUID(uuidString: nonce)?.uuidString.lowercased() == nonce, !answered.contains(nonce),
                  answered.count < 64 else { continue }
            let inventory = Inventory(running: machine.state == .running, disk: diskHash, tag: device.tag,
                network: machine.networkDevices.count, sockets: machine.socketDevices.count, consoles: machine.consoleDevices.count,
                usb: machine.usbControllers.count, shares: machine.directorySharingDevices.count, disks: bootDeviceCount)
            let bytes = try inventory.envelope(nonce: nonce, key: signingKey)
            try bytes.write(to: mailbox.appendingPathComponent("reply-" + nonce), options: .atomic)
            answered.insert(nonce)
        }
    }

    struct Inventory: Encodable {
        let purpose = "cindy.mac-upgrade.image-witness"
        let version = 1
        let running: Bool
        let disk, tag: String
        let network, sockets, consoles, usb, shares, disks: Int
        func envelope(nonce: String, key: Curve25519.Signing.PrivateKey) throws -> Data {
            var facts = try JSONSerialization.jsonObject(with: JSONEncoder().encode(self)) as! [String: Any]
            facts["nonce"] = nonce
            let data = try JSONSerialization.data(withJSONObject: facts, options: [.sortedKeys])
            let signature = try key.signature(for: data)
            return try JSONEncoder().encode(["payload": data.base64EncodedString(), "signature": signature.base64EncodedString()])
        }
    }
}
