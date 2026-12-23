import Foundation
import CoreImage
import VideoToolbox

final class CheckingTransport: Transport {
    let file: LocalFileTransport
    var samples: [CMSampleBuffer] = []
    init(_ path: String) throws { file = try LocalFileTransport(path: path) }
    func send(_ sample: CMSampleBuffer) throws { try file.send(sample); samples.append(sample) }
    func close() throws { try file.close() }
}
final class SlowTransport: Transport {
    var frames = 0
    func send(_ sample: CMSampleBuffer) throws { Thread.sleep(forTimeInterval: 0.05); frames += 1 }
    func close() throws {}
}
final class FailedTransport: Transport {
    func send(_ sample: CMSampleBuffer) throws { throw CaptureFailure("injected output failure") }
    func close() throws {}
}

@main struct Tests {
    static func main() throws {
        precondition(!allowedCaptureApplication("com.apple.FaceTime"))
        precondition(allowedCaptureApplication("com.cemsarp.zoomtime") && allowedCaptureApplication(nil))
        // Aspect-matched stream sizing preserves source aspect ratio, scales down to target, and respects cap.
        let s720 = aspectMatchedSize(sourceWidth: 3456, sourceHeight: 2234, targetWidth: 1280, targetHeight: 720)
        precondition(s720.0 == 1280 && s720.1 == 828 && s720.0 % 2 == 0 && s720.1 % 2 == 0, "720p Retina display should scale to 1280x828")
        let s480 = aspectMatchedSize(sourceWidth: 3456, sourceHeight: 2234, targetWidth: 854, targetHeight: 480)
        precondition(s480.0 == 854 && s480.1 == 552, "480p Retina display should scale to 854x552")
        let sSmall = aspectMatchedSize(sourceWidth: 1000, sourceHeight: 600, targetWidth: 1920, targetHeight: 1080)
        precondition(sSmall.0 == 1000 && sSmall.1 == 600, "small windows must not upscale in SCK")
        let sTall = aspectMatchedSize(sourceWidth: 800, sourceHeight: 4000, targetWidth: 1280, targetHeight: 720)
        precondition(sTall.1 == 2560 && sTall.0 == 512, "tall windows respect 2560 long-edge cap while keeping aspect")
        let path = CommandLine.arguments[1]
        let renderer = try CompositeFrameRenderer(width: 1280, height: 720)
        let red = CIImage(color: CIColor(red: 1, green: 0, blue: 0)).cropped(to: CGRect(x: 0, y: 0, width: 640, height: 720))
        let blue = CIImage(color: CIColor(red: 0, green: 0, blue: 1)).cropped(to: red.extent)
        let transport = try CheckingTransport(path)
        let encoder = try VideoEncoder(width: 1280, height: 720, transport: transport)
        let start = CFAbsoluteTimeGetCurrent()
        for index in 0..<120 {
            let buffer = try renderer.render([red, blue])
            if index == 0 {
                try renderer.writePNG(buffer, path: path + ".png")
                CVPixelBufferLockBaseAddress(buffer, .readOnly)
                let p = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
                let row = CVPixelBufferGetBytesPerRow(buffer)
                precondition(p[360 * row + 320 * 4 + 2] > 240, "left tile must be red")
                precondition(p[360 * row + 960 * 4] > 240, "right tile must be blue")
                CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
            }
            while !encoder.canAccept { Thread.sleep(forTimeInterval: 0.001) }
            try encoder.encode(buffer, time: CMTime(value: Int64(index), timescale: 30))
        }
        // Aspect-fill regression: a wide single layer must cover the whole tile edge-to-edge,
        // leaving no letterbox bars at the top/bottom (the old fit behaviour left black bars).
        let wide = CIImage(color: CIColor(red: 0, green: 1, blue: 0)).cropped(to: CGRect(x: 0, y: 0, width: 1280, height: 400))
        let filled = try renderer.render([wide])
        CVPixelBufferLockBaseAddress(filled, .readOnly)
        let fp = CVPixelBufferGetBaseAddress(filled)!.assumingMemoryBound(to: UInt8.self)
        let frow = CVPixelBufferGetBytesPerRow(filled)
        precondition(fp[10 * frow + 640 * 4 + 1] > 200, "aspect-fill must cover the top edge")
        precondition(fp[710 * frow + 640 * 4 + 1] > 200, "aspect-fill must cover the bottom edge")
        CVPixelBufferUnlockBaseAddress(filled, .readOnly)
        try encoder.finish()
        // Static-screen deduplication: identical rendered frames must match; even a 2x2 pixel change inside the visible crop must differ.
        let filledCopy = try renderer.render([wide])
        precondition(CompositeFrameRenderer.buffersEqual(filled, filledCopy), "identical rendered frames must deduplicate")
        let changedDot = CIImage(color: CIColor(red: 1, green: 1, blue: 1)).cropped(to: CGRect(x: 640, y: 200, width: 2, height: 2))
        let withDot = try renderer.render([changedDot.composited(over: wide)])
        precondition(!CompositeFrameRenderer.buffersEqual(filled, withDot), "small UI/cursor change must not be deduplicated away")
        precondition(encoder.hardware, "hardware encoder required")
        precondition(transport.samples.count == 120, "every frame encoded")
        let sample = transport.samples[0]
        var decoder: VTDecompressionSession?
        try check(VTDecompressionSessionCreate(allocator: nil, formatDescription: CMSampleBufferGetFormatDescription(sample)!, decoderSpecification: nil,
            imageBufferAttributes: [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA] as CFDictionary,
            outputCallback: nil, decompressionSessionOut: &decoder), "decoder create")
        var decoded = false
        try check(VTDecompressionSessionDecodeFrame(decoder!, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { status, _, image, _, _ in
            precondition(status == noErr && image != nil, "decode must return pixels")
            CVPixelBufferLockBaseAddress(image!, .readOnly)
            let p = CVPixelBufferGetBaseAddress(image!)!.assumingMemoryBound(to: UInt8.self)
            let row = CVPixelBufferGetBytesPerRow(image!)
            precondition(p[360 * row + 320 * 4 + 2] > 200 && p[360 * row + 960 * 4] > 200, "encoded image retains both colors")
            CVPixelBufferUnlockBaseAddress(image!, .readOnly)
            decoded = true
        }, "decode")
        VTDecompressionSessionWaitForAsynchronousFrames(decoder!)
        VTDecompressionSessionInvalidate(decoder!)
        precondition(decoded)
        let slowTransport = SlowTransport()
        let slowEncoder = try VideoEncoder(width: 1280, height: 720, transport: slowTransport)
        let slowBuffer = try renderer.render([red, blue])
        for index in 0..<20 {
            if slowEncoder.canAccept { try slowEncoder.encode(slowBuffer, time: CMTime(value: Int64(index), timescale: 30)) }
            else { slowEncoder.noteDroppedFrame() }
        }
        try slowEncoder.finish()
        precondition((slowEncoder.statistics["dropped"] as! Int) > 0, "Backpressure must be reported")
        precondition(slowTransport.frames > 0 && slowTransport.frames <= 3, "Transport queue must remain bounded")
        let failedEncoder = try VideoEncoder(width: 1280, height: 720, transport: FailedTransport())
        try failedEncoder.encode(slowBuffer, time: .zero)
        do { try failedEncoder.finish(); preconditionFailure("Transport failure must propagate") }
        catch { precondition(error.localizedDescription == "injected output failure") }
        let data = try Data(contentsOf: URL(fileURLWithPath: path))
        precondition(data.starts(with: [0, 0, 0, 1]))
        do { _ = try LocalFileTransport(path: path); preconditionFailure("must not overwrite existing output") } catch {}
        let elapsed = CFAbsoluteTimeGetCurrent() - start
        print("{\"test\":\"synthetic-composition-hardware-encode-decode\",\"frames\":120,\"hardware\":true,\"decodedColorsVerified\":true,\"seconds\":\(elapsed),\"fps\":\(120 / elapsed),\"bytes\":\(data.count)}")
    }
}
