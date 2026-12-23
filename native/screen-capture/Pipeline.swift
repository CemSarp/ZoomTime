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
    private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    private let background: CIImage
    private var pool: CVPixelBufferPool?
    init(width: Int, height: Int) throws {
        guard let device = MTLCreateSystemDefaultDevice() else { throw CaptureFailure("Metal unavailable") }
        context = CIContext(mtlDevice: device, options: [.cacheIntermediates: false, .workingColorSpace: colorSpace])
        bounds = CGRect(x: 0, y: 0, width: width, height: height)
        background = CIImage(color: .black).cropped(to: bounds)
        try check(CVPixelBufferPoolCreate(nil, [kCVPixelBufferPoolMinimumBufferCountKey: 3] as CFDictionary,
            [kCVPixelBufferWidthKey: width, kCVPixelBufferHeightKey: height, kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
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
        for (index, layer) in layers.enumerated() {
            guard let layer, !layer.extent.isEmpty, !layer.extent.isInfinite else { continue }
            // Aspect-fill (center crop): the layer covers the whole tile so no letterbox bars
            // ever appear at the sides or top/bottom, whatever the source aspect ratio is.
            // Overflow is clipped by the render bounds below.
            let scale = max(w / layer.extent.width, h / layer.extent.height)
            let x = CGFloat(index % columns) * w + (w - layer.extent.width * scale) / 2
            let y = bounds.height - CGFloat(index / columns + 1) * h + (h - layer.extent.height * scale) / 2
            let transform = CGAffineTransform(a: scale, b: 0, c: 0, d: scale, tx: x - layer.extent.minX * scale, ty: y - layer.extent.minY * scale)
            image = layer.transformed(by: transform).composited(over: image)
        }
        CVBufferSetAttachment(buffer!, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, .shouldPropagate)
        CVBufferSetAttachment(buffer!, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_sRGB, .shouldPropagate)
        CVBufferSetAttachment(buffer!, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, .shouldPropagate)
        context.render(image, to: buffer!, bounds: bounds, colorSpace: colorSpace)
        return buffer!
    }
    // Exact unified-memory pixel comparison between two BGRA CVPixelBuffers. Probes the center
    // row first so moving video exits in ~1 µs, while static frames confirm pixel identity in
    // ~75 µs and allow StealthSource to skip H.264 encode, pipe relay, WebCodecs decode and WebRTC.
    static func buffersEqual(_ a: CVPixelBuffer, _ b: CVPixelBuffer) -> Bool {
        let ah = CVPixelBufferGetHeight(a), bh = CVPixelBufferGetHeight(b)
        let aw = CVPixelBufferGetWidth(a), bw = CVPixelBufferGetWidth(b)
        guard ah == bh, aw == bw, ah > 0, aw > 0 else { return false }
        CVPixelBufferLockBaseAddress(a, .readOnly)
        CVPixelBufferLockBaseAddress(b, .readOnly)
        defer {
            CVPixelBufferUnlockBaseAddress(b, .readOnly)
            CVPixelBufferUnlockBaseAddress(a, .readOnly)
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
    var canAccept: Bool { lock.lock(); defer { lock.unlock() }; return pending < 3 }
    func noteDroppedFrame() { lock.lock(); dropped += 1; lock.unlock() }
    var statistics: [String: Any] {
        lock.lock(); defer { lock.unlock() }
        return ["encoded": encoded, "dropped": dropped, "pending": pending, "hardware": hardware,
                "meanEncodeMs": encoded == 0 ? 0 : latencyTotal / Double(encoded), "maxEncodeMs": latencyMax]
    }
    init(width: Int, height: Int, bitrate: Int = 4_000_000, transport: Transport) throws {
        self.transport = transport
        try check(VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_H264,
            encoderSpecification: [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true] as CFDictionary,
            imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &session), "Hardware H.264 create")
        do {
            for (key, value) in [(kVTCompressionPropertyKey_RealTime, true as CFTypeRef),
                (kVTCompressionPropertyKey_AllowFrameReordering, false as CFTypeRef),
                (kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Main_AutoLevel as CFTypeRef),
                (kVTCompressionPropertyKey_AverageBitRate, bitrate as CFTypeRef),
                (kVTCompressionPropertyKey_ExpectedFrameRate, 30 as CFTypeRef),
                (kVTCompressionPropertyKey_MaxKeyFrameInterval, 60 as CFTypeRef),
                (kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 2.0 as CFTypeRef)] {
                try check(VTSessionSetProperty(session!, key: key, value: value), "Encoder property \(key)")
            }
            try check(VTCompressionSessionPrepareToEncodeFrames(session!), "Encoder prepare")
            var value: Unmanaged<CFTypeRef>?
            try check(VTSessionCopyProperty(session!, key: kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, allocator: nil, valueOut: &value), "Hardware encoder query")
            hardware = (value?.takeRetainedValue() as? Bool) == true
            guard hardware else { throw CaptureFailure("Encoder did not confirm hardware acceleration") }
        } catch { VTCompressionSessionInvalidate(session!); throw error }
    }
    func encode(_ buffer: CVPixelBuffer, time: CMTime) throws {
        lock.lock()
        if let failure { lock.unlock(); throw failure }
        guard pending < 3 else { dropped += 1; lock.unlock(); return }
        pending += 1; lock.unlock()
        let start = CFAbsoluteTimeGetCurrent()
        let status = VTCompressionSessionEncodeFrame(session!, imageBuffer: buffer, presentationTimeStamp: time,
            duration: CMTime(value: 1, timescale: 30), frameProperties: nil, infoFlagsOut: nil) { [self] status, flags, sample in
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
    func finish() throws {
        guard let session else { return }
        let status = VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(session); self.session = nil
        try outputQueue.sync { try transport.close() }
        try check(status, "H.264 drain")
        lock.lock(); let finalFailure = failure; lock.unlock()
        if let finalFailure { throw finalFailure }
    }
    deinit { if let session { VTCompressionSessionInvalidate(session) } }
}
