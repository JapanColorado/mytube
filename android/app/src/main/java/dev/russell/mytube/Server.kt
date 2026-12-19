package dev.russell.mytube

import android.content.Context
import android.content.Intent
import android.webkit.CookieManager
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * The MyTube server on the VPS (https://yt.russelldwhite.com, behind Cloudflare Access), as the app's own Kotlin code
 * reaches it: the player's SponsorBlock lookups and its watch reports. Calls carry the WebView's cookies, so the
 * Access login made in the page counts here too. An expired login answers with a redirect or an HTML login page, so
 * only a 2xx JSON answer counts as an answer.
 *
 * Watch reports that do not get through (no connection, the server down, the login expired) wait in an outbox file
 * and are sent, in order, before the next report and whenever the page loads. Each carries the time it was made
 * ("at"), so the server files the seconds under the right day and ignores a position older than the one it has.
 *
 * Blocking: call off the main thread.
 */
object Server {
    private val json = "application/json".toMediaType()
    private val client: OkHttpClient = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .connectTimeout(10, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS).build()
    private lateinit var app: Context
    private lateinit var outbox: File
    private val lock = Any()

    /** Where the server is: the build's default, or (debug builds) one given at launch with `--es server <url>`. */
    lateinit var origin: String; private set

    /** This app's language profile: "" for the default one, else "/<lang>". Each profile is its own app (a build
     *  flavor, see build.gradle.kts), so the phone and Bulwark count the time in each apart. Paths given to [get] and
     *  [report] are of this profile. */
    val base: String = BuildConfig.PROFILE

    private val languages = BuildConfig.LANGUAGES.split(',').filter { it.isNotEmpty() }

    /** The profile ("" or "/<lang>") a path on the server belongs to. */
    fun profileOf(path: String): String =
        languages.map { "/$it" }.firstOrNull { path == it || path.startsWith("$it/") }.orEmpty()

    /** The appId of a profile's app: "/ja" -> dev.russell.mytube.ja (+ ".debug" in a debug build). */
    fun appOf(profile: String): String =
        BuildConfig.APP_ID + profile.replace('/', '.') + if (BuildConfig.DEBUG) ".debug" else ""

    fun init(ctx: Context, intent: Intent?) {
        app = ctx.applicationContext
        outbox = File(app.filesDir, "outbox.jsonl")
        val prefs = app.getSharedPreferences("app", Context.MODE_PRIVATE)
        if (BuildConfig.DEBUG) intent?.getStringExtra("server")?.trim()?.trimEnd('/')?.takeIf { it.startsWith("http") }?.let {
            prefs.edit().putString("server", it).apply()
        }
        origin = (if (BuildConfig.DEBUG) prefs.getString("server", null) else null) ?: BuildConfig.SERVER
    }

    fun get(path: String): String? = call(Request.Builder().url(origin + base + path).build())?.ifEmpty { null }

    /** A POST of this profile, answered now or not at all (no outbox): the answer, "" if refused, or null. */
    fun send(path: String, body: JSONObject): String? = post(base + path, body.toString())

    /** A watch report: sent now if the outbox is empty and the server answers, else queued. The server's answer or null.
     *  [path] includes its profile's prefix (the profile the video was started in, which the page may have left since). */
    fun report(path: String, body: JSONObject): String? {
        body.put("at", System.currentTimeMillis() / 1000.0)
        synchronized(lock) {
            if (flushLocked()) post(path, body.toString())?.let { return it.ifEmpty { null } }
            outbox.appendText(JSONObject().put("path", path).put("body", body).toString() + "\n")
            return null
        }
    }

    /** Sends what waits in the outbox. True when it is empty afterwards. */
    fun flush(): Boolean = synchronized(lock) { flushLocked() }

    private fun flushLocked(): Boolean {
        if (!outbox.isFile) return true
        val lines = outbox.readLines().filter { it.isNotBlank() }
        var sent = 0
        for (line in lines) {
            val o = runCatching { JSONObject(line) }.getOrNull()
            if (o != null && post(o.getString("path"), o.getJSONObject("body").toString()) == null) break
            sent++
        }
        if (sent == lines.size) outbox.delete()
        else if (sent > 0) outbox.writeText(lines.drop(sent).joinToString("") { it + "\n" })
        return sent == lines.size
    }

    private fun post(path: String, body: String): String? =
        call(Request.Builder().url(origin + path).post(body.toRequestBody(json)).build())

    /** The answer of a 2xx JSON reply; "" when the server read the request and refused it for good (a 4xx JSON reply
     *  other than 401/403, which mean the login), so a queued report that can never succeed does not block the rest;
     *  null when it did not get through. */
    private fun call(r: Request): String? = runCatching {
        val b = r.newBuilder()
        CookieManager.getInstance().getCookie(origin)?.let { b.header("Cookie", it) }
        client.newCall(b.build()).execute().use {
            val json = it.header("Content-Type").orEmpty().startsWith("application/json")
            when {
                it.isSuccessful && json -> it.body?.string()
                json && it.code in 400..499 && it.code != 401 && it.code != 403 -> ""
                else -> null
            }
        }
    }.getOrNull()

    // ---- where each video was left, kept here too so a download resumes offline

    private val positions by lazy { app.getSharedPreferences("positions", Context.MODE_PRIVATE) }

    fun position(vid: String): Double = positions.getFloat(vid, 0f).toDouble()

    fun keepPosition(vid: String, pos: Double, dur: Double) {
        val e = positions.edit()
        if (dur > 0 && pos > 30 && pos < dur * 0.9) e.putFloat(vid, pos.toFloat()) else e.remove(vid)
        e.apply()
    }
}
