// DRM capture-path probe (2026-12-23). Determines, on THIS Mac, which capture paths return
// real pixels for DRM (FairPlay/Widevine) video versus the compositor-blacked region.
// Captures, while DRM video is on screen:
//   A. CGDisplayCreateImage (one-shot CoreGraphics)  -> png A
//   B. SCStream sample-buffer (streaming)            -> png B
//   C. SCStream.captureImage (one-shot ScreenCaptureKit) -> png C
// Reports the non-black fraction of each so we can tell "black DRM region" from "real video".
import Foundation
import CoreGraphics
import CoreVideo
import CoreImage
import ImageIO
import ScreenCaptureKit
import Darwin
import UniformTypeIdentifiers

func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
}

func nonBlackFraction(_ image: CGImage, centerBox: Bool = false) -> Double {
    let width = image.width, height = image.height
    guard width > 2, height > 2 else { return -1 }
    let bpp = 4, bpr = bpp * width
    var data = [UInt8](repeating: 0, count: bpr * height)
    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: &data, width: width, height: height, bitsPerComponent: 8,
                              bytesPerRow: bpr, space: cs,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return -1 }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    var nonBlack = 0, samples = 0
    let sx = max(1, width / 96), sy = max(1, height / 96)
    let x0 = centerBox ? width / 4 : 0
    let x1 = centerBox ? (width * 3) / 4 : width
    let y0 = centerBox ? height / 4 : 0
    let y1 = centerBox ? (height * 3) / 4 : height
    var y = y0
    while y < y1 {
        var x = x0
        while x < x1 {
            let o = y * bpr + x * bpp
            if data[o] > 8 || data[o + 1] > 8 || data[o + 2] > 8 { nonBlack += 1 }
            samples += 1
            x += sx
        }
        y += sy
    }
    return samples > 0 ? Double(nonBlack) / Double(samples) : -1
}

func savePNG(_ image: CGImage, to path: String) -> Bool {
    guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL,
                                                     UTType.png.identifier as CFString, 1, nil) else { return false }
    CGImageDestinationAddImage(dest, image, nil)
    return CGImageDestinationFinalize(dest)
}

func cgImage(from pixelBuffer: CVPixelBuffer) -> CGImage? {
    let ci = CIImage(cvPixelBuffer: pixelBuffer)
    return CIContext().createCGImage(ci, from: ci.extent)
}

func lumaGrid(_ image: CGImage) -> [Int] {
    let width = image.width, height = image.height
    let bpp = 4, bpr = bpp * width
    var data = [UInt8](repeating: 0, count: bpr * height)
    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: &data, width: width, height: height, bitsPerComponent: 8,
                              bytesPerRow: bpr, space: cs,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return [] }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    var out: [Int] = []
    let x0 = width / 4, x1 = (width * 3) / 4, y0 = height / 4, y1 = (height * 3) / 4
    let sx = max(1, (x1 - x0) / 48), sy = max(1, (y1 - y0) / 27)
    var y = y0
    while y < y1 {
        var x = x0
        while x < x1 {
            let o = y * bpr + x * bpp
            out.append((Int(data[o]) * 299 + Int(data[o + 1]) * 587 + Int(data[o + 2]) * 114) / 1000)
            x += sx
        }
        y += sy
    }
    return out
}

func meanAbsDiff(_ a: [Int], _ b: [Int]) -> Double {
    guard a.count == b.count, !a.isEmpty else { return -1 }
    var sum = 0
    for i in 0..<a.count { sum += abs(a[i] - b[i]) }
    return Double(sum) / Double(a.count)
}

