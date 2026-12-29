import Foundation
import CoreMedia
import CoreVideo
import VideoToolbox

final class H264HardwareEncoder {
    private let queue = DispatchQueue(label: "com.thalix.vision.ios.h264enc", qos: .userInteractive)
    private var session: VTCompressionSession?
    private var currentWidth: Int32 = 0
    private var currentHeight: Int32 = 0
    private var lastFrameTime: CFAbsoluteTime = 0
    private var forceNextKeyFrame: Bool = true

    private var cachedSpsPps: Data?
    private(set) var lastKeyframePayload: Data?
    private let lock = NSLock()

    var onEncodedFrame: ((Data, Bool) -> Void)?

    func requestKeyFrame() {
        queue.async { [weak self] in
            self?.forceNextKeyFrame = true
        }
    }

    func latestKeyframe() -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return lastKeyframePayload
    }

    func encode(sampleBuffer: CMSampleBuffer) {
        guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let now = CFAbsoluteTimeGetCurrent()

        queue.async { [weak self] in
            guard let self = self else { return }
            if !self.forceNextKeyFrame && (now - self.lastFrameTime) < 0.038 {
                return
            }
            self.lastFrameTime = now

            let srcW = CVPixelBufferGetWidth(imageBuffer)
            let srcH = CVPixelBufferGetHeight(imageBuffer)
            guard srcW > 0, srcH > 0 else { return }

            let (encW, encH) = self.computeTargetSize(srcW: srcW, srcH: srcH)
            if self.session == nil || encW != self.currentWidth || encH != self.currentHeight {
                self.recreateSession(width: encW, height: encH)
            }
            guard let sess = self.session else { return }

            var frameProps: CFDictionary? = nil
            if self.forceNextKeyFrame {
                self.forceNextKeyFrame = false
                frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary
            }

            VTCompressionSessionEncodeFrame(
                sess,
                imageBuffer: imageBuffer,
                presentationTimeStamp: pts,
                duration: .invalid,
                frameProperties: frameProps,
                sourceFrameRefcon: nil,
                infoFlagsOut: nil
            )
        }
    }

    func stop() {
        queue.sync {
            if let sess = session {
                VTCompressionSessionInvalidate(sess)
                session = nil
            }
            currentWidth = 0
            currentHeight = 0
            cachedSpsPps = nil
        }
        lock.lock()
        lastKeyframePayload = nil
        lock.unlock()
    }

    private func computeTargetSize(srcW: Int, srcH: Int) -> (Int32, Int32) {
        let maxSide: Double = 960.0
        let scale = min(1.0, maxSide / Double(max(srcW, srcH)))
        let rawW = max(320, Int((Double(srcW) * scale).rounded()))
        let rawH = max(180, Int((Double(srcH) * scale).rounded()))
        let w = Int32(max(320, rawW & ~15))
        let h = Int32(max(180, rawH & ~15))
        return (w, h)
    }

    private func recreateSession(width: Int32, height: Int32) {
        if let old = session {
            VTCompressionSessionInvalidate(old)
            session = nil
        }
        cachedSpsPps = nil
        forceNextKeyFrame = true
        currentWidth = width
        currentHeight = height

        var newSession: VTCompressionSession?
        let callback: VTCompressionOutputCallback = { refCon, _, status, _, sampleBuffer in
            guard status == noErr,
                  let refCon = refCon,
                  let sb = sampleBuffer,
                  CMSampleBufferDataIsReady(sb) else { return }
            let encoder = Unmanaged<H264HardwareEncoder>.fromOpaque(refCon).takeUnretainedValue()
            encoder.handleEncodedSampleBuffer(sb)
        }

        let status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: width,
            height: height,
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: nil,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: callback,
            refcon: Unmanaged.passUnretained(self).toOpaque(),
            compressionSessionOut: &newSession
        )
        guard status == noErr, let sess = newSession else { return }

        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: 25))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: 50))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 2.0))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: 1_200_000))
        let limits: [NSNumber] = [NSNumber(value: 180_000), NSNumber(value: 1)]
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_DataRateLimits, value: limits as CFArray)

        VTCompressionSessionPrepareToEncodeFrames(sess)
        session = sess
    }

    private func handleEncodedSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]]
        let isKeyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)

        if isKeyframe, let fmt = CMSampleBufferGetFormatDescription(sampleBuffer) {
            var spsPtr: UnsafePointer<UInt8>?
            var spsSize: Int = 0
            var ppsPtr: UnsafePointer<UInt8>?
            var ppsSize: Int = 0
            let s0 = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: &spsPtr, parameterSetSizeOut: &spsSize, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
            let s1 = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 1, parameterSetPointerOut: &ppsPtr, parameterSetSizeOut: &ppsSize, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
            if s0 == noErr, s1 == noErr, let sp = spsPtr, let pp = ppsPtr, spsSize > 0, ppsSize > 0 {
                var csd = Data(capacity: 8 + spsSize + ppsSize)
                let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]
                csd.append(contentsOf: startCode)
                csd.append(sp, count: spsSize)
                csd.append(contentsOf: startCode)
                csd.append(pp, count: ppsSize)
                cachedSpsPps = csd
            }
        }

        guard let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        var totalLength: Int = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        let status = CMBlockBufferGetDataPointer(blockBuffer, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLength, dataPointerOut: &dataPointer)
        guard status == kCMBlockBufferNoErr, let ptr = dataPointer, totalLength > 4 else { return }

        var out = Data(capacity: totalLength + (isKeyframe ? (cachedSpsPps?.count ?? 0) : 0) + 16)
        if isKeyframe, let csd = cachedSpsPps {
            out.append(csd)
        }

        let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]
        var offset = 0
        while offset + 4 <= totalLength {
            var naluLenBE: UInt32 = 0
            memcpy(&naluLenBE, ptr.advanced(by: offset), 4)
            let naluLen = Int(UInt32(bigEndian: naluLenBE))
            offset += 4
            if naluLen <= 0 || offset + naluLen > totalLength { break }
            out.append(contentsOf: startCode)
            ptr.advanced(by: offset).withMemoryRebound(to: UInt8.self, capacity: naluLen) { u8 in
                out.append(u8, count: naluLen)
            }
            offset += naluLen
        }

        guard !out.isEmpty else { return }
        if isKeyframe {
            lock.lock()
            lastKeyframePayload = out
            lock.unlock()
        }
        onEncodedFrame?(out, isKeyframe)
    }
}
