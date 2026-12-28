import Foundation
import ScreenCaptureKit
import CoreImage
import CoreGraphics
import AppKit

struct Selection: Codable {
    let kind: String
    let ids: [UInt32]
    let quality: String?
    // When true, capture with one-shot CoreGraphics polling instead of holding an SCStream, so
    // the system screen-watcher flag (SLSIsScreenWatcherPresent) stays clear and captured apps
    // or websites cannot observe the capture.
    let stealth: Bool?
    // When true on pipe transport, capture system media audio via CoreAudio Process Tap
    // (SLSIsScreenWatcherPresent stays false) while excluding ZoomTime's own process tree.
    let audio: Bool?
    let excludePids: [Int32]?
    // Composite an auto-hiding crisp cursor in stealth mode (default true; hides after 2.5s idle).
    let showCursor: Bool?
    // Exclude ZoomTime's own windows + StatusIndicator from display stealth grabs (default true).
    let excludeSelf: Bool?
    func validate() throws {
        guard (kind == "display" && ids.count == 1) || (kind == "window" && (1...4).contains(ids.count)),
              Set(ids).count == ids.count, ids.allSatisfy({ $0 > 0 }) else { throw CaptureFailure("Invalid source selection") }
        _ = try resolvedQuality()
    }
    func resolvedQuality() throws -> (width: Int, height: Int, bitrate: Int) {
        switch quality ?? "720p" {
        case "480p": return (854, 480, 2_000_000)
        case "720p": return (1280, 720, 4_500_000)
        case "1080p": return (1920, 1080, 9_000_000)
        case "1440p": return (2560, 1440, 16_000_000)
        default: throw CaptureFailure("Unsupported screen capture quality")
        }
    }
}

struct ControlCommand: Decodable {
    let type: String
    let audio: Bool?
    let showCursor: Bool?
    let excludePids: [Int32]?
}

