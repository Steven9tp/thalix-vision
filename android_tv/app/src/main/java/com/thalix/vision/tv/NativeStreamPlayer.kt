package com.thalix.vision.tv

import android.content.Context
import android.graphics.Color
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Reproductor nativo de baja latencia (< 80 ms) para Android TV.
 * Recibe H.264 Annex-B + PCM16 (24/48 kHz) directo por UDP desde Rust thalix_sfu,
 * decodifica H.264 por hardware con MediaCodec directo a SurfaceView y reproduce
 * audio con AudioTrack en modo PERFORMANCE_MODE_LOW_LATENCY.
 */
class NativeStreamPlayer(private val context: Context) {

    val containerView: FrameLayout
    private val surfaceView: SurfaceView
    private val hudBar: LinearLayout
    private val hudTitle: TextView
    private val hudBadge: TextView

    private val mainHandler = Handler(Looper.getMainLooper())
    private val running = AtomicBoolean(false)
    @Volatile private var audioEnabled = false
    @Volatile private var surfaceReady = false
    @Volatile private var activeSurface: Surface? = null

    @Volatile private var currentHost: String = ""
    @Volatile private var currentPort: Int = 8085
    @Volatile private var currentPcId: String = ""

    private var rxThread: Thread? = null
    private var udpSocket: DatagramSocket? = null
    private var mediaCodec: MediaCodec? = null
    private var audioTrack: AudioTrack? = null
    private var audioTrackRate: Int = 0
    private var codecConfigured = false
    private var videoWidth = 1280
    private var videoHeight = 720

    val isActive: Boolean
        get() = running.get()

    init {
        containerView = FrameLayout(context).apply {
            setBackgroundColor(Color.BLACK)
            visibility = View.GONE
        }

        surfaceView = SurfaceView(context)
        val svLp = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT,
            Gravity.CENTER
        )
        containerView.addView(surfaceView, svLp)

