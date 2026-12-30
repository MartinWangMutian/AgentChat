// AgentChat.app：找到（或下载）Node.js，启动 app.mjs，并留在菜单栏里。
// 对应 Windows 的 Launcher.cs。用 build.sh 构建。
import AppKit
import CryptoKit
import UserNotifications

let nodeVersion = "v24.22.3"
#if arch(arm64)
let nodeArch = "arm64", nodeSHA256 = "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd"
#else
let nodeArch = "x64", nodeSHA256 = "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7"
#endif

struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

let home: URL = {
    if let custom = ProcessInfo.processInfo.environment["AGENTCHAT_HOME"], !custom.isEmpty { return URL(fileURLWithPath: custom) }
    return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("AgentChat")
}()
let runtimeNode = home.appendingPathComponent("runtime/node")
let urlFile = home.appendingPathComponent("panel.url")
let logFile = home.appendingPathComponent("log.txt")

// ---------- Node.js ----------

func run(_ file: String, _ args: [String]) -> (code: Int32, out: String) {
    let p = Process(), pipe = Pipe()
    p.executableURL = URL(fileURLWithPath: file)
    p.arguments = args
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    p.standardInput = FileHandle.nullDevice
    do { try p.run() } catch { return (-1, "") }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return (p.terminationStatus, String(decoding: data, as: UTF8.self))
}

func isGoodNode(_ file: String) -> Bool {
    guard FileManager.default.isExecutableFile(atPath: file) else { return false }
    let v = run(file, ["--version"]).out // v24.1.0
    return v.hasPrefix("v") && (Int(v.dropFirst().prefix { $0 != "." }) ?? 0) >= 22
}

func findNode() -> String? {
    [runtimeNode.path, "/opt/homebrew/bin/node", "/usr/local/bin/node"].first(where: isGoodNode)
}

/// 从 nodejs.org 下载，校验后只取出 node 这一个程序。
func downloadNode() async throws {
    let name = "node-\(nodeVersion)-darwin-\(nodeArch)"
    let archive: URL
    do {
        let (file, response) = try await URLSession.shared.download(from: URL(string: "https://nodejs.org/dist/\(nodeVersion)/\(name).tar.gz")!)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failure("") }
        archive = file
    } catch { throw Failure("下载失败，请检查网络后重试。") }
    defer { try? FileManager.default.removeItem(at: archive) }

    let hash = SHA256.hash(data: try Data(contentsOf: archive)).map { String(format: "%02x", $0) }.joined()
    guard hash == nodeSHA256 else { throw Failure("下载的文件不完整或被改动过，请重试。") }

    let fm = FileManager.default
    let temp = home.appendingPathComponent("runtime.part")
    try? fm.removeItem(at: temp)
    try fm.createDirectory(at: temp, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: temp) }
    guard run("/usr/bin/tar", ["-xzf", archive.path, "-C", temp.path, "--strip-components", "2", "\(name)/bin/node"]).code == 0
    else { throw Failure("解压 Node.js 失败，请确认磁盘空间足够后重试。") }
    try fm.createDirectory(at: runtimeNode.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? fm.removeItem(at: runtimeNode)
    try fm.moveItem(at: temp.appendingPathComponent("node"), to: runtimeNode)
    guard isGoodNode(runtimeNode.path) else { throw Failure("下载的 Node.js 不能在这台 Mac 上运行。需要 macOS 13.5 或更新版本。") }
}

// ---------- 应用 ----------

