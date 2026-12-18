import Foundation
import ScreenCaptureKit
import CoreImage

struct Selection: Codable {
    let kind: String
    let ids: [UInt32]
    let quality: String?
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
        return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    } catch let error as SCStreamError where error.code == .userDeclined {
        throw ScreenPermissionFailure()
    } catch let error as NSError where error.domain == "com.apple.ScreenCaptureKit.SCStreamErrorDomain" && error.code == -3801 {
        throw ScreenPermissionFailure()
    }
}
func allowedCaptureApplication(_ identifier: String?) -> Bool { identifier != "com.apple.FaceTime" }
func inventory(_ content: SCShareableContent) -> [String: Any] {
    ["type": "sources", "permission": true,
     "displays": content.displays.map { ["id": $0.displayID, "width": $0.width, "height": $0.height] },
     "windows": content.windows.filter { allowedCaptureApplication($0.owningApplication?.bundleIdentifier) && $0.windowLayer == 0 && $0.frame.width > 1 && $0.frame.height > 1 }.map {
         ["id": $0.windowID, "title": $0.title ?? "Untitled window", "application": $0.owningApplication?.applicationName ?? "Application"]
     }]
}

class ScreenCaptureSource: NSObject, SCStreamOutput, SCStreamDelegate {
    private(set) var stream: SCStream!
    let queue: DispatchQueue
    let changed: (CIImage?, String) -> Void
    init(filter: SCContentFilter, width: Int, height: Int, queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) throws {
        self.queue = queue; self.changed = changed
        let configuration = SCStreamConfiguration()
        configuration.width = width; configuration.height = height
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
        changed(CIImage(cvPixelBuffer: buffer), "complete: protected-content-unknown")
    }
}
final class StandardScreenCaptureSource: ScreenCaptureSource {
    private let display: SCDisplay
    private let excludedApplications: [SCRunningApplication]
    init(display: SCDisplay, excludedApplications: [SCRunningApplication], width: Int, height: Int, queue: DispatchQueue, changed: @escaping (CIImage?, String) -> Void) throws {
        self.display = display
        self.excludedApplications = excludedApplications
        try super.init(filter: SCContentFilter(display: display, excludingApplications: excludedApplications, exceptingWindows: []), width: width, height: height, queue: queue, changed: changed)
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
        try super.init(filter: SCContentFilter(desktopIndependentWindow: window), width: width, height: height, queue: queue, changed: changed)
    }
}

final class CapturePipeline {
    private let queue = DispatchQueue(label: "com.cemsarp.zoomtime.capture", qos: .userInteractive)
    private let renderer: CompositeFrameRenderer
    private let encoder: VideoEncoder
    private let width: Int
    private let height: Int
    private var sources: [ScreenCaptureSource] = []
    private var layers: [CIImage?] = [], statuses: [String] = []
    private var timer: DispatchSourceTimer?
    private var generation = 0, frame = 0
    private var started = CMClockGetTime(CMClockGetHostTimeClock())
    private var wrotePNG = false, reportedError = false
    private var dirty = true
    private var lastBuffer: CVPixelBuffer?
    private let previewPath: String?
    init(transport: Transport, previewPath: String? = nil, width: Int = 1280, height: Int = 720, bitrate: Int = 4_000_000) throws {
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
        queue.sync { generation += 1; dirty = true; lastBuffer = nil; layers = Array(repeating: nil, count: selection.ids.count); statuses = Array(repeating: "waiting", count: selection.ids.count) }
        for source in sources { await source.stop() }
        sources = []
        let epoch = queue.sync { generation }
        do {
            for (index, id) in selection.ids.enumerated() {
                let callback: (CIImage?, String) -> Void = { [weak self] image, status in
                    guard let self, self.generation == epoch else { return }
                    self.layers[index] = image; self.statuses[index] = status; self.dirty = true
                }
                let source: ScreenCaptureSource
                if selection.kind == "display" { source = try StandardScreenCaptureSource(display: content.displays.first { $0.displayID == id }!, excludedApplications: content.applications.filter { !allowedCaptureApplication($0.bundleIdentifier) }, width: width, height: height, queue: queue, changed: callback) }
                else { source = try WindowCaptureSource(window: content.windows.first { $0.windowID == id }!, width: width, height: height, queue: queue, changed: callback) }
                sources.append(source); try await source.start()
                if let standard = source as? StandardScreenCaptureSource {
                    let epoch = queue.sync { generation }
                    Task { [weak self] in
                        let status = await standard.excludeIndicator()
                        guard let self, self.generation == epoch else { return }
                        emit(["type": "indicator-excluded", "ids": selection.ids, "status": status])
                    }
                }
            }
        } catch {
            for source in sources { await source.stop() }; sources = []
            queue.sync { dirty = true; lastBuffer = nil; layers = layers.map { _ in nil }; statuses = statuses.map { _ in "source-start-failed" } }
            throw error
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
            if encoder.canAccept {
                let buffer: CVPixelBuffer
                if dirty || lastBuffer == nil {
                    buffer = try renderer.render(layers)
                    lastBuffer = buffer; dirty = false
                } else {
                    buffer = lastBuffer!
                }
                try encoder.encode(buffer, time: CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), started))
                if let previewPath, !wrotePNG, layers.allSatisfy({ $0 != nil }) {
                    try renderer.writePNG(buffer, path: previewPath + ".png"); wrotePNG = true
                }
            } else { encoder.noteDroppedFrame() }
            frame += 1
            if frame % 30 == 0 { emit(["type": "statistics", "encoder": encoder.statistics, "sources": statuses, "protectedContent": "unsupported: no verified protected-pixel access or reliable DRM detector"]) }
        } catch {
            reportedError = true; emit(["type": "error", "message": error.localizedDescription])
        }
    }
    func stop() async throws {
        queue.sync { timer?.cancel(); timer = nil; generation += 1 }
        for source in sources { await source.stop() }; sources = []
        try queue.sync { layers = []; lastBuffer = nil; dirty = true; try encoder.finish() }
        emit(["type": "stopped", "encoder": encoder.statistics, "previewWritten": wrotePNG])
    }
}