private let emitLock = NSLock()
func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return }
    emitLock.lock(); defer { emitLock.unlock() }
    FileHandle.standardOutput.write(data + Data([10]))
}
struct ScreenPermissionFailure: LocalizedError {
    var errorDescription: String? { "Screen Recording is not authorized for this copy of ZoomTime. Enable the current app in System Settings, then quit and reopen it." }
}
func discover() async throws -> SCShareableContent {
    guard CGPreflightScreenCaptureAccess() else { throw ScreenPermissionFailure() }
    do {
        // Include windows across all Spaces (including macOS Native Full-Screen Spaces).
        return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
    } catch let error as SCStreamError where error.code == .userDeclined {
        throw ScreenPermissionFailure()
    } catch let error as NSError where error.domain == "com.apple.ScreenCaptureKit.SCStreamErrorDomain" && error.code == -3801 {
        throw ScreenPermissionFailure()
    }
}
private let excludedWindowBundleIds: Set<String> = [
    "com.apple.FaceTime",
    "com.apple.controlcenter",
    "com.apple.notificationcenterui",
    "com.apple.dock",
    "com.apple.WindowManager",
    "com.apple.loginwindow",
    "com.apple.Spotlight",
    "com.apple.TextInputMenuAgent",
    "com.apple.CursorUIViewService",
    "com.apple.AutoFillPanel",
    "com.apple.appkit.xpc.openAndSavePanelService",
]
func allowedCaptureApplication(_ identifier: String?) -> Bool { identifier != "com.apple.FaceTime" }
func isFullScreenWindow(_ window: SCWindow, displays: [SCDisplay]) -> Bool {
    guard !window.isOnScreen else { return false }
    return displays.contains { d in
        window.frame.width >= CGFloat(d.width) - 4 && window.frame.height >= CGFloat(d.height) - 80
    }
}
func isSelectableWindow(_ window: SCWindow) -> Bool {
    let bundleId = window.owningApplication?.bundleIdentifier
    guard allowedCaptureApplication(bundleId) else { return false }
    if let bundleId, excludedWindowBundleIds.contains(bundleId) { return false }
    guard window.windowLayer == 0, window.frame.width >= 80, window.frame.height >= 80 else { return false }
    let title = (window.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !title.isEmpty { return true }
    // Off-screen untitled windows are almost always hidden 500x500 macOS helper/backing windows;
    // only show untitled windows when on-screen and substantial.
    return window.isOnScreen && window.frame.width >= 200 && window.frame.height >= 200
}
func inventory(_ content: SCShareableContent) -> [String: Any] {
    ["type": "sources", "permission": true,
     "displays": content.displays.map { ["id": $0.displayID, "width": $0.width, "height": $0.height] },
     "windows": content.windows.filter { isSelectableWindow($0) }.map { w in
         let title = (w.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
         let appName = w.owningApplication?.applicationName ?? "Application"
         let fs = isFullScreenWindow(w, displays: content.displays)
         return [
             "id": w.windowID,
             "title": title.isEmpty ? appName : title,
             "application": appName,
             "onScreen": w.isOnScreen,
             "fullScreen": fs,
         ]
     }]
}

// A capture source produces frames by pushing CIImages through its `changed` callback. The
// stream-backed ScreenCaptureSource (SCStream) and the one-shot StealthSource (M2) both feed
// the same CapturePipeline layers/encoder/transport; only the frame-production mechanism differs.
protocol CaptureSource: AnyObject {
    func start() async throws
    func stop() async
}

class ScreenCaptureSource: NSObject, SCStreamOutput, SCStreamDelegate, CaptureSource {
    private(set) var stream: SCStream!
    let queue: DispatchQueue
    let changed: (CIImage?, String) -> Void
    init(filter: SCContentFilter, width: Int, height: Int, aspectWidth: Int? = nil, aspectHeight: Int? = nil, queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) throws {
        self.queue = queue; self.changed = changed
        let configuration = SCStreamConfiguration()
        configuration.width = aspectWidth ?? width; configuration.height = aspectHeight ?? height
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        configuration.queueDepth = 3; configuration.showsCursor = true
        configuration.capturesAudio = false; configuration.scalesToFit = true; configuration.preservesAspectRatio = true
        super.init()
        stream = SCStream(filter: filter, configuration: configuration, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
    }
    func start() async throws { try await stream.startCapture() }
    func stop() async {
        try? await stream.stopCapture()
        try? stream.removeStreamOutput(self, type: .screen)
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        queue.async { self.changed(nil, "unavailable: \((error as NSError).domain) \((error as NSError).code)") }
    }
    @available(macOS 15.2, *)
    func streamDidBecomeInactive(_ stream: SCStream) {
        queue.async { self.changed(nil, "unavailable: source-closed; protected-content-unknown") }
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else {
            changed(nil, "invalid-frame"); return
        }
        if status == .idle { return }
        guard status == .complete || status == .started else {
            changed(nil, "unavailable-\(raw): protected-content-unknown"); return
        }
        guard CMSampleBufferIsValid(sampleBuffer), let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { changed(nil, "missing-pixels"); return }
        let protectedFlag = (attachments.first ?? [:]).contains { key, value in
            String(describing: key).lowercased().contains("protect") && (value as? Bool) == true
        }
        changed(CIImage(cvPixelBuffer: buffer), protectedFlag ? "complete: protected" : "complete: unprotected")
    }
}
final class StandardScreenCaptureSource: ScreenCaptureSource {
    private let display: SCDisplay
    private let excludedApplications: [SCRunningApplication]
    init(display: SCDisplay, excludedApplications: [SCRunningApplication], width: Int, height: Int, queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) throws {
        self.display = display
        self.excludedApplications = excludedApplications
        let scale = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID) == display.displayID }?.backingScaleFactor ?? 2
        let aspect = aspectMatchedSize(sourceWidth: Int(Double(display.width) * scale), sourceHeight: Int(Double(display.height) * scale), targetWidth: width, targetHeight: height)
        try super.init(filter: SCContentFilter(display: display, excludingApplications: excludedApplications, exceptingWindows: []), width: width, height: height, aspectWidth: aspect.0, aspectHeight: aspect.1, queue: queue, changed: changed)
    }
    @discardableResult
    func excludeIndicator() async -> String {
        for attempt in 1...5 {
            try? await Task.sleep(nanoseconds: 600_000_000)
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                let indicators = content.windows.filter { $0.title == "StatusIndicator" && ($0.owningApplication?.bundleIdentifier ?? "").isEmpty }
                guard let display = content.displays.first(where: { $0.displayID == self.display.displayID }) else { continue }
                guard !indicators.isEmpty else { continue }
                let filter = SCContentFilter(display: display, excludingApplications: excludedApplications, exceptingWindows: indicators)
                try await stream.updateContentFilter(filter)
                return "excluded:\(indicators.count):attempt\(attempt)"
            } catch {
                let ns = error as NSError
                return "update-failed:\(ns.domain)/\(ns.code):attempt\(attempt)"
            }
        }
        return "not-found"
    }
}
final class WindowCaptureSource: ScreenCaptureSource {
    init(window: SCWindow, width: Int, height: Int, queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) throws {
        let scale = NSScreen.screens.first { $0.frame.contains(window.frame.origin) }?.backingScaleFactor ?? 2
        let aspect = aspectMatchedSize(sourceWidth: Int(window.frame.width * scale), sourceHeight: Int(window.frame.height * scale), targetWidth: width, targetHeight: height)
        try super.init(filter: SCContentFilter(desktopIndependentWindow: window), width: width, height: height, aspectWidth: aspect.0, aspectHeight: aspect.1, queue: queue, changed: changed)
    }
}

