// Decisive E3 test: at the same moment, compare the StatusIndicator region in
// (a) a ScreenCaptureKit display-capture frame and (b) a one-shot CGDisplayCreateImage.
// Answers: does the purple recording dot appear in the SCStream output the partner sees?
import Foundation
import CoreGraphics
import CoreImage
import ImageIO
import ScreenCaptureKit
import Darwin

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

// Most-saturated pixel + average of a CGImage region given in image pixels.
func regionStats(_ image: CGImage, _ rect: CGRect) -> [String: Any] {
    guard let cropped = image.cropping(to: rect) else { return ["cropFailed": true] }
    let w = cropped.width, h = cropped.height
    guard w > 0, h > 0 else { return ["empty": true] }
    var data = [UInt8](repeating: 0, count: w * h * 4)
    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: &data, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                              space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return ["noCtx": true] }
    ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: w, height: h))
    var rs = 0, gs = 0, bs = 0, bestSat = -1, best = [0, 0, 0]
    let n = w * h
    for i in 0..<n {
        let r = Int(data[i*4]), g = Int(data[i*4+1]), b = Int(data[i*4+2])
        rs += r; gs += g; bs += b
        let sat = max(r, g, b) - min(r, g, b)
        if sat > bestSat { bestSat = sat; best = [r, g, b] }
    }
    return ["avg": [rs/n, gs/n, bs/n], "mostSaturated": best, "maxSaturation": bestSat]
}

@main struct DotMain {
    static func main() async {
        var report: [String: Any] = ["type": "dot-probe"]
        guard CGPreflightScreenCaptureAccess() else {
            report["error"] = "no-screen-permission"; emit(report); return
        }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let display = content.displays.first else { report["error"] = "no-display"; emit(report); return }
            let displayID = display.displayID
            let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
            let configuration = SCStreamConfiguration()
            configuration.width = 1280; configuration.height = 720
            configuration.pixelFormat = kCVPixelFormatType_32BGRA
            let collector = FrameCollector()
            let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
            try stream.addStreamOutput(collector, type: .screen, sampleHandlerQueue: DispatchQueue(label: "dot"))
            try await stream.startCapture()
            // Wait for the indicator to appear and a few frames to flow.
            try await Task.sleep(nanoseconds: 1_500_000_000)

            // Locate the StatusIndicator bounds in points.
            let options = CGWindowListOption(arrayLiteral: .optionOnScreenOnly, .excludeDesktopElements)
            var indicatorRectPoints: CGRect?
            if let info = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] {
                for window in info where window[kCGWindowName as String] as? String == "StatusIndicator" {
                    if let bounds = window[kCGWindowBounds as String] as? [String: Any],
                       let x = bounds["X"] as? CGFloat, let y = bounds["Y"] as? CGFloat,
                       let w = bounds["Width"] as? CGFloat, let h = bounds["Height"] as? CGFloat, w > 0, h > 0 {
                        indicatorRectPoints = CGRect(x: x, y: y, width: w, height: h)
                        break
                    }
                }
            }
            report["indicatorBoundsPoints"] = indicatorRectPoints.map { ["x": $0.minX, "y": $0.minY, "w": $0.width, "h": $0.height] }

            // (a) One-shot raw display capture at the indicator region.
            if let rect = indicatorRectPoints, let shot = CGDisplayCreateImage(displayID) {
                let scale = CGFloat(shot.width) / CGDisplayBounds(displayID).width
                report["oneShotRegion"] = regionStats(shot, rect.applying(CGAffineTransform(scaleX: scale, y: scale)))
                let url = URL(fileURLWithPath: "out/verification/phase0/oneshot-frame.png")
                if let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) {
                    CGImageDestinationAddImage(dest, shot, nil)
                    CGImageDestinationFinalize(dest)
                    report["savedOneShot"] = url.path
                }
            }

            // (b) SCStream frame at the same region (scaled to the stream resolution).
            if let rect = indicatorRectPoints, let buffer = collector.snapshot() {
                let fw = CVPixelBufferGetWidth(buffer), fh = CVPixelBufferGetHeight(buffer)
                let scaleX = CGFloat(fw) / CGFloat(display.width), scaleY = CGFloat(fh) / CGFloat(display.height)
                let streamRect = rect.applying(CGAffineTransform(scaleX: scaleX, y: scaleY))
                let ci = CIImage(cvPixelBuffer: buffer)
                let context = CIContext()
                if let cg = context.createCGImage(ci, from: CGRect(x: 0, y: 0, width: fw, height: fh)) {
                    report["scStreamFrameSize"] = [fw, fh]
                    report["scStreamWholeFrame"] = regionStats(cg, CGRect(x: 0, y: 0, width: fw, height: fh))
                    // Save the raw SCStream frame for offline geometry/dot analysis.
                    let url = URL(fileURLWithPath: "out/verification/phase0/scstream-frame.png")
                    if let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) {
                        CGImageDestinationAddImage(dest, cg, nil)
                        CGImageDestinationFinalize(dest)
                        report["savedFrame"] = url.path
                    }
                    // Report both orientations; the indicator sits at the top of the screen.
                    report["scStreamRegionTopLeftOrigin"] = regionStats(cg, streamRect)
                    let flipped = CGRect(x: streamRect.minX, y: CGFloat(fh) - streamRect.maxY,
                                         width: streamRect.width, height: streamRect.height)
                    report["scStreamRegionFlipped"] = regionStats(cg, flipped)
                }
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
