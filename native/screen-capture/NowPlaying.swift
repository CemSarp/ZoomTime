// Read macOS "Now Playing" media state (and optionally send Play) via private MediaRemote.
// Usage: now-playing [play]
// NOTE: diagnostic only — the @_silgen_name signatures below segfault on macOS 27; kept for
// reference while investigating playback state. The verified path is DRMCaptureTest.swift.
import Foundation

@_silgen_name("MRMediaRemoteGetNowPlayingInfo")
func MRMediaRemoteGetNowPlayingInfo(_ queue: DispatchQueue, _ handler: @escaping ([String: Any]) -> Void)

@_silgen_name("MRMediaRemoteSendCommand")
func MRMediaRemoteSendCommand(_ command: Int32, _ argument: UnsafeMutableRawPointer?, _ reply: UnsafeMutableRawPointer?) -> Bool

func readInfo() -> [String: Any] {
    var out: [String: Any] = [:]
    let sem = DispatchSemaphore(value: 0)
    MRMediaRemoteGetNowPlayingInfo(DispatchQueue.global()) { info in
        out = info
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 2)
    return out
}

let info = readInfo()
let title = info["kMRMediaRemoteOptionTitle"] as? String ?? "?"
let rate = info["kMRMediaRemoteOptionPlaybackRate"] as? Double ?? -1
let duration = info["kMRMediaRemoteOptionDuration"] as? Double ?? -1
print("before: title=\(title) rate=\(rate) duration=\(duration)")

if CommandLine.arguments.contains("play") {
    let ok = MRMediaRemoteSendCommand(1, nil, nil) // kMRMediaRemoteCommandPlay
    print("send play: \(ok)")
    usleep(2_500_000)
    let info2 = readInfo()
    print("after: title=\(info2["kMRMediaRemoteOptionTitle"] as? String ?? "?") rate=\(info2["kMRMediaRemoteOptionPlaybackRate"] as? Double ?? -1)")
}