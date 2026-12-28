// Presses the "Allow" button on Chrome's native extension-permission dialog via macOS AX.
// The dialog (ExtensionInstallDialogView) only resolves on a real click; this is the click.
// Usage: auto-allow --pid <chrome-pid> [--timeout 40] | auto-allow --check
import ApplicationServices
import Foundation

func attr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success else { return nil }
    return v
}

func title(_ el: AXUIElement) -> String { (attr(el, kAXTitleAttribute) as? String) ?? "" }
func role(_ el: AXUIElement) -> String { (attr(el, kAXRoleAttribute) as? String) ?? "" }
func children(_ el: AXUIElement) -> [AXUIElement] { (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func isEnabled(_ el: AXUIElement) -> Bool { (attr(el, kAXEnabledAttribute) as? Bool) ?? true }

func findAllow(_ el: AXUIElement, depth: Int, visited: inout Int) -> AXUIElement? {
    if visited > 4000 || depth > 14 { return nil }
    visited += 1
    if role(el) == kAXButtonRole as String {
        let t = title(el).trimmingCharacters(in: .whitespaces)
        if t.caseInsensitiveCompare("Allow") == .orderedSame && isEnabled(el) { return el }
    }
    for c in children(el) {
        if let hit = findAllow(c, depth: depth + 1, visited: &visited) { return hit }
    }
    return nil
}

let args = Array(CommandLine.arguments.dropFirst())
if args.contains("--check") {
    let trusted = AXIsProcessTrusted()
    print(trusted ? "trusted" : "untrusted")
    exit(trusted ? 0 : 2)
}

var pid: pid_t = 0
var timeoutSec = 40.0
var i = 0
while i + 1 < args.count {
    if args[i] == "--pid" { pid = pid_t(args[i + 1]) ?? 0 }
    if args[i] == "--timeout" { timeoutSec = Double(args[i + 1]) ?? 40.0 }
    i += 2
}
guard pid > 0 else { FileHandle.standardError.write("usage: auto-allow --pid <pid> [--timeout s]\n".data(using: .utf8)!); exit(2) }
guard AXIsProcessTrusted() else { print("auto-allow: untrusted"); exit(2) }

let app = AXUIElementCreateApplication(pid)
let deadline = Date().addingTimeInterval(timeoutSec)
while Date() < deadline {
    if let windows = attr(app, kAXWindowsAttribute) as? [AXUIElement] {
        for w in windows {
            var visited = 0
            if let button = findAllow(w, depth: 0, visited: &visited) {
                let err = AXUIElementPerformAction(button, kAXPressAction as CFString)
                print("auto-allow: pressed Allow (window: \(title(w)), err=\(err.rawValue))")
                exit(err == .success ? 0 : 1)
            }
        }
    }
    usleep(300_000)
}
print("auto-allow: no Allow dialog within \(Int(timeoutSec))s")
exit(1)
