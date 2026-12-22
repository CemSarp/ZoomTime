// Activate an app and post a Space keypress (toggles Netflix playback on its watch page).
// CGEventPost needs no TCC permission; AppleScript/System Events does.
import AppKit
import CoreGraphics

let bundleID = CommandLine.arguments.dropFirst().first ?? "com.google.Chrome"
let ws = NSWorkspace.shared
if let app = ws.runningApplications.first(where: { $0.bundleIdentifier == bundleID }) {
    app.activate(options: [.activateIgnoringOtherApps])
} else {
    print("no running app with bundle id \(bundleID)")
    exit(1)
}
usleep(700_000)
let src = CGEventSource(stateID: .combinedSessionState)
let down = CGEvent(keyboardEventSource: src, virtualKey: 49, keyDown: true)
let up = CGEvent(keyboardEventSource: src, virtualKey: 49, keyDown: false)
down?.post(tap: .cghidEventTap)
usleep(80_000)
up?.post(tap: .cghidEventTap)
print("posted space to \(bundleID)")