import Foundation
import CoreMedia
import AudioToolbox

final class AudioResampler {
    private let targetRate: Double = 24000.0
    private let chunkSamples: Int = 480
    private var pcmAccum: [Int16] = []

    var onPcmChunk: ((Data) -> Void)?

    func reset() {
        pcmAccum.removeAll(keepingCapacity: true)
    }

    func process(sampleBuffer: CMSampleBuffer) {
        guard let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc) else {
            return
        }
        let asbd = asbdPtr.pointee
        let srcRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : 44100.0
        let channels = max(1, Int(asbd.mChannelsPerFrame))
        let flags = asbd.mFormatFlags
        let isFloat = (flags & kAudioFormatFlagIsFloat) != 0
        let isBigEndian = (flags & kAudioFormatFlagIsBigEndian) != 0
        let isNonInterleaved = (flags & kAudioFormatFlagIsNonInterleaved) != 0
        let bits = Int(asbd.mBitsPerChannel)

        guard let blockBuf = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        let byteLen = CMBlockBufferGetDataLength(blockBuf)
        guard byteLen > 0 else { return }

        var raw = [UInt8](repeating: 0, count: byteLen)
        let copyStatus = CMBlockBufferCopyDataBytes(blockBuf, atOffset: 0, dataLength: byteLen, destination: &raw)
        guard copyStatus == kCMBlockBufferNoErr else { return }

        var mono: [Float] = []
        if isFloat && bits == 32 {
            let totalFloats = byteLen / 4
            let frameCount = totalFloats / channels
            mono.reserveCapacity(frameCount)
            raw.withUnsafeBytes { buf in
                for f in 0..<frameCount {
                    var sum: Float = 0
                    for c in 0..<channels {
                        let idx = isNonInterleaved ? (c * frameCount + f) : (f * channels + c)
                        let off = idx * 4
                        var bitsU32: UInt32 = 0
                        memcpy(&bitsU32, buf.baseAddress!.advanced(by: off), 4)
                        let val = Float(bitPattern: isBigEndian ? UInt32(bigEndian: bitsU32) : UInt32(littleEndian: bitsU32))
                        sum += val
                    }
                    mono.append(sum / Float(channels))
                }
            }
        } else if !isFloat && bits == 16 {
            let totalShorts = byteLen / 2
            let frameCount = totalShorts / channels
            mono.reserveCapacity(frameCount)
            raw.withUnsafeBytes { buf in
                for f in 0..<frameCount {
                    var sum: Float = 0
                    for c in 0..<channels {
                        let idx = isNonInterleaved ? (c * frameCount + f) : (f * channels + c)
                        let off = idx * 2
                        var rawI16: Int16 = 0
                        memcpy(&rawI16, buf.baseAddress!.advanced(by: off), 2)
                        let sample = isBigEndian ? Int16(bigEndian: rawI16) : Int16(littleEndian: rawI16)
                        sum += Float(sample) / 32768.0
                    }
                    mono.append(sum / Float(channels))
                }
            }
        } else {
            return
        }

        guard !mono.isEmpty else { return }

        let ratio = srcRate / targetRate
        let outCount = Int(Double(mono.count) / ratio)
        guard outCount > 0 else { return }

        for i in 0..<outCount {
            let srcPos = Double(i) * ratio
            let i0 = Int(srcPos)
            let i1 = min(i0 + 1, mono.count - 1)
            let frac = Float(srcPos - Double(i0))
            let s = mono[i0] * (1.0 - frac) + mono[i1] * frac
            let clamped = max(-1.0, min(1.0, s))
            pcmAccum.append(Int16(clamped * 32767.0))
        }

        while pcmAccum.count >= chunkSamples {
            let slice = Array(pcmAccum[0..<chunkSamples])
            pcmAccum.removeFirst(chunkSamples)
            var outData = Data(capacity: chunkSamples * 2)
            for s in slice {
                var le = s.littleEndian
                withUnsafeBytes(of: &le) { outData.append(contentsOf: $0) }
            }
            onPcmChunk?(outData)
        }
    }
}
