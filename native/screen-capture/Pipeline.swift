import Foundation
import CoreImage
import Metal
import VideoToolbox
import Darwin

struct CaptureFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}
func check(_ status: OSStatus, _ operation: String) throws {
    if status != noErr { throw CaptureFailure("\(operation): OSStatus \(status)") }
}

protocol Transport: AnyObject {
    func send(_ sample: CMSampleBuffer) throws
    func sendAudio(sampleRate: UInt32, channels: UInt16, pcm: Data) throws
    func close() throws
}
extension Transport {
    func sendAudio(sampleRate: UInt32, channels: UInt16, pcm: Data) throws {}
}

// Write an Annex-B packet from an encoded H.264 sample into a reusable Data buffer,
// prepending SPS/PPS on keyframes. When `reservePrefix > 0`, that many leading bytes are
// reserved for a transport frame header so PipeTransport avoids extra allocations/copies.
func writeH264AnnexBPacket(_ sample: CMSampleBuffer, into packet: inout Data, reservePrefix: Int = 0) throws -> Bool {
    guard let format = CMSampleBufferGetFormatDescription(sample), let block = CMSampleBufferGetDataBuffer(sample) else {
        throw CaptureFailure("Missing encoded H.264 sample")
    }
    var count = 0, headerLength: Int32 = 0
    try check(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0, parameterSetPointerOut: nil,
        parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: &headerLength), "H.264 format")
    guard headerLength == 4 else { throw CaptureFailure("Unsupported H.264 NAL length") }
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
    let keyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
    let length = CMBlockBufferGetDataLength(block)
    packet.removeAll(keepingCapacity: true)
    packet.reserveCapacity(reservePrefix + length + (keyframe ? 128 : 32))
    if reservePrefix > 0 { packet.append(contentsOf: repeatElement(UInt8(0), count: reservePrefix)) }
    let startCode: [UInt8] = [0, 0, 0, 1]
    if keyframe {
        for index in 0..<count {
            var pointer: UnsafePointer<UInt8>?, size = 0
            try check(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
                parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil), "H.264 parameter set")
            guard let pointer else { throw CaptureFailure("Missing H.264 parameter set") }
            packet.append(contentsOf: startCode); packet.append(pointer, count: size)
        }
    }
    func appendNALs(_ base: UnsafePointer<UInt8>, _ total: Int) throws {
        var offset = 0
        while offset < total {
            guard offset + 4 <= total else { throw CaptureFailure("Truncated NAL length") }
            let size = (Int(base[offset]) << 24) | (Int(base[offset + 1]) << 16) | (Int(base[offset + 2]) << 8) | Int(base[offset + 3])
            offset += 4
            guard size > 0, size <= total - offset else { throw CaptureFailure("Invalid NAL size") }
            packet.append(contentsOf: startCode); packet.append(base + offset, count: size); offset += size
        }
    }
    var lengthAtOffset = 0, dataPointer: UnsafeMutablePointer<CChar>?
    if CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: &lengthAtOffset, totalLengthOut: nil, dataPointerOut: &dataPointer) == kCMBlockBufferNoErr,
       lengthAtOffset == length, let dataPointer {
        try dataPointer.withMemoryRebound(to: UInt8.self, capacity: length) { try appendNALs($0, length) }
    } else {
        var data = Data(count: length)
        try data.withUnsafeMutableBytes { bytes in
            try check(CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: bytes.baseAddress!), "H.264 bytes")
        }
        try data.withUnsafeBytes { try appendNALs($0.bindMemory(to: UInt8.self).baseAddress!, length) }
    }
    return keyframe
}

final class LocalFileTransport: Transport {
    private let handle: FileHandle
    private var closed = false
    private var packet = Data()
    init(path: String) throws {
        let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw CaptureFailure("Create output: errno \(errno)") }
        handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }
    func send(_ sample: CMSampleBuffer) throws {
        guard !closed else { throw CaptureFailure("Transport closed") }
        _ = try writeH264AnnexBPacket(sample, into: &packet)
        try handle.write(contentsOf: packet)
    }
    func close() throws {
        if !closed { closed = true; try handle.synchronize(); try handle.close() }
    }
}

