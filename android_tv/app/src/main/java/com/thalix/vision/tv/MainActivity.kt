package com.thalix.vision.tv

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import android.text.InputType
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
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

    private val prefs by lazy { getSharedPreferences("thalix_tv_prefs", MODE_PRIVATE) }
    private val defaultPort = 8080

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        if (!prefs.getBoolean("remember_tv", false)) {
            CookieManager.getInstance().removeAllCookies(null)
            CookieManager.getInstance().flush()
        }

        val root = android.widget.FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#09090b"))
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#09090b"))
            isFocusable = true
            isFocusableInTouchMode = true
            webChromeClient = object : WebChromeClient() {
                override fun getDefaultVideoPoster(): android.graphics.Bitmap {
                    return android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888)
                }
            }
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
                fun openNetworkSetup() {
                    runOnUiThread {
                        showSetupDialog("Configura la IP y puerto del servidor Thalix Vision.")
                    }
                }

                @JavascriptInterface
                fun getRememberAccess(): Boolean = prefs.getBoolean("remember_tv", false)

                @JavascriptInterface
                fun setRememberAccess(remember: Boolean) {
                    val ed = prefs.edit().putBoolean("remember_tv", remember)
                    if (!remember) {
                        ed.remove("saved_tv_user")
                            .remove("saved_tv_pass")
                            .remove("saved_tv_token")
                            .remove("saved_tv_code")
                            .remove("saved_tv_name")
                    }
                    ed.commit()
                }

                @JavascriptInterface
                fun saveTvLogin(remember: Boolean, user: String, pass: String) {
                    val ed = prefs.edit().putBoolean("remember_tv", remember)
                    if (remember && user.isNotBlank() && pass.isNotEmpty()) {
                        ed.putString("saved_tv_user", user.trim())
                            .putString("saved_tv_pass", pass)
                    } else if (!remember) {
                        ed.remove("saved_tv_user")
                            .remove("saved_tv_pass")
                            .remove("saved_tv_token")
                            .remove("saved_tv_code")
                            .remove("saved_tv_name")
                    }
                    ed.commit()
                }

                @JavascriptInterface
                fun saveTvCredentials(remember: Boolean, token: String, code: String, name: String) {
                    val ed = prefs.edit().putBoolean("remember_tv", remember)
                    if (remember && token.isNotBlank()) {
                        ed.putString("saved_tv_token", token.trim())
                            .putString("saved_tv_code", code.trim())
                            .putString("saved_tv_name", name.trim())
                    } else if (!remember) {
                        ed.remove("saved_tv_token").remove("saved_tv_code").remove("saved_tv_name")
                    }
                    ed.commit()
                }

                @JavascriptInterface
                fun getTvToken(): String {
                    return if (prefs.getBoolean("remember_tv", false)) {
                        prefs.getString("saved_tv_token", "")?.trim().orEmpty()
                    } else {
                        ""
                    }
                }

                @JavascriptInterface
                fun getSavedTvInfo(): String {
                    val rem = prefs.getBoolean("remember_tv", false)
                    val obj = JSONObject()
                    obj.put("remember", rem)
                    obj.put("user", if (rem) (prefs.getString("saved_tv_user", "") ?: "") else "")
                    obj.put("pass", if (rem) (prefs.getString("saved_tv_pass", "") ?: "") else "")
                    obj.put("token", if (rem) (prefs.getString("saved_tv_token", "") ?: "") else "")
                    obj.put("code", if (rem) (prefs.getString("saved_tv_code", "") ?: "") else "")
                    obj.put("name", if (rem) (prefs.getString("saved_tv_name", "") ?: "") else "")
                    obj.put("server_ip", prefs.getString("server_ip", "") ?: "")
                    obj.put("server_port", prefs.getInt("server_port", defaultPort))
                    return obj.toString()
                }

                @JavascriptInterface
                fun clearTvCredentials() {
                    prefs.edit()
                        .putBoolean("remember_tv", false)
                        .remove("saved_tv_user")
                        .remove("saved_tv_pass")
                        .remove("saved_tv_token")
                        .remove("saved_tv_code")
                        .remove("saved_tv_name")
                        .commit()
                    runOnUiThread {
                        CookieManager.getInstance().removeAllCookies {
                            CookieManager.getInstance().flush()
                        }
                    }
                }

                @JavascriptInterface
                fun startNativeStream(host: String, udpPort: Int, pcId: String, pcName: String, audioEnabled: Boolean) {
                    runOnUiThread {
                        if (::nativePlayer.isInitialized) {
                            nativePlayer.start(host, udpPort, pcId, pcName, audioEnabled)
                        }
                    }
                }

                @JavascriptInterface
                fun stopNativeStream() {
                    runOnUiThread {
                        if (::nativePlayer.isInitialized) {
                            nativePlayer.stop()
                        }
                    }
                }

                @JavascriptInterface
                fun setNativeAudio(enabled: Boolean) {
                    if (::nativePlayer.isInitialized) {
                        nativePlayer.setAudioEnabled(enabled)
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
                            val apkFile = File(updDir, "Thalix_Vision_TV.apk")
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
            }, "ThalixAndroidTV")
        }

        val cookieMgr = CookieManager.getInstance()
        cookieMgr.setAcceptCookie(true)
        cookieMgr.setAcceptThirdPartyCookies(webView, true)

        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                CookieManager.getInstance().flush()
                loadingOverlay.visibility = View.GONE
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && request?.isForMainFrame == true) {
                    runOnUiThread {
                        showSetupDialog("No se pudo conectar al servidor. Verifica la IP o busca en la red.")
                    }
                }
            }

            @Deprecated("Deprecated in Java")
            override fun onReceivedError(
                view: WebView?,
                errorCode: Int,
                description: String?,
                failingUrl: String?
            ) {
                @Suppress("DEPRECATION")
                super.onReceivedError(view, errorCode, description, failingUrl)
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                    runOnUiThread {
                        showSetupDialog("No se pudo conectar al servidor. Verifica la IP o busca en la red.")
                    }
                }
            }
        }

        loadingOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#09090b"))
            val logoSize = (120 * resources.displayMetrics.density).toInt()
            val logoView = ImageView(this@MainActivity).apply {
                setImageResource(R.drawable.ic_launcher)
                scaleType = ImageView.ScaleType.FIT_CENTER
                layoutParams = LinearLayout.LayoutParams(logoSize, logoSize).apply {
                    bottomMargin = (18 * resources.displayMetrics.density).toInt()
                }
            }
            val brandText = TextView(this@MainActivity).apply {
                text = "Thalix Vision"
                setTextColor(Color.WHITE)
                textSize = 26f
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                setPadding(16, 0, 16, 20)
            }
            val prog = ProgressBar(this@MainActivity).apply {
                isIndeterminate = true
            }
            statusText = TextView(this@MainActivity).apply {
                text = "Buscando servidor Thalix Vision..."
                setTextColor(Color.parseColor("#a1a1aa"))
                textSize = 16f
                gravity = Gravity.CENTER
                setPadding(32, 18, 32, 16)
            }
            addView(logoView)
            addView(brandText)
            addView(prog)
            addView(statusText)
        }

        nativePlayer = NativeStreamPlayer(this)
        root.addView(webView)
        root.addView(nativePlayer.containerView)
        root.addView(loadingOverlay)
        setContentView(root)
        enableFullscreen()

        CookieManager.getInstance().removeAllCookies {
            CookieManager.getInstance().flush()
            runOnUiThread { connectOrDiscover() }
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) enableFullscreen()
    }

    private fun enableFullscreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.insetsController?.let { ctrl ->
                ctrl.hide(WindowInsets.Type.statusBars() or WindowInsets.Type.navigationBars())
                ctrl.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    or View.SYSTEM_UI_FLAG_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                )
        }
    }

    private fun connectOrDiscover() {
        loadingOverlay.visibility = View.VISIBLE
        statusText.text = "Conectando con Thalix Vision..."
        val savedIp = prefs.getString("server_ip", "")?.trim().orEmpty()
        val savedPort = prefs.getInt("server_port", defaultPort)

        Thread {
            if (savedIp.isNotEmpty() && isThalixServerAlive(savedIp, savedPort)) {
                openServer(savedIp, savedPort)
                return@Thread
            }
            runOnUiThread { statusText.text = "Buscando PC Servidor en la red local..." }
            val discovered = discoverLanServer(savedPort)
            if (discovered != null) {
                prefs.edit().putString("server_ip", discovered).putInt("server_port", savedPort).commit()
                openServer(discovered, savedPort)
            } else {
                runOnUiThread {
                    loadingOverlay.visibility = View.GONE
                    showSetupDialog("No se encontró un servidor Thalix Vision activo automáticamente.")
                }
            }
        }.start()
    }

    private fun loginTvAndInjectCookie(ip: String, port: Int, user: String, pass: String): Boolean {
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
                put("device_id", "android-tv")
            }.toString()
            conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            if (conn.responseCode == 200) {
                val body = conn.inputStream.bufferedReader().readText()
                val json = JSONObject(body)
                val token = json.optString("token", "")
                if (json.optBoolean("ok", false) && token.isNotBlank()) {
                    val cm = CookieManager.getInstance()
                    cm.setAcceptCookie(true)
                    cm.setCookie("http://$ip:$port", "thalix_session=$token; Path=/; Max-Age=2592000; SameSite=Lax")
                    cm.flush()
                    return true
                }
            }
            false
        } catch (_: Exception) {
            false
        }
    }

    private fun openServer(ip: String, port: Int) {
        val url = "http://$ip:$port/tv"
        runOnUiThread {
            webView.loadUrl(url)
            webView.requestFocus()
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
            hint = "IP del Servidor (ej: 192.168.0.109)"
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
            .setTitle("Thalix Vision TV — Servidor")
            .setView(box)
            .setPositiveButton("Conectar") { _, _ ->
                val ip = ipInput.text.toString().trim()
                val port = portInput.text.toString().trim().toIntOrNull() ?: defaultPort
                if (ip.isNotEmpty()) {
                    prefs.edit().putString("server_ip", ip).putInt("server_port", port).commit()
                    loadingOverlay.visibility = View.VISIBLE
                    statusText.text = "Conectando a $ip:$port..."
                    openServer(ip, port)
                }
            }
            .setNeutralButton("Buscar en red") { _, _ ->
                prefs.edit().remove("server_ip").commit()
                connectOrDiscover()
            }
            .setNegativeButton("Cerrar", null)
            .show()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (::nativePlayer.isInitialized && nativePlayer.isActive) {
            if (keyCode == KeyEvent.KEYCODE_BACK || keyCode == KeyEvent.KEYCODE_DPAD_CENTER || keyCode == KeyEvent.KEYCODE_ENTER) {
                nativePlayer.stop()
                webView.evaluateJavascript("window.__thalixNativeBack && window.__thalixNativeBack();", null)
                return true
            }
            if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_SETTINGS) {
                nativePlayer.stop()
                webView.evaluateJavascript("window.__thalixToggleTvDrawer && window.__thalixToggleTvDrawer();", null)
                return true
            }
        }
        if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_SETTINGS) {
            webView.evaluateJavascript("window.__thalixToggleTvDrawer && window.__thalixToggleTvDrawer();", null)
            return true
        }
        if (keyCode == KeyEvent.KEYCODE_BACK && event?.isLongPress == true) {
            showSetupDialog("Configura la IP y puerto de la PC Servidor Principal.")
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    private lateinit var nativePlayer: NativeStreamPlayer
    private var pendingInstallApk: File? = null

    private fun launchApkInstaller(apkFile: File) {
        try {
            val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", apkFile)
            } else {
                Uri.fromFile(apkFile)
            }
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

    override fun onPause() {
        if (::nativePlayer.isInitialized) nativePlayer.stop()
        super.onPause()
    }

    override fun onDestroy() {
        if (::nativePlayer.isInitialized) nativePlayer.stop()
        CookieManager.getInstance().flush()
        super.onDestroy()
    }
}
