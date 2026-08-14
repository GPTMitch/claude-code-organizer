// ---------------------------------------------------------------------------
// Milo — the native shell.
// ---------------------------------------------------------------------------
//
// Mitchell's complaint was that the agency "looks like a webpage not an app".
// This is what makes it an app: its own window with no browser chrome, a dock
// icon, a menu bar, real macOS notifications, and a backend it owns rather than
// one you have to remember to start in a terminal.
//
// It hosts WKWebView rather than bundling a browser. On a machine sitting at
// 8 GB of swap that is the difference between ~50 MB and a second Chromium, and
// it is the same choice Tauri makes — without needing the Rust toolchain.
//
// The app OWNS the Node backend: starts it on launch, restarts it if it dies,
// and shuts it down properly on quit. That last part is load-bearing — Chrome
// writes cookies lazily, so a hard kill can lose a Google login that took a
// human to perform.

import AppKit
import WebKit
import UserNotifications

let PORT = ProcessInfo.processInfo.environment["MILO_PORT"] ?? "4319"
let ROOT = Bundle.main.bundlePath + "/Contents/Resources/agency"

final class Backend {
    private var process: Process?
    private var deliberateStop = false

    func start() {
        let node = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
            .first { FileManager.default.isExecutableFile(atPath: $0) }
        guard let node else { return NSLog("milo: no node binary found") }

        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [ROOT + "/server.js"]
        p.currentDirectoryURL = URL(fileURLWithPath: ROOT)
        var env = ProcessInfo.processInfo.environment
        env["CCO_PORT"] = PORT
        // A GUI app inherits a minimal PATH, so the child could not find `claude`
        // or `git` — the agent would look broken for a reason nothing reports.
        env["PATH"] = (env["PATH"] ?? "") + ":/opt/homebrew/bin:/usr/local/bin:" +
            NSHomeDirectory() + "/.local/bin"
        p.environment = env

        // Restart if it dies, but never fight a deliberate quit.
        p.terminationHandler = { [weak self] _ in
            guard let self, !self.deliberateStop else { return }
            NSLog("milo: backend exited, restarting")
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.start() }
        }
        do { try p.run(); process = p } catch { NSLog("milo: backend failed: \(error)") }
    }

    /// Ask it to shut down properly and give it a moment — it closes the agents'
    /// Chrome instances on the way out, which is what preserves their logins.
    func stop() {
        deliberateStop = true
        guard let p = process, p.isRunning else { return }
        p.terminate()
        let deadline = Date().addingTimeInterval(6)
        while p.isRunning && Date() < deadline { usleep(100_000) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    let backend = Backend()
    var window: NSWindow!
    var web: WKWebView!

    func applicationDidFinishLaunching(_ note: Notification) {
        backend.start()
        buildMenu()

        let config = WKWebViewConfiguration()
        // The page calls window.milo.badge(n) so a pending approval shows on the
        // dock icon without the page needing to know it is inside an app.
        config.userContentController.add(self, name: "milo")
        config.userContentController.addUserScript(WKUserScript(
            source: "window.milo={badge:function(n){window.webkit.messageHandlers.milo.postMessage({badge:n})}};",
            injectionTime: .atDocumentStart, forMainFrameOnly: false))

        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground")

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1080, height: 720),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        window.title = "Milo"
        window.titlebarAppearsTransparent = true          // the page draws its own header
        window.titleVisibility = .hidden
        window.minSize = NSSize(width: 720, height: 480)
        window.setFrameAutosaveName("MiloMain")
        window.contentView = web
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        load()
    }

    /// The backend needs a moment to bind its port; retry rather than showing a
    /// connection error on a cold start.
    func load(attempt: Int = 0) {
        guard let url = URL(string: "http://127.0.0.1:\(PORT)/app.html") else { return }
        web.load(URLRequest(url: url))
        if attempt < 20 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { [weak self] in
                guard let self, self.web.url == nil || self.web.title == nil else { return }
                self.load(attempt: attempt + 1)
            }
        }
    }

    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.load() }
    }

    func userContentController(_ c: WKUserContentController, didReceive msg: WKScriptMessage) {
        guard let body = msg.body as? [String: Any], let n = body["badge"] as? Int else { return }
        NSApp.dockTile.badgeLabel = n > 0 ? String(n) : nil
        if n > 0 { notify(count: n) }
    }

    private var lastNotified = 0
    func notify(count: Int) {
        // Only when the number GROWS, and never while the window is in front —
        // a notification about something already on screen is just noise.
        guard count > lastNotified, !(window.isKeyWindow && NSApp.isActive) else { lastNotified = count; return }
        lastNotified = count
        let c = UNMutableNotificationContent()
        c.title = "Milo needs you"
        c.body = count == 1 ? "An agent is waiting on your approval." : "\(count) agents are waiting on your approval."
        c.sound = .default
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
    }

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let app = NSMenu()
        app.addItem(withTitle: "About Milo", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit Milo", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = app

        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        for (t, s, k) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"),
                          ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edit.addItem(withTitle: t, action: Selector(s), keyEquivalent: k)
        }
        editItem.submenu = edit
        NSApp.mainMenu = main
    }

    @objc func reload() { web.reload() }

    /// Closing the window does NOT quit.
    ///
    /// The app owns the backend, and the backend is what runs scheduled work and
    /// keeps agents reachable. If closing the window killed it, standing work
    /// would stop the moment the window was in the way — and it would stop
    /// silently, which is the worst version of that. Cmd-Q still quits, and the
    /// dock icon brings the window back.
    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ s: NSApplication, hasVisibleWindows visible: Bool) -> Bool {
        if !visible { window.makeKeyAndOrderFront(nil) }
        return true
    }

    func applicationWillTerminate(_ note: Notification) { backend.stop() }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
