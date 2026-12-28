import Foundation
import CoreAudio
import AudioToolbox
import os

// Fixed-capacity, zero-allocation ring buffer for Float32 interleaved PCM frames.
// The CoreAudio real-time IOProc writes with non-blocking `os_unfair_lock_trylock` (zero heap
// allocations, zero Objective-C/GCD calls, zero priority inversion), while a 20 ms timer on
// `pipeQueue` drains exact packets cleanly into the fd 3 pipe.
final class PcmRingBuffer {
    let capacityFrames: Int
    let channels: Int
    private let storage: UnsafeMutablePointer<Float>
    private var lock = os_unfair_lock_s()
    private var readPos: Int = 0
    private var writePos: Int = 0

    init(capacityFrames: Int = 16_384, channels: Int = 2) {
        self.capacityFrames = max(512, capacityFrames)
        self.channels = max(1, min(2, channels))
        self.storage = UnsafeMutablePointer<Float>.allocate(capacity: self.capacityFrames * self.channels)
        self.storage.initialize(repeating: 0, count: self.capacityFrames * self.channels)
    }

    deinit {
        storage.deallocate()
    }

    func reset() {
        os_unfair_lock_lock(&lock)
        readPos = 0
        writePos = 0
        os_unfair_lock_unlock(&lock)
    }

    // Real-time-safe non-blocking write from CoreAudio IOProc. Returns frames accepted.
    @discardableResult
    func tryWrite(frames: Int, writer: (UnsafeMutablePointer<Float>, Int) -> Void) -> Int {
        guard frames > 0 else { return 0 }
        guard os_unfair_lock_trylock(&lock) else { return 0 }
        defer { os_unfair_lock_unlock(&lock) }
        let available = capacityFrames - (writePos - readPos)
        let toWrite = min(frames, available)
        guard toWrite > 0 else { return 0 }
        let startIdx = writePos % capacityFrames
        let firstPart = min(toWrite, capacityFrames - startIdx)
        writer(storage.advanced(by: startIdx * channels), firstPart)
        if toWrite > firstPart {
            // Wraparound write: second segment starts at frame 0; caller writes full count
            // via two segments using tryWriteInterleaved below. Keep simple single-segment API safe.
            writePos += firstPart
            return firstPart
        }
        writePos += toWrite
        return toWrite
    }

    // Real-time-safe write supporting arbitrary wraparound with zero heap allocations.
    @discardableResult
    func tryWriteConverted(frames: Int, sampleAt: (_ frame: Int, _ channel: Int) -> Float) -> Int {
        guard frames > 0 else { return 0 }
        guard os_unfair_lock_trylock(&lock) else { return 0 }
        defer { os_unfair_lock_unlock(&lock) }
        let available = capacityFrames - (writePos - readPos)
        let toWrite = min(frames, available)
        guard toWrite > 0 else { return 0 }
        let ch = channels
        let cap = capacityFrames
        var wp = writePos
        for f in 0..<toWrite {
            let slot = (wp % cap) * ch
            for c in 0..<ch {
                storage[slot + c] = sampleAt(f, c)
            }
            wp += 1
        }
        writePos = wp
        return toWrite
    }

    // Non-RT consumer drain: copies `frameCount` frames into `dest` and returns peak absolute
    // amplitude (for digital silence gating), or nil if fewer than `frameCount` frames are ready.
    func drain(frames frameCount: Int, into dest: UnsafeMutablePointer<Float>) -> Float? {
        os_unfair_lock_lock(&lock)
        defer { os_unfair_lock_unlock(&lock) }
        guard writePos - readPos >= frameCount else { return nil }
        let ch = channels
        let cap = capacityFrames
        let startIdx = readPos % cap
        let firstPart = min(frameCount, cap - startIdx)
        let firstSamples = firstPart * ch
        dest.update(from: storage.advanced(by: startIdx * ch), count: firstSamples)
        if frameCount > firstPart {
            let secondSamples = (frameCount - firstPart) * ch
            dest.advanced(by: firstSamples).update(from: storage, count: secondSamples)
        }
        readPos += frameCount
        let totalSamples = frameCount * ch
        var peak: Float = 0
        for i in 0..<totalSamples {
            let v = abs(dest[i])
            if v > peak { peak = v }
        }
        return peak
    }
}

