package dev.russell.mytube

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.thread
import kotlin.concurrent.withLock

/**
 * Downloads the phone makes by itself: Download ahead (the next few unwatched videos of a playlist) and Smart
 * downloads (a few from Watch later, new uploads of followed channels and today's Home). The settings are this phone's
 * own, kept here, so each phone and each language profile's app has its own; the page reads and changes them through
 * PTNative.autoDownloads() and .setAutoDownload().
 *
 * Every few hours (a JobScheduler job: on Wi-Fi unless mobile data is allowed, not on a low battery), and when the app
 * opens or a setting changes, a run asks
 * the server what should be here (/api/dl/plan), takes away the automatic downloads that are not wanted any more
 * (watched, dropped from Home, playlist turned off; never one being played or half-watched), and fetches the missing
 * ones through Downloads, leaving the free space set aside. Downloads the user asked for are never touched, and one the
 * user removed by hand is not fetched again.
 */
object AutoDownloads {
    private const val PERIODIC = 41
    private const val NOW = 42
    private const val EVERY = 3 * 3600_000L
    private const val DECLINED_MAX = 300
    private val lock = ReentrantLock()

    private fun prefs(ctx: Context): SharedPreferences = ctx.applicationContext.getSharedPreferences("autodl", Context.MODE_PRIVATE)

    private fun ahead(p: SharedPreferences) = JSONObject().apply {
        p.all.forEach { (k, v) -> if (k.startsWith("pl:") && v is Int && v != 0) put(k.removePrefix("pl:"), v) }
    }

    private fun active(p: SharedPreferences) = p.getInt("smart", 0) > 0 || ahead(p).length() > 0

    /** The settings and the last run, for the page: {smart, mobile, reserve (GB), ahead: {playlist id: count, -1 all}, last, error}. */
    fun json(ctx: Context): String {
        val p = prefs(ctx)
        return JSONObject().put("smart", p.getInt("smart", 0)).put("mobile", p.getBoolean("mobile", false))
            .put("reserve", p.getInt("reserve", 2)).put("ahead", ahead(p))
            .put("last", p.getLong("last", 0) / 1000.0).put("error", p.getString("error", null) ?: JSONObject.NULL).toString()
    }

    /** One setting from the page: smart, reserve, mobile, or pl:<playlist id> (0 off, -1 all unwatched). Runs at once. */
    fun set(ctx: Context, key: String, value: String) {
        val e = prefs(ctx).edit()
        when {
            key == "mobile" -> e.putBoolean(key, value == "true")
            key == "smart" || key == "reserve" -> e.putInt(key, value.toIntOrNull() ?: return)
            key.startsWith("pl:") -> value.toIntOrNull()?.let { if (it == 0) e.remove(key) else e.putInt(key, it) } ?: return
            else -> return
        }
        e.commit()
        schedule(ctx, now = true, again = true)
    }

    /** The user removed an automatic download: it is not fetched again. */
    fun decline(ctx: Context, vid: String) {
        val p = prefs(ctx)
        val list = declined(p).filter { it != vid }.takeLast(DECLINED_MAX - 1) + vid
        p.edit().putString("declined", JSONArray(list).toString()).apply()
    }

    private fun declined(p: SharedPreferences): List<String> = runCatching {
        val a = JSONArray(p.getString("declined", "[]"))
        List(a.length()) { a.getString(it) }
    }.getOrElse { emptyList() }

    /** Keeps the periodic run in step with the settings; with [now], also runs once as soon as the network allows
     *  ([again]: a setting changed, so even when a run is waiting or under way, which then stops for this one). */
    fun schedule(ctx: Context, now: Boolean, again: Boolean = false) {
        val p = prefs(ctx)
        val js = ctx.getSystemService(JobScheduler::class.java)
        val me = ComponentName(ctx, Job::class.java)
        val net = if (p.getBoolean("mobile", false)) JobInfo.NETWORK_TYPE_ANY else JobInfo.NETWORK_TYPE_UNMETERED
        if (active(p)) {
            // scheduled again only when it changed, since that starts its clock again
            if (js.getPendingJob(PERIODIC) == null || p.getInt("scheduled", -1) != net) {
                js.schedule(JobInfo.Builder(PERIODIC, me).setRequiredNetworkType(net).setRequiresBatteryNotLow(true)
                    .setRequiresStorageNotLow(true).setPeriodic(EVERY, EVERY / 3).setPersisted(true).build())
                p.edit().putInt("scheduled", net).apply()
            }
        } else js.cancel(PERIODIC)
        // with nothing on: one run still, which takes away what the settings no longer ask for
        if (now && (again || js.getPendingJob(NOW) == null) && (active(p) || again || Downloads.autos().isNotEmpty())) {
            js.schedule(JobInfo.Builder(NOW, me).setRequiredNetworkType(net).setRequiresStorageNotLow(true).build())
        }
    }

