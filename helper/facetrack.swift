// facetrack — находит лица в отрезке видео через Apple Vision.
// Использование: facetrack <video> <start_sec> <end_sec> [fps]
// Вывод (stdout): по строке JSON на кадр: {"t":12.4,"f":[[x,y,w,h],...]}
// Координаты нормированы 0..1, начало — левый верхний угол кадра (с учётом поворота видео).
// Прогресс (stderr): "progress <0..100>"
import AVFoundation
import CoreImage
import Foundation
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 4, let start = Double(args[2]), let end = Double(args[3]), end > start else {
    fail("usage: facetrack <video> <start> <end> [fps]")
}
let fps = args.count >= 5 ? (Double(args[4]) ?? 5) : 5
let asset = AVURLAsset(url: URL(fileURLWithPath: args[1]))

let sem = DispatchSemaphore(value: 0)
var videoTrack: AVAssetTrack?
var transform = CGAffineTransform.identity
Task {
    do {
        videoTrack = try await asset.loadTracks(withMediaType: .video).first
        if let t = videoTrack { transform = try await t.load(.preferredTransform) }
    } catch {}
    sem.signal()
}
sem.wait()
guard let track = videoTrack else { fail("no video track") }

// Ориентация кадра из матрицы поворота (видео с телефона).
func orientation(_ t: CGAffineTransform) -> CGImagePropertyOrientation {
    if t.a == 0 && t.b == 1 && t.c == -1 && t.d == 0 { return .right }
    if t.a == 0 && t.b == -1 && t.c == 1 && t.d == 0 { return .left }
    if t.a == -1 && t.b == 0 && t.c == 0 && t.d == -1 { return .down }
    return .up
}
let orient = orientation(transform)

let reader: AVAssetReader
do { reader = try AVAssetReader(asset: asset) } catch { fail("cannot open video: \(error)") }
let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
])
output.alwaysCopiesSampleData = false
reader.add(output)
reader.timeRange = CMTimeRange(
    start: CMTime(seconds: start, preferredTimescale: 600),
    end: CMTime(seconds: end, preferredTimescale: 600))
guard reader.startReading() else { fail("cannot read video: \(String(describing: reader.error))") }

let step = 1.0 / fps
var nextT = start
var lastProgress = -1
let out = FileHandle.standardOutput

while let sample = output.copyNextSampleBuffer() {
    let t = CMSampleBufferGetPresentationTimeStamp(sample).seconds
    if t + 0.0001 < nextT { continue }
    nextT = t + step
    guard let pixels = CMSampleBufferGetImageBuffer(sample) else { continue }
    let request = VNDetectFaceRectanglesRequest()
    let handler = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: orient, options: [:])
    try? handler.perform([request])
    var faces: [String] = []
    for obs in request.results ?? [] where obs.confidence > 0.5 {
        let b = obs.boundingBox  // Vision: начало координат внизу слева
        let x = b.origin.x, y = 1 - b.origin.y - b.height
        faces.append(String(format: "[%.4f,%.4f,%.4f,%.4f]", x, y, b.width, b.height))
    }
    let line = String(format: "{\"t\":%.3f,\"f\":[%@]}\n", t, faces.joined(separator: ","))
    out.write(line.data(using: .utf8)!)
    let p = Int(((t - start) / (end - start)) * 100)
    if p != lastProgress {
        lastProgress = p
        FileHandle.standardError.write("progress \(p)\n".data(using: .utf8)!)
    }
}
if reader.status == .failed { fail("read failed: \(String(describing: reader.error))") }
