// Stealth verification probe (2026-12-23). Measures, without assuming production code:
//   1. SLSIsScreenWatcherPresent baseline.
//   2. One-shot (M2 stealth) polling: does CGDisplayCreateImage polling leave the watcher flag
//      clear, and are the captured frames non-black (validated pixels, i.e. not a black DRM
//      surface)? Samples the flag throughout and saves the last frame as a PNG for inspection.
//   3. SCStream comparison: does holding a stream set the flag, and clear it on stop?
// Diagnostic only. Emits one JSON report on stdout.
import Foundation
import CoreGraphics
import ImageIO
import ScreenCaptureKit
import Darwin
import UniformTypeIdentifiers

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

// Downsample an image into a luminance/non-black summary. Samples a coarse grid for speed.
struct FrameStats { var meanLuma: Double = 0; var nonBlackFraction: Double = 0; var samples = 0 }
func frameStats(_ image: CGImage) -> FrameStats {
    let width = image.width, height = image.height
    guard width > 2, height > 2 else { return FrameStats() }
    let bytesPerPixel = 4, bytesPerRow = bytesPerPixel * width
    var data = [UInt8](repeating: 0, count: bytesPerRow * height)
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let context = CGContext(data: &data, width: width, height: height,
                                  bitsPerComponent: 8, bytesPerRow: bytesPerRow,
                                  space: colorSpace,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return FrameStats() }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    var stats = FrameStats()
    let stepX = max(1, width / 96), stepY = max(1, height / 96)
    var lumaSum = 0.0, nonBlack = 0
    var y = 0
    while y < height {
        var x = 0
        while x < width {
            let o = y * bytesPerRow + x * bytesPerPixel
            let r = Double(data[o]), g = Double(data[o + 1]), b = Double(data[o + 2])
            lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b
            if r > 8 || g > 8 || b > 8 { nonBlack += 1 }
            stats.samples += 1
            x += stepX
        }
        y += stepY
    }
    if stats.samples > 0 {
        stats.meanLuma = lumaSum / Double(stats.samples)
        stats.nonBlackFraction = Double(nonBlack) / Double(stats.samples)
    }
    return stats
}

func savePNG(_ image: CGImage, to path: String) -> Bool {
    guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL,
                                                     UTType.png.identifier as CFString, 1, nil) else { return false }
    CGImageDestinationAddImage(dest, image, nil)
    return CGImageDestinationFinalize(dest)
}

func run() async {
    let watcher = resolveWatcher()
    var report: [String: Any] = [
        "type": "stealth-verify",
        "os": ProcessInfo.processInfo.operatingSystemVersionString,
        "watcherSymbolAvailable": watcher != nil,
        "screenPermission": CGPreflightScreenCaptureAccess(),
    ]
    if let watcher { report["watcherBaseline"] = watcher() }

    var onlineCount: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &onlineCount)
    var displays = [CGDirectDisplayID](repeating: 0, count: Int(onlineCount))
    CGGetOnlineDisplayList(onlineCount, &displays, &onlineCount)
    guard let displayID = displays.first else { report["noDisplay"] = true; emit(report); return }
    report["displayID"] = Int(displayID)

    // M2 one-shot phase: poll like StealthSource (~66 ms) and sample the flag + pixels.
    var oneShot: [String: Any] = ["frames": 0, "watcherSamples": [] as [Bool]]
    var lastStats = FrameStats()
    var lastImage: CGImage?
    let pngPath = (CommandLine.arguments.dropFirst().first.map { $0 + "/stealth-frame.png" }) ?? "stealth-frame.png"
    if let watcher { oneShot["watcherBeforePhase"] = watcher() }
    let start = Date()
    while Date().timeIntervalSince(start) < 3.0 {
        if let image = CGDisplayCreateImage(displayID) {
            lastImage = image
            lastStats = frameStats(image)
            oneShot["frames"] = (oneShot["frames"] as? Int ?? 0) + 1
            if let watcher {
                // Sample the flag a few times, not every frame, to keep the report small.
                if (oneShot["frames"] as? Int ?? 0) % 15 == 0 {
                    var samples = oneShot["watcherSamples"] as? [Bool] ?? []
                    samples.append(watcher())
                    oneShot["watcherSamples"] = samples
                }
            }
        }
        usleep(66_000)
    }
    if let watcher { oneShot["watcherAfterPhase"] = watcher() }
    oneShot["meanLuma"] = lastStats.meanLuma
    oneShot["nonBlackFraction"] = lastStats.nonBlackFraction
    oneShot["lastFramePixels"] = lastImage.map { ["width": $0.width, "height": $0.height] } ?? [:]
    if let lastImage, savePNG(lastImage, to: pngPath) { oneShot["savedPNG"] = pngPath }
    report["oneShot"] = oneShot

    // SCStream phase: does holding a stream set the flag?
    var stream: [String: Any] = ["attempted": true]
    if CGPreflightScreenCaptureAccess() {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { $0.displayID == displayID }) ?? content.displays.first else {
                stream = ["attempted": true, "noDisplay": true]; report["scStream"] = stream; emit(report); return
            }
            let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
            let configuration = SCStreamConfiguration()
            configuration.width = 640; configuration.height = 360
            let scStream = SCStream(filter: filter, configuration: configuration, delegate: nil)
            try await scStream.startCapture()
            try await Task.sleep(nanoseconds: 500_000_000)
            if let watcher { stream["watcherDuringStream"] = watcher(); stream["started"] = true }
            try? await scStream.stopCapture()
            try await Task.sleep(nanoseconds: 300_000_000)
            if let watcher { stream["watcherAfterStop"] = watcher() }
        } catch {
            let ns = error as NSError
            stream = ["attempted": true, "started": false, "domain": ns.domain, "code": ns.code]
        }
    } else { stream = ["attempted": true, "started": false, "reason": "no-screen-permission"] }
    report["scStream"] = stream
    emit(report)
}

@main struct StealthVerifyMain {
    static func main() async { await run() }
}