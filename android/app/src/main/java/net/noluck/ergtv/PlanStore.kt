package net.noluck.ergtv

import android.content.Context
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * The training plan (today.json v2) as plan/today.json on the repo's
 * workout-logs branch, read and written with the GitHub Contents API so a
 * plan change never needs a new build (Kyle, Dec 4 2026).
 *
 * Reads go straight to the API (no CDN cache), with the TV's token when it
 * has one (`github-token`, the same file [WorkoutSaver] uses; the repo is
 * public, so a read works without it too). Writes need the token and the
 * file's current sha, so a TV change can never overwrite a newer edit from
 * Claude: GitHub answers 409/422 and the page re-reads and tries again.
 *
 * Results go back to the page on [onFetched] / [onSaved], off the UI thread.
 */
class PlanStore(
    private val context: Context,
    private val onFetched: (ok: Boolean, text: String, sha: String, msg: String) -> Unit,
    private val onSaved: (ok: Boolean, sha: String, conflict: Boolean, msg: String) -> Unit,
) {
    companion object {
        private const val REPO = "noluckmurphy/pm5-base"
        private const val BRANCH = "workout-logs"
        private const val PATH = "plan/today.json"
        private const val API = "https://api.github.com/repos/$REPO/contents/$PATH"
    }

    private val io = Executors.newSingleThreadExecutor()

    private fun token(): String? =
        File(context.filesDir, "github-token").takeIf { it.exists() }?.readText()?.trim()?.takeIf { it.isNotEmpty() }

    private fun open(url: String, method: String, tok: String?) = (URL(url).openConnection() as HttpURLConnection).apply {
        requestMethod = method
        connectTimeout = 10000; readTimeout = 15000
        useCaches = false
        if (tok != null) setRequestProperty("Authorization", "Bearer $tok")
        setRequestProperty("Accept", "application/vnd.github+json")
        setRequestProperty("User-Agent", "erg-tv")
    }

    private fun HttpURLConnection.body(): String =
        (if (responseCode < 400) inputStream else errorStream)?.bufferedReader()?.use { it.readText() } ?: ""

    fun fetch() = io.execute {
        try {
            val c = open("$API?ref=$BRANCH&t=${System.currentTimeMillis()}", "GET", token())
            val code = c.responseCode
            val body = c.body()
            c.disconnect()
            if (code != 200) {
                AppLog.w("plan fetch: GitHub $code")
                onFetched(false, "", "", "GitHub $code"); return@execute
            }
            val o = JSONObject(body)
            val text = String(Base64.decode(o.getString("content"), Base64.DEFAULT), Charsets.UTF_8)
            AppLog.i("plan fetch: ok ${text.length} chars sha=${o.getString("sha").take(7)}")
            onFetched(true, text, o.getString("sha"), "ok")
        } catch (e: Exception) {
            AppLog.w("plan fetch: ${e.message}")
            onFetched(false, "", "", e.message ?: "network error")
        }
    }

    fun save(json: String, sha: String, message: String) = io.execute {
        val tok = token()
        if (tok == null) { onSaved(false, "", false, "no GitHub token on the TV"); return@execute }
        try {
            val body = JSONObject()
                .put("message", message.take(200))
                .put("branch", BRANCH)
                .put("sha", sha)
                .put("content", Base64.encodeToString(json.toByteArray(Charsets.UTF_8), Base64.NO_WRAP))
            val c = open(API, "PUT", tok).apply {
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
            c.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = c.responseCode
            val resp = c.body()
            c.disconnect()
            AppLog.i("plan save: GitHub $code")
            when (code) {
                200, 201 -> onSaved(true, JSONObject(resp).getJSONObject("content").getString("sha"), false, "saved")
                409, 422 -> onSaved(false, "", true, "the plan changed on GitHub")
                401, 403 -> onSaved(false, "", false, "GitHub token refused ($code)")
                else -> onSaved(false, "", false, "GitHub error $code")
            }
        } catch (e: Exception) {
            AppLog.w("plan save: ${e.message}")
            onSaved(false, "", false, e.message ?: "network error")
        }
    }
}