        hudTitle = TextView(context).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            typeface = android.graphics.Typeface.DEFAULT_BOLD
        }
        hudBadge = TextView(context).apply {
            text = "EN VIVO · HARDWARE"
            setTextColor(Color.parseColor("#86EFAC"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(16, 4, 0, 0)
        }
        hudBar = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#AA000000"))
            setPadding(24, 12, 24, 12)
            addView(hudTitle)
            addView(hudBadge)
        }
        val hudLp = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.TOP or Gravity.START
        ).apply {
            topMargin = 18
            leftMargin = 20
        }
        containerView.addView(hudBar, hudLp)

        surfaceView.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) {
                activeSurface = holder.surface
                surfaceReady = true
            }

            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
                activeSurface = holder.surface
                surfaceReady = true
            }

            override fun surfaceDestroyed(holder: SurfaceHolder) {
                surfaceReady = false
                activeSurface = null
                releaseCodec()
            }
        })
    }

    fun start(host: String, udpPort: Int, pcId: String, pcName: String, withAudio: Boolean) {
        val cleanHost = host.trim()
        val cleanPc = pcId.trim().lowercase()
        if (cleanHost.isEmpty() || cleanPc.isEmpty()) return

        if (running.get() && currentHost == cleanHost && currentPort == udpPort && currentPcId == cleanPc) {
            setAudioEnabled(withAudio)
            return
        }

        stop()
        currentHost = cleanHost
        currentPort = if (udpPort in 1024..65535) udpPort else 8085
        currentPcId = cleanPc
        audioEnabled = withAudio
        running.set(true)

        mainHandler.post {
            hudTitle.text = pcName.ifBlank { cleanPc }
            hudBar.alpha = 1f
            hudBar.visibility = View.VISIBLE
            containerView.visibility = View.VISIBLE
            mainHandler.removeCallbacks(fadeHudRunnable)
            mainHandler.postDelayed(fadeHudRunnable, 3500L)
        }

        rxThread = Thread({ runUdpLoop() }, "ThalixNativeTV").apply {
            isDaemon = true
            priority = Thread.MAX_PRIORITY
            start()
        }
    }

    private val fadeHudRunnable = Runnable {
        hudBar.animate().alpha(0.18f).setDuration(400).start()
    }

    fun setAudioEnabled(enabled: Boolean) {
        val changed = audioEnabled != enabled
        audioEnabled = enabled
        if (!enabled) {
            releaseAudio()
        }
        if (changed && running.get()) {
            sendUdpText("SUB|$currentPcId|${if (enabled) 1 else 0}")
        }
    }

    fun stop() {
        val wasRunning = running.getAndSet(false)
        if (wasRunning && currentPcId.isNotEmpty()) {
            sendUdpText("UNSUB|$currentPcId")
        }
        try { udpSocket?.close() } catch (_: Exception) {}
        udpSocket = null
        val t = rxThread
        rxThread = null
        if (t != null && t !== Thread.currentThread()) {
            try { t.join(400) } catch (_: Exception) {}
        }
        releaseCodec()
        releaseAudio()
        mainHandler.post {
            mainHandler.removeCallbacks(fadeHudRunnable)
            containerView.visibility = View.GONE
        }
    }

    private fun sendUdpText(msg: String) {
        val sock = udpSocket ?: return
        val host = currentHost
        val port = currentPort
        if (host.isEmpty() || port <= 0) return
        Thread {
            try {
                val bytes = msg.toByteArray(Charsets.UTF_8)
                val addr = InetAddress.getByName(host)
                sock.send(DatagramPacket(bytes, bytes.size, addr, port))
            } catch (_: Exception) {}
        }.start()
    }

    private class AsmFrame(val total: Int, val createdMs: Long) {
        val parts = arrayOfNulls<ByteArray>(total)
        var received = 0
    }

    private fun runUdpLoop() {
        val buf = ByteArray(2048)
        val asm = HashMap<Long, AsmFrame>()
        var lastSubMs = 0L
        var lastKfMs = 0L
        var lastPruneMs = 0L
        var waitingForKeyframe = true

        try {
            val sock = DatagramSocket().apply {
                receiveBufferSize = 2 * 1024 * 1024
                soTimeout = 200
            }
            udpSocket = sock
            val serverAddr = InetAddress.getByName(currentHost)

            while (running.get()) {
                val now = System.currentTimeMillis()
                if (now - lastSubMs >= 1500L) {
                    lastSubMs = now
                    val sub = "SUB|$currentPcId|${if (audioEnabled) 1 else 0}".toByteArray(Charsets.UTF_8)
                    try { sock.send(DatagramPacket(sub, sub.size, serverAddr, currentPort)) } catch (_: Exception) {}
                }
                if (waitingForKeyframe && now - lastKfMs >= 450L) {
                    lastKfMs = now
                    val kf = "KF|$currentPcId".toByteArray(Charsets.UTF_8)
                    try { sock.send(DatagramPacket(kf, kf.size, serverAddr, currentPort)) } catch (_: Exception) {}
                }
                if (now - lastPruneMs >= 250L) {
                    lastPruneMs = now
                    val it = asm.entries.iterator()
                    var dropped = false
                    while (it.hasNext()) {
                        if (now - it.next().value.createdMs > 160L) {
                            it.remove()
                            dropped = true
                        }
                    }
                    if (dropped && now - lastKfMs >= 350L) {
                        lastKfMs = now
                        val kf = "KF|$currentPcId".toByteArray(Charsets.UTF_8)
                        try { sock.send(DatagramPacket(kf, kf.size, serverAddr, currentPort)) } catch (_: Exception) {}
                    }
                }

                val pkt = DatagramPacket(buf, buf.size)
                try {
                    sock.receive(pkt)
                } catch (_: SocketTimeoutException) {
                    continue
                } catch (_: Exception) {
                    break
                }

                val n = pkt.length
                if (n <= 16 || buf[0] != 0x54.toByte() || buf[1] != 0x58.toByte()) continue
                val kind = buf[2].toInt() and 0xFF
                val flags = buf[3].toInt() and 0xFF
                val frameId = ((buf[4].toInt() and 0xFF) shl 24) or
                    ((buf[5].toInt() and 0xFF) shl 16) or
                    ((buf[6].toInt() and 0xFF) shl 8) or
                    (buf[7].toInt() and 0xFF)
                val fragIdx = ((buf[12].toInt() and 0xFF) shl 8) or (buf[13].toInt() and 0xFF)
                val fragCnt = ((buf[14].toInt() and 0xFF) shl 8) or (buf[15].toInt() and 0xFF)
                if (fragCnt <= 0 || fragCnt > 512 || fragIdx >= fragCnt) continue

                val payloadLen = n - 16
                val fullFrame: ByteArray? = if (fragCnt == 1) {
                    buf.copyOfRange(16, n)
                } else {
                    val key = ((kind.toLong() shl 32) or (frameId.toLong() and 0xFFFFFFFFL))
                    val entry = asm.getOrPut(key) { AsmFrame(fragCnt, now) }
                    if (entry.total == fragCnt && entry.parts[fragIdx] == null) {
                        entry.parts[fragIdx] = buf.copyOfRange(16, n)
                        entry.received++
                    }
                    if (entry.received == entry.total) {
                        asm.remove(key)
                        var totalSize = 0
                        for (p in entry.parts) totalSize += p?.size ?: 0
                        val out = ByteArray(totalSize)
                        var off = 0
                        for (p in entry.parts) {
                            if (p != null) {
                                System.arraycopy(p, 0, out, off, p.size)
                                off += p.size
                            }
                        }
                        out
                    } else {
                        null
                    }
                }

                if (fullFrame == null || fullFrame.isEmpty()) continue

                if (kind == 0x01) {
                    val isKey = (flags and 1) != 0 || containsSpsOrIdr(fullFrame)
                    if (waitingForKeyframe) {
                        if (!isKey) continue
                        waitingForKeyframe = false
                    }
                    decodeVideoFrame(fullFrame)
                } else if ((kind == 0x02 || kind == 0x03) && audioEnabled) {
                    val rate = if (kind == 0x03) 24000 else 48000
                    playAudioPcm(fullFrame, rate)
                }
            }
        } catch (_: Exception) {
        } finally {
            releaseCodec()
            releaseAudio()
        }
    }

    private fun containsSpsOrIdr(data: ByteArray): Boolean {
        var i = 0
        while (i + 4 < data.size) {
            if (data[i] == 0.toByte() && data[i + 1] == 0.toByte()) {
                val nalPos = when {
                    data[i + 2] == 1.toByte() -> i + 3
                    data[i + 2] == 0.toByte() && data[i + 3] == 1.toByte() -> i + 4
                    else -> { i++; continue }
                }
                if (nalPos < data.size) {
                    val t = data[nalPos].toInt() and 0x1F
                    if (t == 5 || t == 7) return true
                }
                i = nalPos
            } else {
                i++
            }
        }
        return false
    }

    private fun ensureCodec(): MediaCodec? {
        if (codecConfigured && mediaCodec != null) return mediaCodec
        val surf = activeSurface
        if (!surfaceReady || surf == null || !surf.isValid) return null
        return try {
            val fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, videoWidth, videoHeight).apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    try { setInteger(MediaFormat.KEY_LOW_LATENCY, 1) } catch (_: Exception) {}
                }
            }
            val mc = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
            mc.configure(fmt, surf, null, 0)
            mc.start()
            mediaCodec = mc
            codecConfigured = true
            mc
        } catch (_: Exception) {
            releaseCodec()
            null
        }
    }

    private fun decodeVideoFrame(frame: ByteArray) {
        val mc = ensureCodec() ?: return
        try {
            val inIdx = mc.dequeueInputBuffer(15_000L)
            if (inIdx >= 0) {
                val inBuf = mc.getInputBuffer(inIdx)
                if (inBuf != null) {
                    inBuf.clear()
                    if (inBuf.capacity() >= frame.size) {
                        inBuf.put(frame)
                        mc.queueInputBuffer(inIdx, 0, frame.size, System.nanoTime() / 1000L, 0)
                    } else {
                        mc.queueInputBuffer(inIdx, 0, 0, 0, 0)
                    }
                }
            }
            val info = MediaCodec.BufferInfo()
            while (true) {
                val outIdx = mc.dequeueOutputBuffer(info, 0)
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val outFmt = mc.outputFormat
                    val w = outFmt.getInteger(MediaFormat.KEY_WIDTH)
                    val h = outFmt.getInteger(MediaFormat.KEY_HEIGHT)
                    if (w > 0 && h > 0 && (w != videoWidth || h != videoHeight)) {
                        videoWidth = w
                        videoHeight = h
                        updateSurfaceAspect(w, h)
                    }
                } else if (outIdx >= 0) {
                    mc.releaseOutputBuffer(outIdx, true)
                } else {
                    break
                }
            }
        } catch (_: Exception) {
            releaseCodec()
        }
    }

    private fun updateSurfaceAspect(w: Int, h: Int) {
        mainHandler.post {
            val cw = containerView.width
            val ch = containerView.height
            if (cw <= 0 || ch <= 0 || w <= 0 || h <= 0) return@post
            val videoAspect = w.toFloat() / h.toFloat()
            val viewAspect = cw.toFloat() / ch.toFloat()
            val (tw, th) = if (videoAspect > viewAspect) {
                cw to (cw / videoAspect).toInt()
            } else {
                (ch * videoAspect).toInt() to ch
            }
            val lp = FrameLayout.LayoutParams(tw, th, Gravity.CENTER)
            surfaceView.layoutParams = lp
        }
    }

    private fun playAudioPcm(pcm: ByteArray, sampleRate: Int) {
        try {
            if (audioTrack == null || audioTrackRate != sampleRate) {
                releaseAudio()
                val minBuf = AudioTrack.getMinBufferSize(
                    sampleRate,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT
                )
                val bufSize = maxOf(minBuf, pcm.size * 2)
                val attrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
                val fmt = AudioFormat.Builder()
                    .setSampleRate(sampleRate)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build()
                val track = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    val builder = AudioTrack.Builder()
                        .setAudioAttributes(attrs)
                        .setAudioFormat(fmt)
                        .setBufferSizeInBytes(bufSize)
                        .setTransferMode(AudioTrack.MODE_STREAM)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                    }
                    builder.build()
                } else {
                    AudioTrack(
                        attrs,
                        fmt,
                        bufSize,
                        AudioTrack.MODE_STREAM,
                        AudioManager.AUDIO_SESSION_ID_GENERATE
                    )
                }
                track.play()
                audioTrack = track
                audioTrackRate = sampleRate
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                audioTrack?.write(pcm, 0, pcm.size, AudioTrack.WRITE_NON_BLOCKING)
            } else {
                audioTrack?.write(pcm, 0, pcm.size)
            }
        } catch (_: Exception) {
            releaseAudio()
        }
    }

    private fun releaseCodec() {
        codecConfigured = false
        val mc = mediaCodec
        mediaCodec = null
        if (mc != null) {
            try { mc.stop() } catch (_: Exception) {}
            try { mc.release() } catch (_: Exception) {}
        }
    }

    private fun releaseAudio() {
        val at = audioTrack
        audioTrack = null
        audioTrackRate = 0
        if (at != null) {
            try { at.pause() } catch (_: Exception) {}
            try { at.flush() } catch (_: Exception) {}
            try { at.release() } catch (_: Exception) {}
        }
    }
}