// Stealth-safe system audio capture using macOS 14.2+ CoreAudio Process Tap.
//
// Probed empirically on macOS 27.2.1 (arm64): AudioHardwareCreateProcessTap captures
// stereo system audio while keeping SLSIsScreenWatcherPresent == false. Excludes ZoomTime's
// own process bundle and explicit PIDs at the CoreAudio HAL level so remote call participants
// hear shared media (movies, browsers, music) without ever hearing their own voices echoed.
//
// Hardened for production calls:
// - Zero-allocation real-time IOProc writing into a fixed PcmRingBuffer.
// - Handles Float32, Int16, and Int32 (interleaved or planar) aggregate formats safely.
// - Digital silence gate skips IPC after 1 s of pure digital zeros and resumes in <20 ms.
// - Listens for default-output hot-plug (e.g., AirPods connect/disconnect), device death,
//   and dynamic CoreAudio process-list changes so ZoomTime helpers stay excluded automatically.
final class SystemAudioTap {
    private let onChunk: (UInt32, UInt16, Data) -> Void
    private let pipeQueue = DispatchQueue(label: "com.cemsarp.zoomtime.capture.audio", qos: .userInteractive)
    private let controlQueue = DispatchQueue(label: "com.cemsarp.zoomtime.capture.audio.control", qos: .utility)
    private let stateLock = NSLock()
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private var drainTimer: DispatchSourceTimer?
    private var ringBuffer: PcmRingBuffer?
    private var running = false
    private var excludePids: [Int32] = []
    private var activeExcludedObjects = Set<AudioObjectID>()
    private var listenersInstalled = false
    private var defaultOutListener: AudioObjectPropertyListenerBlock?
    private var procListListener: AudioObjectPropertyListenerBlock?
    private var deviceAliveListener: AudioObjectPropertyListenerBlock?
    private var deviceAliveTarget = AudioObjectID(kAudioObjectUnknown)
    private var pendingRebuildWork: DispatchWorkItem?
    private(set) var sampleRate: UInt32 = 48_000
    private(set) var channels: UInt16 = 2

    init(onChunk: @escaping (UInt32, UInt16, Data) -> Void) {
        self.onChunk = onChunk
    }

    // Returns (active, message). Never throws so video sharing continues even if macOS
    // System Audio Recording permission is declined or unavailable on macOS 14.0–14.1.
    func start(excludePids: [Int32]) -> (Bool, String) {
        stateLock.lock()
        self.excludePids = excludePids
        if running {
            stateLock.unlock()
            return (true, "Sharing media audio.")
        }
        let result = startLocked(excludePids: excludePids)
        if result.0 {
            installSystemListenersLocked()
        }
        stateLock.unlock()
        return result
    }

    func updateExcludedPids(_ pids: [Int32]) {
        stateLock.lock()
        self.excludePids = pids
        let isRunning = running
        stateLock.unlock()
        guard isRunning else { return }
        scheduleRebuildIfExclusionChanged()
    }

    private func startLocked(excludePids: [Int32]) -> (Bool, String) {
        guard #available(macOS 14.2, *) else {
            return (false, "Stealth media audio requires macOS 14.2 or newer.")
        }

