// Phase 0 experiment probe for partner screen sharing (2026-12-18).
// Measures, without assuming any production code path:
//   E1: SLSIsScreenWatcherPresent availability + baseline value, and whether a
//       one-shot CoreGraphics capture or an SCStream sets the window-server flag.
//   E3: whether SCShareableContent / CGWindowListCopyWindowInfo enumerate the
//       system StatusIndicator privacy-indicator window.
//   Permission reality: reports CGPreflightScreenCaptureAccess and whether a
//       one-shot display image returns non-null, non-black pixels.
// Diagnostic only: no invented ABI beyond the established () -> Bool watcher symbol.
import Foundation
import CoreGraphics
import ScreenCaptureKit
import Darwin

func resolveWatcher() -> (@convention(c) () -> Bool)? {
    for library in ["/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
                    "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"] {
        guard let handle = dlopen(library, RTLD_LAZY | RTLD_LOCAL) else { continue }
        defer { dlclose(handle) }
        for symbol in ["SLSIsScreenWatcherPresent", "CGSIsScreenWatcherPresent"] {
            if let address = dlsym(handle, symbol) {
                return unsafeBitCast(address, to: (@convention(c) () -> Bool).self)
            }
        }
    }
    return nil
}

func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
}

// Sample the center region of a CGImage and report whether it is uniformly black.
func imageIsMostlyBlack(_ image: CGImage) -> Bool {
    let width = image.width, height = image.height
    guard width > 0, height > 0 else { return true }
    let bytesPerPixel = 4
    let bytesPerRow = bytesPerPixel * width
    var data = [UInt8](repeating: 0, count: bytesPerRow * height)
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let context = CGContext(data: &data, width: width, height: height,
                                  bitsPerComponent: 8, bytesPerRow: bytesPerRow,
                                  space: colorSpace,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return true }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    // Sample a coarse grid; count non-black pixels.
    var nonBlack = 0, samples = 0
    var y = 0
    while y < height {
        var x = 0
        while x < width {
            let offset = y * bytesPerRow + x * bytesPerPixel
            if data[offset] > 8 || data[offset + 1] > 8 || data[offset + 2] > 8 { nonBlack += 1 }
            samples += 1
            x += max(1, width / 64)
        }
        y += max(1, height / 64)
    }
    return samples > 0 && nonBlack == 0
}

func enumerateWindows() -> [[String: Any]] {
    let options = CGWindowListOption(arrayLiteral: .optionOnScreenOnly, .excludeDesktopElements)
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { return [] }
    return list.map { info in
        let owner = info[kCGWindowOwnerName as String] as? String ?? ""
        let name = info[kCGWindowName as String] as? String ?? ""
        let layer = info[kCGWindowLayer as String] as? Int ?? -1
        let ownerPID = info[kCGWindowOwnerPID as String] as? Int ?? -1
        return ["owner": owner, "name": name, "layer": layer, "pid": ownerPID]
    }
}