struct PoolExhaustedError: Error {}

// Streams length-prefixed frames to file descriptor 3 (inherited at spawn), keeping
// the JSON status channel on stdout untouched. Frame layout:
//   [u32 big-endian payload size][u8 flags][payload]
//   flags bit 0 (0x01): H.264 keyframe (when bit 1 is 0)
//   flags bit 1 (0x02): PCM audio packet ([u32 sampleRate][u16 channels][u16 reserved][Float32 interleaved])
// Thread-safe via writeLock so video (outputQueue) and audio (audioPipeQueue) never interleave.
final class PipeTransport: Transport {
    private let handle: FileHandle
    private let writeLock = NSLock()
    private var closed = false
    private var packet = Data()
    private var audioPacket = Data()
    init() throws {
        guard fcntl(3, F_GETFL) != -1 else {
            throw CaptureFailure("Pipe transport requires an open file descriptor 3")
        }
        handle = FileHandle(fileDescriptor: 3, closeOnDealloc: true)
    }
    func send(_ sample: CMSampleBuffer) throws {
        writeLock.lock(); defer { writeLock.unlock() }
        guard !closed else { throw CaptureFailure("Transport closed") }
        let keyframe = try writeH264AnnexBPacket(sample, into: &packet, reservePrefix: 5)
        let payloadSize = UInt32(clamping: packet.count - 5)
        packet[0] = UInt8((payloadSize >> 24) & 0xff)
        packet[1] = UInt8((payloadSize >> 16) & 0xff)
        packet[2] = UInt8((payloadSize >> 8) & 0xff)
        packet[3] = UInt8(payloadSize & 0xff)
        packet[4] = keyframe ? 1 : 0
        try handle.write(contentsOf: packet)
    }
    func sendAudio(sampleRate: UInt32, channels: UInt16, pcm: Data) throws {
        guard !pcm.isEmpty else { return }
        writeLock.lock(); defer { writeLock.unlock() }
        guard !closed else { return }
        let payloadSize = UInt32(clamping: 8 + pcm.count)
        audioPacket.removeAll(keepingCapacity: true)
        audioPacket.reserveCapacity(13 + pcm.count)
        audioPacket.append(UInt8((payloadSize >> 24) & 0xff))
        audioPacket.append(UInt8((payloadSize >> 16) & 0xff))
        audioPacket.append(UInt8((payloadSize >> 8) & 0xff))
        audioPacket.append(UInt8(payloadSize & 0xff))
        audioPacket.append(0x02)
        audioPacket.append(UInt8((sampleRate >> 24) & 0xff))
        audioPacket.append(UInt8((sampleRate >> 16) & 0xff))
        audioPacket.append(UInt8((sampleRate >> 8) & 0xff))
        audioPacket.append(UInt8(sampleRate & 0xff))
        audioPacket.append(UInt8((channels >> 8) & 0xff))
        audioPacket.append(UInt8(channels & 0xff))
        audioPacket.append(0)
        audioPacket.append(0)
        audioPacket.append(pcm)
        try handle.write(contentsOf: audioPacket)
    }
    func close() throws {
        // fsync is meaningless on a pipe (EINVAL), so only mark closed. Writes are
        // unbuffered, and the descriptor is released on deallocation / process exit,
        // which is what gives the reader its end-of-stream.
        writeLock.lock(); defer { writeLock.unlock() }
        closed = true
    }
}

