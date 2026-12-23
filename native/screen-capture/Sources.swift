import Foundation
import ScreenCaptureKit
import CoreImage
import AppKit

struct Selection: Codable {
    let kind: String
    let ids: [UInt32]
    let quality: String?
    // When true, capture with one-shot CGDisplayCreateImage/CGWindowListCreateImage polling
    // instead of an SCStream. A one-shot capture does not hold a capture stream, so it does
    // not set the system screen-watcher flag (SLSIsScreenWatcherPresent) that other apps and
    // websites can observe — the only in-app path that leaves Netflix/browsers unable to tell
    // a capture is happening. Costs frame rate; the dot may appear since there is no content
    // filter. Degrades gracefully to the stream path when unavailable.
    let stealth: Bool?
    // When true on pipe transport, capture system media audio via CoreAudio Process Tap
    // (SLSIsScreenWatcherPresent stays false) while excluding ZoomTime's own process tree.
    let audio: Bool?
    let excludePids: [Int32]?
    func validate() throws {
        guard (kind == "display" && ids.count == 1) || (kind == "window" && (1...4).contains(ids.count)),
              Set(ids).count == ids.count, ids.allSatisfy({ $0 > 0 }) else { throw CaptureFailure("Invalid source selection") }
        _ = try resolvedQuality()
    }
    func resolvedQuality() throws -> (width: Int, height: Int, bitrate: Int) {
        switch quality ?? "720p" {
        case "480p": return (854, 480, 2_000_000)
        case "720p": return (1280, 720, 4_000_000)
        case "1080p": return (1920, 1080, 8_000_000)
        case "1440p": return (2560, 1440, 14_000_000)
        default: throw CaptureFailure("Unsupported screen capture quality")
        }
    }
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
        // Match the source aspect ratio so ScreenCaptureKit never bakes letterbox bars into the
        // frame; the composite renderer aspect-fills the frame into the tile instead.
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
        // macOS 15+ blanks DRM-tagged frames at the WindowServer compositor and marks the
        // sample buffer with a protected-content attachment (undocumented key name). Match
        // any attachment key containing "protect" so the UI can explain a black video region
        // instead of failing silently.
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
    // The privacy indicator (StatusIndicator) is a WindowServer-owned window with no owning
    // bundle that appears only once capture is active, so it cannot be excluded from the
    // initial filter. Poll briefly after start and, as soon as it is found, re-filter it out
    // via updateContentFilter (macOS 14+) so the dot stays out of the partner's video. It
    // still shows on the user's own screen. Match Sunshine's rule (title + no bundle) so a
    // real app window named StatusIndicator is still captured. Degrade to including the dot.
    // Returns a diagnostic status string for the status channel.
    @discardableResult
    func excludeIndicator() async -> String {
        for attempt in 1...5 {
            try? await Task.sleep(nanoseconds: 600_000_000)
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                let indicators = content.windows.filter { $0.title == "StatusIndicator" && ($0.owningApplication?.bundleIdentifier ?? "").isEmpty }
                guard let display = content.displays.first(where: { $0.displayID == self.display.displayID }) else {
                    continue
                }
                guard !indicators.isEmpty else {
                    continue
                }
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
        // Window backing pixels: point frame times the display's backing scale, scaled down to
        // cover the target tile while keeping the window's true aspect ratio.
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

// M2 one-shot capture. Polls CGDisplayCreateImage/CGWindowListCreateImage instead of holding an
// SCStream open. Phase 0 E1 proved a one-shot image capture does not set the system
// screen-watcher flag (SLSIsScreenWatcherPresent) that apps and websites can observe, so a
// protected player such as Netflix cannot tell a capture is happening — the top-priority
// "invisible" path. Deprecated since macOS 15 but functional on this Mac. Pipelined directly
// with CapturePipeline's 30 Hz tick (single timer, zero phase drift, zero wasted grabs under
// backpressure); the privacy dot can appear because there is no SCContentFilter to exclude it.
final class StealthSource: CaptureSource {
    private let displayID: CGDirectDisplayID?
    private let windowID: CGWindowID?
    private let queue: DispatchQueue
    private let changed: (CIImage?, String) -> Void
    private var active = false
    private var polling = false

    init(displayID: CGDirectDisplayID, queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) {
        self.displayID = displayID; self.windowID = nil
        self.queue = queue; self.changed = changed
    }
    init(windowID: CGWindowID, queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) {
        self.displayID = nil; self.windowID = windowID
        self.queue = queue; self.changed = changed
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
    // Called on `queue` by CapturePipeline.tick() so frame grabbing pipelines cleanly with
    // hardware encoding on one timer without phase drift or wasted grabs under backpressure.
    func triggerPoll() { pollLocked() }
    // One in-flight capture at a time; a slow grab simply skips the next tick rather than
    // queueing. CGRect.null for window capture tracks moved/resized windows automatically.
    private func pollLocked() {
        guard active, !polling else { return }
        polling = true
        let displayID = self.displayID
        let windowID = self.windowID
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            let shot: CGImage?
            if let displayID { shot = CGDisplayCreateImage(displayID) }
            else if let windowID { shot = CGWindowListCreateImage(.null, .optionIncludingWindow, windowID, [.boundsIgnoreFraming, .bestResolution]) }
            else { shot = nil }
            let image = shot.map { CIImage(cgImage: $0) }
            let status = image != nil ? "stealth: complete" : "stealth: no-frame"
            self?.queue.async {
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
    private let renderer: CompositeFrameRenderer
    private let encoder: VideoEncoder
    private let transport: Transport
    private var audioTap: SystemAudioTap?
    private let width: Int
    private let height: Int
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
    init(transport: Transport, previewPath: String? = nil, width: Int = 1280, height: Int = 720, bitrate: Int = 4_000_000) throws {
        self.transport = transport
        self.previewPath = previewPath
        self.width = width
        self.height = height
        renderer = try CompositeFrameRenderer(width: width, height: height)
        encoder = try VideoEncoder(width: width, height: height, bitrate: bitrate, transport: transport)
    }
    func select(_ selection: Selection) async throws {
        try selection.validate()
        let content = try await discover()
        // Validate every ID before disturbing the active session.
        if selection.kind == "display" {
            guard content.displays.contains(where: { $0.displayID == selection.ids[0] }) else { throw CaptureFailure("Display no longer available") }
        } else {
            guard selection.ids.allSatisfy({ id in content.windows.contains { $0.windowID == id && allowedCaptureApplication($0.owningApplication?.bundleIdentifier) } }) else { throw CaptureFailure("Window unavailable or excluded by capture policy") }
        }
        let columns = selection.ids.count == 1 ? 1 : 2, rows = selection.ids.count > 2 ? 2 : 1
        let tileWidth = max(2, (width / columns) & ~1), tileHeight = max(2, (height / rows) & ~1)
        let nextEpoch = queue.sync { nextGeneration += 1; return nextGeneration }
        var nextSources: [any CaptureSource] = []
        var stagedLayers = Array<CIImage?>(repeating: nil, count: selection.ids.count)
        var stagedStatuses = Array(repeating: "waiting", count: selection.ids.count)
        var stagedReceived = Array(repeating: false, count: selection.ids.count)
        do {
            for (index, id) in selection.ids.enumerated() {
                let callback: (CIImage?, String) -> Void = { [weak self] image, status in
                    guard let self else { return }
                    if self.generation == nextEpoch {
                        self.statuses[index] = status
                        if let image {
                            self.layers[index] = image
                            self.dirty = true
                            self.receivedFrames[index] = true
                        } else if !self.receivedFrames[index] || !status.hasPrefix("stealth:") {
                            // Never overwrite a live stealth share with solid black on a transient
                            // nil grab (e.g. Space switch or full-screen animation); hold last frame.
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
                    // M2 one-shot path: no SCStream, so no content filter and no indicator
                    // exclusion — the dot may appear, but the screen-watcher flag stays clear.
                    if selection.kind == "display" { source = StealthSource(displayID: CGDirectDisplayID(id), queue: queue, changed: callback) }
                    else { source = StealthSource(windowID: CGWindowID(id), queue: queue, changed: callback) }
                }
                else if selection.kind == "display" { source = try StandardScreenCaptureSource(display: content.displays.first { $0.displayID == id }!, excludedApplications: content.applications.filter { !allowedCaptureApplication($0.bundleIdentifier) }, width: tileWidth, height: tileHeight, queue: queue, changed: callback) }
                else { source = try WindowCaptureSource(window: content.windows.first { $0.windowID == id }!, width: tileWidth, height: tileHeight, queue: queue, changed: callback) }
                nextSources.append(source); try await source.start()
                if let standard = source as? StandardScreenCaptureSource {
                    Task { [weak self] in
                        let status = await standard.excludeIndicator()
                        guard let self else { return }
                        let active = self.queue.sync { self.generation == nextEpoch }
                        if active {
                            emit(["type": "indicator-excluded", "ids": selection.ids, "status": status])
                        }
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
        queue.sync {
            generation = nextEpoch
            activeStealthSources = stealthSources
            layers = stagedLayers
            statuses = stagedStatuses
            receivedFrames = stagedReceived
            lastBuffer = nil
            dirty = stagedReceived.contains(true)
            ticksSinceEncode = 30
            warmupFrames = 10
        }
        for source in previous { await source.stop() }
        if selection.audio == true && previewPath == nil {
            if audioTap == nil {
                let tap = SystemAudioTap { [weak self] sr, ch, pcm in
                    try? self?.transport.sendAudio(sampleRate: sr, channels: ch, pcm: pcm)
                }
                let (ok, message) = tap.start(excludePids: selection.excludePids ?? [])
                if ok { audioTap = tap }
                emit(["type": "audio-status", "active": ok, "sampleRate": tap.sampleRate, "channels": tap.channels, "message": message])
            }
        } else if let tap = audioTap {
            tap.stop()
            audioTap = nil
            emit(["type": "audio-status", "active": false, "message": "Media audio off."])
        }
        if timer == nil {
            started = CMClockGetTime(CMClockGetHostTimeClock())
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now(), repeating: .milliseconds(33), leeway: .milliseconds(2))
            timer.setEventHandler { [weak self] in self?.tick() }; self.timer = timer; timer.resume()
        }
        emit(["type": "selected", "kind": selection.kind, "ids": selection.ids])
    }
    private func tick() {
        guard !reportedError else { return }
        do {
            let hasFrame = receivedFrames.contains(true)
            if hasFrame && (dirty || ticksSinceEncode >= 30) {
                if encoder.canAccept {
                    let shouldEncode: Bool
                    let buffer: CVPixelBuffer
                    if dirty || lastBuffer == nil {
                        let rendered = try renderer.render(layers)
                        dirty = false
                        // Release single-source IOSurface/CGImage promptly once composited.
                        if layers.count == 1 { layers[0] = nil }
                        if let previous = lastBuffer,
                           warmupFrames == 0,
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
                        try encoder.encode(buffer, time: CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), started))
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
            if encoder.canAccept {
                for stealth in activeStealthSources { stealth.triggerPoll() }
            }
            frame += 1
            if frame % 30 == 0 {
                let protectedDetected = statuses.contains { $0.hasSuffix(": protected") }
                emit(["type": "statistics", "encoder": encoder.statistics, "deduped": deduped, "sources": statuses, "protectedContent": protectedDetected ? "detected: DRM-protected video regions may appear black to participants unless the source browser composites in software" : "none-detected"])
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
