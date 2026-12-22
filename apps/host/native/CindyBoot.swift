import Darwin
import Foundation
import Security

#if CINDY_CN
let region = "cn"
#else
let region = "global"
#endif

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("Cindy boot service: " + message + "\n").utf8))
    exit(1)
}

let bin = Bundle.main.executableURL!.resolvingSymlinksInPath().deletingLastPathComponent()
let node = bin.appendingPathComponent("node")
let host = bin.appendingPathComponent("host.mjs")

func trusted(_ url: URL) {
    var current = url
    while current.path != "/" {
        var s = stat()
        guard lstat(current.path, &s) == 0, s.st_uid == 0, s.st_mode & 0o022 == 0,
              [S_IFREG, S_IFDIR].contains(s.st_mode & S_IFMT) else {
            fail("Install the signed package in an administrator-owned directory.")
        }
        current = current.deletingLastPathComponent()
    }
}

func releaseTeam() -> String {
    var own: SecStaticCode?
    var info: CFDictionary?
    var requirement: SecRequirement?
    guard SecRequirementCreateWithString("anchor apple generic" as CFString, [], &requirement) == errSecSuccess,
          SecStaticCodeCreateWithPath(bin.appendingPathComponent("cindy-boot") as CFURL, [], &own) == errSecSuccess, let own,
          SecCodeCopySigningInformation(own, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          let team = (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String,
          team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil,
          SecStaticCodeCheckValidity(own, [], requirement) == errSecSuccess else {
        fail("A signed Cindy Host release is required.")
    }
    return team
}

func checkCaller(team: String) {
    var parent: SecCode?
    var requirement: SecRequirement?
    var buffer = [CChar](repeating: 0, count: 4096)
    let pid = getppid()
    let attrs = [kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary
    guard isatty(STDOUT_FILENO) == 0, pid > 1,
          proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0,
          String(cString: buffer) == node.path,
          SecCodeCopyGuestWithAttributes(nil, attrs, [], &parent) == errSecSuccess, let parent else {
        fail("Requires the signed Cindy Host runtime.")
    }
    let rule = "anchor apple generic and identifier \"com.xd.cindy.host.node\" and certificate leaf[subject.OU] = \"\(team)\""
    guard SecRequirementCreateWithString(rule as CFString, [], &requirement) == errSecSuccess,
          SecCodeCheckValidity(parent, [], requirement) == errSecSuccess, pid == getppid() else {
        fail("Unrecognized Host signature.")
    }
}

func serviceKey(account: String, create: Bool) -> Data {
    var chain: SecKeychain?
    guard SecKeychainSetUserInteractionAllowed(false) == errSecSuccess,
          SecKeychainOpen("/Library/Keychains/System.keychain", &chain) == errSecSuccess,
          let chain else { fail("System keychain unavailable.") }
    let item: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "Cindy Unattended Host",
        kSecAttrAccount as String: account
    ]
    var found: CFTypeRef?
    let search = item.merging([kSecMatchSearchList as String: [chain], kSecReturnData as String: true]) { _, b in b }
    let status = SecItemCopyMatching(search as CFDictionary, &found)
    if status == errSecSuccess, let data = found as? Data, data.count == 32 { return data }
    guard create, status == errSecItemNotFound else { fail("Cannot open service key (\(status)).") }
    var key = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, key.count, &key) == errSecSuccess else { fail("Random generation failed.") }
    let add = item.merging([kSecUseKeychain as String: chain, kSecValueData as String: Data(key)]) { _, b in b }
    guard SecItemAdd(add as CFDictionary, nil) == errSecSuccess else { fail("Cannot create system key.") }
    return Data(key)
}

func launch(_ args: [String]) throws -> Int32 {
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    task.arguments = args
    task.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
    task.standardOutput = FileHandle.nullDevice
    task.standardError = FileHandle.nullDevice
    try task.run()
    task.waitUntilExit()
    return task.terminationStatus
}

func run() throws {
    guard CommandLine.arguments.count == 2 else { fail("Expected prepare, enable or disable.") }
    let action = CommandLine.arguments[1]
    let read = action == "read"
    let preview = action == "preview"
    let uid = read || preview ? getuid() : UInt32(ProcessInfo.processInfo.environment["SUDO_UID"] ?? "") ?? 0
    guard getuid() == geteuid(), uid >= 501,
          read || preview || (geteuid() == 0 && ["prepare", "enable", "disable"].contains(action)),
          let entry = getpwuid(uid), entry.pointee.pw_gid != 0 else {
        fail("Use sudo ./bin/cindy-boot prepare | enable | disable from a regular account.")
    }
    let username = String(cString: entry.pointee.pw_name)
    let home = String(cString: entry.pointee.pw_dir)
    guard username.range(of: "^[a-zA-Z_][a-zA-Z0-9_.-]*$", options: .regularExpression) != nil,
          home.hasPrefix("/") else { fail("Invalid local account.") }
    let account = "\(region)-\(uid)-\(username)"
    if read {
        let team = releaseTeam()
        checkCaller(team: team)
        let data = serviceKey(account: account, create: false)
        checkCaller(team: team)
        FileHandle.standardOutput.write(data)
        return
    }
    let label = "app.cindy.host.boot.\(region).\(uid)"
    let domain = "system/" + label
    let file = URL(fileURLWithPath: "/Library/LaunchDaemons/\(label).plist")
    let job: NSDictionary = [
        "Label": label, "UserName": username, "InitGroups": true, "RunAtLoad": true,
        "WorkingDirectory": home, "ProgramArguments": [node.path, host.path, "unattended", "serve"],
        "EnvironmentVariables": ["HOME": home, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"],
        "KeepAlive": ["SuccessfulExit": false], "ThrottleInterval": 60, "ExitTimeOut": 30,
        "Umask": 0o077
    ]
    if preview {
        let data = try PropertyListSerialization.data(fromPropertyList: job, format: .xml, options: 0)
        FileHandle.standardOutput.write(data)
        return
    }
    trusted(bin.appendingPathComponent("cindy-boot"))
    trusted(file.deletingLastPathComponent())
    let installed = FileManager.default.fileExists(atPath: file.path)
    let status = try launch(["print", domain])
    guard status == 0 || status == 113 else { fail("Could not inspect launchd registration.") }
    let loaded = status == 0
    if installed {
        trusted(file)
        let old = try PropertyListSerialization.propertyList(from: Data(contentsOf: file), format: nil)
        guard job.isEqual(old) else { fail("Another installation owns this service.") }
    } else if loaded { fail("Unrecognized service is running.") }
    if action == "disable" {
        if loaded {
            guard try launch(["bootout", domain]) == 0 else { fail("Could not stop service.") }
        }
        if installed { try FileManager.default.removeItem(at: file) }
        print("Boot service disabled. Reopen Cindy to use your previous desktop history. Service data is preserved.")
        return
    }
    _ = releaseTeam()
    trusted(node)
    trusted(host)
    if action == "prepare" {
        guard !installed else { fail("Disable the service before changing sign-in.") }
        _ = serviceKey(account: account, create: true)
        print("Quit Cindy Desktop before setup. After enable, Desktop opens the service tasks. Previous desktop history remains separate.")
        print("Run ./cindy-host unattended login --no-open without sudo.")
        return
    }
    _ = serviceKey(account: account, create: false)
    if !installed {
        let data = try PropertyListSerialization.data(fromPropertyList: job, format: .xml, options: 0)
        try data.write(to: file, options: .withoutOverwriting)
        guard chmod(file.path, 0o644) == 0 else {
            try FileManager.default.removeItem(at: file)
            fail("Could not set service permissions.")
        }
    }
    if !loaded {
        guard (try? launch(["bootstrap", "system", file.path])) == 0 else {
            if !installed { try FileManager.default.removeItem(at: file) }
            fail("Could not register service.")
        }
    }
    print("Service registered. Reopen the matching Cindy Desktop to use the same tasks. Check ./cindy-host unattended status before enabling remote access.")
}

do { try run() } catch { fail("Unable to manage the system service.") }