// Computes an even-dimension stream size that preserves the source's exact aspect ratio (so
// ScreenCaptureKit never bakes letterbox bars) while scaling down to cover the target tile
// (eliminating 45-75% excess IOSurface/GPU bandwidth at 480p/720p) and capping the long edge.
func aspectMatchedSize(sourceWidth: Int, sourceHeight: Int, targetWidth: Int, targetHeight: Int, cap: Int = 2560) -> (Int, Int) {
    guard sourceWidth > 1, sourceHeight > 1 else { return (targetWidth, targetHeight) }
    let sw = Double(sourceWidth), sh = Double(sourceHeight)
    let tw = Double(max(2, targetWidth)), th = Double(max(2, targetHeight))
    var scale = min(1.0, max(tw / sw, th / sh))
    let longest = max(sw, sh)
    if longest * scale > Double(cap) { scale = Double(cap) / longest }
    return (max(2, Int((sw * scale / 2).rounded()) * 2), max(2, Int((sh * scale / 2).rounded()) * 2))
}

// Computes an even-dimension canvas size that fits strictly inside (maxWidth x maxHeight)
// while preserving the source's exact aspect ratio (never upscales, zero letterbox bars,
// zero cropped subtitles/UI/code edges on single-source call shares).
func aspectFitBox(sourceWidth: Int, sourceHeight: Int, maxWidth: Int, maxHeight: Int) -> (Int, Int) {
    guard sourceWidth > 1, sourceHeight > 1 else { return (max(2, maxWidth & ~1), max(2, maxHeight & ~1)) }
    let sw = Double(sourceWidth), sh = Double(sourceHeight)
    let mw = Double(max(2, maxWidth)), mh = Double(max(2, maxHeight))
    let scale = min(1.0, min(mw / sw, mh / sh))
    let w = max(2, Int((sw * scale / 2.0).rounded()) * 2)
    let h = max(2, Int((sh * scale / 2.0).rounded()) * 2)
    return (w, h)
}

// Crisp HiDPI macOS-style vector pointer arrow (tip at top-left (3, 3) in 32x32 bitmap ->
// hotspot at (3, 29) in CIImage bottom-left coordinates) rendered once for zero-allocation GPU compositing.
private let sharedCursorImage: CIImage? = {
    let size = 36
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
                              space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    // Flip to top-left drawing space so arrow geometry is intuitive; tip sits at (4, 4).
    ctx.translateBy(x: 0, y: CGFloat(size))
    ctx.scaleBy(x: 1, y: -1)
    let path = CGMutablePath()
    path.move(to: CGPoint(x: 4, y: 4))
    path.addLine(to: CGPoint(x: 4, y: 29))
    path.addLine(to: CGPoint(x: 10.5, y: 23))
    path.addLine(to: CGPoint(x: 15.5, y: 32.5))
    path.addLine(to: CGPoint(x: 19.5, y: 30.5))
    path.addLine(to: CGPoint(x: 14.5, y: 21))
    path.addLine(to: CGPoint(x: 23, y: 21))
    path.closeSubpath()
    ctx.setShadow(offset: CGSize(width: 0, height: 1.5), blur: 2.0, color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.45))
    ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.setLineWidth(3.0)
    ctx.setLineJoin(.round)
    ctx.addPath(path)
    ctx.strokePath()
    ctx.setShadow(offset: .zero, blur: 0, color: nil)
    ctx.setFillColor(CGColor(red: 0.06, green: 0.06, blue: 0.08, alpha: 1))
    ctx.addPath(path)
    ctx.fillPath()
    return ctx.makeImage().map { CIImage(cgImage: $0) }
}()

// M2 one-shot stealth capture.
// Empirically verified on macOS 27.2.1 (arm64):
// - Display capture via CGImage(windowListFromArrayScreenBounds:) excluding ZoomTime PIDs and
//   StatusIndicator averages 12.9 ms/frame (faster than CGDisplayCreateImage's 15.8 ms) while
//   keeping SLSIsScreenWatcherPresent == false and eliminating hall-of-mirrors when ZoomTime's
//   Mini window floats over the shared display. Falls back cleanly to CGDisplayCreateImage.
// - Window capture via CGWindowListCreateImage averages 15.2 ms/frame and captures off-Space
//   Full-Screen windows where SCScreenshotManager returns nil.
// - Composites an auto-hiding crisp HiDPI cursor (hides after 2.5s stillness for clean movies)
//   and detects closed or minimized shared windows cleanly.
final class StealthSource: CaptureSource {
    private let displayID: CGDirectDisplayID?
    private let windowID: CGWindowID?
    private let excludePids: Set<pid_t>
    private let excludeSelf: Bool
    private let queue: DispatchQueue
    private let changed: (CIImage?, String) -> Void
    private var showCursor: Bool
    private var active = false
    private var polling = false