final class CompositeFrameRenderer {
    let context: CIContext
    let bounds: CGRect
    let width: Int
    let height: Int
    let pixelFormat: OSType
    let aspectFill: Bool
    private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    private let background: CIImage
    private var pool: CVPixelBufferPool?
    init(width: Int, height: Int, pixelFormat: OSType = kCVPixelFormatType_32BGRA, aspectFill: Bool = true) throws {
        guard let device = MTLCreateSystemDefaultDevice() else { throw CaptureFailure("Metal unavailable") }
        let evenW = max(2, width & ~1)
        let evenH = max(2, height & ~1)
        self.width = evenW
        self.height = evenH
        self.pixelFormat = pixelFormat
        self.aspectFill = aspectFill
        context = CIContext(mtlDevice: device, options: [
            .cacheIntermediates: false,
            .workingColorSpace: colorSpace,
            .highQualityDownsample: true,
        ])
        bounds = CGRect(x: 0, y: 0, width: evenW, height: evenH)
        background = CIImage(color: .black).cropped(to: bounds)
        try check(CVPixelBufferPoolCreate(nil, [kCVPixelBufferPoolMinimumBufferCountKey: 3] as CFDictionary,
            [kCVPixelBufferWidthKey: evenW, kCVPixelBufferHeightKey: evenH, kCVPixelBufferPixelFormatTypeKey: pixelFormat,
             kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pool), "Pixel pool")
    }
    func render(_ layers: [CIImage?]) throws -> CVPixelBuffer {
        guard (1...4).contains(layers.count) else { throw CaptureFailure("Select one to four layers") }
        var buffer: CVPixelBuffer?
        let status = CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(nil, pool!, [kCVPixelBufferPoolAllocationThresholdKey: 6] as CFDictionary, &buffer)
        if status == kCVReturnWouldExceedAllocationThreshold { throw PoolExhaustedError() }
        try check(status, "Pixel buffer")
        var image = background
        let columns = layers.count == 1 ? 1 : 2, rows = layers.count > 2 ? 2 : 1
        let w = bounds.width / CGFloat(columns), h = bounds.height / CGFloat(rows)
        let useFill = aspectFill || layers.count > 1
        for (index, layer) in layers.enumerated() {
            guard let layer, !layer.extent.isEmpty, !layer.extent.isInfinite else { continue }
            // Single-source call shares dynamically match the canvas to the source's true aspect
            // ratio (aspectFill = false -> zero bars, zero cropped edges/subtitles). Multi-tile
            // and fixed-canvas diagnostic modes use aspect-fill (max) to cover every tile edge.
            let scale = useFill ? max(w / layer.extent.width, h / layer.extent.height) : min(w / layer.extent.width, h / layer.extent.height)
            let x = CGFloat(index % columns) * w + (w - layer.extent.width * scale) / 2
            let y = bounds.height - CGFloat(index / columns + 1) * h + (h - layer.extent.height * scale) / 2
            let transform = CGAffineTransform(a: scale, b: 0, c: 0, d: scale, tx: x - layer.extent.minX * scale, ty: y - layer.extent.minY * scale)
            image = layer.transformed(by: transform).composited(over: image)
        }
        CVBufferSetAttachment(buffer!, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, .shouldPropagate)
        CVBufferSetAttachment(buffer!, kCVImageBufferTransferFunctionKey,
                              pixelFormat == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
                                  ? kCVImageBufferTransferFunction_ITU_R_709_2
                                  : kCVImageBufferTransferFunction_sRGB,
                              .shouldPropagate)
        CVBufferSetAttachment(buffer!, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, .shouldPropagate)
        context.render(image, to: buffer!, bounds: bounds, colorSpace: colorSpace)
        return buffer!
    }
    // Exact unified-memory pixel comparison between two CVPixelBuffers (NV12 planar or BGRA).
    // Probes the center row first so moving video exits in <1 µs, while static frames confirm
    // pixel identity (2.6x faster on NV12 vs BGRA) so StealthSource skips H.264 encode + IPC.
    static func buffersEqual(_ a: CVPixelBuffer, _ b: CVPixelBuffer) -> Bool {
        let ah = CVPixelBufferGetHeight(a), bh = CVPixelBufferGetHeight(b)
        let aw = CVPixelBufferGetWidth(a), bw = CVPixelBufferGetWidth(b)
        let fa = CVPixelBufferGetPixelFormatType(a), fb = CVPixelBufferGetPixelFormatType(b)
        guard ah == bh, aw == bw, fa == fb, ah > 0, aw > 0 else { return false }
        CVPixelBufferLockBaseAddress(a, .readOnly)
        CVPixelBufferLockBaseAddress(b, .readOnly)
        defer {
            CVPixelBufferUnlockBaseAddress(b, .readOnly)
            CVPixelBufferUnlockBaseAddress(a, .readOnly)
        }
        if CVPixelBufferIsPlanar(a) {
            let planes = CVPixelBufferGetPlaneCount(a)
            guard planes == CVPixelBufferGetPlaneCount(b), planes > 0 else { return false }
            // Fast probe: center row of plane 0 (Y luma).
            if let pa0 = CVPixelBufferGetBaseAddressOfPlane(a, 0), let pb0 = CVPixelBufferGetBaseAddressOfPlane(b, 0) {
                let h0 = CVPixelBufferGetHeightOfPlane(a, 0)
                let w0 = CVPixelBufferGetWidthOfPlane(a, 0)
                let ra0 = CVPixelBufferGetBytesPerRowOfPlane(a, 0)
                let rb0 = CVPixelBufferGetBytesPerRowOfPlane(b, 0)
                let mid = h0 / 2
                if memcmp(pa0 + mid * ra0, pb0 + mid * rb0, w0) != 0 { return false }
            }
            for plane in 0..<planes {
                guard let pa = CVPixelBufferGetBaseAddressOfPlane(a, plane),
                      let pb = CVPixelBufferGetBaseAddressOfPlane(b, plane) else { return false }
                let ph = CVPixelBufferGetHeightOfPlane(a, plane)
                let pw = CVPixelBufferGetWidthOfPlane(a, plane)
                let rowA = CVPixelBufferGetBytesPerRowOfPlane(a, plane)
                let rowB = CVPixelBufferGetBytesPerRowOfPlane(b, plane)
                // Plane 0 (Y) = 1 byte/sample; Plane 1 (NV12 interleaved CbCr) = 2 bytes/sample.
                let lineBytes = plane == 0 ? pw : pw * 2
                if rowA == rowB && rowA == lineBytes {
                    if memcmp(pa, pb, ph * lineBytes) != 0 { return false }
                } else {
                    for y in 0..<ph {
                        if memcmp(pa + y * rowA, pb + y * rowB, lineBytes) != 0 { return false }
                    }
                }
            }
            return true
        }
        guard let pa = CVPixelBufferGetBaseAddress(a), let pb = CVPixelBufferGetBaseAddress(b) else { return false }
        let rowA = CVPixelBufferGetBytesPerRow(a), rowB = CVPixelBufferGetBytesPerRow(b)
        let lineBytes = aw * 4
        let mid = ah / 2
        if memcmp(pa + mid * rowA, pb + mid * rowB, lineBytes) != 0 { return false }
        if rowA == rowB && rowA == lineBytes {
            return memcmp(pa, pb, ah * lineBytes) == 0
        }
        for y in 0..<ah where y != mid {
            if memcmp(pa + y * rowA, pb + y * rowB, lineBytes) != 0 { return false }
        }
        return true
    }

    // ~15 us coarse 32x18 grid heuristic on unified-memory NV12 (Y-plane) or BGRA frames to
    // detect macOS WindowServer DRM blanking in Stealth mode (where SCStream protected-content
    // attachments do not exist): outer browser chrome has visible pixels (>=25% non-black) while
    // the inner video viewport is a flat pure-black rectangle (>=90% pure black).
    static func detectSuspectedDrmBlackRegion(_ buffer: CVPixelBuffer) -> Bool {
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        guard width >= 64, height >= 64 else { return false }
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }

        let cols = 32, rows = 18
        var outerTotal = 0, outerBright = 0
        var innerTotal = 0, innerBlack = 0

        if CVPixelBufferIsPlanar(buffer), let yBase = CVPixelBufferGetBaseAddressOfPlane(buffer, 0) {
            let yPtr = yBase.assumingMemoryBound(to: UInt8.self)
            let yRow = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
            let yW = CVPixelBufferGetWidthOfPlane(buffer, 0)
            let yH = CVPixelBufferGetHeightOfPlane(buffer, 0)
            for r in 0..<rows {
                let py = min(yH - 1, (r * yH) / rows + yH / (rows * 2))
                let isOuterRow = r < 2 || r >= rows - 2
                let isInnerRow = r >= 4 && r < rows - 4
                for c in 0..<cols {
                    let px = min(yW - 1, (c * yW) / cols + yW / (cols * 2))
                    let yVal = yPtr[py * yRow + px]
                    let isOuter = isOuterRow || c < 3 || c >= cols - 3
                    let isInner = isInnerRow && c >= 6 && c < cols - 6
                    if isOuter {
                        outerTotal += 1
                        if yVal > 28 { outerBright += 1 }
                    } else if isInner {
                        innerTotal += 1
                        // BT.709 video-range pure black is Y = 16; allow tiny rounding margin.
                        if yVal <= 22 { innerBlack += 1 }
                    }
                }
            }
        } else if let base = CVPixelBufferGetBaseAddress(buffer) {
            let ptr = base.assumingMemoryBound(to: UInt8.self)
            let rowBytes = CVPixelBufferGetBytesPerRow(buffer)
            for r in 0..<rows {
                let py = min(height - 1, (r * height) / rows + height / (rows * 2))
                let isOuterRow = r < 2 || r >= rows - 2
                let isInnerRow = r >= 4 && r < rows - 4
                for c in 0..<cols {
                    let px = min(width - 1, (c * width) / cols + width / (cols * 2))
                    let o = py * rowBytes + px * 4
                    let peak = max(ptr[o], max(ptr[o + 1], ptr[o + 2]))
                    let isOuter = isOuterRow || c < 3 || c >= cols - 3
                    let isInner = isInnerRow && c >= 6 && c < cols - 6
                    if isOuter {
                        outerTotal += 1
                        if peak > 16 { outerBright += 1 }
                    } else if isInner {
                        innerTotal += 1
                        if peak <= 10 { innerBlack += 1 }
                    }
                }
            }
        } else {
            return false
        }
        guard outerTotal > 0, innerTotal > 0 else { return false }
        let outerFraction = Double(outerBright) / Double(outerTotal)
        let innerFraction = Double(innerBlack) / Double(innerTotal)
        return outerFraction >= 0.25 && innerFraction >= 0.90
    }

