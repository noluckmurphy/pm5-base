package net.noluck.ergtv

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

/**
 * Full-screen WebView showing the bundled display (tv/index.html) plus a
 * Bluetooth bridge, because Android WebView has no Web Bluetooth.
 * The page drives connect/disconnect through window.PM5Android and gets
 * data back through window.pm5native (lib/pm5-native.js).
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var link: PM5Link
    private lateinit var saver: WorkoutSaver
    private lateinit var plans: PlanStore
    private lateinit var updater: Updater
    private var wantConnection = false
    @Volatile private var keyTest = false

    private val assetLoader by lazy {
        WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AppLog.init(this)
        AppLog.i("lifecycle onCreate")
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        link = PM5Link(
            this,
            onState = { state, info ->
                val json = JSONObject(info as Map<*, *>).toString()
                js("window.pm5native && window.pm5native.onState(${q(state)}, ${q(json)})")
            },
            onPacket = { id, bytes ->
                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                runOnUiThread { js("window.pm5native && window.pm5native.onPacket('$id','$b64')") }
            },
        )

        saver = WorkoutSaver(this) { name, ok, msg ->
            runOnUiThread { js("window.ergtvSaved && window.ergtvSaved(${q(name)}, $ok, ${q(msg)})") }
        }

        plans = PlanStore(
            this,
            onFetched = { ok, text, sha, msg ->
                runOnUiThread { js("window.ergtvPlanFetched && window.ergtvPlanFetched($ok, ${q(text)}, ${q(sha)}, ${q(msg)})") }
            },
            onSaved = { ok, sha, conflict, msg ->
                runOnUiThread { js("window.ergtvPlanSaved && window.ergtvPlanSaved($ok, ${q(sha)}, $conflict, ${q(msg)})") }
            },
        )

        updater = Updater(this) { state, version, msg ->
            runOnUiThread { js("window.ergtvUpdate && window.ergtvUpdate(${q(state)}, ${q(version)}, ${q(msg)})") }
        }

        web = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            setBackgroundColor(0xFF050608.toInt())
            isFocusable = true
            isFocusableInTouchMode = true
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                    assetLoader.shouldInterceptRequest(request.url)
            }
            // Page console -> logcat, so a row can be read back with
            // `adb logcat -s ErgTV`.
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                    // [ergtv] state, split and ui lines also go to the file log; the
                    // 4/s status chatter stays in logcat only.
                    if ((m.message().startsWith("[ergtv]") && !m.message().startsWith("[ergtv] status")) || m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) AppLog.i("${m.messageLevel()} ${m.message()}")
                    else Log.i("ErgTV", "${m.messageLevel()} ${m.message()}")
                    return true
                }
            }
            addJavascriptInterface(Bridge(), "PM5Android")
        }
        setContentView(web)
        web.requestFocus()
        web.loadUrl("https://appassets.androidplatform.net/assets/web/tv/index.html?native=1")
        hideSystemUi()
        saver.flushDrafts()
    }

    private fun q(s: String) = JSONObject.quote(s)

    private fun js(code: String) {
        if (::web.isInitialized) web.evaluateJavascript(code, null)
    }

    inner class Bridge {
        @JavascriptInterface
        fun connect() = runOnUiThread {
            wantConnection = true
            if (hasPermissions()) link.start() else askPermissions()
        }

        @JavascriptInterface
        fun disconnect() = runOnUiThread {
            wantConnection = false
            link.stop()
        }

        @JavascriptInterface
        fun isConnected(): Boolean = link.isConnected

        @JavascriptInterface
        fun saveWorkout(name: String, json: String) = saver.save(name, json)

        @JavascriptInterface
        fun saveDraft(name: String, json: String) = saver.saveDraft(name, json)

        @JavascriptInterface
        fun recentWorkouts(limit: Int): String = try { saver.recent(limit) } catch (e: Exception) { "[]" }

        // The plan on the workout-logs branch (PlanStore): answers come back
        // on window.ergtvPlanFetched / window.ergtvPlanSaved.
        @JavascriptInterface
        fun planFetch() = plans.fetch()

        @JavascriptInterface
        fun planSave(json: String, sha: String, message: String) = plans.save(json, sha, message)

        // A newer build on the tv-latest release (Updater): the answer comes
        // back on window.ergtvUpdate. Installing always asks on screen first.
        @JavascriptInterface
        fun updateCheck() { updater.check() }

        @JavascriptInterface
        fun updateInstall() = runOnUiThread { updater.install() }

        // Button test (tv/keytest.js): while on, every key goes to the page by
        // name instead of doing its job.
        @JavascriptInterface
        fun keyTest(on: Boolean) { keyTest = on }

        @JavascriptInterface
        fun appVersion(): String = packageManager.getPackageInfo(packageName, 0).versionName ?: ""
    }

    private val neededPermissions: Array<String>
        get() = if (Build.VERSION.SDK_INT >= 31) {
            arrayOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
        } else {
            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)
        }

    private fun hasPermissions() =
        neededPermissions.all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    private fun askPermissions() = requestPermissions(neededPermissions, 1)

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (hasPermissions()) {
            if (wantConnection) link.start()
        } else {
            js("window.pm5native && window.pm5native.onState('error', ${q("{\"message\":\"Bluetooth permission was not granted\"}")})")
        }
    }

    override fun onResume() {
        super.onResume()
        AppLog.i("lifecycle onResume")
        hideSystemUi()
        if (wantConnection && hasPermissions()) link.start()
    }

    // Let go of the PM5 when the app isn't on screen, so ErgData or another
    // app can connect to it.
    override fun onPause() {
        super.onPause()
        AppLog.i("lifecycle onPause")
    }

    override fun onStop() {
        super.onStop()
        AppLog.i("lifecycle onStop")
        link.stop()
    }

    override fun onDestroy() {
        AppLog.i("lifecycle onDestroy")
        saver.flushDrafts()
        updater.close()
        link.stop()
        web.destroy()
        super.onDestroy()
    }

    // Back goes to the page first: it lights the page strip (tv/nav.js), and
    // only Back on the strip closes the app. The page answers through
    // window.ergtvBack(): true = it used the key, false = close.
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (keyTest && ::web.isInitialized) {
            // Back closes the test, so it reports on the way up: its key-up
            // must not reach the Back handling below.
            val report = if (event.keyCode == KeyEvent.KEYCODE_BACK) event.action == KeyEvent.ACTION_UP
                else event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0
            if (report) {
                val name = KeyEvent.keyCodeToString(event.keyCode)
                AppLog.i("button test: $name code=${event.keyCode} scan=${event.scanCode}")
                js("window.ergtvKey && window.ergtvKey(${q(name)})")
            }
            return when (event.keyCode) {
                KeyEvent.KEYCODE_VOLUME_UP, KeyEvent.KEYCODE_VOLUME_DOWN, KeyEvent.KEYCODE_VOLUME_MUTE -> super.dispatchKeyEvent(event)
                else -> true
            }
        }
        if (event.keyCode == KeyEvent.KEYCODE_BACK && ::web.isInitialized) {
            if (event.action == KeyEvent.ACTION_UP) {
                web.evaluateJavascript("(window.ergtvBack ? window.ergtvBack() : false)") { result ->
                    if (result != "true") {
                        AppLog.i("back: closing")
                        finish()
                    }
                }
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    @Suppress("DEPRECATION")
    private fun hideSystemUi() {
        window.decorView.systemUiVisibility = (View.SYSTEM_UI_FLAG_FULLSCREEN
            or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
            or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            or View.SYSTEM_UI_FLAG_LAYOUT_STABLE)
    }
}