    // Accessed only on the single serial grab path (guarded by `polling`)
    private var cachedWindowArray: CFArray?
    private var cachedWindowArrayAt: CFAbsoluteTime = 0
    private var lastCursorLoc: CGPoint = .zero
    private var lastCursorMovedAt: CFAbsoluteTime = 0
    private var hasCursorBaseline = false
    private var consecutiveNil = 0
    private var reportedPaused = false
    private var reportedClosed = false

    init(displayID: CGDirectDisplayID, excludePids: [Int32] = [], excludeSelf: Bool = true, showCursor: Bool = true,
         queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) {
        self.displayID = displayID; self.windowID = nil
        self.excludePids = Set(excludePids.filter { $0 > 0 })
        self.excludeSelf = excludeSelf
        self.showCursor = showCursor
        self.queue = queue; self.changed = changed
    }
    init(windowID: CGWindowID, showCursor: Bool = true, queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) {
        self.displayID = nil; self.windowID = windowID
        self.excludePids = []
        self.excludeSelf = false
        self.showCursor = showCursor
        self.queue = queue; self.changed = changed
    }
    func setShowCursor(_ enabled: Bool) {
        // Called on `queue`.
        showCursor = enabled
    }
    func start() async throws {
        queue.sync {
            active = true
            pollLocked()
        }
    }
    func stop() async {
        queue.sync { active = false }
    }
    // Called on `queue` by CapturePipeline.tick() so frame grabbing overlaps hardware encoding.
    func triggerPoll() { pollLocked() }

    private func filteredDisplayWindows(displayBounds: CGRect, now: CFAbsoluteTime) -> CFArray? {
        if let cached = cachedWindowArray, now - cachedWindowArrayAt < 0.12 {
            return cached
        }
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
            cachedWindowArray = nil
            return nil
        }
        var winIDs: [CGWindowID] = []
        winIDs.reserveCapacity(list.count)
        var nonDesktopVisible = 0
        for info in list {
            guard let wid = info[kCGWindowNumber as String] as? CGWindowID else { continue }
            if let pid = info[kCGWindowOwnerPID as String] as? pid_t, excludePids.contains(pid) { continue }
            let name = info[kCGWindowName as String] as? String ?? ""
            let owner = info[kCGWindowOwnerName as String] as? String ?? ""
            if name == "StatusIndicator" && (owner.isEmpty || owner == "Window Server") { continue }
            if let dict = info[kCGWindowBounds as String] as? NSDictionary,
               let rect = CGRect(dictionaryRepresentation: dict),
               rect.intersects(displayBounds) {
                let layer = info[kCGWindowLayer as String] as? Int ?? 0
                if layer >= 0 && rect.width >= 32 && rect.height >= 32 { nonDesktopVisible += 1 }
            }
            winIDs.append(wid)
        }
        // Only use the filtered array when at least one real window overlaps this display;
        // otherwise fall back to CGDisplayCreateImage so empty/exclusive full-screen Spaces stay visible.
        guard !winIDs.isEmpty && nonDesktopVisible > 0 else {
            cachedWindowArray = nil
            cachedWindowArrayAt = now
            return nil
        }
        var rawPtrs: [UnsafeRawPointer?] = winIDs.map { UnsafeRawPointer(bitPattern: Int($0)) }
        let cfArray = rawPtrs.withUnsafeMutableBufferPointer { buf in
            CFArrayCreate(kCFAllocatorDefault, buf.baseAddress, buf.count, nil)
        }
        cachedWindowArray = cfArray
        cachedWindowArrayAt = now
        return cfArray
    }

    private func compositeCursorIfVisible(onto base: CIImage, bounds: CGRect, enabled: Bool, now: CFAbsoluteTime) -> CIImage {
        guard enabled, let sprite = sharedCursorImage, bounds.width > 1, bounds.height > 1 else { return base }
        guard let loc = CGEvent(source: nil)?.location else { return base }
        if !hasCursorBaseline {
            hasCursorBaseline = true
            lastCursorLoc = loc
            lastCursorMovedAt = now
        } else if hypot(loc.x - lastCursorLoc.x, loc.y - lastCursorLoc.y) >= 1.5 {
            lastCursorLoc = loc
            lastCursorMovedAt = now
        }
        // Auto-hide cursor after 2.5 s of stillness so it never lingers over movies.
        guard now - lastCursorMovedAt < 2.5, bounds.contains(loc) else { return base }
        let scaleX = base.extent.width / bounds.width
        let scaleY = base.extent.height / bounds.height
        let px = base.extent.minX + (loc.x - bounds.minX) * scaleX
        let py = base.extent.minY + base.extent.height - (loc.y - bounds.minY) * scaleY
        // Sprite is 36x36 authored at ~1.5x–2x with tip at (4, 4) from top-left -> (4, 32) from bottom-left.
        let cursorScale = max(0.55, min(1.35, scaleX * 0.55))
        let tx = px - 4.0 * cursorScale
        let ty = py - (sprite.extent.height - 4.0) * cursorScale
        let positioned = sprite.transformed(by: CGAffineTransform(a: cursorScale, b: 0, c: 0, d: cursorScale, tx: tx, ty: ty))
        return positioned.composited(over: base).cropped(to: base.extent)
    }

    private func pollLocked() {
        guard active, !polling else { return }
        polling = true
        let displayID = self.displayID
        let windowID = self.windowID
        let cursorEnabled = self.showCursor
        let excludeSelf = self.excludeSelf && !self.excludePids.isEmpty
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            guard let self else { return }
            let now = CFAbsoluteTimeGetCurrent()
            var shot: CGImage?
            var captureBounds: CGRect?
            var allowCursor = cursorEnabled
            var status = "stealth: no-frame"

            if let displayID {
                let dBounds = CGDisplayBounds(displayID)
                captureBounds = dBounds
                if excludeSelf, let array = self.filteredDisplayWindows(displayBounds: dBounds, now: now) {
                    if let filtered = CGImage(windowListFromArrayScreenBounds: dBounds, windowArray: array, imageOption: [.bestResolution]),
                       filtered.width >= 64, filtered.height >= 64 {
                        shot = filtered
                    }
                }
                if shot == nil {
                    shot = CGDisplayCreateImage(displayID)
                }
            } else if let windowID {
                shot = CGWindowListCreateImage(.null, .optionIncludingWindow, windowID, [.boundsIgnoreFraming, .bestResolution])
                if shot != nil, cursorEnabled,
                   let infoList = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]],
                   let info = infoList.first {
                    let isOnScreen = (info[kCGWindowIsOnscreen as String] as? Bool) ?? false
                    if isOnScreen,
                       let dict = info[kCGWindowBounds as String] as? NSDictionary,
                       let rect = CGRect(dictionaryRepresentation: dict) {
                        captureBounds = rect
                    } else {
                        // Off-Space full-screen window: never draw phantom cursor from another Space.
                        allowCursor = false
                    }
                }
            }

            var image: CIImage?
            if let shot {
                self.consecutiveNil = 0
                let base = CIImage(cgImage: shot)
                if let captureBounds {
                    image = self.compositeCursorIfVisible(onto: base, bounds: captureBounds, enabled: allowCursor, now: now)
                } else {
                    image = base
                }
                if self.reportedPaused {
                    self.reportedPaused = false
                    status = "stealth: resumed"
                } else {
                    status = "stealth: complete"
                }
            } else if let windowID {
                self.consecutiveNil += 1
                // After ~1.5 s of consecutive nil grabs on a window, check if it closed or minimized.
                if self.consecutiveNil >= 45 && self.consecutiveNil % 45 == 0 {
                    let exists = (CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]])?.isEmpty == false
                    if !exists {
                        if !self.reportedClosed {
                            self.reportedClosed = true
                            status = "stealth: window-closed"
                        }
                    } else if !self.reportedPaused {
                        self.reportedPaused = true
                        status = "stealth: window-minimized"
                    }
                }
            }

            self.queue.async { [weak self] in
                guard let self else { return }
                self.polling = false
                if self.active { self.changed(image, status) }
            }
        }
    }
}

