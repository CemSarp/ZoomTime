// Activate an app and click at given screen-point coordinates: ./click-at <bundleID> <x1> <y1> [<x2> <y2> ...]
import AppKit
import CoreGraphics

let args = CommandLine.arguments
guard args.count >= 4 else { print("usage: click-at <bundleID> <x> <y> [...]"); exit(1) }
let bundleID = args[1]
let ws = NSWorkspace.shared
if let app = ws.runningApplications.first(where: { $0.bundleIdentifier == bundleID }) {
    app.activate(options: [.activateIgnoringOtherApps])
} else {
    print("no running app \(bundleID)"); exit(1)
}
usleep(600_000)
var i = 2
while i + 1 < args.count {
    let x = Double(args[i])!, y = Double(args[i + 1])!
    CGWarpMouseCursorPosition(CGPoint(x: x, y: y))
    usleep(120_000)
    let src = CGEventSource(stateID: .combinedSessionState)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(60_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(500_000)
    i += 2
}
print("clicked")