final class FrameGrabber: NSObject, SCStreamOutput, SCStreamDelegate {
    var onFrame: ((CVPixelBuffer) -> Void)?
    var dumped = false
    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let pb = CMSampleBufferGetImageBuffer(buffer) else { return }
        if !dumped {
            dumped = true
            let attachments = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[CFString: Any]]
            let first = attachments?.first ?? [:]
            let keys = first.map { String(describing: $0.key) }
            let protectedValues = first.filter { String(describing: $0.key).lowercased().contains("protect") }.map { "\($0.key)=\($0.value)" }
            FileHandle.standardOutput.write(("ATTACHMENTS keys=[" + keys.joined(separator: ", ") + "] protected=[" + protectedValues.joined(separator: ", ") + "]\n").data(using: .utf8)!)
        }
        onFrame?(pb)
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {}
}

@_silgen_name("CGDisplayCreateImage")
func CGDisplayCreateImage(_ displayID: CGDirectDisplayID) -> CGImage?

func run() async {
    var report: [String: Any] = ["type": "drm-capture-test", "os": ProcessInfo.processInfo.operatingSystemVersionString]
    var onlineCount: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &onlineCount)
    var displays = [CGDirectDisplayID](repeating: 0, count: Int(onlineCount))
    CGGetOnlineDisplayList(onlineCount, &displays, &onlineCount)
    guard let displayID = displays.first else { report["noDisplay"] = true; emit(report); return }
    let outDir = CommandLine.arguments.dropFirst().first ?? "."

    // A. one-shot CGDisplayCreateImage
    if let img = CGDisplayCreateImage(displayID) {
        report["A_cgDisplayCreateImage"] = ["nonBlack": nonBlackFraction(img), "centerNonBlack": nonBlackFraction(img, centerBox: true),
                                            "png": savePNG(img, to: outDir + "/drm-A-cgdisplay.png") ? "saved" : "failed"]
    } else { report["A_cgDisplayCreateImage"] = "null" }

    guard let content = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true),
          let display = content.displays.first(where: { $0.displayID == displayID }) ?? content.displays.first else {
        report["noSCDisplay"] = true; emit(report); return
    }
    let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
    let config = SCStreamConfiguration()
    config.width = 1280; config.height = 720

    // B. SCStream sample buffer (streaming) — 3 frames over ~5s to measure motion
    let grabber = FrameGrabber()
    let stream = SCStream(filter: filter, configuration: config, delegate: grabber)
    try? stream.addStreamOutput(grabber, type: .screen, sampleHandlerQueue: DispatchQueue(label: "drm.grab"))
    let gotFrame = DispatchSemaphore(value: 0)
    var frames: [CGImage] = []
    grabber.onFrame = { pb in
        if let img = cgImage(from: pb) {
            if frames.count < 3 { frames.append(img) }
            gotFrame.signal()
        }
    }
    try? await stream.startCapture()
    for _ in 0..<3 { _ = gotFrame.wait(timeout: .now() + 4) }
    try? await stream.stopCapture()
    if let first = frames.first {
        var entry: [String: Any] = ["nonBlack": nonBlackFraction(first),
                                    "centerNonBlack": nonBlackFraction(first, centerBox: true),
                                    "png": savePNG(first, to: outDir + "/drm-B-stream.png") ? "saved" : "failed"]
        if frames.count == 3 {
            let g = frames.map { lumaGrid($0) }
            entry["motion01"] = meanAbsDiff(g[0], g[1])
            entry["motion12"] = meanAbsDiff(g[1], g[2])
            entry["motion02"] = meanAbsDiff(g[0], g[2])
            savePNG(frames[2], to: outDir + "/drm-B-stream-last.png")
        }
        report["B_scStreamSample"] = entry
    }

    // C. SCScreenshotManager one-shot (macOS 14+)
    do {
        let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        report["C_screenshotManager"] = ["nonBlack": nonBlackFraction(img), "centerNonBlack": nonBlackFraction(img, centerBox: true),
                                         "png": savePNG(img, to: outDir + "/drm-C-screenshot.png") ? "saved" : "failed"]
    } catch {
        report["C_screenshotManager"] = "error: \(error)"
    }
    emit(report)
}

await run()