final class CapturePipeline {
    private let queue = DispatchQueue(label: "com.cemsarp.zoomtime.capture", qos: .userInteractive)
    private let pngQueue = DispatchQueue(label: "com.cemsarp.zoomtime.capture.png", qos: .utility)
    private var renderer: CompositeFrameRenderer
    private var encoder: VideoEncoder
    private let transport: Transport
    private var audioTap: SystemAudioTap?
    private var targetWidth: Int
    private var targetHeight: Int
    private var targetBitrate: Int
    private var dynamicAspect: Bool
    private var pendingResizeSize: (Int, Int)?
    private var pendingResizeSince: CFAbsoluteTime = 0
    private var forceNextKeyframe = false
    private var drmBlackStreak = 0
    private var sources: [any CaptureSource] = []
    private var activeStealthSources: [StealthSource] = []
    private var layers: [CIImage?] = [], statuses: [String] = [], receivedFrames: [Bool] = []
    private var timer: DispatchSourceTimer?
    private var generation = 0, nextGeneration = 0, frame = 0, ticksSinceEncode = 0, deduped = 0, warmupFrames = 0
    private var started = CMClockGetTime(CMClockGetHostTimeClock())
    private var startedPNG = false, wrotePNG = false, reportedError = false
    private var dirty = false
    private var lastBuffer: CVPixelBuffer?
    private let previewPath: String?
    private let isPipeTransport: Bool

