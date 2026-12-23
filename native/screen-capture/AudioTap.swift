import Foundation
import CoreAudio
import AudioToolbox

// Stealth-safe system audio capture using macOS 14.2+ CoreAudio Process Tap.
//
// Probed empirically on macOS 27.2.1 (arm64): AudioHardwareCreateProcessTap captures
// stereo system audio while keeping SLSIsScreenWatcherPresent == false (unlike SCStream
// audio/video capture). Excludes ZoomTime's own process bundle and explicit PIDs at the
// CoreAudio HAL level so remote call participants hear shared media (movies, browsers,
// music) without ever hearing their own voices echoed back.
final class SystemAudioTap {
    private let onChunk: (UInt32, UInt16, Data) -> Void
    private let pipeQueue = DispatchQueue(label: "com.cemsarp.zoomtime.capture.audio", qos: .userInteractive)
    private let stateLock = NSLock()
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private var running = false
    private(set) var sampleRate: UInt32 = 48_000
    private(set) var channels: UInt16 = 2

    init(onChunk: @escaping (UInt32, UInt16, Data) -> Void) {
        self.onChunk = onChunk
    }

    // Returns (active, message). Never throws so video sharing continues even if macOS
    // System Audio Recording permission is declined or unavailable on macOS 14.0–14.1.
    func start(excludePids: [Int32]) -> (Bool, String) {
        stateLock.lock()
        defer { stateLock.unlock() }
        if running { return (true, "Sharing media audio.") }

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

        // Query actual stream format (sample rate, channels, interleaved vs planar float32).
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
        let isNonInterleaved = (fmtStatus == noErr) && ((asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0)
        self.sampleRate = sr
        self.channels = ch

        // Accumulate ~20 ms packets (960 frames @ 48 kHz) on pipeQueue so IPC stays ~50 pkt/s.
        let targetFrames = max(256, Int(sr) / 50)
        let targetBytes = targetFrames * Int(ch) * MemoryLayout<Float>.size
        var pending = Data()
        pending.reserveCapacity(targetBytes * 2)

        var procID: AudioDeviceIOProcID?
        let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, createdAgg, nil) { [weak self] _, inInputData, _, _, _ in
            guard let self else { return }
            let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            guard !buffers.isEmpty else { return }

            let chunk: Data
            if !isNonInterleaved || buffers.count == 1 {
                let first = buffers[0]
                guard let base = first.mData, first.mDataByteSize > 0 else { return }
                let srcChannels = max(1, Int(first.mNumberChannels))
                let totalFloats = Int(first.mDataByteSize) / MemoryLayout<Float>.size
                let frames = totalFloats / srcChannels
                guard frames > 0 else { return }
                if srcChannels == Int(ch) {
                    chunk = Data(bytes: base, count: frames * Int(ch) * MemoryLayout<Float>.size)
                } else {
                    // Downmix/upmix to target channel count (1 or 2).
                    let src = base.assumingMemoryBound(to: Float.self)
                    var out = [Float](repeating: 0, count: frames * Int(ch))
                    for f in 0..<frames {
                        let baseIdx = f * srcChannels
                        if ch == 2 {
                            out[f * 2] = src[baseIdx]
                            out[f * 2 + 1] = srcChannels > 1 ? src[baseIdx + 1] : src[baseIdx]
                        } else {
                            out[f] = src[baseIdx]
                        }
                    }
                    chunk = out.withUnsafeBytes { Data($0) }
                }
            } else {
                // Non-interleaved (planar) buffers: interleave channels 0..ch-1.
                let leftBuf = buffers[0]
                guard let leftBase = leftBuf.mData, leftBuf.mDataByteSize > 0 else { return }
                let frames = Int(leftBuf.mDataByteSize) / MemoryLayout<Float>.size
                guard frames > 0 else { return }
                let left = leftBase.assumingMemoryBound(to: Float.self)
                let right = (buffers.count > 1 ? buffers[1].mData : leftBuf.mData)!.assumingMemoryBound(to: Float.self)
                var out = [Float](repeating: 0, count: frames * Int(ch))
                for f in 0..<frames {
                    if ch == 2 {
                        out[f * 2] = left[f]
                        out[f * 2 + 1] = right[f]
                    } else {
                        out[f] = left[f]
                    }
                }
                chunk = out.withUnsafeBytes { Data($0) }
            }

            self.pipeQueue.async { [weak self] in
                guard let self else { return }
                pending.append(chunk)
                while pending.count >= targetBytes {
                    let slice = pending.prefix(targetBytes)
                    self.onChunk(sr, ch, Data(slice))
                    pending.removeFirst(targetBytes)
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

        tapID = createdTap
        aggregateID = createdAgg
        ioProcID = procID
        running = true
        return (true, "Sharing media audio (\(sr / 1000) kHz stereo, ZoomTime excluded).")
    }

    func stop() {
        stateLock.lock()
        let wasRunning = running
        running = false
        let agg = aggregateID
        let proc = ioProcID
        let tap = tapID
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        ioProcID = nil
        tapID = AudioObjectID(kAudioObjectUnknown)
        stateLock.unlock()

        guard wasRunning || agg != kAudioObjectUnknown || tap != kAudioObjectUnknown else { return }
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
