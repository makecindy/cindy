import CryptoKit
import Foundation

@main struct SyntheticImage {
    @MainActor static func main() throws {
        let args = CommandLine.arguments
        guard args.count == 3 || args.count == 4 else { exit(2) }
        let dir = URL(fileURLWithPath: args[1], isDirectory: true)
        let keyFile = dir.appendingPathComponent("fixture-only-key")
        if args.count == 3 && args[2] == "prepare" {
            let key = Curve25519.Signing.PrivateKey()
            try key.rawRepresentation.write(to: keyFile, options: .withoutOverwriting)
            print(key.publicKey.rawRepresentation.base64EncodedString())
            return
        }
        guard args.count == 4 else { exit(2) }
        let seed = dir.appendingPathComponent("synthetic-seed"), clone = dir.appendingPathComponent("clone")
        let bytes = Data("synthetic disk".utf8)
        try bytes.write(to: seed, options: .withoutOverwriting)
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let disk = try MacUpgradeImageWitness.clone(seed, to: clone, sha256: hash)
        try Data("different".utf8).write(to: seed)
        guard try Data(contentsOf: clone) == bytes else { exit(3) }
        do {
            _ = try MacUpgradeImageWitness.clone(seed, to: dir.appendingPathComponent("bad"), sha256: hash)
            exit(4)
        } catch CocoaError.fileReadCorruptFile {}
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(contentsOf: keyFile))
        let snapshot = MacUpgradeImageWitness.Inventory(running: true, disk: disk, tag: args[2],
            network: 0, sockets: 0, consoles: 0, usb: 0, shares: 1, disks: 1)
        let reply = try snapshot.envelope(nonce: args[3], key: key)
        try reply.write(to: dir.appendingPathComponent("reply-" + args[3]), options: .atomic)
    }
}