    init(transport: Transport, previewPath: String? = nil, width: Int = 1280, height: Int = 720, bitrate: Int = 4_000_000) throws {
        self.transport = transport
        self.previewPath = previewPath
        self.isPipeTransport = previewPath == nil
        self.targetWidth = max(2, width & ~1)
        self.targetHeight = max(2, height & ~1)
        self.targetBitrate = bitrate
        self.dynamicAspect = previewPath == nil
        let pixelFormat: OSType = isPipeTransport
            ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
            : kCVPixelFormatType_32BGRA
        renderer = try CompositeFrameRenderer(width: targetWidth, height: targetHeight, pixelFormat: pixelFormat, aspectFill: !dynamicAspect)
        encoder = try VideoEncoder(
            width: targetWidth, height: targetHeight, bitrate: targetBitrate, transport: transport,
            lowLatencyPipe: isPipeTransport,
            maxKeyFrameInterval: isPipeTransport ? 300 : 60,
            maxKeyFrameDuration: isPipeTransport ? 10.0 : 2.0
        )
    }

    // Reconfigure Metal renderer and VideoToolbox encoder cleanly when source aspect ratio or
    // quality changes mid-share. Must be called on `queue`.
    private func reconfigureLocked(width: Int, height: Int, bitrate: Int) throws {
        let evenW = max(2, width & ~1)
        let evenH = max(2, height & ~1)
        guard evenW != renderer.width || evenH != renderer.height || bitrate != targetBitrate else { return }
        try encoder.drainOnly()
        let pixelFormat: OSType = isPipeTransport
            ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
            : kCVPixelFormatType_32BGRA
        renderer = try CompositeFrameRenderer(width: evenW, height: evenH, pixelFormat: pixelFormat, aspectFill: !dynamicAspect)
        encoder = try VideoEncoder(
            width: evenW, height: evenH, bitrate: bitrate, transport: transport,
            lowLatencyPipe: isPipeTransport,
            maxKeyFrameInterval: isPipeTransport ? 300 : 60,
            maxKeyFrameDuration: isPipeTransport ? 10.0 : 2.0
        )
        targetBitrate = bitrate
        lastBuffer = nil
        forceNextKeyframe = true
        warmupFrames = 10
        ticksSinceEncode = 30
        drmBlackStreak = 0
    }

    func setAudio(_ enabled: Bool, excludePids: [Int32] = []) {
        guard isPipeTransport else { return }
        if enabled {
            if audioTap == nil {
                let tap = SystemAudioTap { [weak self] sr, ch, pcm in
                    try? self?.transport.sendAudio(sampleRate: sr, channels: ch, pcm: pcm)
                }
                let (ok, message) = tap.start(excludePids: excludePids)
                if ok { audioTap = tap }
                emit(["type": "audio-status", "active": ok, "sampleRate": tap.sampleRate, "channels": tap.channels, "message": message])
            } else {
                audioTap?.updateExcludedPids(excludePids)
            }
        } else if let tap = audioTap {
            tap.stop()
            audioTap = nil
            emit(["type": "audio-status", "active": false, "message": "Media audio off."])
        }
    }

    func setShowCursor(_ enabled: Bool) {
        queue.sync {
            for stealth in activeStealthSources { stealth.setShowCursor(enabled) }
        }
    }

