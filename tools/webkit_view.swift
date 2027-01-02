// tools/check_webkit.py 用的小程序：开一个看不见的 WebKit 窗口（和 Safari 同一个引擎），从标准输入一行收一条 JSON 指令，结果一行一条写回去。
// 不抢焦点、不进 Dock、只许连本机；数据放在一次性的存储里，用完删掉（隐身模式存不了录音，所以不能用隐身的）。
import Cocoa
import WebKit

final class Driver: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  var storeID: UUID?; var web: WKWebView!, win: NSWindow!, errors: [String] = [], loaded: (() -> Void)?
  func out(_ o: [String: Any]) {
    let d = try! JSONSerialization.data(withJSONObject: o, options: [.fragmentsAllowed]); FileHandle.standardOutput.write(d); FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  }
  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { errors.append("\(m.body)") }
  func webView(_ w: WKWebView, didFinish n: WKNavigation!) { let f = loaded; loaded = nil; f?() }
  func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { let f = loaded; loaded = nil; errors.append("load: \(e)"); f?() }
  func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { let f = loaded; loaded = nil; errors.append("load: \(e)"); f?() }
  func open(_ o: [String: Any], done: @escaping () -> Void) {
    let cfg = WKWebViewConfiguration(); let id = UUID(); storeID = id; cfg.websiteDataStore = WKWebsiteDataStore(forIdentifier: id); cfg.mediaTypesRequiringUserActionForPlayback = []
    let u = cfg.userContentController; u.add(self, name: "err")
    let catchAll = "addEventListener('error', e => webkit.messageHandlers.err.postMessage(String(e.message) + ' @' + e.filename + ':' + e.lineno)); addEventListener('unhandledrejection', e => webkit.messageHandlers.err.postMessage('promise: ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason)));"
    u.addUserScript(WKUserScript(source: catchAll + (o["init"] as? String ?? ""), injectionTime: .atDocumentStart, forMainFrameOnly: true))
    let w = o["w"] as? Double ?? 820, h = o["h"] as? Double ?? 1180, r = NSRect(x: 0, y: 0, width: w, height: h)
    web = WKWebView(frame: r, configuration: cfg); web.navigationDelegate = self; web.uiDelegate = self
    if let ua = o["ua"] as? String { web.customUserAgent = ua }
    let s = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
    if web.responds(to: s) { typealias F = @convention(c) (NSObject, Selector, Bool) -> Void; unsafeBitCast(web.method(for: s), to: F.self)(web, s, false) }
    win = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: w, height: h), styleMask: [.borderless], backing: .buffered, defer: false)
    win.appearance = NSAppearance(named: (o["dark"] as? Bool ?? false) ? .darkAqua : .aqua)
    win.isReleasedWhenClosed = false; win.contentView = web; win.ignoresMouseEvents = true; win.orderBack(nil); win.setFrameOrigin(NSPoint(x: -20000, y: -20000))
    let ok = ["^http://127\\\\.0\\\\.0\\\\.1", "^ws://127\\\\.0\\\\.0\\\\.1", "^blob:", "^data:"].map { "{\"trigger\":{\"url-filter\":\"\($0)\"},\"action\":{\"type\":\"ignore-previous-rules\"}}" }
    let rules = "[{\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}}," + ok.joined(separator: ",") + "]"
    WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "only-local", encodedContentRuleList: rules) { list, e in
      guard let list else { self.out(["ok": false, "error": "rules \(String(describing: e))"]); return }
      u.add(list); self.loaded = done; self.web.load(URLRequest(url: URL(string: o["url"] as! String)!))
    }
  }
  func run(_ o: [String: Any]) {
    switch o["op"] as? String {
    case "open": open(o) { self.out(["ok": true]) }
    case "js":
      web.callAsyncJavaScript(o["code"] as! String, arguments: o["args"] as? [String: Any] ?? [:], in: nil, in: .page) { r in
        switch r { case .success(let v): self.out(["ok": true, "value": JSONSerialization.isValidJSONObject([v]) ? v : NSNull()]); case .failure(let e): self.out(["ok": false, "error": "\((e as NSError).userInfo)"]) }
      }
    case "shot":
      let c = WKSnapshotConfiguration(); c.afterScreenUpdates = true
      web.takeSnapshot(with: c) { img, e in
        guard let img, let t = img.tiffRepresentation, let b = NSBitmapImageRep(data: t), let p = b.representation(using: .png, properties: [:]) else { self.out(["ok": false, "error": "\(String(describing: e))"]); return }
        try? p.write(to: URL(fileURLWithPath: o["path"] as! String)); self.out(["ok": true])
      }
    case "errors": out(["ok": true, "value": errors]); errors = []
    case "bye":
      web.stopLoading(); web.removeFromSuperview(); web = nil; win.contentView = nil
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { WKWebsiteDataStore.remove(forIdentifier: self.storeID!) { e in self.out(["ok": e == nil, "error": "\(String(describing: e))"]); } }
    default: NSApp.terminate(nil)
    }
  }
}
let app = NSApplication.shared; app.setActivationPolicy(.prohibited)
let d = Driver()
Thread.detachNewThread { while let l = readLine() { if let o = (try? JSONSerialization.jsonObject(with: l.data(using: .utf8)!)) as? [String: Any] { DispatchQueue.main.async { d.run(o) } } }; DispatchQueue.main.async { NSApp.terminate(nil) } }
app.run()
