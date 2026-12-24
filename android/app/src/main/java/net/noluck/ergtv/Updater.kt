package net.noluck.ergtv

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Offers a newer build on the TV itself (#13). [check] reads the rolling
 * `tv-latest` release, which only master publishes, and compares the
 * `versionCode=N` that CI writes in its notes with this build. [install]
 * downloads the APK and hands it to Android's own installer, which always
 * asks before it replaces the app and refuses an APK signed with another key.
 *
 * Nothing happens without the remote: the page shows the offer on Setup,
 * before the first stroke, and OK starts [install].
 *
 * States on [onState]: available, working, permission, failed.
 */
class Updater(
    private val activity: Activity,
    private val onState: (state: String, version: String, msg: String) -> Unit,
) {
    companion object {
        private const val REPO = "noluckmurphy/pm5-base"
        private const val RELEASE = "https://api.github.com/repos/$REPO/releases/tags/tv-latest"
        private const val DOWNLOADS = "https://github.com/$REPO/releases/download/"
        private val CODE = Regex("""versionCode=(\d+)""")

        /** Set while the activity is alive; [UpdateReceiver] reports through it. */
        @Volatile var onResult: ((status: Int, msg: String) -> Unit)? = null
    }

    private class Offer(val code: Int, val url: String) { val version = "1.0.$code" }

    private val io = Executors.newSingleThreadExecutor()
    private val apk = File(activity.cacheDir, "update.apk")
    @Volatile private var offer: Offer? = null

    init {
        onResult = { status, msg ->
            AppLog.i("update result $status $msg")
            // Success never gets here: Android stops the old app first.
            onState("failed", offer?.version ?: "", if (status == PackageInstaller.STATUS_FAILURE_ABORTED) "Update cancelled" else msg)
        }
    }

    fun close() {
        onResult = null
        io.shutdown()
    }

    @Suppress("DEPRECATION")
    private fun installedCode() = activity.packageManager.getPackageInfo(activity.packageName, 0).versionCode

    private fun open(url: String) = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 10000; readTimeout = 30000
        useCaches = false
        setRequestProperty("User-Agent", "erg-tv")
    }

    fun check() = io.execute {
        try {
            apk.delete()
            val c = open(RELEASE)
            val code = c.responseCode
            val body = if (code == 200) c.inputStream.bufferedReader().use { it.readText() } else ""
            c.disconnect()
            if (code != 200) { AppLog.w("update check: GitHub $code"); return@execute }
            val o = JSONObject(body)
            val latest = CODE.find(o.optString("body"))?.groupValues?.get(1)?.toIntOrNull()
            val assets = o.getJSONArray("assets")
            val url = (0 until assets.length()).map { assets.getJSONObject(it) }
                .firstOrNull { it.getString("name") == "erg-tv.apk" }?.getString("browser_download_url")
            AppLog.i("update check: latest=$latest installed=${installedCode()}")
            if (latest == null || url == null || !url.startsWith(DOWNLOADS) || latest <= installedCode()) return@execute
            offer = Offer(latest, url).also { onState("available", it.version, "") }
        } catch (e: Exception) {
            AppLog.w("update check: ${e.message}")      // offline: no offer, nothing to say
        }
    }

    fun install() {
        val o = offer ?: return
        if (!activity.packageManager.canRequestPackageInstalls()) {
            onState("permission", o.version, "Allow Erg TV to install apps, then press OK here again")
            try {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
            } catch (e: Exception) {
                AppLog.w("update: no install-permission screen: ${e.message}")
                onState("failed", o.version, "This TV has no screen for allowing installs")
            }
            return
        }
        onState("working", o.version, "Downloading ${o.version}")
        io.execute {
            try {
                download(o)
                hand(o)
            } catch (e: Exception) {
                AppLog.w("update: ${e.message}")
                onState("failed", o.version, e.message ?: "update failed")
            }
        }
    }

    private fun download(o: Offer) {
        val c = open(o.url)
        try {
            if (c.responseCode != 200) throw Exception("download failed (${c.responseCode})")
            c.inputStream.use { from -> apk.outputStream().use { from.copyTo(it) } }
        } finally {
            c.disconnect()
        }
        @Suppress("DEPRECATION")
        val info = activity.packageManager.getPackageArchiveInfo(apk.path, 0)
        @Suppress("DEPRECATION")
        if (info?.packageName != activity.packageName || info.versionCode <= installedCode()) {
            apk.delete()
            throw Exception("the download isn't a newer Erg TV")
        }
    }

    /** Give the APK to Android's installer, which then asks on screen. */
    private fun hand(o: Offer) {
        val installer = activity.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(activity.packageName)
        val id = installer.createSession(params)
        installer.openSession(id).use { s ->
            s.openWrite("erg-tv.apk", 0, apk.length()).use { out ->
                apk.inputStream().use { it.copyTo(out) }
                s.fsync(out)
            }
            // The installer fills in the result, so the intent has to be mutable.
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
            val result = PendingIntent.getBroadcast(activity, id, Intent(activity, UpdateReceiver::class.java), flags)
            s.commit(result.intentSender)
        }
        apk.delete()
        AppLog.i("update: ${o.version} handed to the installer")
    }
}

/**
 * The installer's answers. Not exported, so only the system (through our
 * PendingIntent) can reach it and make it open the install prompt.
 */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            @Suppress("DEPRECATION")
            val prompt = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return
            context.startActivity(prompt.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        }
        if (status == PackageInstaller.STATUS_SUCCESS) return
        Updater.onResult?.invoke(status, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "Android refused the update")
    }
}
