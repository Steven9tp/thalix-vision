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
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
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
        private const val TARGET_FRAME_MS = 45L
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

    private val encoderLock = Any()
    private val sessionGen = AtomicLong(0L)
    private val sfuGen = AtomicLong(0L)
    private val sfuConnected = AtomicBoolean(false)

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .pingInterval(15, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build()
    }

    private var mediaProjection: MediaProjection? = null
    private var projCallback: MediaProjection.Callback? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null
    private var displayManager: DisplayManager? = null
    private var displayListener: DisplayManager.DisplayListener? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var screenReceiver: BroadcastReceiver? = null

    private var webSocket: WebSocket? = null
    private var sfuWebSocket: WebSocket? = null
    private var sfuPort: Int = 0
    private var sfuToken: String = ""
    @Volatile private var sfuUdpSocket: java.net.DatagramSocket? = null
    @Volatile private var sfuUdpAddr: java.net.InetAddress? = null
    @Volatile private var sfuUdpPort: Int = 0
    @Volatile private var sfuUdpKey: Long = 0L
    private val udpFrameSeq = AtomicLong(1L)

    @Volatile private var videoEncoder: MediaCodec? = null
    private var encoderSurface: Surface? = null
    private var encoderThread: Thread? = null
    @Volatile private var h264Active: Boolean = false
    @Volatile private var lastRealCodecFrameAt: Long = 0L
    @Volatile private var lastSentVideoAt: Long = 0L
    @Volatile private var cachedSpsPps: ByteArray? = null
    @Volatile private var lastKeyframePayload: ByteArray? = null
    @Volatile private var announcedReadyForSfu: Long = 0L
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
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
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
            startOrSwapH264Stream(encW, encH, newDpi)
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
        } catch (_: Exception) {}
        try { oldReader?.close() } catch (_: Exception) {}
    }

    private fun startProjectionAndStream(resultCode: Int, resultData: Intent) {
        stopSharing(notifyIdle = false)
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

    private fun switchToJpegFallback() {
        if (!isRunning) return
        val mp = mediaProjection ?: return
        val (w, h, dpi) = computeCaptureSize()
        captureWidth = w
        captureHeight = h
        captureDpi = dpi
        val oldReader = imageReader
        val newReader = createImageReaderForSize(w, h)
        imageReader = newReader
        val surf = newReader.surface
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
        try { oldReader?.close() } catch (_: Exception) {}
        stopH264SfuStream()
        try {
            webSocket?.send(JSONObject().apply {
                put("type", "webrtc_ready")
                put("ready", false)
            }.toString())
        } catch (_: Exception) {}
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
                    val gen = sessionGen.get()
                    captureHandler?.postDelayed({
                        if (!isRunning || sessionGen.get() != gen) return@postDelayed
                        if (webSocket == null) {
                            connectWebSocket()
                        }
                        if (h264Active && videoEncoder != null) {
                            val before = lastRealCodecFrameAt
                            val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                            try { videoEncoder?.setParameters(b) } catch (_: Exception) {}
                            if (sfuWebSocket == null && sfuPort > 0) {
                                connectSfuWebSocket()
                            }
                            captureHandler?.postDelayed({
                                if (!isRunning || sessionGen.get() != gen || !h264Active) return@postDelayed
                                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                                if (pm.isInteractive && lastRealCodecFrameAt == before && sfuPort > 0 && currentStatus == "accepted") {
                                    val (w, h, dpi) = computeCaptureSize()
                                    startOrSwapH264Stream(w, h, dpi)
                                }
                            }, 2500L)
                        } else if (sfuPort > 0 && currentStatus == "accepted") {
                            val (w, h, dpi) = computeCaptureSize()
                            startOrSwapH264Stream(w, h, dpi)
                        }
                    }, 500L)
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
        try { webSocket?.close(1000, "reconnect") } catch (_: Exception) {}
        val req = Request.Builder().url("ws://$serverIp:$serverPort/ws/agent").build()
        webSocket = httpClient.newWebSocket(req, object : WebSocketListener() {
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
                                captureHandler?.post {
                                    if (sessionGen.get() != gen) return@post
                                    if (!h264Active) {
                                        val (w, h, dpi) = computeCaptureSize()
                                        startOrSwapH264Stream(w, h, dpi)
                                    } else if (sfuWebSocket == null || !sfuConnected.get()) {
                                        connectSfuWebSocket()
                                    }
                                }
                            } else {
                                captureHandler?.post { if (sessionGen.get() == gen) switchToJpegFallback() }
                            }
                        } else {
                            captureHandler?.post { if (sessionGen.get() == gen) stopH264SfuStream() }
                        }
                        if (st == "rejected" || st == "token_required") {
                            stopSharing()
                            stopSelf()
                        }
                    } else if (mtype == "audio_control") {
                        if (sfuPort <= 0 && !h264Active) {
                            if (obj.optBoolean("enabled", false)) {
                                startAudioCapture(false)
                            } else {
                                stopAudioCapture()
                            }
                        }
                    }
                } catch (_: Exception) {}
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

    private fun hasAnnexBStartCode(data: ByteArray): Boolean {
        if (data.size >= 4 && data[0] == 0.toByte() && data[1] == 0.toByte() && data[2] == 0.toByte() && data[3] == 1.toByte()) return true
        if (data.size >= 3 && data[0] == 0.toByte() && data[1] == 0.toByte() && data[2] == 1.toByte()) return true
        return false
    }

    private fun ensureAnnexB(data: ByteArray): ByteArray {
        if (data.isEmpty() || hasAnnexBStartCode(data)) return data
        // Check if 4-byte AVCC length-prefixed
        if (data.size > 4) {
            val len = ((data[0].toInt() and 0xFF) shl 24) or
                ((data[1].toInt() and 0xFF) shl 16) or
                ((data[2].toInt() and 0xFF) shl 8) or
                (data[3].toInt() and 0xFF)
            if (len > 0 && len + 4 <= data.size) {
                val out = ByteArrayOutputStream(data.size + 8)
                var pos = 0
                var ok = true
                while (pos + 4 <= data.size) {
                    val nl = ((data[pos].toInt() and 0xFF) shl 24) or
                        ((data[pos + 1].toInt() and 0xFF) shl 16) or
                        ((data[pos + 2].toInt() and 0xFF) shl 8) or
                        (data[pos + 3].toInt() and 0xFF)
                    pos += 4
                    if (nl <= 0 || pos + nl > data.size) {
                        ok = false
                        break
                    }
                    out.write(byteArrayOf(0, 0, 0, 1))
                    out.write(data, pos, nl)
                    pos += nl
                }
                if (ok && pos == data.size) return out.toByteArray()
            }
        }
        val out = ByteArray(4 + data.size)
        out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1
        System.arraycopy(data, 0, out, 4, data.size)
        return out
    }

    private fun containsIdrNal(data: ByteArray): Boolean {
        var i = 0
        while (i + 4 < data.size) {
            if (data[i] == 0.toByte() && data[i + 1] == 0.toByte()) {
                val nalPos = if (data[i + 2] == 1.toByte()) i + 3
                else if (data[i + 2] == 0.toByte() && data[i + 3] == 1.toByte()) i + 4
                else { i++; continue }
                if (nalPos < data.size && (data[nalPos].toInt() and 0x1F) == 5) return true
                i = nalPos
            } else {
                i++
            }
        }
        return false
    }

    private fun containsSpsNal(data: ByteArray): Boolean {
        var i = 0
        while (i + 4 < data.size) {
            if (data[i] == 0.toByte() && data[i + 1] == 0.toByte()) {
                val nalPos = if (data[i + 2] == 1.toByte()) i + 3
                else if (data[i + 2] == 0.toByte() && data[i + 3] == 1.toByte()) i + 4
                else { i++; continue }
                if (nalPos < data.size && (data[nalPos].toInt() and 0x1F) == 7) return true
                i = nalPos
            } else {
                i++
            }
        }
        return false
    }

    private fun sendUdpMediaPacket(kind: Byte, tsMs: Int, payload: ByteArray): Boolean {
        val sock = sfuUdpSocket ?: return false
        val addr = sfuUdpAddr ?: return false
        val port = sfuUdpPort
        val ukey = sfuUdpKey
        if (port <= 0 || ukey == 0L || payload.isEmpty()) return false
        val totalFrags = ((payload.size + 1199) / 1200).coerceAtLeast(1)
        if (totalFrags > 512) return false
        val fid = udpFrameSeq.getAndIncrement().toInt()
        return try {
            var offset = 0
            for (idx in 0 until totalFrags) {
                val len = minOf(1200, payload.size - offset)
                val pkt = ByteArray(20 + len)
                pkt[0] = 0x54
                pkt[1] = 0x49
                pkt[2] = kind
                pkt[3] = 0
                val uk = ukey.toInt()
                pkt[4] = ((uk ushr 24) and 0xFF).toByte()
                pkt[5] = ((uk ushr 16) and 0xFF).toByte()
                pkt[6] = ((uk ushr 8) and 0xFF).toByte()
                pkt[7] = (uk and 0xFF).toByte()
                pkt[8] = ((fid ushr 24) and 0xFF).toByte()
                pkt[9] = ((fid ushr 16) and 0xFF).toByte()
                pkt[10] = ((fid ushr 8) and 0xFF).toByte()
                pkt[11] = (fid and 0xFF).toByte()
                pkt[12] = ((tsMs ushr 24) and 0xFF).toByte()
                pkt[13] = ((tsMs ushr 16) and 0xFF).toByte()
                pkt[14] = ((tsMs ushr 8) and 0xFF).toByte()
                pkt[15] = (tsMs and 0xFF).toByte()
                pkt[16] = ((idx ushr 8) and 0xFF).toByte()
                pkt[17] = (idx and 0xFF).toByte()
                pkt[18] = ((totalFrags ushr 8) and 0xFF).toByte()
                pkt[19] = (totalFrags and 0xFF).toByte()
                System.arraycopy(payload, offset, pkt, 20, len)
                sock.send(java.net.DatagramPacket(pkt, pkt.size, addr, port))
                offset += len
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun sendVideoPayloadToSfu(payload: ByteArray, mySfuGen: Long): Boolean {
        if (!sfuConnected.get() || sfuGen.get() != mySfuGen) return false
        val ts = (System.currentTimeMillis() - streamStartMs).toInt()
        val sent = if (sfuUdpKey != 0L && sfuUdpSocket != null) {
            sendUdpMediaPacket(0x01, ts, payload)
        } else {
            val ws = sfuWebSocket ?: return false
            val isKey = payload.size > 4 && containsSpsNal(payload)
            val maxQueue = if (isKey) 96_000L else 32_000L
            if (ws.queueSize() >= maxQueue) return false
            val pkt = ByteArray(5 + payload.size)
            pkt[0] = 0x01
            pkt[1] = ((ts ushr 24) and 0xFF).toByte()
            pkt[2] = ((ts ushr 16) and 0xFF).toByte()
            pkt[3] = ((ts ushr 8) and 0xFF).toByte()
            pkt[4] = (ts and 0xFF).toByte()
            System.arraycopy(payload, 0, pkt, 5, payload.size)
            ws.send(pkt.toByteString(0, pkt.size))
        }
        if (sent) {
            lastSentVideoAt = System.currentTimeMillis()
            if (announcedReadyForSfu != mySfuGen) {
                announcedReadyForSfu = mySfuGen
                val gen = sessionGen.get()
                captureHandler?.postDelayed({
                    if (isRunning && h264Active && sessionGen.get() == gen && sfuGen.get() == mySfuGen) {
                        try {
                            webSocket?.send(JSONObject().apply {
                                put("type", "webrtc_ready")
                                put("ready", true)
                            }.toString())
                        } catch (_: Exception) {}
                    }
                }, 250L)
            }
        }
        return sent
    }

    private fun startOrSwapH264Stream(encW: Int, encH: Int, dpi: Int) {
        synchronized(encoderLock) {
            if (!isRunning || sfuPort <= 0) return
            val mp = mediaProjection ?: return
            try {
                captureWidth = encW
                captureHeight = encH
                captureDpi = dpi

                val fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, encW, encH).apply {
                    setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                    setInteger(MediaFormat.KEY_BIT_RATE, 1_200_000)
                    setInteger(MediaFormat.KEY_FRAME_RATE, 25)
                    setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
                    setInteger(MediaFormat.KEY_PRIORITY, 0)
                    setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 250_000L)
                    try {
                        setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
                        setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel31)
                    } catch (_: Exception) {}
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
                        try { setFloat("max-fps-to-encoder", 25f) } catch (_: Exception) {}
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        try { setInteger(MediaFormat.KEY_LATENCY, 0) } catch (_: Exception) {}
                    }
                    try { setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR) } catch (_: Exception) {}
                }
                val newCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
                newCodec.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                val newSurf = newCodec.createInputSurface()
                newCodec.start()

                // Swap atómico de Surface (NUNCA pasar null mientras está transmitiendo)
                if (virtualDisplay == null) {
                    virtualDisplay = mp.createVirtualDisplay(
                        "ThalixVisionMobile",
                        encW, encH, dpi,
                        DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                        newSurf, null, captureHandler
                    )
                } else {
                    try { virtualDisplay?.resize(encW, encH, dpi) } catch (_: Exception) {}
                    try { virtualDisplay?.setSurface(newSurf) } catch (_: Exception) {}
                }

                // Cerrar y esperar al hilo del codec anterior (el hilo viejo libera su propio codec en finally)
                val oldThread = encoderThread
                if (oldThread != null && oldThread.isAlive) {
                    h264Active = false
                    try { oldThread.join(1000L) } catch (_: Exception) {}
                }

                videoEncoder = newCodec
                encoderSurface = newSurf
                cachedSpsPps = null
                lastKeyframePayload = null
                streamStartMs = System.currentTimeMillis()
                lastRealCodecFrameAt = 0L
                lastSentVideoAt = 0L
                h264Active = true

                if (sfuWebSocket == null || !sfuConnected.get()) {
                    connectSfuWebSocket()
                }

                val mySessionGen = sessionGen.get()
                val startMark = streamStartMs
                captureHandler?.postDelayed({
                    val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                    if (isRunning && h264Active && sessionGen.get() == mySessionGen && streamStartMs == startMark && lastRealCodecFrameAt == 0L && pm.isInteractive) {
                        switchToJpegFallback()
                    }
                }, 4000L)

                val codecRef = newCodec
                val surfRef = newSurf
                encoderThread = Thread {
                    val info = MediaCodec.BufferInfo()
                    var lastKfReq = System.currentTimeMillis()
                    var lastHb = System.currentTimeMillis()
                    try {
                        while (h264Active && isRunning && videoEncoder === codecRef) {
                            val nowLoop = System.currentTimeMillis()
                            if (nowLoop - lastKfReq >= 2000L) {
                                lastKfReq = nowLoop
                                val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                                try { codecRef.setParameters(b) } catch (_: Exception) {}
                            }
                            if (nowLoop - lastHb >= 4000L) {
                                lastHb = nowLoop
                                try { webSocket?.send(JSONObject().apply { put("type", "heartbeat") }.toString()) } catch (_: Exception) {}
                            }
                            // Keepalive de pantalla estática: reenviar último keyframe cada 1.5s para evitar freezes o timeouts
                            val curSfuGen = sfuGen.get()
                            if (sfuConnected.get() && (nowLoop - lastSentVideoAt) >= 1500L) {
                                val kf = lastKeyframePayload
                                if (kf != null) {
                                    sendVideoPayloadToSfu(kf, curSfuGen)
                                }
                            }

                            val idx = codecRef.dequeueOutputBuffer(info, 25_000L)
                            if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                                try {
                                    val outFmt = codecRef.outputFormat
                                    val csd0 = outFmt.getByteBuffer("csd-0")
                                    val csd1 = outFmt.getByteBuffer("csd-1")
                                    val baos = ByteArrayOutputStream()
                                    if (csd0 != null) {
                                        val dup = csd0.duplicate()
                                        val arr = ByteArray(dup.remaining())
                                        dup.get(arr)
                                        baos.write(ensureAnnexB(arr))
                                    }
                                    if (csd1 != null) {
                                        val dup = csd1.duplicate()
                                        val arr = ByteArray(dup.remaining())
                                        dup.get(arr)
                                        baos.write(ensureAnnexB(arr))
                                    }
                                    if (baos.size() > 0) cachedSpsPps = baos.toByteArray()
                                } catch (_: Exception) {}
                            } else if (idx >= 0) {
                                val outBuf: ByteBuffer? = codecRef.getOutputBuffer(idx)
                                if (outBuf != null && info.size > 0) {
                                    outBuf.position(info.offset)
                                    outBuf.limit(info.offset + info.size)
                                    val raw = ByteArray(info.size)
                                    outBuf.get(raw)
                                    val data = ensureAnnexB(raw)
                                    if ((info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                                        cachedSpsPps = data
                                    } else {
                                        lastRealCodecFrameAt = System.currentTimeMillis()
                                        val isKey = ((info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0) || containsIdrNal(data)
                                        val sps = if (isKey && !containsSpsNal(data)) cachedSpsPps else null
                                        val payload = if (sps != null) {
                                            ByteArray(sps.size + data.size).also {
                                                System.arraycopy(sps, 0, it, 0, sps.size)
                                                System.arraycopy(data, 0, it, sps.size, data.size)
                                            }
                                        } else {
                                            data
                                        }
                                        if (isKey) {
                                            lastKeyframePayload = payload
                                        }
                                        sendVideoPayloadToSfu(payload, sfuGen.get())
                                    }
                                }
                                codecRef.releaseOutputBuffer(idx, false)
                            }
                        }
                    } catch (_: Exception) {
                        if (isRunning && h264Active && videoEncoder === codecRef) {
                            captureHandler?.post { switchToJpegFallback() }
                        }
                    } finally {
                        try { codecRef.stop() } catch (_: Exception) {}
                        try { codecRef.release() } catch (_: Exception) {}
                        try { surfRef.release() } catch (_: Exception) {}
                    }
                }.apply {
                    isDaemon = true
                    start()
                }
            } catch (_: Exception) {
                switchToJpegFallback()
            }
        }
    }

    private fun connectSfuWebSocket() {
        if (!isRunning || !h264Active || sfuPort <= 0) return
        val mySessionGen = sessionGen.get()
        val mySfuGen = sfuGen.incrementAndGet()
        sfuConnected.set(false)
        try { sfuWebSocket?.close(1000, "reconnect") } catch (_: Exception) {}
        sfuWebSocket = null

        val url = buildString {
            append("ws://").append(serverIp).append(":").append(sfuPort)
            append("/ingest/").append(pcId)
            if (sfuToken.isNotBlank()) append("?token=").append(sfuToken)
        }
        val req = Request.Builder().url(url).build()
        sfuWebSocket = httpClient.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (sessionGen.get() != mySessionGen || sfuGen.get() != mySfuGen) {
                    try { webSocket.close(1000, "stale") } catch (_: Exception) {}
                    return
                }
                sfuConnected.set(true)
                val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                try { videoEncoder?.setParameters(b) } catch (_: Exception) {}
                val kf = lastKeyframePayload
                if (kf != null) {
                    sendVideoPayloadToSfu(kf, mySfuGen)
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (sessionGen.get() != mySessionGen || sfuGen.get() != mySfuGen) return
                try {
                    val obj = JSONObject(text)
                    when (obj.optString("type")) {
                        "keyframe" -> {
                            val b = Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }
                            try { videoEncoder?.setParameters(b) } catch (_: Exception) {}
                            val kf = lastKeyframePayload
                            if (kf != null) sendVideoPayloadToSfu(kf, mySfuGen)
                        }
                        "udp_ready" -> {
                            val uport = obj.optInt("udp_port", 0)
                            val ukey = obj.optLong("udp_key", 0L)
                            if (uport > 0 && ukey != 0L && serverIp.isNotBlank()) {
                                Thread {
                                    try {
                                        val addr = java.net.InetAddress.getByName(serverIp)
                                        if (sfuUdpSocket == null) {
                                            sfuUdpSocket = java.net.DatagramSocket()
                                        }
                                        sfuUdpAddr = addr
                                        sfuUdpPort = uport
                                        sfuUdpKey = ukey
                                    } catch (_: Exception) {}
                                }.start()
                            }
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
                if (sessionGen.get() != mySessionGen || sfuGen.get() != mySfuGen) return
                sfuConnected.set(false)
                if (sfuWebSocket === webSocket) sfuWebSocket = null
                if (isRunning && h264Active && sfuPort > 0) {
                    captureHandler?.postDelayed({
                        if (isRunning && h264Active && sessionGen.get() == mySessionGen && sfuGen.get() == mySfuGen && sfuWebSocket == null) {
                            connectSfuWebSocket()
                        }
                    }, 1800L)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (sessionGen.get() != mySessionGen || sfuGen.get() != mySfuGen) return
                sfuConnected.set(false)
                if (sfuWebSocket === webSocket) sfuWebSocket = null
                if (isRunning && h264Active && sfuPort > 0) {
                    captureHandler?.postDelayed({
                        if (isRunning && h264Active && sessionGen.get() == mySessionGen && sfuGen.get() == mySfuGen && sfuWebSocket == null) {
                            connectSfuWebSocket()
                        }
                    }, 1800L)
                }
            }
        })
    }

    private fun stopH264SfuStream() {
        synchronized(encoderLock) {
            h264Active = false
            sfuGen.incrementAndGet()
            sfuConnected.set(false)
            announcedReadyForSfu = 0L
            try { sfuWebSocket?.close(1000, "stopped") } catch (_: Exception) {}
            sfuWebSocket = null
            val t = encoderThread
            encoderThread = null
            videoEncoder = null
            encoderSurface = null
            if (t != null && t !== Thread.currentThread() && t.isAlive) {
                try { t.join(1200L) } catch (_: Exception) {}
            }
            lastKeyframePayload = null
            cachedSpsPps = null
        }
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
            val sampleRate = if (useSfuBinary) 24000 else 16000
            val format = AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(sampleRate)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                .build()
            val minBuf = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val rec = AudioRecord.Builder()
                .setAudioFormat(format)
                .setBufferSizeInBytes(max(minBuf, if (useSfuBinary) 3840 else 4096))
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
                val chunkBytes = if (useSfuBinary) 480 * 2 else 640 * 2
                val buf = ByteArray(chunkBytes)
                try {
                    while (audioStreaming && isRunning) {
                        val read = rec.read(buf, 0, buf.size)
                        if (read > 0) {
                            if (useSfuBinary) {
                                val ts = (System.currentTimeMillis() - streamStartMs).toInt()
                                if (sfuConnected.get() && read == chunkBytes) {
                                    if (sfuUdpKey != 0L && sfuUdpSocket != null) {
                                        sendUdpMediaPacket(0x03, ts, buf)
                                    } else {
                                        val sws = sfuWebSocket
                                        if (sws != null && sws.queueSize() < 64_000L) {
                                            val pkt = ByteArray(5 + read)
                                            pkt[0] = 0x03
                                            pkt[1] = ((ts ushr 24) and 0xFF).toByte()
                                            pkt[2] = ((ts ushr 16) and 0xFF).toByte()
                                            pkt[3] = ((ts ushr 8) and 0xFF).toByte()
                                            pkt[4] = (ts and 0xFF).toByte()
                                            System.arraycopy(buf, 0, pkt, 5, read)
                                            sws.send(pkt.toByteString(0, pkt.size))
                                        }
                                    }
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
        val at = audioThread
        audioThread = null
        if (at != null && at !== Thread.currentThread() && at.isAlive) {
            try { at.join(600L) } catch (_: Exception) {}
        }
        try { audioRecord?.release() } catch (_: Exception) {}
        audioRecord = null
    }

    private fun notifyState(status: String, running: Boolean) {
        currentStatus = status
        onStatusChanged?.invoke(status, running)
    }

    private fun stopSharing(notifyIdle: Boolean = true) {
        sessionGen.incrementAndGet()
        isRunning = false
        sfuPort = 0
        sfuToken = ""
        lastRealCodecFrameAt = 0L
        lastSentVideoAt = 0L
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
        try { httpClient.dispatcher.cancelAll() } catch (_: Exception) {}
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
        if (notifyIdle) notifyState("idle", false)
    }

    override fun onDestroy() {
        stopSharing()
        try { httpClient.dispatcher.executorService.shutdown() } catch (_: Exception) {}
        super.onDestroy()
    }
}
