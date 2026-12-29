package com.thalix.vision.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.Future

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var loadingOverlay: LinearLayout
    private lateinit var statusText: TextView

    private val prefs by lazy { getSharedPreferences("thalix_mobile_prefs", MODE_PRIVATE) }
    private val defaultPort = 8080
    @Volatile private var pendingAuthUser: String = ""
    @Volatile private var pendingAuthPass: String = ""
    @Volatile private var pendingAuthRemember: Boolean = false
    @Volatile private var lastSessionUser: String = ""
    @Volatile private var lastSessionPass: String = ""

    private var pendingPcId: String = ""
    private var pendingPcName: String = "Celular"
    private var pendingDeviceToken: String = ""

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        launchMediaProjectionPrompt()
    }

    private val screenCaptureLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { res ->
        if (res.resultCode == Activity.RESULT_OK && res.data != null) {
            val webUri = try { Uri.parse(webView.url ?: "") } catch (_: Exception) { null }
            val liveHost = webUri?.host?.trim()?.takeIf { it.isNotEmpty() && webUri.scheme?.startsWith("http") == true }
            val livePort = if (liveHost != null && webUri.port in 1..65535) webUri.port else -1
            val ip = liveHost
                ?: prefs.getString("last_connected_ip", "")?.trim()?.ifBlank { null }
                ?: prefs.getString("server_ip", "")?.trim().orEmpty()
            val port = if (livePort > 0) livePort else prefs.getInt("server_port", defaultPort)
            val svcIntent = Intent(this, ScreenShareService::class.java).apply {
                action = ScreenShareService.ACTION_START
                putExtra(ScreenShareService.EXTRA_RESULT_CODE, res.resultCode)
                putExtra(ScreenShareService.EXTRA_RESULT_DATA, res.data)
                putExtra(ScreenShareService.EXTRA_SERVER_IP, ip)
                putExtra(ScreenShareService.EXTRA_SERVER_PORT, port)
                putExtra(ScreenShareService.EXTRA_PC_ID, pendingPcId)
                putExtra(ScreenShareService.EXTRA_PC_NAME, pendingPcName)
                putExtra(ScreenShareService.EXTRA_DEVICE_TOKEN, pendingDeviceToken)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svcIntent)
            } else {
                startService(svcIntent)
            }
        } else {
            pushShareStatusToWeb("cancelled", false)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#111111"))
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#e4e4e7"))
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                useWideViewPort = true
                loadWithOverviewMode = true
            }
            addJavascriptInterface(object {
                @JavascriptInterface
                fun isNativeSupported(): Boolean = true

                @JavascriptInterface
                fun isScreenSharing(): Boolean = ScreenShareService.isRunning

                @JavascriptInterface
                fun getShareStatus(): String = ScreenShareService.currentStatus

                @JavascriptInterface
                fun startScreenShare(pcId: String, name: String, deviceToken: String) {
                    runOnUiThread {
                        pendingPcId = pcId.trim()
                        pendingPcName = name.trim().ifBlank { "Celular" }
                        pendingDeviceToken = deviceToken.trim()
                        val perms = mutableListOf<String>()
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                            ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                        ) {
                            perms.add(Manifest.permission.POST_NOTIFICATIONS)
                        }
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
                            ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
                        ) {
                            perms.add(Manifest.permission.RECORD_AUDIO)
                        }
                        if (perms.isNotEmpty()) {
                            notifPermissionLauncher.launch(perms.toTypedArray())
                        } else {
                            launchMediaProjectionPrompt()
                        }
                    }
                }

                @JavascriptInterface
                fun stopScreenShare() {
                    runOnUiThread {
                        if (!ScreenShareService.isRunning) {
                            pushShareStatusToWeb("idle", false)
                            return@runOnUiThread
                        }
                        val stopIntent = Intent(this@MainActivity, ScreenShareService::class.java).apply {
                            action = ScreenShareService.ACTION_STOP
                        }
                        startService(stopIntent)
                    }
                }

                @JavascriptInterface
                fun openNetworkSetup() {
                    runOnUiThread {
                        showSetupDialog("Configura la IP y puerto del servidor Thalix Vision.")
                    }
                }

                @JavascriptInterface
                fun getSavedState(): String {
                    val rem = prefs.getBoolean("remember_creds", false)
                    val obj = JSONObject()
                    obj.put("remember", rem)
                    obj.put("user", if (rem) (prefs.getString("saved_user", "") ?: "") else "")
                    obj.put("pass", if (rem) (prefs.getString("saved_pass", "") ?: "") else "")
                    obj.put("server_ip", if (rem) (prefs.getString("server_ip", "") ?: "") else "")
                    obj.put("server_port", prefs.getInt("server_port", defaultPort))
                    obj.put("device_id", getOrCreateMobileDeviceId())
                    return obj.toString()
                }

                @JavascriptInterface
                fun discoverServerForEntry(port: Int) {
                    val targetPort = if (port in 1024..65535) port else defaultPort
                    Thread {
                        val found = discoverLanServer(targetPort)
                        runOnUiThread {
                            val safe = (found ?: "").replace("'", "")
                            webView.evaluateJavascript(
                                "window.__thalixEntryDiscovered && window.__thalixEntryDiscovered('$safe')",
                                null
                            )
                        }
                    }.start()
                }

                @JavascriptInterface
                fun savePrefsAndConnect(ip: String, port: Int, user: String, pass: String, remember: Boolean) {
                    val cleanIp = ip.trim()
                    val cleanPort = if (port in 1024..65535) port else defaultPort
                    val cleanUser = user.trim()
                    Thread {
                        val alive = cleanIp.isNotEmpty() && isThalixServerAlive(cleanIp, cleanPort)
                        if (!alive) {
                            runOnUiThread {
                                webView.evaluateJavascript(
                                    "window.__thalixEntryError && window.__thalixEntryError('No se pudo conectar a $cleanIp:$cleanPort', false)",
                                    null
                                )
                            }
                            return@Thread
                        }
                        val (authOk, authErr) = loginAndInjectCookie(cleanIp, cleanPort, cleanUser, pass)
                        runOnUiThread {
                            if (!authOk) {
                                val safeErr = authErr.replace("'", "\\'").replace("\n", " ")
                                webView.evaluateJavascript(
                                    "window.__thalixEntryError && window.__thalixEntryError('$safeErr', true)",
                                    null
                                )
                                return@runOnUiThread
                            }
                            pendingAuthUser = ""
                            pendingAuthPass = ""
                            pendingAuthRemember = remember
                            lastSessionUser = cleanUser
                            lastSessionPass = pass
                            val ed = prefs.edit()
                                .putBoolean("remember_creds", remember)
                                .putInt("server_port", cleanPort)
                                .putString("last_connected_ip", cleanIp)
                            if (remember) {
                                ed.putString("saved_user", cleanUser)
                                    .putString("saved_pass", pass)
                                    .putString("server_ip", cleanIp)
                            } else {
                                ed.remove("saved_user").remove("saved_pass").remove("server_ip")
                            }
                            ed.commit()
                            openServer(cleanIp, cleanPort)
                        }
                    }.start()
                }

                @JavascriptInterface
                fun consumePendingAuth(): String {
                    val obj = JSONObject()
                    obj.put("user", pendingAuthUser)
                    obj.put("pass", pendingAuthPass)
                    obj.put("remember", pendingAuthRemember)
                    pendingAuthUser = ""
                    pendingAuthPass = ""
                    return obj.toString()
                }

                @JavascriptInterface
                fun setRememberCredentials(remember: Boolean, user: String, pass: String) {
                    val ed = prefs.edit().putBoolean("remember_creds", remember)
                    if (remember) {
                        val effUser = user.trim().ifBlank { lastSessionUser }
                        val effPass = pass.ifEmpty { lastSessionPass }
                        val effIp = prefs.getString("server_ip", "")?.trim()?.ifBlank { null }
                            ?: prefs.getString("last_connected_ip", "")?.trim().orEmpty()
                        if (effUser.isNotBlank()) ed.putString("saved_user", effUser)
                        if (effPass.isNotEmpty()) ed.putString("saved_pass", effPass)
                        if (effIp.isNotBlank()) ed.putString("server_ip", effIp)
                    } else {
                        ed.remove("saved_user").remove("saved_pass").remove("server_ip")
                    }
                    ed.commit()
                }

                @JavascriptInterface
                fun registerAccount(ip: String, port: Int, displayName: String, username: String, password: String) {
                    val cleanIp = ip.trim()
                    val cleanPort = if (port in 1024..65535) port else defaultPort
                    Thread {
                        try {
                            val url = URL("http://$cleanIp:$cleanPort/api/register")
                            val conn = (url.openConnection() as HttpURLConnection).apply {
                                connectTimeout = 4000
                                readTimeout = 5000
                                requestMethod = "POST"
                                doOutput = true
                                setRequestProperty("Content-Type", "application/json")
                            }
                            val body = JSONObject()
                                .put("display_name", displayName.trim())
                                .put("username", username.trim())
                                .put("password", password)
                                .toString()
                            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                            val code = conn.responseCode
                            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                            val raw = stream?.bufferedReader()?.readText().orEmpty()
                            conn.disconnect()
                            val j = try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
                            if (code in 200..299 && j.optBoolean("ok", false)) {
                                val msg = j.optString("message", "Solicitud enviada. Espera a que la PC Madre admita tu cuenta.")
                                val safe = JSONObject.quote(msg)
                                runOnUiThread {
                                    webView.evaluateJavascript("window.__thalixEntryRegistered && window.__thalixEntryRegistered($safe)", null)
                                }
                            } else {
                                val err = j.optString("detail", "No se pudo registrar la cuenta.")
                                val safe = JSONObject.quote(err)
                                runOnUiThread {
                                    webView.evaluateJavascript("window.__thalixEntryError && window.__thalixEntryError($safe, true)", null)
                                }
                            }
                        } catch (_: Exception) {
                            runOnUiThread {
                                webView.evaluateJavascript("window.__thalixEntryError && window.__thalixEntryError('No se pudo conectar al servidor.', false)", null)
                            }
                        }
                    }.start()
                }

                @JavascriptInterface
                fun setServerAddress(ip: String, port: Int) {
                    val cleanIp = ip.trim()
                    val cleanPort = if (port in 1024..65535) port else defaultPort
                    if (cleanIp.isEmpty()) return
                    Thread {
                        val alive = isThalixServerAlive(cleanIp, cleanPort)
                        if (!alive) {
                            runOnUiThread {
                                webView.evaluateJavascript(
                                    "window.__thalixEntryError && window.__thalixEntryError('Servidor no disponible en $cleanIp:$cleanPort', false)",
                                    null
                                )
                            }
                            return@Thread
                        }
                        val u = lastSessionUser.ifBlank { prefs.getString("saved_user", "") ?: "" }
                        val p = lastSessionPass.ifEmpty { prefs.getString("saved_pass", "") ?: "" }
                        val (authOk, _) = if (u.isNotBlank() && p.isNotEmpty()) {
                            loginAndInjectCookie(cleanIp, cleanPort, u, p)
                        } else {
                            Pair(false, "")
                        }
                        runOnUiThread {
                            val ed = prefs.edit()
                                .putInt("server_port", cleanPort)
                                .putString("last_connected_ip", cleanIp)
                            if (prefs.getBoolean("remember_creds", false)) {
                                ed.putString("server_ip", cleanIp)
                            }
                            ed.commit()
                            if (authOk) {
                                openServer(cleanIp, cleanPort)
                            } else {
                                loadingOverlay.visibility = View.GONE
                                webView.loadUrl("file:///android_asset/mobile_entry.html")
                            }
                        }
                    }.start()
                }

                @JavascriptInterface
                fun goToEntryScreen() {
                    lastSessionUser = ""
                    lastSessionPass = ""
                    runOnUiThread {
                        CookieManager.getInstance().removeAllCookies {
                            CookieManager.getInstance().flush()
                            runOnUiThread {
                                loadingOverlay.visibility = View.GONE
                                webView.loadUrl("file:///android_asset/mobile_entry.html")
                            }
                        }
                    }
                }

                @JavascriptInterface
                fun getAppVersion(): String {
                    return try {
                        packageManager.getPackageInfo(packageName, 0).versionName ?: "4.1.0"
                    } catch (_: Exception) {
                        "4.1.0"
                    }
                }

                @JavascriptInterface
                fun downloadAndInstallUpdate(downloadUrl: String) {
                    Thread {
                        try {
                            val updDir = File(cacheDir, "updates").apply { mkdirs() }
                            val apkFile = File(updDir, "Thalix_Vision_Movil.apk")
                            var currentUrl = URL(downloadUrl)
                            var conn: HttpURLConnection? = null
                            for (hop in 0 until 6) {
                                val c = (currentUrl.openConnection() as HttpURLConnection).apply {
                                    connectTimeout = 10000
                                    readTimeout = 90000
                                    requestMethod = "GET"
                                    instanceFollowRedirects = false
                                    setRequestProperty("User-Agent", "Thalix-Vision-Android/7.1")
                                }
                                val code = c.responseCode
                                if (code in listOf(301, 302, 303, 307, 308)) {
                                    val loc = c.getHeaderField("Location") ?: throw Exception("Empty redirect")
                                    c.disconnect()
                                    currentUrl = URL(currentUrl, loc)
                                    continue
                                }
                                conn = c
                                break
                            }
                            val finalConn = conn ?: throw Exception("Too many redirects")
                            if (finalConn.responseCode != 200) throw Exception("HTTP ${finalConn.responseCode}")
                            finalConn.inputStream.use { inp ->
                                apkFile.outputStream().use { out -> inp.copyTo(out) }
                            }
                            finalConn.disconnect()
                            runOnUiThread {
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
                                    pendingInstallApk = apkFile
                                    startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                                    return@runOnUiThread
                                }
                                launchApkInstaller(apkFile)
                            }
                        } catch (_: Exception) {
                            runOnUiThread {
                                webView.evaluateJavascript("window.__thalixUpdateError && window.__thalixUpdateError('Error descargando actualización');", null)
                            }
                        }
                    }.start()
                }
            }, "ThalixAndroidMobile")
        }

        ScreenShareService.onStatusChanged = { st, running ->
            pushShareStatusToWeb(st, running)
        }

        val cookieMgr = CookieManager.getInstance()
        cookieMgr.setAcceptCookie(true)
        cookieMgr.setAcceptThirdPartyCookies(webView, true)

        webView.webChromeClient = object : WebChromeClient() {
            override fun getDefaultVideoPoster(): android.graphics.Bitmap {
                return android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888)
            }
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    request.grant(request.resources)
                }
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                CookieManager.getInstance().flush()
                loadingOverlay.visibility = View.GONE
                pushShareStatusToWeb(ScreenShareService.currentStatus, ScreenShareService.isRunning)
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    runOnUiThread {
                        loadingOverlay.visibility = View.GONE
                        val url = request.url?.toString() ?: ""
                        if (!url.startsWith("file:///android_asset/")) {
                            webView.loadUrl("file:///android_asset/mobile_entry.html")
                        }
                    }
                }
            }
        }

        loadingOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#111111"))
            val logoSize = (110 * resources.displayMetrics.density).toInt()
            val logoView = ImageView(this@MainActivity).apply {
                setImageResource(R.drawable.ic_launcher)
                scaleType = ImageView.ScaleType.FIT_CENTER
                layoutParams = LinearLayout.LayoutParams(logoSize, logoSize).apply {
                    bottomMargin = (16 * resources.displayMetrics.density).toInt()
                }
            }
            val brandText = TextView(this@MainActivity).apply {
                text = "Thalix Vision"
                setTextColor(Color.WHITE)
                textSize = 24f
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                setPadding(16, 0, 16, 18)
            }
            val prog = ProgressBar(this@MainActivity).apply {
                isIndeterminate = true
            }
            statusText = TextView(this@MainActivity).apply {
                text = "Buscando servidor..."
                setTextColor(Color.parseColor("#a1a1aa"))
                textSize = 15f
                gravity = Gravity.CENTER
                setPadding(32, 16, 32, 16)
            }
            addView(logoView)
            addView(brandText)
            addView(prog)
            addView(statusText)
        }

        root.addView(webView)
        root.addView(loadingOverlay)
        setContentView(root)

        val rem = prefs.getBoolean("remember_creds", false)
        if (!rem) {
            prefs.edit().remove("saved_user").remove("saved_pass").commit()
        }
        // Siempre abre la pantalla de acceso (si "Guardar credenciales" está activo, pre-llena usuario y contraseña para solo pulsar Ingresar).
        CookieManager.getInstance().removeAllCookies {
            CookieManager.getInstance().flush()
            runOnUiThread {
                loadingOverlay.visibility = View.GONE
                webView.loadUrl("file:///android_asset/mobile_entry.html")
            }
        }
    }

    private fun launchMediaProjectionPrompt() {
        val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        screenCaptureLauncher.launch(mgr.createScreenCaptureIntent())
    }

    private fun pushShareStatusToWeb(status: String, running: Boolean) {
        val safeSt = status.replace("'", "")
        runOnUiThread {
            if (this::webView.isInitialized) {
                webView.evaluateJavascript(
                    "window.__thalixNativeShareStatus && window.__thalixNativeShareStatus('$safeSt', $running);",
                    null
                )
            }
        }
    }

    private fun connectOrDiscover() {
        loadingOverlay.visibility = View.VISIBLE
        statusText.text = "Conectando..."
        val savedIp = prefs.getString("server_ip", "")?.trim().orEmpty()
        val savedPort = prefs.getInt("server_port", defaultPort)

        Thread {
            if (savedIp.isNotEmpty() && isThalixServerAlive(savedIp, savedPort)) {
                openServer(savedIp, savedPort)
                return@Thread
            }
            runOnUiThread { statusText.text = "Buscando servidor en la red..." }
            val discovered = discoverLanServer(savedPort)
            if (discovered != null) {
                prefs.edit().putString("server_ip", discovered).putInt("server_port", savedPort).apply()
                openServer(discovered, savedPort)
            } else {
                runOnUiThread {
                    loadingOverlay.visibility = View.GONE
                    showSetupDialog("No se encontró el servidor en la red local.")
                }
            }
        }.start()
    }

    private fun getOrCreateMobileDeviceId(): String {
        val existing = prefs.getString("mobile_device_id", "")?.trim().orEmpty()
        if (existing.isNotEmpty()) return existing
        val created = "MOB-" + java.util.UUID.randomUUID().toString().replace("-", "").take(6).uppercase()
        prefs.edit().putString("mobile_device_id", created).apply()
        return created
    }

    private fun loginAndInjectCookie(ip: String, port: Int, user: String, pass: String): Pair<Boolean, String> {
        return try {
            val conn = (URL("http://$ip:$port/api/login").openConnection() as HttpURLConnection).apply {
                connectTimeout = 3000
                readTimeout = 3000
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
            val payload = JSONObject().apply {
                put("username", user)
                put("password", pass)
                put("device_id", getOrCreateMobileDeviceId())
            }.toString()
            conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader()?.readText().orEmpty()
            val json = try { JSONObject(body) } catch (_: Exception) { JSONObject() }
            if (code == 200 && json.optBoolean("ok", false)) {
                val token = json.optString("token", "")
                if (token.isNotBlank()) {
                    val cm = CookieManager.getInstance()
                    cm.setAcceptCookie(true)
                    cm.setCookie("http://$ip:$port", "thalix_session=$token; Path=/; Max-Age=2592000; SameSite=Lax")
                    cm.flush()
                    return Pair(true, "")
                }
            }
            val detail = json.optString("detail", "").ifBlank { "Usuario o contraseña incorrectos." }
            Pair(false, detail)
        } catch (_: Exception) {
            Pair(false, "Error de conexión con el servidor.")
        }
    }

    private fun openServer(ip: String, port: Int) {
        val url = "http://$ip:$port/mobile"
        runOnUiThread {
            webView.loadUrl(url)
        }
    }

    private fun isThalixServerAlive(ip: String, port: Int): Boolean {
        return try {
            Socket().use { sock ->
                sock.connect(InetSocketAddress(ip, port), 350)
            }
            val conn = (URL("http://$ip:$port/api/health").openConnection() as HttpURLConnection).apply {
                connectTimeout = 600
                readTimeout = 600
                requestMethod = "GET"
            }
            if (conn.responseCode == 200) {
                val body = conn.inputStream.bufferedReader().readText()
                val json = JSONObject(body)
                json.optBoolean("ok", false) && json.optString("service") == "Thalix Vision"
            } else {
                false
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun getLocalPrefix(): String? {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            while (interfaces.hasMoreElements()) {
                val iface = interfaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (!ip.startsWith("169.254.")) {
                            val parts = ip.split(".")
                            if (parts.size == 4) {
                                return "${parts[0]}.${parts[1]}.${parts[2]}"
                            }
                        }
                    }
                }
            }
        } catch (_: Exception) {
        }
        return null
    }

    private fun discoverUdpBeacon(): String? {
        return try {
            val sock = java.net.DatagramSocket().apply {
                broadcast = true
                soTimeout = 350
            }
            val msg = "THALIX_DISCOVER_V6".toByteArray(Charsets.UTF_8)
            val pkt = java.net.DatagramPacket(msg, msg.size, java.net.InetAddress.getByName("255.255.255.255"), 8084)
            sock.send(pkt)
            val buf = ByteArray(512)
            val resp = java.net.DatagramPacket(buf, buf.size)
            sock.receive(resp)
            val text = String(resp.data, 0, resp.length, Charsets.UTF_8)
            sock.close()
            if (text.contains("\"thalix\"")) resp.address.hostAddress else null
        } catch (_: Exception) {
            null
        }
    }

    private fun discoverLanServer(port: Int): String? {
        discoverUdpBeacon()?.let { return it }
        val prefix = getLocalPrefix() ?: return null
        val pool = Executors.newFixedThreadPool(48)
        val futures = mutableListOf<Future<String?>>()
        for (i in 1..254) {
            val candidate = "$prefix.$i"
            futures.add(pool.submit<String?> {
                if (isThalixServerAlive(candidate, port)) candidate else null
            })
        }
        var foundIp: String? = null
        for (f in futures) {
            val res = try { f.get() } catch (_: Exception) { null }
            if (res != null) {
                foundIp = res
                break
            }
        }
        pool.shutdownNow()
        return foundIp
    }

    private fun showSetupDialog(message: String) {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 28, 48, 12)
        }
        val msgView = TextView(this).apply {
            text = message
            textSize = 14f
            setPadding(0, 0, 0, 20)
        }
        val ipInput = EditText(this).apply {
            hint = "IP del Servidor (ej: 192.168.0.104)"
            setText(prefs.getString("server_ip", ""))
            setSingleLine(true)
        }
        val portInput = EditText(this).apply {
            hint = "Puerto (ej: 8080)"
            inputType = InputType.TYPE_CLASS_NUMBER
            setText(prefs.getInt("server_port", defaultPort).toString())
            setSingleLine(true)
        }
        box.addView(msgView)
        box.addView(ipInput)
        box.addView(portInput)

        AlertDialog.Builder(this)
            .setTitle("Thalix Vision — Servidor")
            .setView(box)
            .setPositiveButton("Conectar") { _, _ ->
                val ip = ipInput.text.toString().trim()
                val port = portInput.text.toString().trim().toIntOrNull() ?: defaultPort
                if (ip.isNotEmpty()) {
                    prefs.edit().putString("server_ip", ip).putInt("server_port", port).apply()
                    loadingOverlay.visibility = View.VISIBLE
                    statusText.text = "Conectando a $ip:$port..."
                    openServer(ip, port)
                }
            }
            .setNeutralButton("Buscar en red") { _, _ ->
                prefs.edit().remove("server_ip").apply()
                if (!prefs.getBoolean("remember_creds", false)) {
            CookieManager.getInstance().removeAllCookies(null)
            CookieManager.getInstance().flush()
            prefs.edit().remove("saved_user").remove("saved_pass").remove("server_ip").apply()
        }
        loadingOverlay.visibility = View.GONE
        webView.loadUrl("file:///android_asset/mobile_entry.html")
            }
            .setNegativeButton("Cerrar", null)
            .show()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        }
    }

    private var pendingInstallApk: File? = null

    private fun launchApkInstaller(apkFile: File) {
        try {
            val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", apkFile)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
        } catch (_: Exception) {
            webView.evaluateJavascript("window.__thalixUpdateError && window.__thalixUpdateError('No se pudo abrir el instalador');", null)
        }
    }

    override fun onResume() {
        super.onResume()
        val apk = pendingInstallApk
        if (apk != null && apk.exists() && (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls())) {
            pendingInstallApk = null
            launchApkInstaller(apk)
        }
    }

    override fun onDestroy() {
        pendingAuthUser = ""
        pendingAuthPass = ""
        lastSessionUser = ""
        lastSessionPass = ""
        ScreenShareService.onStatusChanged = null
        CookieManager.getInstance().flush()
        super.onDestroy()
    }
}