        let excludedObjects = Self.resolveExcludedProcessObjects(extraPids: excludePids)
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: excludedObjects)
        desc.name = "ZoomTime Media Audio"
        desc.isPrivate = true
        desc.muteBehavior = .unmuted

        var createdTap = AudioObjectID(kAudioObjectUnknown)
        let tapStatus = AudioHardwareCreateProcessTap(desc, &createdTap)
        guard tapStatus == noErr, createdTap != kAudioObjectUnknown else {
            return (false, "Media audio could not start (OSStatus \(tapStatus)). Allow System Audio Recording for ZoomTime in System Settings if you want participants to hear media.")
        }

        var tapUID: CFString = "" as CFString
        var uidSize = UInt32(MemoryLayout<CFString>.size)
        var uidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let uidStatus = withUnsafeMutablePointer(to: &tapUID) { ptr in
            AudioObjectGetPropertyData(createdTap, &uidAddr, 0, nil, &uidSize, ptr)
        }
        guard uidStatus == noErr else {
            AudioHardwareDestroyProcessTap(createdTap)
            return (false, "Media audio tap UID failed (OSStatus \(uidStatus)).")
        }

        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey as String: "ZoomTime Media Tap",
            kAudioAggregateDeviceUIDKey as String: "com.cemsarp.zoomtime.audiotap.\(UUID().uuidString)",
            kAudioAggregateDeviceIsPrivateKey as String: true,
            kAudioAggregateDeviceIsStackedKey as String: false,
            kAudioAggregateDeviceTapAutoStartKey as String: true,
            kAudioAggregateDeviceTapListKey as String: [
                [
                    kAudioSubTapDriftCompensationKey as String: true,
                    kAudioSubTapUIDKey as String: tapUID as String,
                ],
            ],
        ]
        var createdAgg = AudioObjectID(kAudioObjectUnknown)
        let aggStatus = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &createdAgg)
        guard aggStatus == noErr, createdAgg != kAudioObjectUnknown else {
            AudioHardwareDestroyProcessTap(createdTap)
            return (false, "Media audio device failed (OSStatus \(aggStatus)).")
        }

        // Inspect actual aggregate stream format so Float32, Int16, and Int32 (interleaved or
        // planar) all normalize cleanly to Float32 without ever emitting static noise.
        var asbd = AudioStreamBasicDescription()
        var asbdSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var fmtAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamFormat,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        let fmtStatus = AudioObjectGetPropertyData(createdAgg, &fmtAddr, 0, nil, &asbdSize, &asbd)
        let sr = (fmtStatus == noErr && asbd.mSampleRate >= 8000 && asbd.mSampleRate <= 192_000)
            ? UInt32(asbd.mSampleRate.rounded()) : 48_000
        let ch: UInt16 = (fmtStatus == noErr && asbd.mChannelsPerFrame >= 1 && asbd.mChannelsPerFrame <= 2)
            ? UInt16(asbd.mChannelsPerFrame) : 2
        let flags = fmtStatus == noErr ? asbd.mFormatFlags : (kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked)
        let bits = fmtStatus == noErr && asbd.mBitsPerChannel > 0 ? Int(asbd.mBitsPerChannel) : 32
        let isFloat = (flags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (flags & kAudioFormatFlagIsNonInterleaved) != 0
        let bytesPerSample = max(2, bits / 8)
        self.sampleRate = sr
        self.channels = ch

        let ring = PcmRingBuffer(capacityFrames: 16_384, channels: Int(ch))
        let targetFrames = max(256, Int(sr) / 50) // ~20 ms packets (960 frames @ 48 kHz)
        let targetSamples = targetFrames * Int(ch)
        let targetBytes = targetSamples * MemoryLayout<Float>.size

        var procID: AudioDeviceIOProcID?
        let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, createdAgg, nil) { _, inInputData, _, _, _ in
            // STRICTLY REAL-TIME SAFE: zero heap allocations, zero GCD, zero Objective-C.
            let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            guard !buffers.isEmpty else { return }

            if !isNonInterleaved || buffers.count == 1 {
                let first = buffers[0]
                guard let base = first.mData, first.mDataByteSize > 0 else { return }
                let srcCh = max(1, Int(first.mNumberChannels))
                let frames = Int(first.mDataByteSize) / (bytesPerSample * srcCh)
                guard frames > 0 else { return }
                if isFloat && bits == 32 {
                    let src = base.assumingMemoryBound(to: Float.self)
                    ring.tryWriteConverted(frames: frames) { f, c in
                        src[f * srcCh + (c < srcCh ? c : 0)]
                    }
                } else if !isFloat && bits == 16 {
                    let src = base.assumingMemoryBound(to: Int16.self)
                    ring.tryWriteConverted(frames: frames) { f, c in
                        Float(src[f * srcCh + (c < srcCh ? c : 0)]) / 32768.0
                    }
                } else if !isFloat && bits == 32 {
                    let src = base.assumingMemoryBound(to: Int32.self)
                    ring.tryWriteConverted(frames: frames) { f, c in
                        Float(src[f * srcCh + (c < srcCh ? c : 0)]) / 2147483648.0
                    }
                }
            } else {
                let leftBuf = buffers[0]
                guard let leftBase = leftBuf.mData, leftBuf.mDataByteSize > 0 else { return }
                let frames = Int(leftBuf.mDataByteSize) / bytesPerSample
                guard frames > 0 else { return }
                let rightBase = (buffers.count > 1 ? buffers[1].mData : leftBuf.mData) ?? leftBase
                if isFloat && bits == 32 {
                    let left = leftBase.assumingMemoryBound(to: Float.self)
                    let right = rightBase.assumingMemoryBound(to: Float.self)
                    ring.tryWriteConverted(frames: frames) { f, c in c == 0 ? left[f] : right[f] }
                } else if !isFloat && bits == 16 {
                    let left = leftBase.assumingMemoryBound(to: Int16.self)
                    let right = rightBase.assumingMemoryBound(to: Int16.self)
                    ring.tryWriteConverted(frames: frames) { f, c in
                        Float(c == 0 ? left[f] : right[f]) / 32768.0
                    }
                } else if !isFloat && bits == 32 {
                    let left = leftBase.assumingMemoryBound(to: Int32.self)
                    let right = rightBase.assumingMemoryBound(to: Int32.self)
                    ring.tryWriteConverted(frames: frames) { f, c in
                        Float(c == 0 ? left[f] : right[f]) / 2147483648.0
                    }
                }
            }
        }
        guard ioStatus == noErr, let procID else {
            AudioHardwareDestroyAggregateDevice(createdAgg)
            AudioHardwareDestroyProcessTap(createdTap)
            return (false, "Media audio callback failed (OSStatus \(ioStatus)).")
        }

        let startStatus = AudioDeviceStart(createdAgg, procID)
        guard startStatus == noErr else {
            AudioDeviceDestroyIOProcID(createdAgg, procID)
            AudioHardwareDestroyAggregateDevice(createdAgg)
            AudioHardwareDestroyProcessTap(createdTap)
            return (false, "Media audio failed to start (OSStatus \(startStatus)).")
        }

        // Reusable drain buffer on pipeQueue + digital silence gate (1 s hold before pausing IPC).
        var drainData = Data(count: targetBytes)
        var silentChunks = 0
        let timer = DispatchSource.makeTimerSource(queue: pipeQueue)
        timer.schedule(deadline: .now() + .milliseconds(20), repeating: .milliseconds(20), leeway: .milliseconds(2))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            while true {
                let peak: Float? = drainData.withUnsafeMutableBytes { raw in
                    guard let ptr = raw.baseAddress?.assumingMemoryBound(to: Float.self) else { return nil }
                    return ring.drain(frames: targetFrames, into: ptr)
                }
                guard let peak else { break }
                if peak < 1e-5 {
                    silentChunks += 1
                    if silentChunks > 50 { continue }
                } else {
                    silentChunks = 0
                }
                self.onChunk(sr, ch, drainData)
            }
        }
        timer.resume()

        tapID = createdTap
        aggregateID = createdAgg
        ioProcID = procID
        ringBuffer = ring
        drainTimer = timer
        activeExcludedObjects = Set(excludedObjects)
        running = true
        installDeviceAliveListenerLocked(createdAgg)
        return (true, "Sharing media audio (\(sr / 1000) kHz \(ch == 2 ? "stereo" : "mono"), ZoomTime excluded).")
    }

    private func teardownTapLocked() -> DispatchSourceTimer? {
        let timer = drainTimer
        drainTimer = nil
        timer?.cancel()
        removeDeviceAliveListenerLocked()
        let agg = aggregateID
        let proc = ioProcID
        let tap = tapID
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        ioProcID = nil
        tapID = AudioObjectID(kAudioObjectUnknown)
        ringBuffer = nil
        if agg != kAudioObjectUnknown, let proc {
            AudioDeviceStop(agg, proc)
            AudioDeviceDestroyIOProcID(agg, proc)
        }
        if agg != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(agg)
        }
        if tap != kAudioObjectUnknown {
            if #available(macOS 14.2, *) {
                AudioHardwareDestroyProcessTap(tap)
            }
        }
        return timer
    }

    private func installSystemListenersLocked() {
        guard !listenersInstalled else { return }
        listenersInstalled = true
        let sysObj = AudioObjectID(kAudioObjectSystemObject)

        var outAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let outBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.scheduleRebuild(delayMs: 350, onlyIfExclusionChanged: false)
        }
        if AudioObjectAddPropertyListenerBlock(sysObj, &outAddr, controlQueue, outBlock) == noErr {
            defaultOutListener = outBlock
        }

        var procAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let procBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.scheduleRebuildIfExclusionChanged()
        }
        if AudioObjectAddPropertyListenerBlock(sysObj, &procAddr, controlQueue, procBlock) == noErr {
            procListListener = procBlock
        }
    }

    private func installDeviceAliveListenerLocked(_ agg: AudioObjectID) {
        removeDeviceAliveListenerLocked()
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsAlive,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            var alive: UInt32 = 1
            var sz = UInt32(MemoryLayout<UInt32>.size)
            var checkAddr = addr
            if AudioObjectGetPropertyData(agg, &checkAddr, 0, nil, &sz, &alive) != noErr || alive == 0 {
                self?.scheduleRebuild(delayMs: 300, onlyIfExclusionChanged: false)
            }
        }
        if AudioObjectAddPropertyListenerBlock(agg, &addr, controlQueue, block) == noErr {
            deviceAliveListener = block
            deviceAliveTarget = agg
        }
    }

    private func removeDeviceAliveListenerLocked() {
        if let block = deviceAliveListener, deviceAliveTarget != kAudioObjectUnknown {
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyDeviceIsAlive,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(deviceAliveTarget, &addr, controlQueue, block)
        }
        deviceAliveListener = nil
        deviceAliveTarget = AudioObjectID(kAudioObjectUnknown)
    }

    private func removeSystemListenersLocked() {
        guard listenersInstalled else { return }
        listenersInstalled = false
        let sysObj = AudioObjectID(kAudioObjectSystemObject)
        if let block = defaultOutListener {
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(sysObj, &addr, controlQueue, block)
            defaultOutListener = nil
        }
        if let block = procListListener {
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyProcessObjectList,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(sysObj, &addr, controlQueue, block)
            procListListener = nil
        }
    }

    private func scheduleRebuildIfExclusionChanged() {
        scheduleRebuild(delayMs: 600, onlyIfExclusionChanged: true)
    }

    private func scheduleRebuild(delayMs: Int, onlyIfExclusionChanged: Bool) {
        controlQueue.async { [weak self] in
            guard let self else { return }
            self.pendingRebuildWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.stateLock.lock()
                guard self.running else { self.stateLock.unlock(); return }
                let pids = self.excludePids
                if onlyIfExclusionChanged {
                    let nextSet = Set(Self.resolveExcludedProcessObjects(extraPids: pids))
                    if nextSet == self.activeExcludedObjects {
                        self.stateLock.unlock()
                        return
                    }
                }
                _ = self.teardownTapLocked()
                let (ok, message) = self.startLocked(excludePids: pids)
                if !ok { self.running = false }
                let sr = self.sampleRate, ch = self.channels
                self.stateLock.unlock()
                emit(["type": "audio-status", "active": ok, "sampleRate": sr, "channels": ch, "message": message])
            }
            self.pendingRebuildWork = work
            self.controlQueue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: work)
        }
    }

    func stop() {
        stateLock.lock()
        let wasRunning = running
        running = false
        pendingRebuildWork?.cancel()
        pendingRebuildWork = nil
        removeSystemListenersLocked()
        _ = teardownTapLocked()
        stateLock.unlock()

        guard wasRunning else { return }
        controlQueue.sync {}
        pipeQueue.sync {}
    }

    deinit {
        stop()
    }

    // Exclude every CoreAudio process object belonging to ZoomTime (main, renderer, helper,
    // audio service) plus any caller-provided PIDs and our own PID/PPID.
    private static func resolveExcludedProcessObjects(extraPids: [Int32]) -> [AudioObjectID] {
        var excludedPids = Set<pid_t>(extraPids.filter { $0 > 0 })
        excludedPids.insert(getpid())
        let parent = getppid()
        if parent > 1 { excludedPids.insert(parent) }

        var result = Set<AudioObjectID>()
        var listAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var listSize: UInt32 = 0
        if AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &listAddr, 0, nil, &listSize) == noErr,
           listSize > 0 {
            let count = Int(listSize) / MemoryLayout<AudioObjectID>.size
            var objects = [AudioObjectID](repeating: 0, count: count)
            if AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &listAddr, 0, nil, &listSize, &objects) == noErr {
                for obj in objects where obj != kAudioObjectUnknown {
                    var pid: pid_t = 0
                    var pidSize = UInt32(MemoryLayout<pid_t>.size)
                    var pidAddr = AudioObjectPropertyAddress(
                        mSelector: kAudioProcessPropertyPID,
                        mScope: kAudioObjectPropertyScopeGlobal,
                        mElement: kAudioObjectPropertyElementMain
                    )
                    if AudioObjectGetPropertyData(obj, &pidAddr, 0, nil, &pidSize, &pid) == noErr,
                       excludedPids.contains(pid) {
                        result.insert(obj)
                        continue
                    }
                    var bundleID: CFString = "" as CFString
                    var bundleSize = UInt32(MemoryLayout<CFString>.size)
                    var bundleAddr = AudioObjectPropertyAddress(
                        mSelector: kAudioProcessPropertyBundleID,
                        mScope: kAudioObjectPropertyScopeGlobal,
                        mElement: kAudioObjectPropertyElementMain
                    )
                    let ok = withUnsafeMutablePointer(to: &bundleID) { ptr in
                        AudioObjectGetPropertyData(obj, &bundleAddr, 0, nil, &bundleSize, ptr)
                    }
                    if ok == noErr {
                        let id = (bundleID as String).lowercased()
                        if id == "com.cemsarp.zoomtime" || id.hasPrefix("com.cemsarp.zoomtime.") {
                            result.insert(obj)
                        }
                    }
                }
            }
        }
        return Array(result)
    }
}
