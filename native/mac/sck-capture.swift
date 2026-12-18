// Screenshots one display with ScreenCaptureKit, leaving out every window of one app
// (Dev Copilot's own overlay), so the overlay never has to leave the screen for a capture.
// This only changes what this screenshot contains; it does not change how the overlay
// appears to screen sharing or recording apps.
//
// Usage: sck-capture <displayID> <excludePid> <widthPx> <heightPx> <out.png>
// Needs macOS 14+. Exit code 0 on success; anything else means "fall back".
import AppKit
import ScreenCaptureKit

struct Failure: Error, CustomStringConvertible {
  let description: String
}

@available(macOS 14.0, *)
func capture(displayID: CGDirectDisplayID, excludePid: pid_t, width: Int, height: Int, out: URL) async throws {
  let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
  guard let display = content.displays.first(where: { $0.displayID == displayID }) else {
    throw Failure(description: "display \(displayID) not found")
  }
  let excluded = content.applications.filter { $0.processID == excludePid }
  let filter = SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: [])
  let config = SCStreamConfiguration()
  config.width = width
  config.height = height
  config.showsCursor = false
  let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
  guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
    throw Failure(description: "could not encode PNG")
  }
  try png.write(to: out)
}

let args = CommandLine.arguments
guard args.count == 6, let displayID = UInt32(args[1]), let pid = Int32(args[2]),
  let width = Int(args[3]), let height = Int(args[4])
else {
  FileHandle.standardError.write("usage: sck-capture <displayID> <excludePid> <widthPx> <heightPx> <out.png>\n".data(using: .utf8)!)
  exit(64)
}
guard #available(macOS 14.0, *) else { exit(69) }

let done = DispatchSemaphore(value: 0)
var status: Int32 = 1
Task {
  do {
    try await capture(displayID: displayID, excludePid: pid, width: width, height: height, out: URL(fileURLWithPath: args[5]))
    status = 0
  } catch {
    FileHandle.standardError.write("\(error)\n".data(using: .utf8)!)
    status = 2
  }
  done.signal()
}
done.wait()
exit(status)