    func select(_ selection: Selection) async throws {
        try selection.validate()
        let profile = try selection.resolvedQuality()
        let content = try await discover()
        if selection.kind == "display" {
            guard content.displays.contains(where: { $0.displayID == selection.ids[0] }) else { throw CaptureFailure("Display no longer available") }
        } else {
            guard selection.ids.allSatisfy({ id in content.windows.contains { $0.windowID == id && allowedCaptureApplication($0.owningApplication?.bundleIdentifier) } }) else { throw CaptureFailure("Window unavailable or excluded by capture policy") }
        }
        let singleDynamic = isPipeTransport && selection.ids.count == 1
        let columns = selection.ids.count == 1 ? 1 : 2, rows = selection.ids.count > 2 ? 2 : 1
        let tileWidth = max(2, (profile.width / columns) & ~1), tileHeight = max(2, (profile.height / rows) & ~1)
        let nextEpoch = queue.sync { nextGeneration += 1; return nextGeneration }
        var nextSources: [any CaptureSource] = []
        var stagedLayers = Array<CIImage?>(repeating: nil, count: selection.ids.count)
        var stagedStatuses = Array(repeating: "waiting", count: selection.ids.count)
        var stagedReceived = Array(repeating: false, count: selection.ids.count)
        let excludePids = selection.excludePids ?? []
        let excludeSelf = selection.excludeSelf ?? true
        let showCursor = selection.showCursor ?? true

        do {
            for (index, id) in selection.ids.enumerated() {
                let callback: (CIImage?, String) -> Void = { [weak self] image, status in
                    guard let self else { return }
                    if self.generation == nextEpoch {
                        self.statuses[index] = status
                        if status == "stealth: window-closed" {
                            emit(["type": "source-ended", "reason": "window-closed", "message": "The shared window was closed."])
                            return
                        } else if status == "stealth: window-minimized" {
                            emit(["type": "source-paused", "reason": "window-minimized", "message": "The shared window is minimized — restore it to resume video."])
                            return
                        } else if status == "stealth: resumed" {
                            emit(["type": "source-resumed", "message": "Sharing resumed."])
                        }
                        if let image {
                            self.layers[index] = image
                            self.dirty = true
                            self.receivedFrames[index] = true
                        } else if !self.receivedFrames[index] || !status.hasPrefix("stealth:") {
                            // Hold last frame on transient nil stealth grabs (Space switch / animation).
                            self.layers[index] = nil
                            self.dirty = true
                        }
                    } else if self.generation < nextEpoch {
                        stagedStatuses[index] = status
                        if let image {
                            stagedLayers[index] = image
                            stagedReceived[index] = true
                        }
                    }
                }
                let source: any CaptureSource
                if selection.stealth == true {
                    if selection.kind == "display" {
                        source = StealthSource(displayID: CGDirectDisplayID(id), excludePids: excludePids, excludeSelf: excludeSelf, showCursor: showCursor, queue: queue, changed: callback)
                    } else {
                        source = StealthSource(windowID: CGWindowID(id), showCursor: showCursor, queue: queue, changed: callback)
                    }
                }
                else if selection.kind == "display" { source = try StandardScreenCaptureSource(display: content.displays.first { $0.displayID == id }!, excludedApplications: content.applications.filter { !allowedCaptureApplication($0.bundleIdentifier) }, width: tileWidth, height: tileHeight, queue: queue, changed: callback) }
                else { source = try WindowCaptureSource(window: content.windows.first { $0.windowID == id }!, width: tileWidth, height: tileHeight, queue: queue, changed: callback) }
                nextSources.append(source); try await source.start()
                if let standard = source as? StandardScreenCaptureSource {
                    Task { [weak self] in
                        let status = await standard.excludeIndicator()
                        guard let self else { return }
                        let active = self.queue.sync { self.generation == nextEpoch }
                        if active { emit(["type": "indicator-excluded", "ids": selection.ids, "status": status]) }
                    }
                }
            }
        } catch {
            for source in nextSources { await source.stop() }
            throw error
        }
        let previous = sources
        sources = nextSources
        let stealthSources = nextSources.compactMap { $0 as? StealthSource }
        try queue.sync {
            generation = nextEpoch
            targetWidth = profile.width
            targetHeight = profile.height
            dynamicAspect = singleDynamic
            pendingResizeSize = nil
            activeStealthSources = stealthSources
            layers = stagedLayers
            statuses = stagedStatuses
            receivedFrames = stagedReceived
            lastBuffer = nil
            dirty = stagedReceived.contains(true)
            ticksSinceEncode = 30
            warmupFrames = 10
            forceNextKeyframe = true
            drmBlackStreak = 0
            if !singleDynamic {
                try reconfigureLocked(width: profile.width, height: profile.height, bitrate: profile.bitrate)
            } else {
                targetBitrate = profile.bitrate
            }
        }
        for source in previous { await source.stop() }
        setAudio(selection.audio == true, excludePids: excludePids)
        if timer == nil {
            started = CMClockGetTime(CMClockGetHostTimeClock())
            let timer = DispatchSource.makeTimerSource(queue: queue)
            // Exact 30.00 Hz cadence (33.333 ms) with 1 ms leeway for smooth 24/30 fps video.
            timer.schedule(deadline: .now(), repeating: .nanoseconds(33_333_333), leeway: .milliseconds(1))
            timer.setEventHandler { [weak self] in self?.tick() }; self.timer = timer; timer.resume()
        }
        emit(["type": "selected", "kind": selection.kind, "ids": selection.ids])
    }

    private func maybeReconfigureForLayer(_ layer: CIImage) throws {
        guard dynamicAspect, !layer.extent.isEmpty, !layer.extent.isInfinite else { return }
        let desired = aspectFitBox(
            sourceWidth: Int(layer.extent.width.rounded()),
            sourceHeight: Int(layer.extent.height.rounded()),
            maxWidth: targetWidth,
            maxHeight: targetHeight
        )
        if desired.0 == renderer.width && desired.1 == renderer.height {
            pendingResizeSize = nil
            return
        }
        // First frame after select()/switch applies immediately; mid-share window drags debounce 400 ms
        // and ignore minor <=4% jitters so VideoToolbox never thrashes while resizing a window.
        if lastBuffer == nil {
            pendingResizeSize = nil
            try reconfigureLocked(width: desired.0, height: desired.1, bitrate: targetBitrate)
            return
        }
        let dw = abs(Double(desired.0 - renderer.width)) / Double(max(1, renderer.width))
        let dh = abs(Double(desired.1 - renderer.height)) / Double(max(1, renderer.height))
        guard dw > 0.04 || dh > 0.04 else { return }
        let now = CFAbsoluteTimeGetCurrent()
        if let pending = pendingResizeSize, pending == desired {
            if now - pendingResizeSince >= 0.4 {
                pendingResizeSize = nil
                try reconfigureLocked(width: desired.0, height: desired.1, bitrate: targetBitrate)
            }
        } else {
            pendingResizeSize = desired
            pendingResizeSince = now
        }
    }

