package com.thalix.vision.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.ImageReader
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.wifi.WifiManager
import androidx.core.content.ContextCompat
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.util.Base64
import android.util.DisplayMetrics
import android.view.Display
import android.view.Surface
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max
import kotlin.math.roundToInt

class ScreenShareService : Service() {

    companion object {
        const val ACTION_START = "com.thalix.vision.mobile.START_SHARE"
        const val ACTION_STOP = "com.thalix.vision.mobile.STOP_SHARE"
        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_RESULT_DATA = "result_data"
        const val EXTRA_SERVER_IP = "server_ip"
        const val EXTRA_SERVER_PORT = "server_port"
        const val EXTRA_PC_ID = "pc_id"
        const val EXTRA_PC_NAME = "pc_name"
        const val EXTRA_DEVICE_TOKEN = "device_token"

        private const val CHANNEL_ID = "thalix_screen_share"
        private const val NOTIF_ID = 4091
        private const val TARGET_FRAME_MS = 45L // ~22 FPS fluidos
        private const val MAX_WS_QUEUE_BYTES = 220_000L

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var currentStatus: String = "idle"
            private set

        @Volatile
        var onStatusChanged: ((String, Boolean) -> Unit)? = null
    }

    private var mediaProjection: MediaProjection? = null
    private var projCallback: MediaProjection.Callback? = null
    private var virtualDisplay: VirtualDisplay? = null
    private val sessionGen = AtomicLong(0L)
    private var imageReader: ImageReader? = null
    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null
    private var displayManager: DisplayManager? = null
    private var displayListener: DisplayManager.DisplayListener? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var screenReceiver: BroadcastReceiver? = null

    private var wsClient: OkHttpClient? = null
    private var webSocket: WebSocket? = null
    private var sfuWebSocket: WebSocket? = null
    private var sfuPort: Int = 0
    private var sfuToken: String = ""
    private var videoEncoder: MediaCodec? = null
    private var encoderSurface: Surface? = null
    private var encoderThread: Thread? = null
    @Volatile private var h264Active: Boolean = false
    @Volatile private var lastEncodedFrameAt: Long = 0L
    private var cachedSpsPps: ByteArray? = null
    private var streamStartMs: Long = 0L

    private var audioRecord: AudioRecord? = null
    private var audioThread: Thread? = null
    @Volatile private var audioStreaming: Boolean = false
    @Volatile private var audioUsingSfu: Boolean = false
    private var lastFrameAt: Long = 0L
    private var captureWidth: Int = 540
    private var captureHeight: Int = 960
    private var captureDpi: Int = 320

