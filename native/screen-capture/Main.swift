import Foundation
import CoreGraphics

@main struct CaptureMain {
    static func main() async {
        var pipeline: CapturePipeline?
        do {
            let arguments = CommandLine.arguments
            switch arguments.count > 1 ? arguments[1] : "" {
            case "permission": emit(["type": "permission", "granted": CGPreflightScreenCaptureAccess()])
            case "request": emit(["type": "permission", "granted": CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess()])
            case "discover": emit(inventory(try await discover()))
            case "audio-only":
                // Standalone stealth-safe CoreAudio Process Tap for Standard mode (eliminates
                // Chromium loopback self-echo while keeping SLSIsScreenWatcherPresent == false).
                guard arguments.count == 3 else { throw CaptureFailure("audio-only requires JSON options") }
                let cmd = try JSONDecoder().decode(ControlCommand.self, from: Data(arguments[2].utf8))
                let transport = try PipeTransport()
                let tap = SystemAudioTap { sr, ch, pcm in
                    try? transport.sendAudio(sampleRate: sr, channels: ch, pcm: pcm)
                }
                let (ok, message) = tap.start(excludePids: cmd.excludePids ?? [])
                emit(["type": "audio-status", "active": ok, "sampleRate": tap.sampleRate, "channels": tap.channels, "message": message])
                if !ok {
                    try? transport.close()
                    exit(2)
                }
                while let line = await Task.detached(operation: { readLine() }).value {
                    if line == "stop" { break }
                    if let update = try? JSONDecoder().decode(ControlCommand.self, from: Data(line.utf8)) {
                        if update.type == "set-audio" && update.audio == false { break }
                        if let pids = update.excludePids { tap.updateExcludedPids(pids) }
                    }
                }
                tap.stop()
                try? transport.close()
                emit(["type": "stopped"])
            case "capture":
                guard arguments.count == 4 || arguments.count == 5 else { throw CaptureFailure("capture requires selection JSON and exclusive output path") }
                let selection = try JSONDecoder().decode(Selection.self, from: Data(arguments[2].utf8))
                try selection.validate()
                let profile = try selection.resolvedQuality()
                guard CGPreflightScreenCaptureAccess() else { throw ScreenPermissionFailure() }
                let transportFlag = arguments.count == 5 ? arguments[4] : ""
                let transport: Transport
                let previewPath: String?
                switch transportFlag {
                case "":
                    transport = try LocalFileTransport(path: arguments[3])
                    previewPath = arguments[3]
                case "--transport=pipe":
                    transport = try PipeTransport()
                    // Call-share pipe mode never writes diagnostic PNG screenshots to disk.
                    previewPath = nil
                default: throw CaptureFailure("Unknown capture transport \(transportFlag)")
                }
                pipeline = try CapturePipeline(transport: transport, previewPath: previewPath, width: profile.width, height: profile.height, bitrate: profile.bitrate)
                try await pipeline!.select(selection)
                while let line = await Task.detached(operation: { readLine() }).value {
                    if line == "stop" { break }
                    let data = Data(line.utf8)
                    if let cmd = try? JSONDecoder().decode(ControlCommand.self, from: data) {
                        if cmd.type == "set-audio", let enabled = cmd.audio {
                            pipeline!.setAudio(enabled, excludePids: cmd.excludePids ?? [])
                            continue
                        }
                        if cmd.type == "set-cursor", let enabled = cmd.showCursor {
                            pipeline!.setShowCursor(enabled)
                            continue
                        }
                    }
                    do { try await pipeline!.select(JSONDecoder().decode(Selection.self, from: data)) }
                    catch { emit(["type": "selection-error", "message": error.localizedDescription]) }
                }
                try await pipeline!.stop(); pipeline = nil
            default: throw CaptureFailure("Use permission, request, discover, audio-only or capture")
            }
        } catch {
            if let pipeline { try? await pipeline.stop() }
            let ns = error as NSError
            emit(["type": "error", "reason": error is ScreenPermissionFailure ? "screen-permission" : "capture-failed", "message": error.localizedDescription, "domain": ns.domain, "code": ns.code])
            exit(1)
        }
    }
}
