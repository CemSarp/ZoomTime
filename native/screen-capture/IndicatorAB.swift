// A/B test of the StatusIndicator exclusion on a live SCStream, mirroring the production
// StandardScreenCaptureSource logic. Captures the top-right dot region before and after
// applying the same updateContentFilter(exceptingWindows:) exclusion, and reports both.
import Foundation
import CoreGraphics
import CoreImage
import ImageIO
import ScreenCaptureKit

final class FrameCollector: NSObject, SCStreamOutput {
    var last: CVPixelBuffer?
    private let lock = NSLock()
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        lock.lock(); last = buffer; lock.unlock()
    }
    func snapshot() -> CVPixelBuffer? { lock.lock(); defer { lock.unlock() }; return last }
}

func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
}

// Count strongly-indigo pixels (the privacy dot signature) in the top-right region of a
// frame, and report the region's average color and most-saturated pixel for inspection.
func dotCount(_ buffer: CVPixelBuffer, _ displayW: Int, _ displayH: Int, savePath: String?) -> [String: Any] {
    let fw = CVPixelBufferGetWidth(buffer), fh = CVPixelBufferGetHeight(buffer)
    // Reproduce ScreenCaptureKit's pillarbox: fit display aspect into the frame.
    let scale = min(Double(fw) / Double(displayW), Double(fh) / Double(displayH))
    let contentW = Int(Double(displayW) * scale), contentH = Int(Double(displayH) * scale)
    let leftBar = (fw - contentW) / 2
    // The dot sits at the top-right of the display content. Sample the top-right 90x50 of content.
    let x0 = leftBar + max(0, contentW - 90), y0 = 0
    let x1 = leftBar + contentW, y1 = min(fh, 50)
    CVPixelBufferLockBaseAddress(buffer, .readOnly)
    let base = CVPixelBufferGetBaseAddress(buffer)!
    let row = CVPixelBufferGetBytesPerRow(buffer)
    let ptr = base.assumingMemoryBound(to: UInt8.self)
    var indigo = 0, maxB = 0, rs = 0, gs = 0, bs = 0, n = 0
    var bestSat = -1, bestPixel = [0, 0, 0], bestPos = [0, 0]
    for y in y0..<y1 {
        for x in x0..<x1 {
            let o = y * row + x * 4
            let b = Int(ptr[o]), g = Int(ptr[o+1]), r = Int(ptr[o+2])
            rs += r; gs += g; bs += b; n += 1
            if b > maxB { maxB = b }
            let sat = max(r, g, b) - min(r, g, b)
            if sat > bestSat { bestSat = sat; bestPixel = [r, g, b]; bestPos = [x, y] }
            if b > 150 && r < 130 && g < 130 && b - max(r, g) > 60 { indigo += 1 }
        }
    }
    CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
    var result: [String: Any] = ["indigo": indigo, "maxB": maxB, "avg": [rs / n, gs / n, bs / n],
                                 "mostSaturated": bestPixel, "mostSatPos": bestPos,
                                 "region": [x0, y0, x1, y1], "frame": [fw, fh], "contentW": contentW, "leftBar": leftBar]
    if let savePath {
        let ci = CIImage(cvPixelBuffer: buffer)
        let context = CIContext()
        if let cg = context.createCGImage(ci, from: CGRect(x: 0, y: 0, width: fw, height: fh)) {
            let url = URL(fileURLWithPath: savePath)
            if let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) {
                CGImageDestinationAddImage(dest, cg, nil)
                CGImageDestinationFinalize(dest)
            }
        }
    }
    return result
}

@main struct IndicatorAB {
    static func main() async {
        var report: [String: Any] = ["type": "indicator-ab"]
        guard CGPreflightScreenCaptureAccess() else { report["error"] = "no-permission"; emit(report); return }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let display = content.displays.first else { report["error"] = "no-display"; emit(report); return }
            let excludedApplications = content.applications.filter { $0.bundleIdentifier == "com.apple.FaceTime" }
            let filter = SCContentFilter(display: display, excludingApplications: excludedApplications, exceptingWindows: [])
            let configuration = SCStreamConfiguration()
            configuration.width = 1280; configuration.height = 720
            configuration.pixelFormat = kCVPixelFormatType_32BGRA
            configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
            configuration.queueDepth = 3; configuration.showsCursor = true
            configuration.capturesAudio = false; configuration.scalesToFit = true; configuration.preservesAspectRatio = true
            let collector = FrameCollector()
            let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
            try stream.addStreamOutput(collector, type: .screen, sampleHandlerQueue: DispatchQueue(label: "ab"))
            try await stream.startCapture()

            // Phase A: dot should be present (no exclusion yet).
            try await Task.sleep(nanoseconds: 1_300_000_000)
            if let buffer = collector.snapshot() {
                report["beforeExclusion"] = dotCount(buffer, Int(display.width), Int(display.height), savePath: "out/verification/phase0/ab-before.png")
            }

            // Apply the production exclusion: find StatusIndicator windows, re-filter.
            let reContent = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            let indicators = reContent.windows.filter { $0.title == "StatusIndicator" && ($0.owningApplication?.bundleIdentifier ?? "").isEmpty }
            report["indicatorsFound"] = indicators.count
            guard let display2 = reContent.displays.first(where: { $0.displayID == display.displayID }) else {
                report["error"] = "display-gone"; emit(report); return
            }
            let newFilter = SCContentFilter(display: display2, excludingApplications: excludedApplications, exceptingWindows: indicators)
            try await stream.updateContentFilter(newFilter)

            // Phase B: dot should be gone.
            try await Task.sleep(nanoseconds: 1_500_000_000)
            if let buffer = collector.snapshot() {
                report["afterExclusion"] = dotCount(buffer, Int(display.width), Int(display.height), savePath: "out/verification/phase0/ab-after.png")
            }
            try? await stream.stopCapture()
            report["done"] = true
        } catch {
            let ns = error as NSError
            report["error"] = ns.localizedDescription; report["domain"] = ns.domain; report["code"] = ns.code
        }
        emit(report)
    }
}
