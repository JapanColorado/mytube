package dev.russell.mytube

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.PictureInPictureParams
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.Icon
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.TextUtils
import android.util.Rational
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONObject
import java.io.File
import kotlin.concurrent.thread

/**
 * The app: a WebView showing the MyTube pages from the server on the VPS (Server.origin, behind Cloudflare
 * Access; the login, by a code emailed to the owner, happens in the WebView too), with a few things only the phone
 * can do. Videos play in the app's own player (NativePlayer), which sits above the page while one plays, and fills
 * the screen in landscape or picture in picture. Downloads stay on the phone (Downloads). When the server cannot be
 * reached, a native screen lists the downloads instead, and they play from the file: at once when the phone has no
 * connection, after SLOW_MS when the page hangs, and from the launcher shortcut "Downloads" without the page at all.
 */
@UnstableApi
class MainActivity : Activity() {
    private val origin get() = Server.origin
    private lateinit var root: FrameLayout
    private lateinit var content: FrameLayout   // below the player: the page, or the offline screen over it
    private var web: WebView? = null
    private var offline: View? = null
    private var signIn: View? = null          // Google's sign-in pages, over everything, while the user signs in to YouTube
    private var signInWeb: WebView? = null
    private var signedInBefore = false
    private var fullscreen: View? = null
    private var fullscreenDone: WebChromeClient.CustomViewCallback? = null
    private var filePick: ValueCallback<Array<Uri>>? = null
    private var native: NativePlayer? = null
    private var playerBox: AspectBox? = null
    private var controller: ListenableFuture<MediaController>? = null
    var full = false; private set
    var inPip = false; private set
    private var leftPip = false   // out of picture in picture, and not known yet whether expanded or closed
    private var stopped = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Server.init(applicationContext, intent)
        Downloads.init(applicationContext)
        AutoDownloads.schedule(applicationContext, now = true)  // Download ahead and Smart downloads, topped up on opening
        // what the app kept before 2.0, when it ran the server itself: the Python runtime, unpacked on first start
        thread { File(filesDir, "chaquopy").takeIf { it.isDirectory }?.deleteRecursively() }
        root = FrameLayout(this)
        setContentView(root)
        addShortcuts()
        show()
        when {
            intent?.action == ACTION_DOWNLOADS -> showOffline(Away.DOWNLOADS)  // the launcher shortcut: no page at all
            !online() -> { showOffline(Away.FAILED, waiting = true); load() }  // the downloads at once; the page if it comes
            else -> load()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)  // start() reads it
        if (intent.action == ACTION_DOWNLOADS) showOffline(Away.DOWNLOADS)
        else if (BuildConfig.DEBUG && intent.hasExtra("server")) {  // a debug build pointed at another server
            Server.init(applicationContext, intent)
            retry()
        } else if (intent.hasExtra(EXTRA_PATH)) retry()
    }

    /** The launcher icon's long-press menu: Downloads, which opens the offline screen without loading the page. */
    private fun addShortcuts() {
        val sm = getSystemService(ShortcutManager::class.java) ?: return
        val s = ShortcutInfo.Builder(this, "downloads")
            .setShortLabel("Downloads")
            .setIcon(Icon.createWithResource(this, R.drawable.ic_shortcut_downloads))
            .setIntent(Intent(ACTION_DOWNLOADS).setClass(this, MainActivity::class.java))
            .build()
        runCatching { sm.dynamicShortcuts = listOf(s) }
    }

    /** Whether Android has a working connection to the internet (it checked that this one reaches Google). */
    private fun online(): Boolean {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return true
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    override fun onResume() {
        super.onResume()
        web?.onResume()
        leftPip = false  // the picture-in-picture window was expanded, not closed
    }

    override fun onStart() {
        super.onStart()
        stopped = false
    }

    private fun dp(n: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, n.toFloat(), resources.displayMetrics).toInt()

    // ---- the page

    private fun ours(u: Uri): Boolean {
        val s = u.toString()
        return s == origin || s.startsWith("$origin/") || u.host.orEmpty().endsWith(".cloudflareaccess.com")
    }

    /** A page of another language profile, which that profile's own app shows. Cloudflare's own paths are no
     *  profile's: the Access login ends on /cdn-cgi/access/authorized, which sets the cookie here and then
     *  redirects back to this profile's page, so it must stay in this app. */
    private fun otherProfile(u: Uri): Boolean {
        val s = u.toString()
        val path = u.path.orEmpty()
        return (s == origin || s.startsWith("$origin/")) && !path.startsWith("/cdn-cgi/") &&
            Server.profileOf(path) != Server.base
    }

    /** Opens [u], a page of another profile, in that profile's app; a toast when it is not installed. */
    private fun openInProfile(u: Uri) {
        val profile = Server.profileOf(u.path.orEmpty())
        val path = u.toString().removePrefix(origin)
        val intent = Intent(Intent.ACTION_MAIN).setClassName(Server.appOf(profile), MainActivity::class.java.name)
            .putExtra(EXTRA_PATH, path).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (runCatching { startActivity(intent) }.isFailure)
            Toast.makeText(this, "That language's app isn't installed", Toast.LENGTH_LONG).show()
    }

    /** Where the page opens: this profile's home, or the page another profile's app handed over ([EXTRA_PATH]). */
    private fun start(): String {
        val path = intent?.getStringExtra(EXTRA_PATH)?.takeIf { it.startsWith("/") && !it.startsWith("//") }
        return if (path != null && Server.profileOf(Uri.parse(path).path.orEmpty()) == Server.base) "$origin$path"
        else "$origin${Server.base}/"
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun show() {
        // a debug build's pages can be inspected from the desktop's chrome://inspect
        if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        val w = WebView(this)
        w.settings.javaScriptEnabled = true
        w.settings.domStorageEnabled = true   // theme and the current sitting's intent
        w.settings.mediaPlaybackRequiresUserGesture = true  // nothing plays without a tap
        CookieManager.getInstance().setAcceptCookie(true)  // the Access login
        // YouTube's player in the page is a frame from another site: it sees the phone's YouTube sign-in only with these
        CookieManager.getInstance().setAcceptThirdPartyCookies(w, true)
        w.webViewClient = object : WebViewClient() {
            // The app's own pages and the Access login open here, another profile's pages in its app (the sidebar's
            // and Settings' language links). Anything else (a link out, "Watch on YouTube") goes to the phone's browser.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                if (otherProfile(request.url)) { openInProfile(request.url); return true }
                if (ours(request.url)) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                return true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) loadFailed()
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                // 502/530 and friends: Cloudflare is there but the tunnel or the server is not
                if (request.isForMainFrame && response.statusCode >= 500 && ours(request.url)) loadFailed()
            }

            // (no reset of `failed` in onPageStarted: WebView calls it when the navigation commits, after
            // onReceivedHttpError, so a 5xx page would count as arrived. load() resets it.)

            override fun onPageFinished(view: WebView, url: String) {
                if (failed || !ours(Uri.parse(url))) return
                arrived()  // the page, or the Access login on the way to it
                if (url.startsWith(origin)) {
                    CookieManager.getInstance().flush()
                    thread { Server.flush() }  // watch reports made while the server was out of reach
                }
            }
        }
        w.webChromeClient = object : WebChromeClient() {
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {  // the player's fullscreen button
                fullscreen?.let { root.removeView(it) }
                fullscreen = view
                fullscreenDone = callback
                root.addView(view, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                w.visibility = View.GONE
                @Suppress("DEPRECATION")
                window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            }

            override fun onHideCustomView() {
                fullscreen?.let { root.removeView(it) }
                fullscreen = null
                fullscreenDone = null
                w.visibility = View.VISIBLE
                @Suppress("DEPRECATION")
                window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_VISIBLE
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                filePick?.onReceiveValue(null)
                filePick = callback
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                return runCatching { startActivityForResult(intent, PICK_FILES) }.isSuccess.also { if (!it) filePick = null }
            }
        }
        w.addJavascriptInterface(Bridge(), "PTNative")
        native?.release()
        val np = NativePlayer(this)
        val box = AspectBox(this).apply { addView(np.view); visibility = View.GONE }
        content = FrameLayout(this).apply { addView(w, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT) }
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(box, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            addView(content, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        root.removeAllViews()
        root.addView(col, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        web = w
        native = np
        playerBox = box
    }

    // ---- loading the page, with the downloads standing in while it does not come

    private val main = Handler(Looper.getMainLooper())
    private var failed = false     // the page being loaded failed
    private var pageUp = false     // the page (or the Access login) loaded, and has not been lost since
    /** The page has not come after [SLOW_MS]: show the downloads meanwhile, as on a network that hangs. */
    private val slow = Runnable { if (!pageUp && offline == null) showOffline(Away.SLOW, waiting = true) }

    private fun load() {
        failed = false
        pageUp = false
        main.removeCallbacks(slow)
        main.postDelayed(slow, SLOW_MS)
        web?.loadUrl(start())
    }

    private fun loadFailed() {
        failed = true
        pageUp = false
        main.removeCallbacks(slow)
        showOffline(Away.FAILED)
    }

    /** The page came. It replaces a screen that stood in for it, unless a download is playing from that screen
     *  (then it does once the player closes, in showPlayer). */
    private fun arrived() {
        pageUp = true
        main.removeCallbacks(slow)
        if (waiting && playerBox?.visibility != View.VISIBLE) closeOffline()
    }

    /** Back from the offline screen to the page, loading it again. */
    private fun retry() {
        native?.stop()  // a download playing from the offline screen: the page does not know it, so it could not stop it
        closeOffline()
        load()
    }

    private fun closeOffline() {
        offline?.let { content.removeView(it) }
        offline = null
        away = null
        waiting = false
    }

    // ---- signing in to YouTube
    //
    // On a VPN or a shared network YouTube asks for a sign-in "to confirm that you're not a bot", and then neither the
    // app's player (which watches anonymously) nor YouTube's player in the page plays anything. The page's player does
    // play once the WebView holds a YouTube sign-in, as it does in a desktop browser. The sign-in is Google's own
    // pages in a second WebView; the app only keeps the cookies they set, in the WebView's cookie store.

    fun youtubeSignedIn(): Boolean {
        val c = CookieManager.getInstance().getCookie("https://www.youtube.com").orEmpty()
        return c.contains("SAPISID=") || c.contains("__Secure-3PAPISID=")
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showYouTubeSignIn() {
        if (signIn != null) return
        signedInBefore = youtubeSignedIn()
        val w = WebView(this)
        w.settings.javaScriptEnabled = true
        w.settings.domStorageEnabled = true
        // Google turns away sign-ins from an app's WebView, which it knows by these two marks in the user agent
        w.settings.userAgentString = w.settings.userAgentString.replace("; wv", "").replace(Regex(" Version/\\d+\\.\\d+"), "")
        w.webViewClient = object : WebViewClient() {
            // Signed in, Google sends the browser on to YouTube's own pages (its home feed), which are not something
            // this app shows. On the way it passes accounts.youtube.com and youtube.com/signin, the two pages that
            // set YouTube's cookies: those must load, or Google is signed in and YouTube is not.
            private fun arrived(view: WebView, url: String): Boolean {
                val u = Uri.parse(url)
                if (u.host !in setOf("www.youtube.com", "m.youtube.com") || u.path.orEmpty().startsWith("/signin")) return false
                view.stopLoading()
                view.post { closeYouTubeSignIn() }
                return true
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                request.isForMainFrame && arrived(view, request.url.toString())
            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) { arrived(view, url) }
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(dp(16), dp(6), dp(8), dp(6))
            addView(TextView(this@MainActivity).apply { text = "Sign in to YouTube"; textSize = 16f; setTextColor(Color.WHITE) },
                LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            addView(Button(this@MainActivity).apply {
                text = "Close"; isAllCaps = false; setTextColor(Color.WHITE); setBackgroundColor(Color.TRANSPARENT)
                setOnClickListener { closeYouTubeSignIn() }
            })
        }
        val v = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.parseColor("#0F0F0F")); isClickable = true
            addView(bar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            addView(w, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        root.addView(v, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        signIn = v
        signInWeb = w
        w.loadUrl(YOUTUBE_SIGN_IN)
    }

    /** Takes the sign-in pages away and, when that changed, tells the page whether the phone is signed in now. */
    private fun closeYouTubeSignIn() {
        val v = signIn ?: return
        root.removeView(v)
        signInWeb?.destroy()
        signIn = null
        signInWeb = null
        CookieManager.getInstance().flush()
        val now = youtubeSignedIn()
        if (now != signedInBefore) js("window.ptNative && ptNative('youtube', $now)")
    }

    /** Forgets the sign-in: every cookie of YouTube's and Google's, which is all the app holds of it. */
    private fun youtubeSignOut() {
        val cm = CookieManager.getInstance()
        for (site in listOf("https://www.youtube.com", "https://m.youtube.com", "https://accounts.google.com", "https://www.google.com")) {
            val host = Uri.parse(site).host.orEmpty()
            val names = cm.getCookie(site).orEmpty().split(";").map { it.substringBefore('=').trim() }.filter { it.isNotEmpty() }
            for (name in names) {
                cm.setCookie(site, "$name=; Max-Age=0; Path=/; Secure")  // one set for this host alone
                cm.setCookie(site, "$name=; Max-Age=0; Path=/; Secure; Domain=.${host.substringAfter('.')}")
            }
        }
        cm.flush()
        js("window.ptNative && ptNative('youtube', ${youtubeSignedIn()})")
    }

    // ---- offline: the downloads, which play from the file

    /** Why the downloads screen is up: the page failed, the page is slow to come, or the user asked for it (the
     *  launcher shortcut). */
    private enum class Away { FAILED, SLOW, DOWNLOADS }
    private var away: Away? = null
    /** The page is still loading behind the screen, and replaces it when it comes (arrived). */
    private var waiting = false

    private fun showOffline(why: Away = Away.FAILED, waiting: Boolean = false) = runOnUiThread {
        if (away == Away.DOWNLOADS && why != Away.DOWNLOADS) return@runOnUiThread  // asked for: it stays until left
        this.waiting = waiting
        if (offline != null && away == why) return@runOnUiThread  // already up, scrolled where the user left it
        offline?.let { content.removeView(it) }
        away = why
        val bg = Color.parseColor("#0F0F0F")
        val muted = Color.parseColor("#AAAAAA")
        val list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(24), dp(16), dp(24)) }
        fun label(s: String, size: Float, color: Int = Color.WHITE, bold: Boolean = false) = TextView(this).apply {
            text = s; textSize = size; setTextColor(color); if (bold) typeface = Typeface.DEFAULT_BOLD
        }
        val (head, sub) = when (why) {
            Away.FAILED -> "Can't reach MyTube" to "No connection to the server. Downloaded videos still play."
            Away.SLOW -> "MyTube is slow to load" to "Still trying. Downloaded videos play meanwhile."
            Away.DOWNLOADS -> "Downloads" to null
        }
        list.addView(label(head, 22f, bold = true))
        sub?.let { list.addView(label(it, 14f, muted).apply { setPadding(0, dp(6), 0, 0) }) }
        list.addView(Button(this).apply {
            text = if (why == Away.DOWNLOADS) "Open MyTube" else "Try again"
            isAllCaps = false; setTextColor(Color.BLACK)
            background = GradientDrawable().apply { cornerRadius = dp(18).toFloat(); setColor(Color.parseColor("#3FCFB9")) }
            setOnClickListener { if (why == Away.DOWNLOADS && pageUp) leaveDownloads() else retry() }
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(40)).apply { topMargin = dp(12) })
        val items = runCatching { JSONObject(Downloads.json()).getJSONArray("items") }.getOrNull()
        if (items == null || items.length() == 0) {
            list.addView(label("Nothing downloaded on this phone.", 14f, muted).apply { setPadding(0, dp(24), 0, 0) })
        } else {
            if (why != Away.DOWNLOADS) list.addView(label("Downloads", 16f, bold = true).apply { setPadding(0, dp(28), 0, dp(8)) })
            else list.addView(View(this), LinearLayout.LayoutParams(1, dp(16)))
            for (k in 0 until items.length()) {
                val o = items.getJSONObject(k)
                val vid = o.getString("vid")
                val title = o.optString("title").ifEmpty { vid }
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(8), 0, dp(8))
                    isClickable = true
                    setOnClickListener { playDownload(vid, title, o.optString("channel")) }
                }
                val img = ImageView(this).apply { scaleType = ImageView.ScaleType.CENTER_CROP; setBackgroundColor(Color.parseColor("#222222")) }
                Downloads.thumb(vid)?.let { f -> BitmapFactory.decodeFile(f.path)?.let(img::setImageBitmap) }
                row.addView(img, LinearLayout.LayoutParams(dp(128), dp(72)))
                val text = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(12), 0, 0, 0) }
                text.addView(label(title, 15f).apply { maxLines = 2; ellipsize = TextUtils.TruncateAt.END })
                val dur = o.optDouble("dur").takeUnless { it.isNaN() }?.let { fmtDur(it) }
                text.addView(label(listOfNotNull(o.optString("channel").ifEmpty { null }, dur).joinToString("  ·  "), 13f, muted))
                row.addView(text, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                list.addView(row)
            }
        }
        val v = ScrollView(this).apply { setBackgroundColor(bg); isFillViewport = true; addView(list) }
        content.addView(v, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        offline = v
    }

    /** From the downloads the user asked for back to the page, which is already there. */
    private fun leaveDownloads() {
        if (native?.fromPage == false) native?.stop()  // a download playing from the screen: the page could not stop it
        closeOffline()
    }

    private fun playDownload(vid: String, title: String, channel: String) {
        val j = JSONObject().put("vid", vid).put("title", title).put("channel", channel).put("start", Server.position(vid))
        Downloads.thumb(vid)?.let { j.put("thumb", Uri.fromFile(it).toString()) }
        native?.play(j, byPage = false)
    }

    private fun fmtDur(s: Double): String {
        val t = s.toLong()
        return if (t >= 3600) "%d:%02d:%02d".format(t / 3600, t / 60 % 60, t % 60) else "%d:%02d".format(t / 60, t % 60)
    }

    // ---- the player's place on screen

    /** Keeps the player 16:9 above the page, or lets it fill the screen. */
    class AspectBox(ctx: android.content.Context) : FrameLayout(ctx) {
        var fill = false
        override fun onMeasure(w: Int, h: Int) {
            if (fill) return super.onMeasure(w, h)
            val width = MeasureSpec.getSize(w)
            super.onMeasure(w, MeasureSpec.makeMeasureSpec(width * 9 / 16, MeasureSpec.EXACTLY))
        }
    }

    private fun layoutPlayer() {
        val box = playerBox ?: return
        val big = full || inPip
        box.fill = big
        box.layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, if (big) 0 else ViewGroup.LayoutParams.WRAP_CONTENT, if (big) 1f else 0f)
        content.visibility = if (big && box.visibility == View.VISIBLE) View.GONE else View.VISIBLE
        window.insetsController?.let {
            if (big) {
                it.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                it.hide(WindowInsets.Type.systemBars())
            } else it.show(WindowInsets.Type.systemBars())
        }
        native?.fullChanged()
    }

    fun showPlayer(on: Boolean) {
        val box = playerBox ?: return
        box.visibility = if (on) View.VISIBLE else View.GONE
        if (on) {
            if (resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE) full = true
        } else {
            keepScreenOn(false)
            full = false
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            window.attributes = window.attributes.apply { screenBrightness = -1f }  // a swipe's brightness ends with the video
            if (waiting && pageUp) closeOffline()  // the page came while a download played from the offline screen
        }
        layoutPlayer()
        updatePip()
    }

    /** The screen stays lit while a picture plays, and may sleep when it is paused or only sound. */
    fun keepScreenOn(on: Boolean) {
        if (on) window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    /** The fullscreen button: turns the screen to landscape and back. */
    fun setFullscreen(on: Boolean) {
        full = on
        requestedOrientation = if (on) ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        layoutPlayer()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (playerBox?.visibility != View.VISIBLE || inPip) return
        val land = newConfig.orientation == Configuration.ORIENTATION_LANDSCAPE
        if (land != full && requestedOrientation == ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED) { full = land; layoutPlayer() }
    }

    private fun pipParams(): PictureInPictureParams {
        val b = PictureInPictureParams.Builder().setAspectRatio(Rational(16, 9))
        if (Build.VERSION.SDK_INT >= 31) b.setAutoEnterEnabled(native?.pipWanted == true).setSeamlessResizeEnabled(true)
        return b.build()
    }

    fun updatePip() {
        if (web != null) runCatching { setPictureInPictureParams(pipParams()) }
    }

    fun enterPip() {
        if (playerBox?.visibility == View.VISIBLE) runCatching { enterPictureInPictureMode(pipParams()) }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (Build.VERSION.SDK_INT < 31 && native?.pipWanted == true) enterPip()
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        inPip = isInPictureInPictureMode
        // Closing the window stops the activity, expanding it resumes it; which of onStop and this comes first
        // on a close differs between Android versions, so both orders end in a pause.
        leftPip = !isInPictureInPictureMode && !stopped
        if (!isInPictureInPictureMode && stopped) native?.pause()
        native?.pipMode(inPip)
        layoutPlayer()
    }

    override fun onStop() {
        super.onStop()
        stopped = true
        if (leftPip) native?.pause()  // the picture-in-picture window was closed
        leftPip = false
    }

    /** Connects to the playback service, so it runs (and shows its notification) while a video plays. */
    fun startSession() {
        if (controller != null) return
        controller = MediaController.Builder(this, SessionToken(this, ComponentName(this, PlaybackService::class.java))).buildAsync()
    }

    fun js(code: String) {
        runOnUiThread { web?.evaluateJavascript(code, null) }
    }

    // ---- what the page can ask of the phone (window.PTNative). Called on a background thread.

    inner class Bridge {
        @JavascriptInterface fun play(json: String) = runOnUiThread { native?.play(JSONObject(json)) }
        @JavascriptInterface fun stop() = runOnUiThread { native?.takeIf { it.fromPage }?.stop() }  // not a download the offline screen plays
        @JavascriptInterface fun pause() = runOnUiThread { native?.pause() }
        @JavascriptInterface fun resume() = runOnUiThread { native?.resume() }
        @JavascriptInterface fun seek(t: Double) = runOnUiThread { native?.seekTo(t) }
        @JavascriptInterface fun position(): Double = native?.pos ?: 0.0
        @JavascriptInterface fun duration(): Double = native?.dur ?: 0.0
        @JavascriptInterface fun playing(): Boolean = native?.playing ?: false
        @JavascriptInterface fun prefs(): String = native?.prefsJson() ?: "{}"
        @JavascriptInterface fun setPref(k: String, v: String) = runOnUiThread { native?.setPref(k, v) }
        @JavascriptInterface fun downloads(): String = Downloads.json()
        @JavascriptInterface fun download(vid: String, quality: Int, meta: String) {
            askNotifications()
            Downloads.start(vid, quality, runCatching { JSONObject(meta) }.getOrElse { JSONObject() })
        }
        @JavascriptInterface fun removeDownload(vid: String) {
            if (Downloads.isAuto(vid)) AutoDownloads.decline(applicationContext, vid)  // removed by hand: not fetched again
            Downloads.remove(vid)
        }
        /** Download ahead and Smart downloads: this phone's settings (AutoDownloads). */
        @JavascriptInterface fun autoDownloads(): String = AutoDownloads.json(applicationContext)
        @JavascriptInterface fun setAutoDownload(key: String, value: String) {
            if (value != "0") askNotifications()
            AutoDownloads.set(applicationContext, key, value)
        }
        /** An automatic download made the user's own: AutoDownloads leaves it alone. */
        @JavascriptInterface fun keepDownload(vid: String) = Downloads.keep(vid)
        /** Subtitle mining: the video's subtitles in `lang` (Extractor.subtitles), answered through
         *  ptNative('subs', {vid, lang, name, auto, cues}); {vid} when it has none, {vid, error} when YouTube failed. */
        @JavascriptInterface fun subtitles(vid: String, lang: String) {
            thread {
                val j = runCatching { Extractor.subtitles(vid, lang) ?: JSONObject().put("vid", vid) }
                    .getOrElse { JSONObject().put("vid", vid).put("error", it.message ?: it.javaClass.simpleName) }
                js("window.ptNative && ptNative('subs', $j)")
            }
        }
        /** The page lost the server after it loaded: show the downloads instead. */
        @JavascriptInterface fun offline() = runOnUiThread { pageUp = false; showOffline() }
        /** The phone's YouTube sign-in, which YouTube's player in the page carries (see showYouTubeSignIn). */
        @JavascriptInterface fun youtubeSignedIn(): Boolean = this@MainActivity.youtubeSignedIn()
        @JavascriptInterface fun youtubeSignIn() = runOnUiThread { showYouTubeSignIn() }
        @JavascriptInterface fun youtubeSignOut() = runOnUiThread { this@MainActivity.youtubeSignOut() }
        /** The page's language profile, told at every page load. Each profile is its own app now (Server.base), so
         *  there is nothing to do; kept so the page and older builds of the app agree on the bridge. */
        @Suppress("UNUSED_PARAMETER") @JavascriptInterface fun profile(base: String) {}
    }

    fun askNotifications() {  // for the download progress notification
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            runOnUiThread { requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), ASK_NOTIFY) }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == PICK_FILES) {
            val clip = data?.clipData
            val uris = when {
                resultCode != RESULT_OK -> null
                clip != null -> Array(clip.itemCount) { clip.getItemAt(it).uri }
                else -> data?.data?.let { arrayOf(it) }
            }
            filePick?.onReceiveValue(uris)
            filePick = null
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val w = web
        when {
            signIn != null -> signInWeb?.takeIf { it.canGoBack() }?.goBack() ?: closeYouTubeSignIn()
            full -> setFullscreen(false)
            fullscreen != null -> fullscreenDone?.onCustomViewHidden()
            offline != null && playerBox?.visibility == View.VISIBLE -> native?.stopForPage()
            away == Away.DOWNLOADS && pageUp -> leaveDownloads()
            offline == null && w != null && w.canGoBack() -> w.goBack()
            else -> @Suppress("DEPRECATION") super.onBackPressed()
        }
    }

    override fun onPause() {
        super.onPause()
        web?.onPause()   // a video in the page's own (YouTube) player stops; the app's player plays on
    }

    override fun onDestroy() {
        main.removeCallbacks(slow)
        native?.stop()
        native?.release()
        native = null
        controller?.let { MediaController.releaseFuture(it) }
        controller = null
        root.removeAllViews()
        signInWeb?.destroy()
        signInWeb = null
        signIn = null
        web?.destroy()
        web = null
        super.onDestroy()
    }

    companion object {
        private const val PICK_FILES = 1
        /** The page (path from the server's root) another profile's app hands over to this one. */
        private const val EXTRA_PATH = "path"
        private const val ASK_NOTIFY = 3
        /** The launcher shortcut "Downloads" (addShortcuts). */
        private const val ACTION_DOWNLOADS = "dev.russell.mytube.DOWNLOADS"
        /** How long the page may take before the downloads show in its place while it goes on loading. */
        private const val SLOW_MS = 8000L
        /** Google's sign-in for YouTube, ending on YouTube's own page that sets its cookies and goes on to "/". */
        private const val YOUTUBE_SIGN_IN = "https://accounts.google.com/ServiceLogin?service=youtube&uilel=3&passive=true" +
            "&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue%26app%3Dm%26next%3D%252F"
    }
}
