// log: a menu bar item that drops down the Rexcel log (http://localhost:4747).
// Launching it again (Spotlight, `open -a log`, `rexcel log`) opens the panel.
// A red dot on the icon means log replied while the panel was closed; opening the panel clears it. A red count beside the
// icon is how many todos wait on the user's decision (gates, /api/needs); each new one is also a notification. Clicking the
// count (or the notification) opens the newest such todo. Cel states aren't counted: log handles those.
// "Open window" (the right-click menu, the panel's window button, ⌘N) shows the same log in a normal window; while it is
// open log is a regular app (Dock, ⌘-Tab, a main menu), and when it closes log is back in the menu bar only.
import AppKit
import WebKit
import UserNotifications

// Which log to show: LogURL in Info.plist (app/build --url, for another Mac reaching the mini over Tailscale), else
// this Mac's own server.
let url = (Bundle.main.object(forInfoDictionaryKey: "LogURL") as? String).flatMap(URL.init(string:)) ?? URL(string: "http://localhost:4747")!
// A log on another machine: launchd and the error log aren't here, so restart goes through the server's /api/restart.
let remote = !["localhost", "127.0.0.1"].contains(url.host ?? "")
// The log URL's origin (scheme://host[:port]), as a browser sends it in Origin.
let ownOrigin = "\(url.scheme ?? "http")://\(url.host ?? "localhost")" + (url.port.map { ":\($0)" } ?? "")

// Takes the click that activates the panel, so the first click lands in the page.
// Keeps the last mouse down, for the window drag the page's header asks for.
final class WebView: WKWebView {
    var lastMouseDown: NSEvent?
    override func acceptsFirstMouse(for _: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        lastMouseDown = event
        super.mouseDown(with: event)
    }
}

// Follows the log's server-sent events (/api/events), reconnecting whenever the stream drops.
final class Events: NSObject, URLSessionDataDelegate {
    var onEvent: ([String: Any]) -> Void = { _ in }
    private var buffer = Data()
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 24 * 3600 // the stream idles between replies
        return URLSession(configuration: config, delegate: self, delegateQueue: .main)
    }()

    func connect() {
        buffer = Data()
        session.dataTask(with: url.appendingPathComponent("api/events")).resume()
    }

    func urlSession(_: URLSession, dataTask _: URLSessionDataTask, didReceive data: Data) {
        buffer.append(data)
        while let end = buffer.range(of: Data("\n\n".utf8)) {
            let chunk = String(decoding: buffer.subdata(in: buffer.startIndex ..< end.lowerBound), as: UTF8.self)
            buffer = buffer.subdata(in: end.upperBound ..< buffer.endIndex)
            for line in chunk.split(separator: "\n") where line.hasPrefix("data: ") {
                let json = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8))
                if let event = json as? [String: Any] { onEvent(event) }
            }
        }
    }

    func urlSession(_: URLSession, task _: URLSessionTask, didCompleteWithError _: Error?) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.connect() }
    }
}

