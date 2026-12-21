package dev.russell.mytube

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.os.IBinder
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * The phone's downloads. The page asks for them through the JS bridge (PTNative.download, .downloads,
 * .removeDownload); this fetches them one at a time: H.264 picture and AAC sound in pieces, joined into one .mp4 with
 * MediaMuxer. Files are <dir>/<vid>.mp4, beside <vid>.json (title, channel, length, height, the server's SponsorBlock
 * answer) and <vid>.jpg (the thumbnail), so the offline screen can list and play them with no server; work in
 * progress lives in <dir>/.part.
 *
 * Downloads the phone makes by itself (AutoDownloads: Download ahead of a playlist, Smart downloads) are marked in their
 * .json with "auto" (where they came from: "smart" or "pl:<playlist id>") and "auto_name" (the playlist's name);
 * those, and only those, AutoDownloads takes away again. Asking for one by hand, or Keep, clears the mark.
 */
object Downloads {
    class Job(@Volatile var state: String = "queued", @Volatile var frac: Double = 0.0, @Volatile var error: String? = null) {
        @Volatile var cancel = false
        @Volatile var auto = false
        var reserve = 0L  // an automatic download does not start unless this much room stays free after it
    }

    private val VID = Regex("[A-Za-z0-9_-]{11}")
    private const val CHUNK = 4L shl 20  // YouTube slows down long single requests; 4 MiB pieces are not slowed
    lateinit var dir: File
    private lateinit var app: Context
    val jobs = ConcurrentHashMap<String, Job>()
    private val worker = Executors.newSingleThreadExecutor()
    /** The video the phone's player has now (NativePlayer), which AutoDownloads leaves alone: it may play from its file. */
    @Volatile var playing: String? = null
    /** Why the last automatic download failed, for AutoDownloads to report; failed ones are not kept as jobs. */
    @Volatile var autoError: String? = null

    fun init(ctx: Context) {
        app = ctx.applicationContext
        dir = File(app.getExternalFilesDir(null) ?: app.filesDir, "downloads").apply { mkdirs() }
        // pieces of downloads that were under way when the app was last killed (not when only the screen was reopened)
        if (jobs.isEmpty()) {
            File(dir, ".part").listFiles()?.forEach { it.delete() }
            DownloadService.clear(app)  // the progress of a run the system ended with the app, if it was left showing
        }
    }

    fun file(vid: String) = File(dir, "$vid.mp4").takeIf { it.isFile }
    fun thumb(vid: String) = File(dir, "$vid.jpg").takeIf { it.isFile }
    fun meta(vid: String): JSONObject = runCatching { JSONObject(File(dir, "$vid.json").readText()) }.getOrElse { JSONObject() }

    /** meta: {title, channel, dur, thumb} from the page, plus {auto, auto_name} from AutoDownloads (auto = true). */
    fun start(vid: String, quality: Int, meta: JSONObject, auto: Boolean = false, reserve: Long = 0) {
        if (!VID.matches(vid)) return
        if (!auto) keep(vid)  // asked for by hand: no longer the phone's to take away, if it was
        val old = jobs[vid]
        if (old != null && old.state != "error" && !old.cancel) { if (!auto) old.auto = false; return }
        if (auto && file(vid) != null) return
        if (file(vid) == null) File(dir, "$vid.json").writeText(meta.toString())
        val job = Job().also { it.auto = auto; it.reserve = reserve }
        jobs[vid] = job
        DownloadService.update(app)
        worker.execute {
            if (job.cancel) { jobs.remove(vid, job); DownloadService.update(app); return@execute }
            job.state = "running"
            DownloadService.update(app)
            try {
                extras(vid)
                fetch(vid, quality, job)
                jobs.remove(vid, job)
            } catch (e: Throwable) {
                val why = (e.message ?: e.javaClass.simpleName).take(300)
                if (job.cancel) {
                    jobs.remove(vid, job)
                    // removed while extras() was writing: it may have put the .json and .jpg back
                    if (jobs[vid] == null && file(vid) == null) listOf("json", "jpg").forEach { File(dir, "$vid.$it").delete() }
                }
                else if (job.auto) {
                    jobs.remove(vid, job)
                    autoError = why
                    if (file(vid) == null) listOf("json", "jpg").forEach { File(dir, "$vid.$it").delete() }
                }
                else { job.state = "error"; job.error = why }
            } finally {
                File(dir, ".part").listFiles()?.filter { it.name.startsWith(vid) }?.forEach { it.delete() }
                DownloadService.update(app)
            }
        }
    }

    fun cancel(vid: String) {
        jobs[vid]?.let { it.cancel = true; if (it.state != "running") jobs.remove(vid) }
        DownloadService.update(app)
    }

    /** Stops a download that is under way, or deletes a finished one, with what is kept beside it. */
    fun remove(vid: String) {
        if (!VID.matches(vid)) return
        cancel(vid)
        listOf("mp4", "json", "jpg").forEach { File(dir, "$vid.$it").delete() }
    }

    /** Makes an automatic download an ordinary one, which only the user removes. */
    fun keep(vid: String) {
        val f = File(dir, "$vid.json")
        if (!VID.matches(vid) || !f.isFile) return
        val m = meta(vid)
        if (m.has("auto")) { m.remove("auto"); m.remove("auto_name"); f.writeText(m.toString()) }
    }

    fun isAuto(vid: String) = meta(vid).has("auto")

    /** The automatic downloads, finished or under way: vid -> where each came from. */
    fun autos(): Map<String, String> {
        val out = HashMap<String, String>()
        (dir.listFiles() ?: emptyArray()).filter { it.isFile && it.name.endsWith(".json") && VID.matches(it.nameWithoutExtension) }
            .forEach { f -> meta(f.nameWithoutExtension).optString("auto").takeIf { it.isNotEmpty() }?.let { out[f.nameWithoutExtension] = it } }
        return out
    }

    /** The finished downloads, newest first, and the jobs. The page's PTNative.downloads(). */
    fun json(): String {
        val items = (dir.listFiles() ?: emptyArray()).filter { it.isFile && it.name.endsWith(".mp4") && VID.matches(it.nameWithoutExtension) }
            .map { f ->
                val m = meta(f.nameWithoutExtension)
                JSONObject().put("vid", f.nameWithoutExtension).put("title", m.optString("title")).put("channel", m.optString("channel"))
                    .put("dur", m.opt("dur") ?: JSONObject.NULL).put("size", f.length()).put("height", m.opt("height") ?: JSONObject.NULL)
                    .put("ts", m.optDouble("ts").takeUnless { it.isNaN() } ?: (f.lastModified() / 1000.0))
                    .apply { if (m.has("auto")) put("auto", m.optString("auto")).put("auto_name", m.optString("auto_name")) }
            }.sortedByDescending { it.getDouble("ts") }
        val js = JSONObject()
        jobs.forEach { (vid, j) ->
            js.put(vid, JSONObject().put("state", j.state).put("frac", j.frac).put("auto", j.auto).apply { j.error?.let { put("error", it) } })
        }
        return JSONObject().put("items", org.json.JSONArray(items)).put("jobs", js)
            .put("free", runCatching { dir.usableSpace }.getOrNull() ?: JSONObject.NULL).toString()
    }

    /** What the offline screen needs besides the video: the thumbnail, and the server's SponsorBlock segments. */
    private fun extras(vid: String) {
        val m = meta(vid)
        val thumb = m.optString("thumb")
        if (thumb.startsWith("http") && thumb(vid) == null) runCatching {
            val r = Net.client.newCall(okhttp3.Request.Builder().url(thumb).build()).execute()
            r.use { if (it.isSuccessful) it.body?.byteStream()?.use { s -> File(dir, "$vid.jpg").outputStream().use { o -> s.copyTo(o) } } }
        }
        Server.get("/api/sponsor/$vid")?.let { File(dir, "$vid.json").writeText(meta(vid).put("sponsor", it).toString()) }
    }

    private class Status(val code: Int) : IOException("YouTube answered $code for the stream")

    private fun fetch(vid: String, quality: Int, job: Job) {
        try {
            fetch(vid, quality, job, Extractor.info(vid))
        } catch (e: IOException) {  // the stream addresses may have run out (the player retries the same way): once more, with new ones
            if (job.cancel) throw e
            fetch(vid, quality, job, Extractor.info(vid, fresh = true))
        }
    }

    private fun fetch(vid: String, quality: Int, job: Job, i: org.schabi.newpipe.extractor.stream.StreamInfo) {
        val part = File(dir, ".part").apply { mkdirs() }
        val out = File(part, "$vid.mp4")
        val video = Extractor.video(i, quality, mp4Only = true)
        val audio = Extractor.audio(i, aacOnly = true)
        val height: Int
        if (video != null && audio != null) {
            val v = File(part, "$vid.v"); val a = File(part, "$vid.a")
            val vLen = video.itagItem?.contentLength ?: -1
            val aLen = audio.itagItem?.contentLength ?: -1
            val share = if (vLen > 0 && aLen > 0) vLen.toDouble() / (vLen + aLen) else 0.85
            room(job, 2 * (maxOf(vLen, 0) + maxOf(aLen, 0)))  // the two streams, and the file they are joined into
            get(video.content, v, job) { job.frac = it * share }
            get(audio.content, a, job) { job.frac = share + it * (1 - share) }
            mux(v, a, out)
            height = video.height
        } else {
            val m = Extractor.muxed(i) ?: throw IOException("YouTube offered no stream that makes an .mp4")
            room(job, m.itagItem?.contentLength ?: 0)
            get(m.content, out, job) { job.frac = it }
            height = m.height
        }
        if (job.cancel) throw IOException("cancelled")
        if (!out.renameTo(File(dir, "$vid.mp4"))) throw IOException("could not move the finished file into place")
        val meta = File(dir, "$vid.json")
        val o = runCatching { JSONObject(meta.readText()) }.getOrElse { JSONObject() }
        meta.writeText(o.put("height", height).put("ts", System.currentTimeMillis() / 1000.0).toString())
    }

    private fun room(job: Job, need: Long) {
        if (job.auto && job.reserve > 0 && dir.usableSpace - need < job.reserve) throw IOException("not enough free space")
    }

    /** Fetches `url` into `to` in CHUNK-sized ranges, reporting the fraction done. A range that breaks off (the
     *  network dropped) is asked for again from where it stopped, a few times; a refusal is not. */
    private fun get(url: String, to: File, job: Job, progress: (Double) -> Unit) {
        RandomAccessFile(to, "rw").use { f ->
            f.setLength(0)
            var pos = 0L
            var total = -1L
            var fails = 0
            while (total < 0 || pos < total) {
                if (job.cancel) throw IOException("cancelled")
                val before = pos
                val req = okhttp3.Request.Builder().url(url).header("User-Agent", Net.UA)
                    .header("Range", "bytes=$pos-${pos + CHUNK - 1}").build()
                try {
                    Net.client.newCall(req).execute().use { r ->
                        if (r.code != 206 && r.code != 200) throw Status(r.code)
                        total = when {
                            r.code == 200 -> r.body?.contentLength() ?: -1
                            else -> r.header("Content-Range")?.substringAfter('/')?.toLongOrNull() ?: -1
                        }
                        if (r.code == 200) pos = 0  // the whole file, whatever range was asked for
                        f.seek(pos)
                        val body = r.body ?: throw IOException("empty answer from YouTube")
                        val buf = ByteArray(64 shl 10)
                        body.byteStream().use { s ->
                            while (true) {
                                if (job.cancel) throw IOException("cancelled")
                                val n = s.read(buf)
                                if (n < 0) break
                                f.write(buf, 0, n)
                                pos += n
                                if (total > 0) progress(pos.toDouble() / total)
                            }
                        }
                        if (r.code == 200) total = pos  // the whole file came at once
                    }
                } catch (e: Status) {
                    throw e
                } catch (e: IOException) {
                    if (job.cancel || ++fails > 3) throw e
                    Thread.sleep(1000L * fails)
                    continue
                }
                if (total < 0) throw IOException("YouTube did not say how long the stream is")
                if (pos == before && pos < total) throw IOException("YouTube sent nothing more of the stream")
                fails = 0
            }
        }
    }

    /** Joins a picture-only and a sound-only MP4 (fragmented, as YouTube serves them) into one plain MP4. */
    private fun mux(video: File, audio: File, out: File) {
        val sources = ArrayList<MediaExtractor>()
        var made: MediaMuxer? = null
        try {
            for (f in listOf(video, audio)) {
                val ex = MediaExtractor()
                sources += ex  // first, so that it is released if the file cannot be read
                ex.setDataSource(f.path)
                ex.selectTrack(0)
            }
            val muxer = MediaMuxer(out.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4).also { made = it }
            val formats = sources.map { it.getTrackFormat(0) }
            val tracks = formats.map { muxer.addTrack(it) }
            muxer.start()
            // room for the largest sample the streams announce (a 4K key frame can pass 4 MiB)
            val buf = ByteBuffer.allocate(formats.maxOf { if (it.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) it.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) else 0 }.coerceAtLeast(4 shl 20))
            val info = MediaCodec.BufferInfo()
            sources.forEachIndexed { k, ex ->
                while (true) {
                    val n = ex.readSampleData(buf, 0)
                    if (n < 0) break
                    info.set(0, n, ex.sampleTime, if (ex.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
                    muxer.writeSampleData(tracks[k], buf, info)
                    ex.advance()
                }
            }
            muxer.stop()
        } finally {
            sources.forEach { it.release() }
            made?.release()
        }
    }
}

/** Shows that downloads are under way, and keeps the app alive for them while it is in the background. */
class DownloadService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val n = build(this)
        if (n == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        return START_NOT_STICKY
    }

    companion object {
        private const val CHANNEL = "downloads"
        private const val ID = 7
        private var ticker: Thread? = null

        private fun active() = Downloads.jobs.values.filter { it.state == "queued" || it.state == "running" }

        @androidx.annotation.OptIn(markerClass = [androidx.media3.common.util.UnstableApi::class])  // MainActivity is marked UnstableApi
        private fun build(ctx: Context): Notification? {
            val active = active()
            if (active.isEmpty()) return null
            ctx.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(CHANNEL, "Downloads", NotificationManager.IMPORTANCE_LOW))
            val open = PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE)
            val run = active.firstOrNull { it.state == "running" }
            return Notification.Builder(ctx, CHANNEL).setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(if (active.size == 1) "Downloading a video" else "Downloading ${active.size} videos")
                .setProgress(100, ((run?.frac ?: 0.0) * 100).toInt(), run == null)
                .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true).build()
        }

        /** Takes away a progress notification left by a process that was ended (a run in the background, where the
         *  service could not start and the notification was posted on its own). */
        fun clear(ctx: Context) {
            synchronized(this) { if (ticker == null) runCatching { ctx.getSystemService(NotificationManager::class.java).cancel(ID) } }
        }

        /** Starts the service when a download is asked for; while any run, refreshes its notification; then ends it. */
        fun update(ctx: Context) {
            synchronized(this) {
                if (ticker != null) return
                if (active().isEmpty()) return
                runCatching { ctx.startService(Intent(ctx, DownloadService::class.java)) }
                ticker = Thread {
                    val nm = ctx.getSystemService(NotificationManager::class.java)
                    while (true) {
                        Thread.sleep(2000)
                        // the last look and the stop are one step, so a download asked for meanwhile starts the service anew
                        val n = synchronized(this) {
                            build(ctx).also { if (it == null) { ticker = null; ctx.stopService(Intent(ctx, DownloadService::class.java)); nm.cancel(ID) } }
                        } ?: break
                        runCatching { nm.notify(ID, n) }
                    }
                }.apply { isDaemon = true; start() }
            }
        }
    }
}