    private var serverIp: String = ""
    private var serverPort: Int = 8080
    private var pcId: String = ""
    private var pcName: String = "Celular"
    private var deviceToken: String = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null || intent.action == ACTION_STOP) {
            stopSharing()
            stopSelf()
            return START_NOT_STICKY
        }

        if (intent.action == ACTION_START) {
            val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
            @Suppress("DEPRECATION")
            val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
            } else {
                intent.getParcelableExtra(EXTRA_RESULT_DATA)
            }
            if (resultCode != Activity.RESULT_OK || resultData == null) {
                notifyState("idle", false)
                stopSelf()
                return START_NOT_STICKY
            }

            serverIp = intent.getStringExtra(EXTRA_SERVER_IP).orEmpty()
            serverPort = intent.getIntExtra(EXTRA_SERVER_PORT, 8080)
            pcId = intent.getStringExtra(EXTRA_PC_ID).orEmpty()
            pcName = intent.getStringExtra(EXTRA_PC_NAME).orEmpty().ifBlank { "Celular" }
            deviceToken = intent.getStringExtra(EXTRA_DEVICE_TOKEN).orEmpty()

            startAsForeground()
            startProjectionAndStream(resultCode, resultData)
        }

        return START_NOT_STICKY
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (isRunning) {
            captureHandler?.post { checkAndResizeDisplay() }
        }
    }

    private fun startAsForeground() {
        createNotificationChannel()
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this, 0, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = Intent(this, ScreenShareService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            this, 1, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notif: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Thalix Vision")
            .setContentText("Compartiendo pantalla en segundo plano")
            .setSmallIcon(R.drawable.ic_launcher)
            .setOngoing(true)
            .setContentIntent(openPending)
            .addAction(0, "Detener", stopPending)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(
                CHANNEL_ID,
                "Thalix Vision Pantalla",
                NotificationManager.IMPORTANCE_LOW
            )
            nm.createNotificationChannel(ch)
        }
    }

    private fun computeCaptureSize(): Triple<Int, Int, Int> {
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val srcW: Int
        val srcH: Int
        val dpi: Int
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bounds = wm.currentWindowMetrics.bounds
            srcW = max(1, bounds.width())
            srcH = max(1, bounds.height())
            dpi = resources.displayMetrics.densityDpi
        } else {
            val dm = DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(dm)
            srcW = max(1, dm.widthPixels)
            srcH = max(1, dm.heightPixels)
            dpi = dm.densityDpi
        }
        // Multiplos de 16 para compatibilidad exacta entre MediaCodec H.264 e ImageReader
        val maxSide = 960f
        val scale = minOf(1.0f, maxSide / max(srcW, srcH).toFloat())
        val w = max(320, (srcW * scale).roundToInt() and 0xFFF0)
        val h = max(180, (srcH * scale).roundToInt() and 0xFFF0)
        return Triple(w, h, dpi)
    }

    private fun createImageReaderForSize(w: Int, h: Int): ImageReader {
        val reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
        reader.setOnImageAvailableListener({ r ->
            val img = try { r.acquireLatestImage() } catch (_: Exception) { null } ?: return@setOnImageAvailableListener
            try {
                val now = System.currentTimeMillis()
                if (now - lastFrameAt < TARGET_FRAME_MS) return@setOnImageAvailableListener
                val ws = webSocket ?: return@setOnImageAvailableListener
                if (ws.queueSize() > MAX_WS_QUEUE_BYTES) return@setOnImageAvailableListener
                lastFrameAt = now

                val plane = img.planes[0]
                val buffer = plane.buffer
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val rowPadding = rowStride - pixelStride * w
                val bmpWidth = w + rowPadding / pixelStride
                val rawBmp = Bitmap.createBitmap(bmpWidth, h, Bitmap.Config.ARGB_8888)
                rawBmp.copyPixelsFromBuffer(buffer)
                val cropped = if (bmpWidth != w) {
                    Bitmap.createBitmap(rawBmp, 0, 0, w, h).also { rawBmp.recycle() }
                } else {
                    rawBmp
                }
                val baos = ByteArrayOutputStream(32 * 1024)
                cropped.compress(Bitmap.CompressFormat.JPEG, 64, baos)
                cropped.recycle()
                val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
                val frameJson = JSONObject().apply {
                    put("type", "frame")
                    put("format", "jpeg")
                    put("data", b64)
                }.toString()
                ws.send(frameJson)
            } catch (_: Exception) {
            } finally {
                try { img.close() } catch (_: Exception) {}
            }
        }, captureHandler)
        return reader
    }

    private fun checkAndResizeDisplay() {
        if (!isRunning || virtualDisplay == null) return
        val (newW, newH, newDpi) = computeCaptureSize()
        if (h264Active) {
            val encW = max(320, (newW and 0xFFF0))
            val encH = max(180, (newH and 0xFFF0))
            if (encW == captureWidth && encH == captureHeight) return
            stopH264SfuStream()
            startH264SfuStream()
            return
        }
        if (newW == captureWidth && newH == captureHeight) return

        captureWidth = newW
        captureHeight = newH
        captureDpi = newDpi

        val oldReader = imageReader
        val newReader = createImageReaderForSize(newW, newH)
        imageReader = newReader
        try {
            virtualDisplay?.resize(newW, newH, newDpi)
            virtualDisplay?.setSurface(newReader.surface)
        } catch (_: Exception) {
        }
        try { oldReader?.close() } catch (_: Exception) {}
    }

    private fun startProjectionAndStream(resultCode: Int, resultData: Intent) {
        stopSharing()
        val gen = sessionGen.incrementAndGet()
        isRunning = true
        notifyState("connecting", true)

        val (w, h, dpi) = computeCaptureSize()
        captureWidth = w
        captureHeight = h
        captureDpi = dpi

        val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        mediaProjection = mgr.getMediaProjection(resultCode, resultData)
        if (mediaProjection == null) {
            stopSharing()
            stopSelf()
            return
        }

        captureThread = HandlerThread("ThalixScreenCapture").also { it.start() }
        captureHandler = Handler(captureThread!!.looper)

        val cb = object : MediaProjection.Callback() {
            override fun onStop() {
                if (sessionGen.get() == gen) {
                    stopSharing()
                    stopSelf()
                }
            }
        }
        projCallback = cb
        mediaProjection?.registerCallback(cb, captureHandler)

        displayManager = getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
        displayListener = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) {}
            override fun onDisplayRemoved(displayId: Int) {}
            override fun onDisplayChanged(displayId: Int) {
                if (displayId == Display.DEFAULT_DISPLAY && isRunning) {
                    captureHandler?.post { checkAndResizeDisplay() }
                }
            }
        }
        displayManager?.registerDisplayListener(displayListener, captureHandler)

        acquireLocks()
        registerScreenReceiver()
        connectWebSocket()
    }

    private fun startJpegFallback() {
        if (!isRunning) return
        val mp = mediaProjection ?: return
        val (w, h, dpi) = computeCaptureSize()
        captureWidth = w
        captureHeight = h
        captureDpi = dpi
        if (imageReader == null) {
            imageReader = createImageReaderForSize(w, h)
        }
        val surf = imageReader!!.surface
        if (virtualDisplay == null) {
            virtualDisplay = mp.createVirtualDisplay(
                "ThalixVisionMobile",
                w, h, dpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                surf, null, captureHandler
            )
        } else {
            try { virtualDisplay?.resize(w, h, dpi) } catch (_: Exception) {}
            try { virtualDisplay?.setSurface(surf) } catch (_: Exception) {}
        }
    }

    private fun acquireLocks() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ThalixVision:ScreenShare").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {}
        try {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm.createWifiLock(mode, "ThalixVision:Wifi").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {}
    }

    private fun releaseLocks() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
        wakeLock = null
        try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Exception) {}
        wifiLock = null
    }

    private fun registerScreenReceiver() {
        unregisterScreenReceiver()
        val rx = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (!isRunning) return
                val act = intent?.action ?: return
                if (act == Intent.ACTION_SCREEN_ON || act == Intent.ACTION_USER_PRESENT) {
                    captureHandler?.postDelayed({
                        if (!isRunning) return@postDelayed
                        if (webSocket == null) {
                            connectWebSocket()
                        }
                        if (h264Active && sfuWebSocket != null && videoEncoder != null) {
                            val before = lastEncodedFrameAt
                            val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                            try { videoEncoder?.setParameters(b) } catch (_: Exception) {}
                            captureHandler?.postDelayed({
                                if (isRunning && h264Active && lastEncodedFrameAt == before && sfuPort > 0 && currentStatus == "accepted") {
                                    stopH264SfuStream()
                                    startH264SfuStream()
                                }
                            }, 1500L)
                        } else if (sfuPort > 0 && currentStatus == "accepted") {
                            stopH264SfuStream()
                            startH264SfuStream()
                        }
                    }, 450L)
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(rx, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(rx, filter)
            }
            screenReceiver = rx
        } catch (_: Exception) {}
    }

    private fun unregisterScreenReceiver() {
        try { screenReceiver?.let { unregisterReceiver(it) } } catch (_: Exception) {}
        screenReceiver = null
    }

    private fun connectWebSocket() {
        if (!isRunning || serverIp.isBlank()) return
        val gen = sessionGen.get()
        val client = OkHttpClient.Builder()
            .pingInterval(15, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build()
        wsClient = client
        val req = Request.Builder().url("ws://$serverIp:$serverPort/ws/agent").build()
        webSocket = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (sessionGen.get() != gen) {
                    try { webSocket.close(1000, "stale") } catch (_: Exception) {}
                    return
                }
                val savedTok = getSharedPreferences("thalix_mobile_prefs", MODE_PRIVATE)
                    .getString("device_token_$pcId", "")
                    .orEmpty()
                val tok = deviceToken.ifBlank { savedTok }
                val reg = JSONObject().apply {
                    put("type", "register")
                    put("pc_id", pcId)
                    put("device_type", "mobile")
                    put("name", pcName)
                    put("hostname", pcName)
                    put("resolution", "${captureWidth}x${captureHeight}")
                    put("device_token", tok)
                    put("re_request", true)
                }
                webSocket.send(reg.toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (sessionGen.get() != gen) return
                try {
                    val obj = JSONObject(text)
                    val mtype = obj.optString("type")
                    if (mtype == "agent_status") {
                        val st = obj.optString("status", "pending")
                        val newTok = obj.optString("device_token", "")
                        if (newTok.isNotBlank()) {
                            deviceToken = newTok
                            getSharedPreferences("thalix_mobile_prefs", MODE_PRIVATE)
                                .edit().putString("device_token_$pcId", newTok).apply()
                        }
                        notifyState(st, true)
                        if (st == "accepted") {
                            val sp = obj.optInt("sfu_port", 0)
                            val stoken = obj.optString("sfu_token", "")
                            if (sp > 0) {
                                sfuPort = sp
                                sfuToken = stoken
                                captureHandler?.post { if (sessionGen.get() == gen) startH264SfuStream() }
                            } else {
                                captureHandler?.post { if (sessionGen.get() == gen) startJpegFallback() }
                            }
                        } else {
                            captureHandler?.post { if (sessionGen.get() == gen) stopH264SfuStream() }
                        }
                        if (st == "rejected" || st == "token_required") {
                            stopSharing()
                            stopSelf()
                        }
                    } else if (mtype == "audio_control") {
                        // When SFU is active (sfuPort > 0), SFU owns 48kHz Opus audio directly
                        if (sfuPort <= 0 && !h264Active) {
                            if (obj.optBoolean("enabled", false)) {
                                startAudioCapture(false)
                            } else {
                                stopAudioCapture()
                            }
                        }
                    }
                } catch (_: Exception) {
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (sessionGen.get() != gen) return
                if (this@ScreenShareService.webSocket === webSocket) {
                    this@ScreenShareService.webSocket = null
                }
                if (isRunning) {
                    notifyState("reconnecting", true)
                    captureHandler?.postDelayed({ if (isRunning && sessionGen.get() == gen) connectWebSocket() }, 2500L)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (sessionGen.get() != gen) return
                if (this@ScreenShareService.webSocket === webSocket) {
                    this@ScreenShareService.webSocket = null
                }
                if (isRunning && code != 4403) {
                    notifyState("reconnecting", true)
                    captureHandler?.postDelayed({ if (isRunning && sessionGen.get() == gen) connectWebSocket() }, 2500L)
                }
            }
        })
    }

    private fun startH264SfuStream() {
        if (!isRunning || sfuPort <= 0 || h264Active) return
        val mp = mediaProjection ?: return
        try {
            val (encW, encH, dpi) = computeCaptureSize()
            captureWidth = encW
            captureHeight = encH
            captureDpi = dpi

            // Clean scrcpy-compatible MediaFormat (no KEY_LATENCY=0 or forced KEY_LEVEL that stall HW encoders)
            val fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, encW, encH).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                setInteger(MediaFormat.KEY_BIT_RATE, 2_000_000)
                setInteger(MediaFormat.KEY_FRAME_RATE, 30)
                setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
                setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000L)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
                }
            }
            val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
            codec.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            val surf = codec.createInputSurface()
            codec.start()

            // Create VirtualDisplay ONCE directly onto MediaCodec's hardware surface
            if (virtualDisplay == null) {
                virtualDisplay = mp.createVirtualDisplay(
                    "ThalixVisionMobile",
                    encW, encH, dpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    surf, null, captureHandler
                )
            } else {
                try { virtualDisplay?.resize(encW, encH, dpi) } catch (_: Exception) {}
                try { virtualDisplay?.setSurface(surf) } catch (_: Exception) {}
            }

            videoEncoder = codec
            encoderSurface = surf
            cachedSpsPps = null
            streamStartMs = System.currentTimeMillis()
            lastEncodedFrameAt = 0L
            h264Active = true

            connectSfuWebSocket()

            // 3.5s zero-frame safety watchdog: if HW MediaCodec outputs 0 frames, auto-fallback to JPEG!
            val startMark = streamStartMs
            captureHandler?.postDelayed({
                if (isRunning && h264Active && streamStartMs == startMark && lastEncodedFrameAt == 0L) {
                    stopH264SfuStream()
                    startJpegFallback()
                }
            }, 3500L)

            encoderThread = Thread {
                val info = MediaCodec.BufferInfo()
                var lastKfReq = System.currentTimeMillis()
                var lastHb = System.currentTimeMillis()
                var announcedReady = false
                try {
                    while (h264Active && isRunning) {
                        val nowLoop = System.currentTimeMillis()
                        if (nowLoop - lastKfReq >= 2000L) {
                            lastKfReq = nowLoop
                            val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                            try { codec.setParameters(b) } catch (_: Exception) {}
                        }
                        if (nowLoop - lastHb >= 4000L) {
                            lastHb = nowLoop
                            try { webSocket?.send(JSONObject().apply { put("type", "heartbeat") }.toString()) } catch (_: Exception) {}
                        }
                        val idx = codec.dequeueOutputBuffer(info, 25_000L)
                        if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                            try {
                                val outFmt = codec.outputFormat
                                val csd0 = outFmt.getByteBuffer("csd-0")
                                val csd1 = outFmt.getByteBuffer("csd-1")
                                val baos = ByteArrayOutputStream()
                                if (csd0 != null) {
                                    val dup = csd0.duplicate()
                                    val arr = ByteArray(dup.remaining())
                                    dup.get(arr)
                                    baos.write(arr)
                                }
                                if (csd1 != null) {
                                    val dup = csd1.duplicate()
                                    val arr = ByteArray(dup.remaining())
                                    dup.get(arr)
                                    baos.write(arr)
                                }
                                if (baos.size() > 0) cachedSpsPps = baos.toByteArray()
                            } catch (_: Exception) {}
                        } else if (idx >= 0) {
                            val outBuf: ByteBuffer? = codec.getOutputBuffer(idx)
                            if (outBuf != null && info.size > 0) {
                                outBuf.position(info.offset)
                                outBuf.limit(info.offset + info.size)
                                val data = ByteArray(info.size)
                                outBuf.get(data)
                                if ((info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                                    cachedSpsPps = data
                                } else {
                                    val isKey = (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
                                    val sps = if (isKey) cachedSpsPps else null
                                    val totalLen = 5 + (sps?.size ?: 0) + data.size
                                    val pkt = ByteArray(totalLen)
                                    pkt[0] = 0x01
                                    val ts = (System.currentTimeMillis() - streamStartMs).toInt()
                                    pkt[1] = ((ts ushr 24) and 0xFF).toByte()
                                    pkt[2] = ((ts ushr 16) and 0xFF).toByte()
                                    pkt[3] = ((ts ushr 8) and 0xFF).toByte()
                                    pkt[4] = (ts and 0xFF).toByte()
                                    var off = 5
                                    if (sps != null) {
                                        System.arraycopy(sps, 0, pkt, off, sps.size)
                                        off += sps.size
                                    }
                                    System.arraycopy(data, 0, pkt, off, data.size)
                                    val ws = sfuWebSocket
                                    if (ws != null && ws.queueSize() < 400_000L) {
                                        ws.send(pkt.toByteString(0, pkt.size))
                                        lastEncodedFrameAt = System.currentTimeMillis()
                                        if (!announcedReady) {
                                            announcedReady = true
                                            captureHandler?.postDelayed({
                                                if (isRunning && h264Active) {
                                                    try {
                                                        webSocket?.send(
                                                            JSONObject().apply {
                                                                put("type", "webrtc_ready")
                                                                put("ready", true)
                                                            }.toString()
                                                        )
                                                    } catch (_: Exception) {}
                                                }
                                            }, 350L)
                                        }
                                    }
                                }
                            }
                            codec.releaseOutputBuffer(idx, false)
                        }
                    }
                } catch (_: Exception) {
                    if (isRunning && h264Active) {
                        captureHandler?.post {
                            stopH264SfuStream()
                            startJpegFallback()
                        }
                    }
                }
            }.apply {
                isDaemon = true
                start()
            }
        } catch (_: Exception) {
            stopH264SfuStream()
            startJpegFallback()
        }
    }

    private fun connectSfuWebSocket() {
        if (!isRunning || !h264Active || sfuPort <= 0) return
        val client = wsClient ?: return
        try { sfuWebSocket?.close(1000, "reconnect") } catch (_: Exception) {}
        sfuWebSocket = null
        val url = buildString {
            append("ws://").append(serverIp).append(":").append(sfuPort)
            append("/ingest/").append(pcId)
            if (sfuToken.isNotBlank()) append("?token=").append(sfuToken)
        }
        val req = Request.Builder().url(url).build()
        sfuWebSocket = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                try { videoEncoder?.setParameters(b) } catch (_: Exception) {}
                try {
                    this@ScreenShareService.webSocket?.send(
                        JSONObject().apply {
                            put("type", "webrtc_ready")
                            put("ready", true)
                        }.toString()
                    )
                } catch (_: Exception) {}
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    val obj = JSONObject(text)
                    when (obj.optString("type")) {
                        "keyframe" -> {
                            val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                            try { videoEncoder?.setParameters(b) } catch (_: Exception) {}
                        }
                        "audio_control" -> {
                            if (obj.optBoolean("enabled", false)) {
                                startAudioCapture(true)
                            } else {
                                stopAudioCapture()
                            }
                        }
                    }
                } catch (_: Exception) {}
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (sfuWebSocket === webSocket) sfuWebSocket = null
                // Mantener MediaCodec vivo y solo reconectar el WebSocket del SFU sin trabar la superficie
                if (isRunning && h264Active && sfuPort > 0) {
                    captureHandler?.postDelayed({
                        if (isRunning && h264Active && sfuWebSocket == null) {
                            connectSfuWebSocket()
                        }
                    }, 2000L)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (sfuWebSocket === webSocket) sfuWebSocket = null
                if (isRunning && h264Active && sfuPort > 0) {
                    captureHandler?.postDelayed({
                        if (isRunning && h264Active && sfuWebSocket == null) {
                            connectSfuWebSocket()
                        }
                    }, 2000L)
                }
            }
        })
    }

    private fun stopH264SfuStream() {
        h264Active = false
        // Detach VirtualDisplay surface BEFORE stopping/releasing MediaCodec so Android never wedges the display
        try {
            if (isRunning && imageReader != null) {
                virtualDisplay?.setSurface(imageReader!!.surface)
            } else {
                virtualDisplay?.setSurface(null)
            }
        } catch (_: Exception) {}
        try { sfuWebSocket?.close(1000, "stopped") } catch (_: Exception) {}
        sfuWebSocket = null
        try { videoEncoder?.stop() } catch (_: Exception) {}
        try { videoEncoder?.release() } catch (_: Exception) {}
        videoEncoder = null
        try { encoderSurface?.release() } catch (_: Exception) {}
        encoderSurface = null
        encoderThread = null
    }

    @SuppressLint("MissingPermission")
    private fun startAudioCapture(useSfuBinary: Boolean = false) {
        if (!isRunning) return
        if (audioStreaming) {
            if (audioUsingSfu == useSfuBinary) return
            stopAudioCapture()
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        val mp = mediaProjection ?: return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        try {
            audioUsingSfu = useSfuBinary
            val config = AudioPlaybackCaptureConfiguration.Builder(mp)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build()
            val sampleRate = if (useSfuBinary) 48000 else 16000
            val format = AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(sampleRate)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                .build()
            val minBuf = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val rec = AudioRecord.Builder()
                .setAudioFormat(format)
                .setBufferSizeInBytes(max(minBuf, if (useSfuBinary) 7680 else 4096))
                .setAudioPlaybackCaptureConfig(config)
                .build()
            if (rec.state != AudioRecord.STATE_INITIALIZED) {
                rec.release()
                return
            }
            audioRecord = rec
            audioStreaming = true
            rec.startRecording()
            audioThread = Thread {
                val chunkBytes = if (useSfuBinary) 960 * 2 else 640 * 2 // 20ms @ 48kHz or 40ms @ 16kHz
                val buf = ByteArray(chunkBytes)
                try {
                    while (audioStreaming && isRunning) {
                        val read = rec.read(buf, 0, buf.size)
                        if (read > 0) {
                            if (useSfuBinary) {
                                val sws = sfuWebSocket
                                if (sws != null && sws.queueSize() < 120_000L && read == chunkBytes) {
                                    val pkt = ByteArray(5 + read)
                                    pkt[0] = 0x02
                                    val ts = (System.currentTimeMillis() - streamStartMs).toInt()
                                    pkt[1] = ((ts ushr 24) and 0xFF).toByte()
                                    pkt[2] = ((ts ushr 16) and 0xFF).toByte()
                                    pkt[3] = ((ts ushr 8) and 0xFF).toByte()
                                    pkt[4] = (ts and 0xFF).toByte()
                                    System.arraycopy(buf, 0, pkt, 5, read)
                                    sws.send(pkt.toByteString(0, pkt.size))
                                }
                            } else {
                                val ws = webSocket
                                if (ws != null && ws.queueSize() < MAX_WS_QUEUE_BYTES) {
                                    val slice = if (read == buf.size) buf else buf.copyOf(read)
                                    val b64 = Base64.encodeToString(slice, Base64.NO_WRAP)
                                    val msg = JSONObject().apply {
                                        put("type", "audio")
                                        put("sample_rate", sampleRate)
                                        put("channels", 1)
                                        put("data", b64)
                                    }.toString()
                                    ws.send(msg)
                                }
                            }
                        }
                    }
                } catch (_: Exception) {
                }
            }.apply {
                isDaemon = true
                start()
            }
        } catch (_: Exception) {
            stopAudioCapture()
        }
    }

    private fun stopAudioCapture() {
        audioStreaming = false
        try { audioRecord?.stop() } catch (_: Exception) {}
        try { audioRecord?.release() } catch (_: Exception) {}
        audioRecord = null
        audioThread = null
    }

    private fun notifyState(status: String, running: Boolean) {
        currentStatus = status
        onStatusChanged?.invoke(status, running)
    }

    private fun stopSharing() {
        sessionGen.incrementAndGet()
        isRunning = false
        sfuPort = 0
        sfuToken = ""
        lastEncodedFrameAt = 0L
        unregisterScreenReceiver()
        releaseLocks()
        stopAudioCapture()
        stopH264SfuStream()
        try {
            displayListener?.let { displayManager?.unregisterDisplayListener(it) }
        } catch (_: Exception) {}
        displayListener = null
        displayManager = null
        try { webSocket?.close(1000, "stopped") } catch (_: Exception) {}
        webSocket = null
        try { wsClient?.dispatcher?.executorService?.shutdown() } catch (_: Exception) {}
        wsClient = null
        try { virtualDisplay?.release() } catch (_: Exception) {}
        virtualDisplay = null
        try { imageReader?.close() } catch (_: Exception) {}
        imageReader = null
        try { projCallback?.let { mediaProjection?.unregisterCallback(it) } } catch (_: Exception) {}
        projCallback = null
        try { mediaProjection?.stop() } catch (_: Exception) {}
        mediaProjection = null
        try { captureThread?.quitSafely() } catch (_: Exception) {}
        captureThread = null
        captureHandler = null
        notifyState("idle", false)
    }

    override fun onDestroy() {
        stopSharing()
        super.onDestroy()
    }
}
