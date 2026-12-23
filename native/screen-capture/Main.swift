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
                    do { try await pipeline!.select(JSONDecoder().decode(Selection.self, from: Data(line.utf8))) }
                    catch { emit(["type": "selection-error", "message": error.localizedDescription]) }
                }
                try await pipeline!.stop(); pipeline = nil
            default: throw CaptureFailure("Use permission, request, discover or capture")
            }
        } catch {
            if let pipeline { try? await pipeline.stop() }
            let ns = error as NSError
            emit(["type": "error", "reason": error is ScreenPermissionFailure ? "screen-permission" : "capture-failed", "message": error.localizedDescription, "domain": ns.domain, "code": ns.code])
            exit(1)
        }
    }
}