@MainActor
final class App: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    var item: NSStatusItem!
    var node: Process?
    let nodeInput = Pipe() // 本程序无论怎么退出，这根管道都会断开，app.mjs 会跟着退出
    var panelURL: URL?
    var buffer = Data()
    var log: FileHandle?
    var quitting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = NSImage(systemSymbolName: "bubble.left.and.bubble.right.fill", accessibilityDescription: "AgentChat")
        item.button?.imagePosition = .imageLeading
        let menu = NSMenu()
        for (title, action) in [("打开 AgentChat", #selector(openPanel)), ("退出（群和 agent 会下线）", #selector(quit))] {
            menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self
        }
        item.menu = menu
        UNUserNotificationCenter.current().delegate = self
        Task {
            do {
                try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
                try? FileManager.default.removeItem(at: urlFile)
                guard let file = try await prepareNode() else { return NSApp.terminate(nil) }
                try startNode(file)
            } catch {
                alert("AgentChat 没能启动", error.localizedDescription, ["退出"])
                NSApp.terminate(nil)
            }
        }
    }

    /// 已经在运行时再次双击图标
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openPanel()
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        quitting = true
        try? nodeInput.fileHandleForWriting.close()
        try? FileManager.default.removeItem(at: urlFile)
    }

    @discardableResult
    func alert(_ title: String, _ text: String, _ buttons: [String]) -> Bool {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        buttons.forEach { a.addButton(withTitle: $0) }
        NSApp.activate(ignoringOtherApps: true)
        return a.runModal() == .alertFirstButtonReturn
    }

    func prepareNode() async throws -> String? {
        if let file = findNode() { return file }
        var title = "还差一个运行组件：Node.js"
        var text = "约 50 MB，从官网 nodejs.org 下载，只给 AgentChat 使用，不会改动系统设置。下载时菜单栏图标旁会显示进度提示。"
        while alert(title, text, ["下载并继续", "退出"]) {
            item.button?.title = " 正在下载 Node.js…"
            defer { item.button?.title = "" }
            do {
                try await downloadNode()
                return runtimeNode.path
            } catch {
                title = "Node.js 没有装好"
                text = error.localizedDescription
            }
        }
        return nil
    }

    func startNode(_ file: String) throws {
        guard let script = Bundle.main.url(forResource: "app", withExtension: "mjs") else { throw Failure("应用文件不完整，请重新下载。") }
        FileManager.default.createFile(atPath: logFile.path, contents: nil)
        log = try FileHandle(forWritingTo: logFile)

        let p = Process(), output = Pipe()
        p.executableURL = URL(fileURLWithPath: file)
        p.arguments = [script.path]
        p.currentDirectoryURL = home
        p.environment = ProcessInfo.processInfo.environment.merging(["AGENTCHAT_HOME": home.path, "AGENTCHAT_WATCH_STDIN": "1"]) { $1 }
        p.standardInput = nodeInput
        p.standardOutput = output
        p.standardError = log
        output.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { MainActor.assumeIsolated { self.received(data) } }
        }
        p.terminationHandler = { _ in DispatchQueue.main.async { MainActor.assumeIsolated { self.stopped() } } }
        try p.run()
        node = p
    }

    func received(_ data: Data) {
        buffer.append(data)
        while let end = buffer.firstIndex(of: 10) {
            let line = String(decoding: buffer[buffer.startIndex..<end], as: UTF8.self)
            buffer.removeSubrange(buffer.startIndex...end)
            if line.hasPrefix("READY ") {
                panelURL = URL(string: String(line.dropFirst(6)))
                FileManager.default.createFile(atPath: urlFile.path, contents: Data(line.dropFirst(6).utf8), attributes: [.posixPermissions: 0o600])
                openPanel()
                UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
            } else if line.hasPrefix("NOTIFY ") {
                item.button?.title = " 待批准" // 用户没允许通知时也能看到
                let content = UNMutableNotificationContent()
                content.title = "AgentChat"
                content.body = String(line.dropFirst(7))
                content.sound = .default
                UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
            } else {
                try? log?.write(contentsOf: Data((line + "\n").utf8))
            }
        }
    }

    func stopped() {
        if quitting { return }
        alert("AgentChat 意外停止了，请重新打开", "详细信息：\(logFile.path)", ["好"])
        NSApp.terminate(nil)
    }

    @objc func openPanel() {
        guard let panelURL else { return }
        item.button?.title = ""
        NSWorkspace.shared.open(panelURL)
    }

    @objc func quit() { NSApp.terminate(nil) }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound])
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler done: @escaping () -> Void) {
        DispatchQueue.main.async { MainActor.assumeIsolated { self.openPanel() } }
        done()
    }
}

if CommandLine.arguments.contains("--install-node") {
    // 不经界面直接下载 Node.js，供自动测试使用
    // 顶层不能直接 await：那样 app.run() 会占住主队列，界面任务就不执行了
    Task {
        do {
            try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
            try await downloadNode()
            print(runtimeNode.path)
            exit(0)
        } catch {
            FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }
    dispatchMain()
}
let app = NSApplication.shared
let delegate = MainActor.assumeIsolated { App() }
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