final class App: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler, NSPopoverDelegate, NSWindowDelegate, UNUserNotificationCenterDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let popover = NSPopover()
    // One web view, moved between the panel and the window: one page, so the composer draft, scroll position, open
    // views and event stream carry over, and window.logOpenTodo and friends have one place to go.
    let web = WebView()
    let panelView = NSView()
    var window: NSWindow?
    var inWindow = false // from showWindow until the window closes (minimized or hidden still counts)
    let events = Events()
    let dot = NSView()
    var loaded = false
    var retryDelay = 0.5 // seconds until the next reload after a failed load; doubles up to 8
    var retryPending = false
    let normalSize = NSSize(width: 440, height: 680)
    var expanded = false

    // What the event stream has said: whether log is working, whether it replied during this run, and the id of
    // its newest reply (an assistant message with text), to spot replies missed while disconnected.
    var busy = false
    var replied = false
    var lastReply = -1
    var connectedBefore = false

    func applicationDidFinishLaunching(_: Notification) {
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        setUpEditMenu()
        setUpIcon()
        setUpDockIcon()
        web.navigationDelegate = self
        web.uiDelegate = self
        web.configuration.userContentController.add(self, name: "log")
        web.setValue(false, forKey: "drawsBackground")
        web.autoresizingMask = [.width, .height]
        markPage(window: false)
        panelView.frame = NSRect(origin: .zero, size: normalSize)
        place(in: panelView)
        let controller = NSViewController()
        controller.view = panelView
        popover.contentViewController = controller
        popover.contentSize = normalSize
        popover.behavior = .transient
        popover.delegate = self
        reload()
        events.onEvent = { [weak self] in self?.handle($0) }
        events.connect()
        pollNeeds()
        // `open -a log --args --window`, when log is not running yet, starts in the window.
        if CommandLine.arguments.contains("--window") { showWindow() } else { show() }
    }

    // Cmd-C, V, X, A, Z and Shift-Cmd-Z reach the web view only as key equivalents of a main menu. An accessory app
    // never shows its main menu, so this one stays invisible; its items go down the responder chain to the web view.
    // While the window is open the menu is a full one (setUpWindowMenu), and this one comes back when it closes.
    func setUpEditMenu() {
        let editItem = NSMenuItem()
        editItem.submenu = editMenu()
        let main = NSMenu()
        main.addItem(NSMenuItem()) // the first item is always the app menu
        main.addItem(editItem)
        NSApp.mainMenu = main
    }

    func editMenu() -> NSMenu {
        let edit = NSMenu(title: "Edit")
        let items: [(String, Selector, String, NSEvent.ModifierFlags)] = [
            ("Undo", Selector(("undo:")), "z", [.command]),
            ("Redo", Selector(("redo:")), "z", [.command, .shift]),
            ("Cut", #selector(NSText.cut(_:)), "x", [.command]),
            ("Copy", #selector(NSText.copy(_:)), "c", [.command]),
            ("Paste", #selector(NSText.paste(_:)), "v", [.command]),
            ("Select All", #selector(NSText.selectAll(_:)), "a", [.command]),
        ]
        for (title, action, key, modifiers) in items {
            let item = edit.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
        }
        return edit
    }

    // The regular app's menu: log (Hide, Quit), Edit, Window (Minimize, Zoom, Close, and log's own entry).
    func setUpWindowMenu() {
        let main = NSMenu()
        let appMenu = NSMenu(title: "log")
        appMenu.addItem(withTitle: "Hide log", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let others = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        others.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit log", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        for (title, menu) in [("log", appMenu), ("Edit", editMenu()), ("Window", windowMenu)] {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            item.submenu = menu
            main.addItem(item)
        }
        NSApp.mainMenu = main
        NSApp.windowsMenu = windowMenu
    }

    // The tree-ring mark as a template image, so macOS tints it for the menu bar, with a red dot over it.
    func setUpIcon() {
        guard let button = item.button else { return }
        let mark = Bundle.main.url(forResource: "log-mono", withExtension: "svg").flatMap { NSImage(contentsOf: $0) }
        let image = mark ?? NSImage(systemSymbolName: "bubble.left.and.text.bubble.right", accessibilityDescription: nil)!
        image.size = NSSize(width: 18, height: 18)
        image.isTemplate = true
        image.accessibilityDescription = "log"
        button.image = image
        button.action = #selector(clicked)
        button.target = self
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])

        button.imagePosition = .imageLeading
        dot.wantsLayer = true
        dot.layer?.backgroundColor = NSColor.systemRed.cgColor
        dot.layer?.cornerRadius = 3.5
        dot.isHidden = true
        button.addSubview(dot)
        placeDot()
    }

    // The dot sits on the mark's top right corner, wherever the count has moved the mark to.
    func placeDot() {
        guard let button = item.button else { return }
        button.layoutSubtreeIfNeeded()
        let mark = button.cell?.imageRect(forBounds: button.bounds) ?? button.bounds
        let size: CGFloat = 7
        let top = mark.minY - 1
        dot.frame = NSRect(x: mark.maxX - size + 1, y: button.isFlipped ? top : button.bounds.height - top - size, width: size, height: size)
    }

    // ---- Waiting on the user: open todos with a gate, asked of the server every few seconds ----
    var needs = 0
    var gates: [[String: Any]] = []
    var notified: Set<String>? = nil // gate ids already announced; nil until the first answer (no burst at launch)

    func pollNeeds() {
        var request = URLRequest(url: url.appendingPathComponent("api/needs"))
        request.timeoutInterval = 5
        URLSession.shared.dataTask(with: request) { data, _, _ in
            let body = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            DispatchQueue.main.async {
                // A server that doesn't answer shows nothing rather than a stale count.
                let gates = body?["gates"] as? [[String: Any]] ?? []
                self.gates = gates
                self.setNeeds(gates.count)
                if body != nil { self.announce(gates) }
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.pollNeeds() }
            }
        }.resume()
    }

    func setNeeds(_ n: Int) {
        guard let button = item.button, n != needs else { return }
        needs = n
        button.title = n > 0 ? "\(n)" : ""
        if n > 0 {
            button.attributedTitle = NSAttributedString(string: "\(n)", attributes: [.foregroundColor: NSColor.systemRed, .font: button.font ?? .menuBarFont(ofSize: 0)])
        }
        button.toolTip = n > 0 ? "\(n) waiting on you" : nil
        placeDot()
    }

    // A notification for each gate that wasn't there before; the first poll only remembers what is already open.
    func announce(_ gates: [[String: Any]]) {
        let ids = Set(gates.compactMap { $0["id"] as? String })
        guard let seen = notified else { notified = ids; return }
        for g in gates {
            guard let id = g["id"] as? String, !seen.contains(id) else { continue }
            let content = UNMutableNotificationContent()
            content.title = g["text"] as? String ?? "log"
            content.body = [g["gate"] as? String, (g["choices"] as? [String])?.joined(separator: " / ")].compactMap { $0 }.joined(separator: ": ")
            content.sound = .default
            content.userInfo = ["todo": id]
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "gate-\(id)", content: content, trigger: nil))
        }
        notified = ids
    }

    func userNotificationCenter(_: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        showTodo(response.notification.request.content.userInfo["todo"] as? String)
        done()
    }

    func userNotificationCenter(_: UNUserNotificationCenter, willPresent _: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound])
    }

    func isReply(_ message: [String: Any]) -> Bool {
        message["role"] as? String == "assistant"
            && !((message["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func handle(_ event: [String: Any]) {
        switch event["type"] as? String {
        case "reset":
            let messages = event["messages"] as? [[String: Any]] ?? []
            let last = messages.last(where: isReply).flatMap { $0["id"] as? Int } ?? -1
            // The reset that opens each connection carries busy; a later one (the transcript shrank) does not.
            if let nowBusy = event["busy"] as? Bool {
                if connectedBefore && !nowBusy && last > lastReply { notify() }
                connectedBefore = true
                busy = nowBusy
            }
            lastReply = last
            replied = false
        case "message":
            guard let message = event["message"] as? [String: Any], isReply(message) else { return }
            lastReply = message["id"] as? Int ?? lastReply
            // The reply and the end of the run arrive in either order.
            if busy { replied = true } else { notify() }
        case "live":
            let nowBusy = event["busy"] as? Bool ?? false
            if busy && !nowBusy && replied { notify() }
            if nowBusy && !busy { replied = false }
            busy = nowBusy
        default:
            break
        }
    }

    func notify() {
        replied = false
        if !popover.isShown && !(inWindow && window?.isKeyWindow == true) { setUnread(true) }
    }

    func setUnread(_ unread: Bool) {
        dot.isHidden = !unread
        item.button?.image?.accessibilityDescription = unread ? "log, new reply" : "log"
    }

    // The Dock icon (kept in the Dock as a launcher since 2026-11-14) and launching log again open the window; the menu
    // bar icon is the way to the panel.
    func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
        showWindow()
        return false
    }

    // The panel must never stay blank. WebKit's content process can die overnight (memory pressure, a crash) and the
    // server restarts often, so: reload when the process dies, retry failed loads with a backoff, and on every open
    // check the page actually rendered.
    func reload() {
        loaded = false
        web.load(URLRequest(url: url))
    }

    func webView(_: WKWebView, didFinish _: WKNavigation!) {
        loaded = true
        retryDelay = 0.5
    }

    func webViewWebContentProcessDidTerminate(_: WKWebView) { reload() }

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_: WKWebView, didFail _: WKNavigation!, withError error: Error) { failed(error) }

    func failed(_ error: Error) {
        loaded = false
        // A navigation the policy cancelled (a link opened in the browser) or superseded by a newer load is not a failure.
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return } // frame load interrupted by policy change
        guard !retryPending else { return }
        retryPending = true
        let delay = retryDelay
        retryDelay = min(retryDelay * 2, 8)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            self.retryPending = false
            if !self.loaded && !self.web.isLoading { self.reload() }
        }
    }

    // Reloads unless the chat has rendered: the last load succeeded and React has put something in #root.
    func reviveIfBlank() {
        if web.isLoading { return }
        if !loaded || web.url == nil { return reload() }
        web.evaluateJavaScript("document.getElementById('root')?.childElementCount ?? 0") { result, error in
            if error != nil || ((result as? Int) ?? 0) == 0 { self.reload() }
        }
    }

    // Links never replace the chat: the panel only shows log itself (localhost:4747); anything else the main frame
    // would navigate to opens in the default browser instead. Subframes (sandboxed live blocks) are left alone.
    func isOwn(_ target: URL) -> Bool {
        target.scheme == "about" || (target.scheme == url.scheme && target.host == url.host && target.port == url.port)
    }

    func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        // A save (<a download>, web/src/lib/download.ts) is a download, never a navigation: allowed, WKWebView would
        // replace the chat with the raw file and leave no way back (Workers' nightly vet, 11-17).
        if action.shouldPerformDownload { return decisionHandler(.download) }
        guard let target = action.request.url, action.targetFrame?.isMainFrame ?? true, !isOwn(target) else {
            return decisionHandler(.allow)
        }
        NSWorkspace.shared.open(target)
        decisionHandler(.cancel)
    }

    // A response sent as an attachment (?download=1), or one the panel can't show: a download, not a page.
    func webView(_: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let attachment = disposition.lowercased().hasPrefix("attachment")
        decisionHandler(response.isForMainFrame && (attachment || !response.canShowMIMEType) ? .download : .allow)
    }

    func webView(_: WKWebView, navigationAction _: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_: WKWebView, navigationResponse _: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    // Downloads go to ~/Downloads under the server's name ("name 2.pdf" when taken) and are shown in Finder when done.
    private var saving: [ObjectIdentifier: URL] = [:]
    func download(_ download: WKDownload, decideDestinationUsing _: URLResponse, suggestedFilename name: String,
                  completionHandler done: @escaping (URL?) -> Void) {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        let base = (name as NSString).deletingPathExtension, ext = (name as NSString).pathExtension
        var dest = dir.appendingPathComponent(name), n = 2
        while FileManager.default.fileExists(atPath: dest.path) {
            dest = dir.appendingPathComponent(ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)"); n += 1
        }
        saving[ObjectIdentifier(download)] = dest
        done(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let dest = saving.removeValue(forKey: ObjectIdentifier(download)) { NSWorkspace.shared.activateFileViewerSelecting([dest]) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData _: Data?) {
        saving.removeValue(forKey: ObjectIdentifier(download))
        NSLog("log: download failed: %@", error.localizedDescription)
    }

    // <input type="file"> (the composer's attach button): WKWebView shows no picker unless the app opens one.
    func webView(_: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame _: WKFrameInfo,
                 completionHandler done: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        NSApp.activate(ignoringOtherApps: true)
        done(panel.runModal() == .OK ? panel.urls : nil)
    }

    // alert() and confirm() (e.g. "Discard your unsaved edits?"): without these, WKWebView skips alerts and
    // answers every confirm with false.
    func webView(_: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame _: WKFrameInfo,
                 completionHandler done: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        done()
    }

    func webView(_: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame _: WKFrameInfo,
                 completionHandler done: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        done(alert.runModal() == .alertFirstButtonReturn)
    }

    // target="_blank" and window.open: the default browser, never a new web view.
    func webView(_: WKWebView, createWebViewWith _: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures _: WKWindowFeatures) -> WKWebView? {
        if let target = action.request.url, target.scheme != "about" { NSWorkspace.shared.open(target) }
        return nil
    }

    // The page asks to fill the screen and back, {type: "expand", on}, or for the window, {type: "window"}. In the
    // window, the page's header is the title bar: {type: "drag"} on a mouse down there moves the window, and
    // {type: "titleDoubleClick"} does what a title bar double-click does.
    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        switch body["type"] as? String {
        case "expand": if !inWindow { setExpanded(body["on"] as? Bool ?? !expanded) }
        case "window": showWindow()
        case "drag":
            if inWindow, let down = web.lastMouseDown, NSEvent.pressedMouseButtons & 1 != 0 { window?.performDrag(with: down) }
        case "titleDoubleClick":
            guard inWindow, let window else { return }
            let action = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") ?? "Maximize"
            if action == "Minimize" { window.performMiniaturize(nil) } else if action != "None" { window.performZoom(nil) }
        default: break
        }
    }

    // Grows the panel to its screen's visible frame (inside the menu bar and Dock), less room for the popover's
    // arrow and edges, or back to its normal size, and tells the page.
    func setExpanded(_ on: Bool) {
        expanded = on
        var size = normalSize
        if on, let frame = (item.button?.window?.screen ?? NSScreen.main)?.visibleFrame {
            size = NSSize(width: frame.width - 16, height: frame.height - 24)
        }
        popover.contentSize = size
        web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('log:expanded', { detail: \(on) }))")
    }

    func popoverDidClose(_: Notification) { if expanded { setExpanded(false) } }

    // ---- The window ----
    func place(in container: NSView) {
        guard web.superview !== container else { return }
        web.removeFromSuperview()
        web.frame = container.bounds
        container.addSubview(web)
    }

    // Tells the page where it is, now and on every load after: window.logInWindow and <html data-window>, with a
    // log:window event, so the header clears the traffic lights and the panel-only buttons hide.
    func markPage(window on: Bool) {
        let js = "window.logInWindow = \(on); document.documentElement.toggleAttribute('data-window', \(on)); window.dispatchEvent(new CustomEvent('log:window', { detail: \(on) }))"
        let scripts = web.configuration.userContentController
        scripts.removeAllUserScripts()
        scripts.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web.evaluateJavaScript(js)
    }

    func makeWindow() -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1040, height: 780),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.title = "log"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        // An empty toolbar makes the title bar as tall as the page's header, so the traffic lights sit in its middle.
        window.toolbar = NSToolbar(identifier: "log")
        window.toolbarStyle = .unifiedCompact
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 380, height: 420)
        window.contentView = NSView()
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("log window")
        return window
    }

    @objc func showWindow() {
        let window = self.window ?? makeWindow()
        self.window = window
        popover.close() // at once: the web view is about to leave it
        if expanded { setExpanded(false) }
        if let content = window.contentView { place(in: content) }
        if !inWindow { markPage(window: true) }
        inWindow = true
        NSApp.setActivationPolicy(.regular)
        setUpWindowMenu()
        setUnread(false)
        reviveIfBlank()
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(web)
        NSApp.activate()
    }

    func windowWillClose(_: Notification) {
        inWindow = false
        place(in: panelView)
        markPage(window: false)
        setUpEditMenu()
        NSApp.setActivationPolicy(.accessory)
    }

    func windowDidBecomeKey(_: Notification) { setUnread(false) }

    // The Dock and ⌘-Tab icon: the contact card's avatar (the log mark in a circle, as at the top of the chat; the user
    // 2026-11-14 17:57), on macOS's 1024 grid with an 824 circle, its soft shadow and faint ring.
    func setUpDockIcon() {
        guard let mark = Bundle.main.url(forResource: "icon-512", withExtension: "png").flatMap({ NSImage(contentsOf: $0) }) else { return }
        NSApp.applicationIconImage = NSImage(size: NSSize(width: 1024, height: 1024), flipped: false) { _ in
            let disc = NSRect(x: 100, y: 100, width: 824, height: 824)
            NSGraphicsContext.saveGraphicsState()
            let shadow = NSShadow()
            shadow.shadowColor = NSColor.black.withAlphaComponent(0.3)
            shadow.shadowOffset = NSSize(width: 0, height: -10)
            shadow.shadowBlurRadius = 20
            shadow.set()
            NSColor(red: 0.96, green: 0.91, blue: 0.84, alpha: 1).setFill()
            NSBezierPath(ovalIn: disc).fill()
            NSGraphicsContext.restoreGraphicsState()
            NSGraphicsContext.saveGraphicsState()
            NSBezierPath(ovalIn: disc).addClip()
            mark.draw(in: disc)
            NSGraphicsContext.restoreGraphicsState()
            NSColor.black.withAlphaComponent(0.05).setStroke()
            let ring = NSBezierPath(ovalIn: disc.insetBy(dx: 4, dy: 4))
            ring.lineWidth = 8
            ring.stroke()
            return true
        }
    }

    // While the window is open the menu bar item brings it forward instead: the page lives in one place at a time.
    @objc func toggle() { popover.isShown ? popover.performClose(nil) : show() }

    // A left click opens or closes the panel; a right click (or Control-click) drops the menu.
    @objc func clicked() {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true { return showMenu() }
        if let event, let button = item.button, needs > 0,
           button.convert(event.locationInWindow, from: nil).x > (button.cell?.imageRect(forBounds: button.bounds).maxX ?? .infinity) {
            return showSheet()
        }
        toggle()
    }

    // The count's click: the panel (or the window, when open), on the newest todo waiting on the user.
    func showSheet() { showTodo(gates.last?["id"] as? String) }

    func showTodo(_ id: String?) {
        if inWindow { showWindow() } else if !popover.isShown { show() }
        guard let id, let quoted = try? String(data: JSONSerialization.data(withJSONObject: [id]), encoding: .utf8) else { return }
        web.evaluateJavaScript("window.logOpenTodo?.(...\(quoted))")
    }

    // ---- Restart, from outside the server ----
    // This is the restart that works when the server can't answer (dead, hung, crashed): it never talks to the server,
    // only to launchd. The contact card's Restart (/api/restart) is the other one, for a server that is up.
    let agent = "local.log.rexcel.log" // the launchd job that runs `rexcel daemon`

    func showMenu() {
        let menu = NSMenu()
        let status = NSMenuItem(title: serverAnswers() ? (busy ? "log is working" : "log is up") : "log is not answering", action: nil, keyEquivalent: "")
        status.isEnabled = false
        menu.addItem(status)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Open window", action: #selector(showWindow), keyEquivalent: "n").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Restart log server", action: #selector(restartServer), keyEquivalent: "").target = self
        if !remote { menu.addItem(withTitle: "Open error log", action: #selector(openErrorLog), keyEquivalent: "").target = self }
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit log.app", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        guard let button = item.button else { return }
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.height + 4), in: button)
    }

    // Whether the server answers within a second (the menu's status line), asked fresh each time the menu opens.
    func serverAnswers() -> Bool {
        var request = URLRequest(url: url.appendingPathComponent("log.svg"))
        request.timeoutInterval = 1
        var ok = false
        let done = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { _, response, _ in
            ok = (response as? HTTPURLResponse)?.statusCode == 200
            done.signal()
        }.resume()
        _ = done.wait(timeout: .now() + 1.5)
        return ok
    }

    @discardableResult
    func run(_ path: String, _ args: [String]) -> Int32 {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return -1 }
        p.waitUntilExit()
        return p.terminationStatus
    }

    @objc func restartServer() {
        if busy {
            let alert = NSAlert()
            alert.messageText = "log is working"
            alert.informativeText = "Restarting cuts off the running step. The conversation and queued messages are kept."
            alert.addButton(withTitle: "Restart anyway")
            alert.addButton(withTitle: "Cancel")
            NSApp.activate()
            if alert.runModal() != .alertFirstButtonReturn { return }
        }
        if remote {
            // Only a server that answers can be restarted from here; forced, since the alert above already asked.
            var request = URLRequest(url: url.appendingPathComponent("api/restart"))
            request.httpMethod = "POST"
            // log refuses a state-changing request whose Origin isn't its own page's (origin.mjs sameOrigin); this one
            // is the panel's, for the log it shows (the token file is on that other machine).
            request.setValue(ownOrigin, forHTTPHeaderField: "Origin")
            request.httpBody = Data(#"{"force":true}"#.utf8)
            URLSession.shared.dataTask(with: request).resume()
            busy = false
            retryDelay = 0.5
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { self.reload() }
            return
        }
        let domain = "gui/\(getuid())/\(agent)"
        // launchd: kill whatever is running (hung or not) and start it again. Without the agent loaded (log under
        // `rexcel serve` in a Rex block), end the server and let the serve loop start it again.
        if run("/bin/launchctl", ["print", domain]) == 0 {
            run("/bin/launchctl", ["kickstart", "-k", domain])
        } else {
            run("/usr/bin/pkill", ["-f", "rexcel/log.mjs"])
        }
        busy = false
        // The failed-load backoff reloads too, but start fresh so the panel comes back as soon as the server does.
        retryDelay = 0.5
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.reload() }
    }

    @objc func openErrorLog() {
        let err = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".rexcel/logs/log.err")
        NSWorkspace.shared.open(err)
    }

    func show() {
        if inWindow { return showWindow() }
        guard let button = item.button else { return }
        setUnread(false)
        reviveIfBlank()
        NSApp.activate()
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        // WebKit focuses the page, and draws its caret, only while the web view is first responder of a key window.
        guard let window = web.window else { return }
        window.makeKey()
        window.makeFirstResponder(web)
    }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