    func writePNG(_ buffer: CVPixelBuffer, path: String) throws {
        // Exclusive creation preserves previous captures, even when a path is reused accidentally.
        guard let data = context.pngRepresentation(of: CIImage(cvPixelBuffer: buffer), format: .BGRA8, colorSpace: colorSpace) else {
            throw CaptureFailure("Encode PNG failed")
        }
        let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw CaptureFailure("Create PNG: errno \(errno)") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: data); try handle.close()
    }
}

final class VideoEncoder {
    private var session: VTCompressionSession?
    private let transport: Transport
    private let lock = NSLock()
    private let outputQueue = DispatchQueue(label: "com.cemsarp.zoomtime.capture.transport")
    private var pending = 0, encoded = 0, dropped = 0
    private var failure: Error?
    private var latencyTotal = 0.0, latencyMax = 0.0
    private(set) var hardware = false
    let width: Int
    let height: Int
    var canAccept: Bool { lock.lock(); defer { lock.unlock() }; return pending < 3 }
    func noteDroppedFrame() { lock.lock(); dropped += 1; lock.unlock() }
    var statistics: [String: Any] {
        lock.lock(); defer { lock.unlock() }
        return ["encoded": encoded, "dropped": dropped, "pending": pending, "hardware": hardware,
                "width": width, "height": height,
                "meanEncodeMs": encoded == 0 ? 0 : latencyTotal / Double(encoded), "maxEncodeMs": latencyMax]
    }
    init(width: Int, height: Int, bitrate: Int = 4_000_000, transport: Transport,
         lowLatencyPipe: Bool = false, maxKeyFrameInterval: Int = 60, maxKeyFrameDuration: Double = 2.0) throws {
        self.transport = transport
        let evenW = max(2, width & ~1)
        let evenH = max(2, height & ~1)
        self.width = evenW
        self.height = evenH
        try check(VTCompressionSessionCreate(allocator: nil, width: Int32(evenW), height: Int32(evenH), codecType: kCMVideoCodecType_H264,
            encoderSpecification: [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true] as CFDictionary,
            imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &session), "Hardware H.264 create")
        do {
            // Local call pipe uses Baseline profile (zero B-frame reorder buffer in WebCodecs
            // VideoToolbox decoder -> frame #1 emits immediately with 0-frame delay instead of
            // +267 ms 8-frame DPB buffering on High profile!). Local file diagnostic uses Main.
            let profile: CFString = lowLatencyPipe ? kVTProfileLevel_H264_Baseline_AutoLevel : kVTProfileLevel_H264_Main_AutoLevel
            for (key, value) in [(kVTCompressionPropertyKey_RealTime, true as CFTypeRef),
                (kVTCompressionPropertyKey_AllowFrameReordering, false as CFTypeRef),
                (kVTCompressionPropertyKey_ProfileLevel, profile as CFTypeRef),
                (kVTCompressionPropertyKey_AverageBitRate, bitrate as CFTypeRef),
                (kVTCompressionPropertyKey_ExpectedFrameRate, 30 as CFTypeRef),
                (kVTCompressionPropertyKey_MaxKeyFrameInterval, maxKeyFrameInterval as CFTypeRef),
                (kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, maxKeyFrameDuration as CFTypeRef)] {
                try check(VTSessionSetProperty(session!, key: key, value: value), "Encoder property \(key)")
            }
            try check(VTCompressionSessionPrepareToEncodeFrames(session!), "Encoder prepare")
            var value: Unmanaged<CFTypeRef>?
            try check(VTSessionCopyProperty(session!, key: kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, allocator: nil, valueOut: &value), "Hardware encoder query")
            hardware = (value?.takeRetainedValue() as? Bool) == true
            guard hardware else { throw CaptureFailure("Encoder did not confirm hardware acceleration") }
        } catch { VTCompressionSessionInvalidate(session!); throw error }
    }
    func encode(_ buffer: CVPixelBuffer, time: CMTime, forceKeyframe: Bool = false) throws {
        lock.lock()
        if let failure { lock.unlock(); throw failure }
        guard pending < 3 else { dropped += 1; lock.unlock(); return }
        pending += 1; lock.unlock()
        let start = CFAbsoluteTimeGetCurrent()
        let frameProps: CFDictionary? = forceKeyframe
            ? ([kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary)
            : nil
        let status = VTCompressionSessionEncodeFrame(session!, imageBuffer: buffer, presentationTimeStamp: time,
            duration: CMTime(value: 1, timescale: 30), frameProperties: frameProps, infoFlagsOut: nil) { [self] status, flags, sample in
            outputQueue.async { [self] in
                defer { lock.lock(); pending -= 1; lock.unlock() }
                do {
                    try check(status, "H.264 callback")
                    if flags.contains(.frameDropped) { noteDroppedFrame(); return }
                    guard let sample else { throw CaptureFailure("Encoder returned no sample") }
                    try transport.send(sample)
                    let ms = (CFAbsoluteTimeGetCurrent() - start) * 1000
                    lock.lock(); encoded += 1; latencyTotal += ms; latencyMax = max(latencyMax, ms); lock.unlock()
                } catch { lock.lock(); failure = error; lock.unlock() }
            }
        }
        if status != noErr { lock.lock(); pending -= 1; lock.unlock(); try check(status, "H.264 submit") }
    }
    // Drain and tear down encoder session without closing the shared pipe transport
    // (used for live aspect-ratio / resolution reconfiguration mid-share).
    func drainOnly() throws {
        guard let session else { return }
        let status = VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(session); self.session = nil
        outputQueue.sync {}
        try check(status, "H.264 drain")
        lock.lock(); let finalFailure = failure; lock.unlock()
        if let finalFailure { throw finalFailure }
    }
    func finish() throws {
        guard let session else {
            try outputQueue.sync { try transport.close() }
            return
        }
        let status = VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(session); self.session = nil
        try outputQueue.sync { try transport.close() }
        try check(status, "H.264 drain")
        lock.lock(); let finalFailure = failure; lock.unlock()
        if let finalFailure { throw finalFailure }
    }
    deinit { if let session { VTCompressionSessionInvalidate(session) } }
}