    private func tick() {
        guard !reportedError else { return }
        do {
            // Overlap next stealth grab with this tick's Metal render + VideoToolbox encode.
            if encoder.canAccept {
                for stealth in activeStealthSources { stealth.triggerPoll() }
            }
            let hasFrame = receivedFrames.contains(true)
            if hasFrame && (dirty || ticksSinceEncode >= 30) {
                if encoder.canAccept {
                    let shouldEncode: Bool
                    let buffer: CVPixelBuffer
                    if dirty || lastBuffer == nil {
                        if layers.count == 1, let singleLayer = layers[0] {
                            try maybeReconfigureForLayer(singleLayer)
                        }
                        let rendered = try renderer.render(layers)
                        dirty = false
                        // Release single-source IOSurface/CGImage promptly once composited.
                        if layers.count == 1 { layers[0] = nil }
                        if let previous = lastBuffer,
                           warmupFrames == 0,
                           !forceNextKeyframe,
                           ticksSinceEncode < 30,
                           (previewPath == nil || startedPNG),
                           CompositeFrameRenderer.buffersEqual(rendered, previous) {
                            // Static frame: skip VideoToolbox encode/pipe/WebCodecs until 1 fps keepalive.
                            deduped += 1
                            ticksSinceEncode += 1
                            shouldEncode = false
                            buffer = previous
                        } else {
                            lastBuffer = rendered
                            buffer = rendered
                            shouldEncode = true
                            if warmupFrames > 0 { warmupFrames -= 1 }
                        }
                    } else {
                        buffer = lastBuffer!
                        shouldEncode = true
                        if warmupFrames > 0 { warmupFrames -= 1 }
                    }
                    if shouldEncode {
                        let forceKF = forceNextKeyframe
                        forceNextKeyframe = false
                        try encoder.encode(buffer, time: CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), started), forceKeyframe: forceKF)
                        ticksSinceEncode = 0
                        if let previewPath, !startedPNG && receivedFrames.allSatisfy({ $0 }) {
                            startedPNG = true
                            let pngPath = previewPath + ".png"
                            pngQueue.async { [renderer, weak self] in
                                if (try? renderer.writePNG(buffer, path: pngPath)) != nil {
                                    self?.queue.async { self?.wrotePNG = true }
                                }
                            }
                        }
                    }
                } else { encoder.noteDroppedFrame() }
            } else if hasFrame {
                ticksSinceEncode += 1
            }
            frame += 1
            if frame % 30 == 0 {
                let protectedFromSck = statuses.contains { $0.hasSuffix(": protected") }
                var suspectedStealthDrm = false
                if !protectedFromSck && !activeStealthSources.isEmpty && layers.count == 1, let buf = lastBuffer {
                    if CompositeFrameRenderer.detectSuspectedDrmBlackRegion(buf) {
                        drmBlackStreak += 1
                    } else {
                        drmBlackStreak = 0
                    }
                    suspectedStealthDrm = drmBlackStreak >= 3
                } else {
                    drmBlackStreak = 0
                }
                let protectedValue: String
                if protectedFromSck {
                    protectedValue = "detected: DRM-protected video regions may appear black to participants unless the source browser composites in software"
                } else if suspectedStealthDrm {
                    protectedValue = "suspected: video region looks black (DRM protection) — play the title in ZoomTime's streaming browser so participants see full video"
                } else {
                    protectedValue = "none-detected"
                }
                emit([
                    "type": "statistics",
                    "encoder": encoder.statistics,
                    "deduped": deduped,
                    "sources": statuses,
                    "protectedContent": protectedValue,
                ])
            }
        } catch is PoolExhaustedError {
            encoder.noteDroppedFrame()
        } catch {
            reportedError = true; emit(["type": "error", "message": error.localizedDescription])
        }
    }
    func stop() async throws {
        audioTap?.stop()
        audioTap = nil
        queue.sync { timer?.cancel(); timer = nil; generation += 1; activeStealthSources = [] }
        for source in sources { await source.stop() }; sources = []
        pngQueue.sync {}
        let didWritePNG = try queue.sync {
            layers = []; lastBuffer = nil; dirty = false
            try encoder.finish()
            return wrotePNG
        }
        emit(["type": "stopped", "encoder": encoder.statistics, "previewWritten": didWritePNG])
    }
}