func runExperiment() async {
    let watcher = resolveWatcher()
    var report: [String: Any] = [
        "type": "phase0-probe",
        "os": ProcessInfo.processInfo.operatingSystemVersionString,
        "watcherSymbolAvailable": watcher != nil,
        "screenPermission": CGPreflightScreenCaptureAccess(),
    ]
    if let watcher {
        report["watcherBaseline"] = watcher()
    }

    // E3: window enumeration (CGWindowListCopyWindowInfo works without pixels grant).
    let windows = enumerateWindows()
    let statusIndicator = windows.filter { $0["name"] as? String == "StatusIndicator" }
    report["windowCount"] = windows.count
    report["statusIndicatorWindows"] = statusIndicator
    report["statusIndicatorOwners"] = Array(Set(statusIndicator.compactMap { $0["owner"] as? String }))

    // E1 (one-shot): does a one-shot display capture return pixels, and does it set the flag?
    var onlineCount: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &onlineCount)
    var onlineDisplays = [CGDirectDisplayID](repeating: 0, count: Int(onlineCount))
    CGGetOnlineDisplayList(onlineCount, &onlineDisplays, &onlineCount)
    var oneShot: [String: Any] = [:]
    if let displayID = onlineDisplays.first {
        if let image = CGDisplayCreateImage(displayID) {
            let black = imageIsMostlyBlack(image)
            oneShot = ["nonNull": true, "width": image.width, "height": image.height, "mostlyBlack": black]
            if let watcher { oneShot["watcherDuringOneShot"] = watcher() }
        } else {
            oneShot = ["nonNull": false]
            if let watcher { oneShot["watcherAfterFailedOneShot"] = watcher() }
        }
    } else {
        oneShot = ["noDisplay": true]
    }
    report["oneShotCapture"] = oneShot

    // E1 (SCStream): start a stream and observe the watcher flag, if permission allows.
    var streamReport: [String: Any] = ["attempted": true]
    if CGPreflightScreenCaptureAccess() {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            // E3: does SCShareableContent enumerate the StatusIndicator window, and what is capturable?
            report["scContentDisplayCount"] = content.displays.count
            report["scContentDisplays"] = content.displays.map { ["id": $0.displayID, "width": $0.width, "height": $0.height] }
            report["scContentWindows"] = content.windows.map {
                ["id": $0.windowID, "name": $0.title ?? "", "layer": $0.windowLayer,
                 "owner": $0.owningApplication?.applicationName ?? "",
                 "bundle": $0.owningApplication?.bundleIdentifier ?? ""]
            }
            report["scContentStatusIndicator"] = content.windows.filter { $0.title == "StatusIndicator" }.map {
                ["id": $0.windowID, "layer": $0.windowLayer, "owner": $0.owningApplication?.applicationName ?? "",
                 "bundle": $0.owningApplication?.bundleIdentifier ?? "none"]
            }
            guard let display = content.displays.first else {
                streamReport = ["attempted": true, "noDisplay": true]
                report["scStream"] = streamReport
                emit(report)
                return
            }
            let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
            let configuration = SCStreamConfiguration()
            configuration.width = 640
            configuration.height = 360
            let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
            try await stream.startCapture()
            // Give the window server a moment to attach the stream.
            try await Task.sleep(nanoseconds: 400_000_000)
            if let watcher {
                streamReport["watcherDuringStream"] = watcher()
                streamReport["started"] = true
            } else {
                streamReport["started"] = true
                streamReport["watcherSymbolAvailable"] = false
            }
            // Re-enumerate while the stream is active: the indicator window appears once capture starts.
            let activeWindows = enumerateWindows()
            let activeIndicator = activeWindows.filter { $0["name"] as? String == "StatusIndicator" }
            streamReport["statusIndicatorWhileCapturing"] = activeIndicator
            // Does SCShareableContent list the indicator during capture (for updateContentFilter exclusion)?
            do {
                let reContent = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                let reIndicator = reContent.windows.filter { $0.title == "StatusIndicator" }
                streamReport["scContentIndicatorDuringCapture"] = reIndicator.map {
                    ["id": $0.windowID, "layer": $0.windowLayer, "bundle": $0.owningApplication?.bundleIdentifier ?? "none"]
                }
                let reContentAll = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                streamReport["scContentIndicatorDuringCaptureInclDesktop"] =
                    reContentAll.windows.filter { $0.title == "StatusIndicator" }.count
            } catch {
                streamReport["scContentRequeryError"] = "\(error)"
            }
            // E3 decisive test: is the dot actually on-screen during capture? Sample the
            // StatusIndicator bounds with a one-shot display capture (raw composited output).
            let options = CGWindowListOption(arrayLiteral: .optionOnScreenOnly, .excludeDesktopElements)
            if let info = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] {
                for window in info where window[kCGWindowName as String] as? String == "StatusIndicator" {
                    if let bounds = window[kCGWindowBounds as String] as? [String: Any],
                       let x = bounds["X"] as? CGFloat, let y = bounds["Y"] as? CGFloat,
                       let w = bounds["Width"] as? CGFloat, let h = bounds["Height"] as? CGFloat,
                       w > 0, h > 0,
                       let displayID = onlineDisplays.first,
                       let shot = CGDisplayCreateImage(displayID) {
                        // CGDisplayCreateImage is top-left origin, full-res; bounds are in points.
                        let scale = CGFloat(shot.width) / CGDisplayBounds(displayID).width
                        let rect = CGRect(x: x * scale, y: y * scale, width: w * scale, height: h * scale)
                        if let cropped = shot.cropping(to: rect) {
                            streamReport["statusIndicatorBounds"] = ["x": x, "y": y, "w": w, "h": h]
                            // Average color and most-saturated pixel of the indicator region on the raw display.
                            let cw = cropped.width, ch = cropped.height
                            var data = [UInt8](repeating: 0, count: cw * ch * 4)
                            let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
                            if let ctx = CGContext(data: &data, width: cw, height: ch, bitsPerComponent: 8,
                                                   bytesPerRow: cw * 4, space: cs,
                                                   bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) {
                                ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: cw, height: ch))
                                var rs = 0, gs = 0, bs = 0
                                let n = cw * ch
                                var bestSat = -1, bestPixel = [0, 0, 0]
                                for i in 0..<n {
                                    let r = Int(data[i*4]), g = Int(data[i*4+1]), b = Int(data[i*4+2])
                                    rs += r; gs += g; bs += b
                                    let sat = max(r, g, b) - min(r, g, b)
                                    if sat > bestSat { bestSat = sat; bestPixel = [r, g, b] }
                                }
                                streamReport["statusIndicatorAvgPixel"] = [rs/n, gs/n, bs/n]
                                streamReport["statusIndicatorMostSaturatedPixel"] = bestPixel
                                streamReport["statusIndicatorMaxSaturation"] = bestSat
                            }
                        }
                    }
                }
            }
            try? await stream.stopCapture()
            try? await Task.sleep(nanoseconds: 300_000_000)
            if let watcher { streamReport["watcherAfterStop"] = watcher() }
        } catch {
            let ns = error as NSError
            streamReport = ["attempted": true, "started": false, "domain": ns.domain, "code": ns.code]
        }
    } else {
        streamReport = ["attempted": true, "started": false, "reason": "no-screen-permission"]
    }
    report["scStream"] = streamReport
    emit(report)
}

@main struct Phase0Main {
    static func main() async {
        await runExperiment()
    }
}