    /** One run. Blocking; returns once the downloads it started are done, or [stopped] says the system wants it to end
     *  (they carry on while the app lives; the next run fetches what is missing). */
    fun run(ctx: Context, stopped: () -> Boolean) {
        lock.withLock { if (!stopped()) runOnce(ctx, stopped) }  // one at a time: a second run waits for the first
    }

    private fun runOnce(ctx: Context, stopped: () -> Boolean) {
        val p = prefs(ctx)
        val have = Downloads.autos()
        val ahead = ahead(p)
        val smart = p.getInt("smart", 0)
        if (!active(p) && have.isEmpty()) return
        Server.flush()  // what was watched offline first, so that it counts as watched
        val ans = Server.send("/api/dl/plan", JSONObject().put("ahead", ahead).put("smart", smart).put("have", JSONArray(have.keys.toList())))
        val plan = ans?.takeIf { it.isNotEmpty() }?.let { runCatching { JSONObject(it) }.getOrNull() }
        if (plan == null) {
            p.edit().putLong("last", System.currentTimeMillis()).putString("error", "the server could not be reached").apply()
            return
        }
        val no = declined(p).toSet()
        val items = plan.optJSONArray("items") ?: JSONArray()
        val want = LinkedHashMap<String, JSONObject>()
        for (k in 0 until items.length()) items.optJSONObject(k)?.let { if (it.optString("vid") !in no) want.putIfAbsent(it.optString("vid"), it) }
        val keep = plan.optJSONArray("keep")?.let { a -> List(a.length()) { a.optString(it) }.toSet() }.orEmpty()

        for (vid in have.keys) {
            // Downloads.isAuto again: Keep, or a download by hand, may have claimed it while the plan was being asked for
            if (vid !in want && vid !in keep && vid != Downloads.playing && Downloads.isAuto(vid)) Downloads.remove(vid)
        }

        Downloads.autoError = null
        val quality = plan.optInt("quality", 720)
        val reserve = p.getInt("reserve", 2) * 1_000_000_000L
        val started = ArrayList<String>()
        for ((vid, o) in want) {
            if (Downloads.file(vid) != null && vid !in have) continue  // downloaded by hand: the user's, as it is
            val meta = JSONObject().put("title", o.optString("title")).put("channel", o.optString("channel"))
                .put("dur", o.opt("dur") ?: JSONObject.NULL).put("thumb", o.optString("thumb"))
                .put("auto", o.optString("src")).put("auto_name", o.optString("name"))
            Downloads.start(vid, quality, meta, auto = true, reserve = reserve)
            started += vid
        }
        while (!stopped() && started.any { Downloads.jobs[it]?.let { j -> j.state == "queued" || j.state == "running" } == true }) {
            Thread.sleep(2000)
        }
        p.edit().putLong("last", System.currentTimeMillis()).putString("error", Downloads.autoError).apply()
    }

    /** The runs, as the system starts them. */
    class Job : JobService() {
        private val stops = ConcurrentHashMap<Int, AtomicBoolean>()  // each run's own flag: a re-scheduled id must stop the old run, not reset it

        override fun onStartJob(params: JobParameters): Boolean {
            val id = params.jobId
            val flag = AtomicBoolean(false)
            stops[id] = flag
            thread(name = "autodl") {
                try {
                    Server.init(applicationContext, null)
                    Downloads.init(applicationContext)
                    run(applicationContext) { flag.get() }
                } finally {
                    stops.remove(id, flag)
                    jobFinished(params, false)
                }
            }
            return true
        }

        override fun onStopJob(params: JobParameters): Boolean {
            stops[params.jobId]?.set(true)
            return false  // the periodic run comes again anyway; a one-off one waits for the next opening
        }
    }
}
