"""MyTube: a personal video front page that works for the viewer.  Run with:  pixi run start

The live copy runs on the VPS behind Cloudflare Access (compose.yml); `pixi run start` runs a local one to work on."""
import contextvars
import copy
import csv
import difflib
import hashlib
import html
import io
import json
import math
import os
import re
import secrets
import sqlite3
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from pathlib import Path

import access
import uvicorn
import ytkey
from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

ytkey.load()  # env var, else (on the laptop) the login keyring
ROOT = Path(__file__).parent
DATA = Path(os.environ.get("PT_DATA") or ROOT)  # the user's state; /app/data on the server
I18N = ROOT / "i18n"  # <lang>.json: the translation of a language profile's menus (English source -> translation)
PORT = int(os.environ.get("PT_PORT") or 8780)  # the local copy (not 8765: AnkiConnect has that one)

if __name__ == "__main__":
    # The launcher for working on the code. uvicorn imports this file again as "server" in a worker process and
    # restarts that worker whenever a .py file here changes, so the launcher itself stops here.
    # The server's container runs uvicorn directly, without reload (Dockerfile).
    print(f"\n  MyTube is at  http://127.0.0.1:{PORT}  (restarts itself when the code changes)\n")
    # (not the Python files of the pixi environment and of Android builds: a build must not restart the server)
    uvicorn.run("server:app", host="127.0.0.1", port=PORT, log_level="warning", reload=True, reload_dirs=[str(ROOT)],
                reload_excludes=[str(ROOT / d) for d in (".pixi", "android") if (ROOT / d).is_dir()])
    raise SystemExit

# ---------------------------------------------------------------- language profiles
#
# The app at / is the default (English) profile; each i18n/<lang>.json adds one at /<lang>/, for watching in that
# language: its own database (follows, playlists, history, settings: nothing is shared), its menus in that
# language, and YouTube asked for videos in it. ProfilePrefix (below the API) takes /<lang> off the path and sets
# PROFILE for the request; db() and everything after it follow PROFILE.
PROFILE = contextvars.ContextVar("profile", default="")
_dicts = {}  # lang -> (the file's mtime, its contents)


def profiles():
    """{prefix: {lang, name, english, region, color}}: "" is the default, English. color is the tab icon's (that of
    the profile's phone app, android/app/src/<lang>/res), None for the default teal."""
    out = {"": {"lang": "en", "name": "English", "english": "English", "region": None, "color": None}}
    for f in sorted(I18N.glob("*.json")):
        meta = lang_dict(f.stem).get("_meta") or {}
        out[f.stem] = {"lang": f.stem, "name": meta.get("name") or f.stem, "english": meta.get("english") or f.stem,
                       "region": meta.get("region"), "color": meta.get("color")}
    return out


def lang_dict(lang):
    """The translations of one language, read again when its file changes (so the local copy needs no restart)."""
    f = I18N / f"{lang}.json"
    try:
        mt = f.stat().st_mtime
    except OSError:
        return {}
    if lang not in _dicts or _dicts[lang][0] != mt:
        _dicts[lang] = (mt, json.loads(f.read_text("utf-8")))
    return _dicts[lang][1]


def prof_lang():
    """The language of the request's profile: None for the default (English) one."""
    return PROFILE.get() or None


def tr(s, **kw):
    """s, an English string the user sees, in the profile's language; {name} placeholders are filled from kw."""
    lang = prof_lang()
    if lang:
        s = lang_dict(lang).get(s, s)
    return re.sub(r"\{(\w+)\}", lambda m: str(kw[m[1]]) if m[1] in kw else m[0], s) if kw else s


def db_file(p=None):
    p = PROFILE.get() if p is None else p
    return DATA / ("state.db" if not p else f"state-{p}.db")


HOME_CONTINUE, HOME_PLAYLISTS, HOME_UPLOADS = 2, 3, 4  # home page, at most: started videos, then "your queue"
HOME_CATALOG, HOME_SUGGEST = 5, 2  # then older videos of followed channels, and a few from channels you might like
CONTINUE_HALF_LIFE = 3    # days: a video started this long ago is on Home every other day, and fades from there
MIN_UPLOAD_SECONDS = 180  # skip Shorts / tiny clips
NEW_DAYS = 14             # uploads this recent get the "new" badge
RECENT_DAYS = 60          # an upload of a followed channel newer than this is in "uploads" on Home; older ones are its back catalog
CATALOG_MAX = 500         # how far back a followed channel's uploads are listed, newest first (about 20 quota units)
CATALOG_EVERY = 30 * 86400  # how often that list is read again; new uploads arrive through the feeds in between
SUGGEST_EVERY = 7 * 86400   # how often featured channels and the suggested channels' uploads are looked at again
SUGGEST_CHANNELS = 16     # the suggested channels kept, with their latest uploads
SUGGEST_VIDEOS = 6        # uploads kept of each
SAVED_MAX = 6             # the most a suggestion scores from videos of it the user saved or watched
SUGGEST_MIN = 2           # the least a suggestion must score: one followed channel featuring it, or two saved videos
LEN_BUCKETS = {"short": (0, 20 * 60), "medium": (20 * 60, 60 * 60), "long": (60 * 60, 10 ** 9)}
# on/off switches kept in kv as "1"/"0", with the value used until the user first touches one
SETTINGS = {"hide_watched": False, "dearrow": True, "calm": True, "ask_intent": True, "sponsorblock": True, "captions": False,
            "mining": False}
# ...but in a language profile: DeArrow's titles are written mostly in English, which is not what one is there for;
# and subtitle mining (subtitles as text to look words up in, for Yomitan, asbplayer and the like) is on
PROFILE_SETTINGS = {"dearrow": False, "mining": True}
DEARROW_TTL = 7 * 86400   # re-ask DeArrow for a video's title/frame after this long
YT_SEARCH_FRESH = 86400   # a repeated search reuses YouTube's answer for a day (each real search costs 100 quota units)
YT_SEARCH_KEEP = 30 * 86400  # after this long a search and the results nobody touched are forgotten
YT_SEARCH_SHOW = 24
HOME_MAX_LEN_CHOICES = (0, 3600, 7200, 10800)  # "uploads longer than this stay off the home page"; 0 is no limit
SPEED_CHOICES = (1, 1.25, 1.5, 1.75, 2)  # the playback speed every video starts at
DL_QUALITY_CHOICES = (360, 480, 720, 1080)  # the tallest picture a download may have
# SponsorBlock categories in the order Settings lists them: (name, what happens by default, colour on the seek bar).
# "skip" skips with an undo, "ask" shows a Skip button while the segment plays, "off" ignores it.
SB_CATS = {"sponsor": ("Sponsor", "skip", "#00d400"), "selfpromo": ("Self-promotion", "skip", "#ffff00"),
           "interaction": ("Reminder to like or subscribe", "ask", "#cc00ff"), "intro": ("Intro", "ask", "#00ffff"),
           "outro": ("End cards and credits", "ask", "#0202ed"), "preview": ("Preview or recap", "ask", "#008fd6"),
           "filler": ("Tangent or filler", "off", "#7300ff"), "music_offtopic": ("Non-music part of a music video", "ask", "#ff9900")}
SB_ACTIONS = ("skip", "ask", "off")
SB_TTL = 86400  # segments are added while a video is new, so ask SponsorBlock again after a day
SB_KEEP = 30 * 86400  # an older answer still serves when SponsorBlock cannot be reached; after this long it is dropped
UA = "Mozilla/5.0 (compatible; local-video-app)"


def words(s):
    return re.findall(r"\w+", (s or "").casefold())


# Search matches whole words and word beginnings ("rust" finds Rust and rustc, not "trust"), and ranks by where
# the words were found: title, then channel. The fields are the two word sets, then title and channel each as one
# normalised string (for the bonus when the query appears in the title as a phrase, and for CJK words).
FIELD_WEIGHT = (3.0, 2.0)


CJK = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff66-\uff9f]")


def relevance(toks, fields):
    """How well a video matches every word of a query; 0 when some word matches nowhere. Japanese, Chinese and
    Korean are written without spaces between words, so a word in those scripts matches anywhere in the title or
    channel name (fields[2] and fields[3]: each as one string) rather than at a word's beginning."""
    total = 0.0
    for t in toks:
        best = 0.0
        for ws, s, fw in zip(fields, fields[2:], FIELD_WEIGHT):
            if CJK.search(t):
                if t in s:
                    best = max(best, fw if t in ws else fw * 0.8)
            elif t in ws:
                best = max(best, fw)
            elif fw * 0.7 > best and len(t) > 1 and any(w.startswith(t) for w in ws):
                best = fw * 0.7
        if not best:
            return 0.0
        total += best
    if len(toks) > 1 and " ".join(toks) in fields[2]:
        total += 2.0
    return total


def to_float(x, default=None):
    try:
        return float(x)
    except (TypeError, ValueError):
        return default


def to_int(x):
    try:
        return int(x)
    except (TypeError, ValueError):
        return None


def parse_dur(iso):
    m = re.fullmatch(r"P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", iso or "")
    if not m:
        return None
    d, h, mi, s = (int(x or 0) for x in m.groups())
    return d * 86400 + h * 3600 + mi * 60 + s


# ---------------------------------------------------------------- state (SQLite)

# `videos` holds every video the app knows: uploads of followed channels (their feeds and back catalogs), the
# latest uploads of suggested channels, playlist entries, YouTube search results, and what Takeout brought in.
# `upload` is 1 for a video found in a channel's own list of uploads, 0 for one met anywhere else. `lang` is the
# language YouTube says it is spoken in (two letters), when YouTube says and the video was described with the key.
# `likes` is its like count (None when hidden or not described with the key), for like_scores().
SCHEMA = """
create table if not exists watched(vid text primary key, ts real, src text);
create table if not exists hidden(vid text primary key, ts real);
create table if not exists follows(channel text primary key, channel_id text, ts real, checked_ts real,
                                   quiet integer default 0, catalog_ts real);
create table if not exists videos(vid text primary key, title text, channel text, channel_id text,
                                  dur integer, published text, upload integer default 0, views integer, lang text,
                                  likes integer);
create table if not exists playlists(id integer primary key, name text, yt_id text, ts real, yt_seen text,
                                     quiet integer default 0, pin integer default 0);
create table if not exists items(playlist_id integer, vid text, pos integer, primary key(playlist_id, vid));
create table if not exists kv(k text primary key, v text);
create table if not exists ratings(vid text primary key, rating integer, ts real, src text);
create table if not exists dearrow(vid text primary key, title text, time real, original integer, ts real);
create table if not exists ytsearch(q text primary key, vids text, ts real);
create table if not exists progress(vid text primary key, pos real, dur real, ts real);
create table if not exists watchlog(day text, vid text, secs real, primary key(day, vid));
create table if not exists intents(ts real, intent text);
create table if not exists descs(vid text primary key, text text, ts real);
create table if not exists sponsor(vid text primary key, segs text, ts real);
create table if not exists featured(cid text primary key, ids text, ts real);
create table if not exists suggest(cid text primary key, name text, ts real, dismissed integer default 0, lang text);
"""
# featured: the channel ids a followed channel features on its own channel page (JSON list), and when that was read.
# suggest: suggested channels, by id: their name, when their latest uploads were fetched (a row with that time and no
# name: the channel could not be read), the language most of them are in, and whether the user said "not interested".


def report_time(payload):
    """When a player's report happened: its "at" (unix seconds), which the phone sends with reports it kept while
    the server was out of reach, else now. Never in the future, and not more than 30 days back."""
    now = time.time()
    try:
        at = float(payload.get("at") or now)
    except (TypeError, ValueError):
        return now
    return min(max(at, now - 30 * 86400), now)


_ready, _ready_lock = set(), threading.Lock()  # the profiles whose database has been brought up to date


@contextmanager
def db():
    if PROFILE.get() not in _ready:
        with _ready_lock:
            if PROFILE.get() not in _ready:
                DATA.mkdir(parents=True, exist_ok=True)
                c = sqlite3.connect(db_file(), timeout=10)
                try:
                    _init_db(c)
                    c.commit()
                finally:
                    c.close()
                _ready.add(PROFILE.get())
    c = sqlite3.connect(db_file(), timeout=10)
    c.row_factory = sqlite3.Row
    try:
        yield c
        c.commit()
    finally:
        c.close()


def kv_get(c, k, default=None):
    r = c.execute("select v from kv where k=?", (k,)).fetchone()
    return r[0] if r else default


def kv_set(c, k, v):
    c.execute("insert into kv(k, v) values(?, ?) on conflict(k) do update set v=excluded.v", (k, str(v)))


def columns(c, table):
    return {r[1] for r in c.execute(f"pragma table_info({table})")}


def _init_db(_c):
    """Create or bring up to date the database of the current profile (db() does, on a profile's first use)."""
    _c.row_factory = sqlite3.Row
    _c.executescript(SCHEMA)
    for _col in ("views integer", "lang text", "likes integer"):
        if _col.split()[0] not in columns(_c, "videos"):
            _c.execute(f"alter table videos add column {_col}")
            if _col.startswith("likes"):
                _c.execute("update follows set catalog_ts=null")  # list the back catalogs again, now with likes
    if "lang" not in columns(_c, "suggest"):
        _c.execute("alter table suggest add column lang text")
    if "yt_seen" not in columns(_c, "playlists"):
        # JSON list of the video ids the YouTube playlist held when it was last imported or synced
        _c.execute("alter table playlists add column yt_seen text")
    if "quiet" not in columns(_c, "follows"):
        _c.execute("alter table follows add column quiet integer default 0")  # 1: followed, but kept off the home page
    if "catalog_ts" not in columns(_c, "follows"):
        _c.execute("alter table follows add column catalog_ts real")  # when its back catalog was last listed
    if "quiet" not in columns(_c, "playlists"):
        _c.execute("alter table playlists add column quiet integer default 0")  # 1: its next video stays off the home page
    if "pin" not in columns(_c, "playlists"):
        _c.execute("alter table playlists add column pin integer default 0")  # 1: its next video is on the home page every day
    for _t in ("watched", "ratings"):  # src='takeout' marks rows that came from a Takeout import, so it can be undone
        if "src" not in columns(_c, _t):
            _c.execute(f"alter table {_t} add column src text")


with db():  # the default profile's, at startup
    pass


def new_pid():
    """A random playlist id, like the existing ones."""
    return secrets.randbelow(2 ** 40) + 2 ** 20


def later_id(c, create=False):
    """The id of the playlist that the one-click "Watch later" button fills: the one remembered in kv, else the
    one named "Watch later", else (only when asked to create it) a new one."""
    saved = to_int(kv_get(c, "watch_later"))
    if saved and c.execute("select 1 from playlists where id=?", (saved,)).fetchone():
        return saved
    r = c.execute("select id from playlists where lower(name) in ('watch later', lower(?)) order by ts", (tr("Watch later"),)).fetchone()
    pid = r[0] if r else None
    if not pid and create:
        pid = c.execute("insert into playlists(id, name, ts) values(?, ?, ?)", (new_pid(), tr("Watch later"), time.time())).lastrowid
    if pid:
        kv_set(c, "watch_later", pid)
    return pid


def setting_defaults():
    return {**SETTINGS, **PROFILE_SETTINGS} if prof_lang() else SETTINGS


class State:
    def __init__(self, c):
        self.watched = {r[0]: r[1] for r in c.execute("select vid, ts from watched")}
        self.hidden = {r[0] for r in c.execute("select vid from hidden")}
        self.follows = {r[0]: r[1] for r in c.execute("select channel, channel_id from follows")}
        self.videos = {r["vid"]: dict(r) for r in c.execute("select * from videos")}
        self.ratings = {r[0]: r[1] for r in c.execute("select vid, rating from ratings")}  # 1 liked, -1 disliked
        self.settings = {k: kv_get(c, k, "1" if on else "0") == "1" for k, on in setting_defaults().items()}
        self.progress = {r["vid"]: dict(r) for r in c.execute("select * from progress")}  # started, not finished
        self.hide_watched = self.settings["hide_watched"]
        self.quiet = {r[0] for r in c.execute("select channel from follows where quiet=1")}
        self.home_max_len = to_int(kv_get(c, "home_max_len")) or 0
        self.speed = to_float(kv_get(c, "speed"), 1)
        self.dl_quality = to_int(kv_get(c, "dl_quality")) or 720
        self.sb = {k: kv_get(c, "sb:" + k, d[1]) for k, d in SB_CATS.items()}  # category -> skip / ask / off
        self.in_pl = {}  # vid -> (id, name) of the oldest playlist that holds it
        for r in c.execute("select i.vid, p.id, p.name from items i join playlists p on p.id=i.playlist_id "
                           "order by p.ts desc"):
            self.in_pl[r[0]] = (r[1], r[2])
        self.later_id = later_id(c)
        self.later = ({r[0] for r in c.execute("select vid from items where playlist_id=?", (self.later_id,))}
                      if self.later_id else set())
        self.featured = {r[0]: json.loads(r[1]) for r in c.execute("select cid, ids from featured")}
        self.suggest = {r["cid"]: dict(r) for r in c.execute("select * from suggest")}
        self.da = {}  # vid -> DeArrow title/frame, only what is cached and fresh; the frontend asks for the rest
        if self.settings["dearrow"]:
            self.da = {r["vid"]: {"title": r["title"], "time": r["time"], "original": bool(r["original"])}
                       for r in c.execute("select * from dearrow where ts > ?", (time.time() - DEARROW_TTL,))}

    def available(self, vid):
        return vid in self.videos

    def dur(self, vid):
        return (self.videos.get(vid) or {}).get("dur")

    def is_new(self, vid):
        e = self.videos.get(vid)
        if not e or not e["upload"] or e["channel"] not in self.follows or vid in self.watched:
            return False
        return (e["published"] or "") >= (date.today() - timedelta(days=NEW_DAYS)).isoformat()

    def own(self, vid):
        """Is this one of the user's own videos: an upload of a followed channel, in a playlist, watched, rated or
        started? (The rest are suggestions and leftovers of YouTube searches.)"""
        e = self.videos.get(vid)
        return bool(e and ((e["upload"] and e["channel"] in self.follows) or vid in self.in_pl or vid in self.watched
                           or vid in self.ratings or vid in self.progress))


_snap = {}  # profile -> (its database's data_version, when, the State read then)
_snap_lock = threading.Lock()
_snap_watch = {}  # profile -> a connection that never writes: its data_version moves when any other connection commits


def snapshot(c):
    """The user's state as c sees it. Reading it takes tens of milliseconds and a page asks several endpoints in
    a row, so the last one is kept while nothing has been written to state.db (and for a minute at most: what is
    "new" or fresh also depends on the clock). A connection with changes of its own not yet committed gets a new
    one. Nothing may change a State: requests share it."""
    if c.in_transaction:
        return State(c)
    p = PROFILE.get()
    with _snap_lock:
        if p not in _snap_watch:
            _snap_watch[p] = sqlite3.connect(db_file(), check_same_thread=False)
        ver = _snap_watch[p].execute("pragma data_version").fetchone()[0]
        old = _snap.get(p)
        if not old or old[0] != ver or time.time() - old[1] > 60:
            _snap[p] = old = (ver, time.time(), State(c))
        return copy.copy(old[2])


def card(vid, st):
    e = st.videos[vid]
    d = {"vid": vid, "title": e["title"], "channel": e["channel"], "pub": e["published"], "views": e["views"],
         "upload": bool(e["upload"]), "new": st.is_new(vid), "dur": e["dur"]}
    d["watched"] = vid in st.watched
    d["followed"] = d["channel"] in st.follows
    d["rating"] = st.ratings.get(vid, 0)
    d["later"] = vid in st.later
    pr = st.progress.get(vid)
    if pr and not d["watched"]:
        d["resume"] = int(pr["pos"])
        d["frac"] = round(pr["pos"] / pr["dur"], 3) if pr["dur"] else 0
    if vid in st.da:
        d["da"] = st.da[vid]
    return d


def passes(vid, st, length=""):
    if length:
        d = st.dur(vid)
        lo, hi = LEN_BUCKETS.get(length, (0, 10 ** 9))
        if d is None or not lo <= d < hi:
            return False
    return True


# ---------------------------------------------------------------- YouTube API

def yt(path, **params):
    key = os.environ.get("YOUTUBE_API_KEY")
    if not key:
        raise HTTPException(400, tr("This needs a YouTube API key: start the app with YOUTUBE_API_KEY set (see Settings)."))
    params["key"] = key
    url = f"https://www.googleapis.com/youtube/v3/{path}?{urllib.parse.urlencode(params)}"
    try:
        with urllib.request.urlopen(url, timeout=20) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        try:
            msg = json.load(e)["error"]["message"]
        except Exception:
            msg = str(e.reason)
        raise HTTPException(502, tr("YouTube API error {code}: {msg}", code=e.code, msg=msg))
    except OSError:
        raise HTTPException(502, tr("Could not reach the YouTube API (network problem?)."))


def has_key():
    return bool(os.environ.get("YOUTUBE_API_KEY"))


def fetch_video_info(vids):
    out = {}
    for i in range(0, len(vids), 50):
        r = yt("videos", part="snippet,contentDetails,statistics", id=",".join(vids[i:i + 50]))
        for it in r.get("items", []):
            sn = it["snippet"]
            out[it["id"]] = {"title": sn["title"], "channel": sn["channelTitle"], "cid": sn["channelId"],
                             "dur": parse_dur(it["contentDetails"].get("duration")) or 0,
                             "pub": sn["publishedAt"][:10],
                             "views": to_int(it.get("statistics", {}).get("viewCount")),
                             "likes": to_int(it.get("statistics", {}).get("likeCount")),  # None when hidden
                             "live": sn.get("liveBroadcastContent", "none") != "none",
                             "lang": (sn.get("defaultAudioLanguage") or sn.get("defaultLanguage") or "")[:2].lower() or None,
                             "desc": sn.get("description") or ""}
    return out


def playable(info):
    """Not a Short or a clip, and not a live stream (or one still to come)."""
    return info["dur"] >= MIN_UPLOAD_SECONDS and not info["live"]


def add_video(c, vid, info, upload=0, channel=None, desc=False):
    """Store a video (or, if known, mark it an upload and refresh its view and like counts). Its description is
    kept only when asked: most videos are never opened, and an opened one fetches its own."""
    c.execute("insert into videos(vid, title, channel, channel_id, dur, published, upload, views, lang, likes) "
              "values(?,?,?,?,?,?,?,?,?,?) on conflict(vid) do update set upload=max(upload, excluded.upload), "
              "views=coalesce(excluded.views, views), likes=coalesce(excluded.likes, likes), "
              "dur=coalesce(dur, excluded.dur), lang=coalesce(lang, excluded.lang)",
              (vid, info["title"], channel or info["channel"], info["cid"], info["dur"], info["pub"], upload,
               info.get("views"), info.get("lang"), info.get("likes")))
    if desc and info.get("desc") is not None:
        c.execute("insert or replace into descs(vid, text, ts) values(?,?,?)", (vid, info["desc"], time.time()))


def learn_videos(c, vids):
    """Fetch and store YouTube's details for the videos not known yet. Returns the ids YouTube would not
    describe (deleted or private)."""
    known = {r[0] for r in c.execute("select vid from videos")}
    need = list(dict.fromkeys(v for v in vids if v not in known))
    fresh = fetch_video_info(need) if need else {}
    for vid, i in fresh.items():
        add_video(c, vid, i, desc=True)
    return {v for v in need if v not in fresh}


def yt_playlist_vids(yt_id, cap=500):
    vids, token = [], None
    while len(vids) < cap:
        extra = {"pageToken": token} if token else {}
        r = yt("playlistItems", part="contentDetails", playlistId=yt_id, maxResults=50, **extra)
        vids += [i["contentDetails"]["videoId"] for i in r.get("items", [])]
        token = r.get("nextPageToken")
        if not token:
            break
    return list(dict.fromkeys(vids))[:cap]


FEED_NS = {"a": "http://www.w3.org/2005/Atom", "yt": "http://www.youtube.com/xml/schemas/2015",
           "m": "http://search.yahoo.com/mrss/"}


def feed_uploads(cid):
    """A channel's latest uploads from YouTube's public feed, which needs no API key (so uploads refresh without
    one): {name, items: [{vid, title, pub, views}]}, newest first, at most 15. The feed of the channel's "videos"
    playlist (UULF) leaves out Shorts and live streams; when YouTube does not serve it, the channel's whole feed is
    read and the entries that link to /shorts/ are dropped. The feed has no durations."""
    import xml.etree.ElementTree as ET
    last = None
    for q in (f"playlist_id=UULF{cid[2:]}", f"channel_id={cid}"):
        req = urllib.request.Request(f"https://www.youtube.com/feeds/videos.xml?{q}",
                                     headers={"User-Agent": "Mozilla/5.0 (MyTube)"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                root = ET.fromstring(r.read())
        except urllib.error.HTTPError as e:
            last = f"YouTube's feed answered {e.code}"
            continue
        except (OSError, ET.ParseError):
            last = "Could not reach YouTube (network problem?)"
            break
        out = []
        for en in root.findall("a:entry", FEED_NS):
            vid = en.findtext("yt:videoId", "", FEED_NS)
            link = en.find("a:link", FEED_NS)
            if not re.fullmatch(r"[\w-]{11}", vid) or (link is not None and "/shorts/" in link.get("href", "")):
                continue
            stats = en.find("m:group/m:community/m:statistics", FEED_NS)
            out.append({"vid": vid, "title": en.findtext("a:title", "", FEED_NS),
                        "pub": en.findtext("a:published", "", FEED_NS)[:10],
                        "views": to_int(stats.get("views")) if stats is not None else None})
        name = root.findtext("a:author/a:name", "", FEED_NS) or root.findtext("a:entry/a:author/a:name", "", FEED_NS)
        return {"name": name.strip(), "items": out}
    raise HTTPException(502, last)


def channel_id_for(c, name, cid):
    """The YouTube channel id of a followed channel: stored, else that of a known video of a channel by that name."""
    if cid:
        return cid
    r = c.execute("select channel_id from videos where channel=? and channel_id is not null limit 1", (name,)).fetchone()
    return r[0] if r else None


_refresh_lock = threading.Lock()


def refresh_uploads():
    """Pull recent uploads for every followed channel. The list of uploads comes from YouTube's public feeds, which
    need no key; with the API key, new videos are then described by videos.list (1 quota unit per 50 videos), which
    gives their length and drops Shorts and live streams, and uploads found without a key get their length filled
    in. Without the key an upload has no length until it is played."""
    added, errors = 0, []
    key = has_key()
    with _refresh_lock:
        with db() as c:
            follows = [(r[0], channel_id_for(c, r[0], r[1])) for r in c.execute("select channel, channel_id from follows").fetchall()]
            known = {r[0] for r in c.execute("select vid from videos where upload=1")}
            asked = float(kv_get(c, "last_refresh", 0) or 0)

        def one(f):
            name, cid = f
            if not cid:
                return name, None, None, "could not find its YouTube channel id"
            try:
                return name, cid, feed_uploads(cid)["items"], None
            except HTTPException as e:
                return name, cid, None, e.detail
        with ThreadPoolExecutor(8) as ex:
            got = list(ex.map(one, follows))
        fresh = {}  # vid -> (channel name, what the feed says)
        for name, cid, entries, err in got:
            if err:
                errors.append(f"{name}: {err}")
                continue
            with db() as c:
                c.execute("update follows set channel_id=?, checked_ts=? where channel=?", (cid, time.time(), name))
            for e in entries:
                if e["vid"] not in known:
                    fresh.setdefault(e["vid"], (name, dict(e, cid=cid)))
        info, short, described = {}, set(), False
        if key:
            try:
                with db() as c:  # uploads stored without a length, found while there was no key
                    nodur = [r[0] for r in c.execute("select vid from videos where upload=1 and dur is null")]
                info = fetch_video_info(list(fresh) + nodur)
                described = True
                short = {v for v, i in info.items() if not playable(i)}
                with db() as c:
                    for v in nodur:
                        if v in info:
                            c.execute("update videos set dur=?, upload=? where vid=?",
                                      (info[v]["dur"], 0 if v in short else 1, v))
            except HTTPException as e:
                errors.append(f"video details: {e.detail}")
        with db() as c:
            for vid, (name, e) in fresh.items():
                if vid in short or (described and vid not in info):  # too short, live, or not public
                    continue
                i = info.get(vid) or {"title": e["title"], "channel": name, "cid": e["cid"], "dur": None,
                                      "pub": e["pub"], "views": e["views"]}
                add_video(c, vid, i, upload=1, channel=name)
                added += 1
            # not when a channel was followed during this run (that sets 0): it was not in the list read above
            if asked == 0 or float(kv_get(c, "last_refresh", 0) or 0) != 0:
                kv_set(c, "last_refresh", time.time())
    return {"added": added, "errors": errors}


_catalog_lock = threading.Lock()


def refresh_catalog():
    """List the older uploads of followed channels (needs the key): up to CATALOG_MAX of each channel's videos,
    newest first, from its "videos" playlist (UULF: no Shorts or live streams; the whole uploads playlist, UU, when
    there is no such playlist), described by videos.list (all of them, known ones too, so their view and like counts
    stay fresh). Done when a channel is followed and then every CATALOG_EVERY; new uploads come in through the
    feeds meanwhile. About 2 quota units per 50 videos."""
    if not has_key():
        return {"channels": 0, "added": 0, "errors": []}
    added, done, errors = 0, 0, []
    with _catalog_lock:
        with db() as c:
            due = [(r[0], channel_id_for(c, r[0], r[1])) for r in c.execute(
                "select channel, channel_id from follows where catalog_ts is null or catalog_ts < ?",
                (time.time() - CATALOG_EVERY,)).fetchall()]

        def one(f):
            name, cid = f
            if not cid:
                return name, None, "could not find its YouTube channel id"
            try:
                try:
                    vids = yt_playlist_vids("UULF" + cid[2:], CATALOG_MAX)
                except HTTPException:
                    vids = yt_playlist_vids("UU" + cid[2:], CATALOG_MAX)
                return name, (fetch_video_info(vids) if vids else {}), None
            except HTTPException as e:
                return name, None, e.detail
        with ThreadPoolExecutor(4) as ex:
            for name, info, err in ex.map(one, due):
                if err:
                    errors.append(f"{name}: {err}")
                    continue
                with db() as c:
                    for vid, i in info.items():
                        if playable(i):
                            add_video(c, vid, i, upload=1, channel=name)
                            added += 1
                    c.execute("update follows set catalog_ts=? where channel=?", (time.time(), name))
                done += 1
    return {"channels": done, "added": added, "errors": errors}


# ---------------------------------------------------------------- suggested channels
#
# Channels the user does not follow but might like, from two places: the channels that followed channels feature
# on their own channel pages (channelSections, with the key), and channels the user keeps saving, liking or
# watching videos of. Each suggested channel's latest uploads are kept, so Discover can show them and Home can
# offer one or two.

def suggestions(st):
    """[{cid, name, score, by, saved, watched, ts}], best first. A followed channel featuring it counts 2 (`by`
    lists their names); each of its videos in a playlist or liked counts 1 and each one watched 0.5, SAVED_MAX at
    most together; each one disliked counts -1. Channels the user said "not interested" to are left out, and so are
    channels speaking a language the user does not watch in, as far as YouTube says (many a channel features its
    own versions in other languages)."""
    followed = {cid for cid in st.follows.values() if cid}
    names = {cid: n for n, cid in st.follows.items() if cid}
    score, by, saved, watched, name = Counter(), defaultdict(list), Counter(), Counter(), {}
    mine, theirs = Counter(), defaultdict(Counter)  # languages of the user's own videos, and of each other channel's
    for cid, ids in st.featured.items():
        if cid in names:  # (not of a channel unfollowed since)
            for x in dict.fromkeys(ids):
                if x not in followed:
                    score[x] += 2
                    by[x].append(names[cid])
    for e in st.videos.values():
        x = e["channel_id"]
        if e["lang"] and st.own(e["vid"]):
            mine[e["lang"]] += 1
        if not x or x in followed or e["channel"] in st.follows:
            continue
        if e["lang"]:
            theirs[x][e["lang"]] += 1
        name.setdefault(x, e["channel"])
        v, r = e["vid"], st.ratings.get(e["vid"], 0)
        if v in st.in_pl or r > 0:
            saved[x] += 1
        elif v in st.watched:
            watched[x] += 1
        if r < 0:
            score[x] -= 1
    for x in set(saved) | set(watched):  # (a whole channel's worth saved in one playlist is not 400 reasons)
        score[x] += min(SAVED_MAX, saved[x] + 0.5 * watched[x])
    total = sum(mine.values())
    langs = {k for k, n in mine.items() if n >= 0.05 * total} if total >= 20 else None
    if prof_lang():  # a language profile is for that language, whatever else has been watched in it
        langs = {prof_lang().split("-")[0]}
    out = []
    for x, s in score.items():
        row = st.suggest.get(x) or {}
        if s < SUGGEST_MIN or row.get("dismissed"):
            continue
        if row.get("ts") and not row.get("name") and row["ts"] > time.time() - SUGGEST_EVERY:
            continue  # its feed answered 404 lately: refresh_suggest tries it again once that is old
        lang = theirs[x].most_common(1)[0][0] if theirs[x] else row.get("lang")
        if langs and lang and lang not in langs:
            continue
        out.append({"cid": x, "name": row.get("name") or name.get(x), "score": s, "by": sorted(by[x], key=str.lower),
                    "saved": saved[x], "watched": watched[x], "ts": row.get("ts")})
    out.sort(key=lambda s: (-s["score"], -s["saved"] - s["watched"], s["cid"]))  # (stable as names become known)
    return out


def names_list(ns):
    return (ns[0] if len(ns) == 1 else tr("{a} and {b}", a=ns[0], b=ns[1]) if len(ns) == 2
            else tr("{a}, {b} and {n} more", a=ns[0], b=ns[1], n=len(ns) - 2))


def suggest_why(s, short=False):
    """Why a channel is suggested, in personal terms: "Featured by Veritasium and Numberphile; 3 of its videos are
    in your playlists or likes". Short: the first reason only."""
    bits = []
    if s["by"]:
        bits.append(tr("Featured by {names}", names=names_list(s["by"])))
    if s["saved"]:
        n = s["saved"]
        bits.append(tr("{n} of its videos is in your playlists or likes" if n == 1 else
                       "{n} of its videos are in your playlists or likes", n=n)
                    if bits or not short else tr("You saved {n} of its videos", n=n))
    elif s["watched"]:
        bits.append(tr("you watched {n} of its videos" if bits else "You watched {n} of its videos", n=s["watched"]))
    return bits[0] if short or len(bits) == 1 else tr("{a}; {b}", a=bits[0], b=bits[1])


_suggest_lock = threading.Lock()


def refresh_suggest(force=False):
    """Look again at whom to suggest: what each followed channel features (1 quota unit each, with the key; not
    again within SUGGEST_EVERY unless forced), then the latest uploads of the best SUGGEST_CHANNELS candidates from
    their feeds (no key needed; with it, their lengths too, and Shorts and live streams left out)."""
    errors, now = [], time.time()
    key = has_key()
    with _suggest_lock:
        with db() as c:
            st = State(c)
        if key:
            with db() as c:
                fresh = {r[0] for r in c.execute("select cid from featured where ts > ?", (now - SUGGEST_EVERY,))}
            todo = [cid for cid in dict.fromkeys(st.follows.values()) if cid and (force or cid not in fresh)]

            def feat(cid):
                try:
                    r = yt("channelSections", part="contentDetails", channelId=cid)
                except HTTPException as e:
                    return cid, None, e.detail
                return cid, [x for s in r.get("items", []) for x in (s.get("contentDetails") or {}).get("channels") or []], None
            with ThreadPoolExecutor(8) as ex:
                got = list(ex.map(feat, todo))
            with db() as c:
                for cid, ids, err in got:
                    if err:
                        errors.append(err)
                    else:
                        c.execute("insert or replace into featured(cid, ids, ts) values(?,?,?)", (cid, json.dumps(ids), now))
                st = State(c)
        # Twice as many candidates as are kept are looked at: some turn out to speak another language
        pool = suggestions(st)[:2 * SUGGEST_CHANNELS]
        stale = [s for s in pool if force or not s["ts"] or s["ts"] < now - SUGGEST_EVERY]

        def feed(s):
            try:
                return s, feed_uploads(s["cid"]), None
            except HTTPException as e:
                return s, None, e.detail
        with ThreadPoolExecutor(8) as ex:
            got = list(ex.map(feed, stale))
        info = {}
        if key:
            want = [e["vid"] for _, f, _ in got if f for e in f["items"] if e["vid"] not in st.videos]
            try:
                info = fetch_video_info(want) if want else {}
            except HTTPException as e:
                errors.append(e.detail)
                key = False  # store what the feeds say, lengths unknown
        with db() as c:
            for s, f, err in got:
                if err:
                    errors.append(f"{s['name'] or s['cid']}: {err}")
                    if "404" in err:  # no such channel (any more): not to be tried again for a while
                        c.execute("insert into suggest(cid, ts) values(?,?) on conflict(cid) do update set ts=excluded.ts",
                                  (s["cid"], now))
                    continue
                name = f["name"] or s["name"] or s["cid"]
                n = 0
                for e in f["items"]:
                    if n >= SUGGEST_VIDEOS:
                        break
                    if e["vid"] in st.videos:
                        c.execute("update videos set upload=1 where vid=?", (e["vid"],))
                        n += 1
                        continue
                    i = info.get(e["vid"])
                    if key and not (i and playable(i)):
                        continue
                    add_video(c, e["vid"], i or {"title": e["title"], "channel": name, "cid": s["cid"], "dur": None,
                                                 "pub": e["pub"], "views": e["views"]}, upload=1, channel=name)
                    n += 1
                lang = Counter(info[e["vid"]]["lang"] for e in f["items"] if info.get(e["vid"], {}).get("lang")).most_common(1)
                c.execute("insert into suggest(cid, name, ts, lang) values(?,?,?,?) on conflict(cid) do update set "
                          "name=excluded.name, ts=excluded.ts, lang=coalesce(excluded.lang, lang)",
                          (s["cid"], name, now, lang[0][0] if lang else None))
            top = suggestions(State(c))[:SUGGEST_CHANNELS]
            prune_channels(c, {s["cid"] for s in top})
            kv_set(c, "last_suggest", now)
    return {"channels": len(top), "errors": errors}


def prune_channels(c, keep):
    """Forget the uploads kept of channels that are neither followed nor among the suggested ones (channel ids in
    `keep`), except videos the user did something with: in a playlist, watched, rated, hidden or started."""
    keep = set(keep) | {r[0] for r in c.execute("select channel_id from follows where channel_id is not null")}
    names = {r[0] for r in c.execute("select channel from follows")}
    used = set()
    for t in ("items", "watched", "ratings", "hidden", "progress"):
        used |= {r[0] for r in c.execute(f"select vid from {t}")}
    gone = [(r[0],) for r in c.execute("select vid, channel, channel_id from videos where upload=1")
            if r[2] not in keep and r[1] not in names and r[0] not in used]
    c.executemany("delete from videos where vid=?", gone)
    if gone:
        c.execute("delete from descs where vid not in (select vid from videos)")


# The background job, started from /api/mix: uploads every 12 hours, back catalogs of channels that need one (at
# most hourly, so a run out of quota is not retried on every page), suggestions weekly.
_bg_lock = threading.Lock()


def maybe_refresh_in_background():
    now = time.time()
    with db() as c:
        if not c.execute("select 1 from follows limit 1").fetchone():
            return
        due_up = now - float(kv_get(c, "last_refresh", 0)) >= 12 * 3600
        due_cat = (has_key() and now - float(kv_get(c, "last_catalog", 0)) >= 3600
                   and c.execute("select 1 from follows where catalog_ts is null or catalog_ts < ? limit 1",
                                 (now - CATALOG_EVERY,)).fetchone() is not None)
        due_sug = now - float(kv_get(c, "last_suggest_try", 0)) >= SUGGEST_EVERY
        if not (due_up or due_cat or due_sug) or not _bg_lock.acquire(blocking=False):
            return
        try:
            for k, due in (("last_refresh", due_up), ("last_catalog", due_cat), ("last_suggest_try", due_sug)):
                if due:
                    kv_set(c, k, now)
            c.commit()
        except BaseException:  # (e.g. the database locked): let the next page try again, rather than never
            _bg_lock.release()
            raise

    def run():
        try:
            for fn, due in ((refresh_uploads, due_up), (refresh_catalog, due_cat), (refresh_suggest, due_sug)):
                if due:
                    try:
                        r = fn()
                        if r.get("errors"):
                            print(f"{fn.__name__}: {len(r['errors'])} problem(s), first: {r['errors'][0]}", flush=True)
                    except Exception:
                        traceback.print_exc()
        finally:
            _bg_lock.release()
    threading.Thread(target=contextvars.copy_context().run, args=(run,), daemon=True).start()  # (in this profile)


# ---------------------------------------------------------------- the daily mix

def rnd(seed, vid):
    h = hashlib.blake2b(f"{seed}:{vid}".encode(), digest_size=8).digest()
    return (int.from_bytes(h, "big") + 1) / (2 ** 64 + 2)


def playlist_rows(c):
    pls = [dict(r) for r in c.execute("select * from playlists order by ts")]
    for p in pls:
        p["vids"] = [r[0] for r in c.execute("select vid from items where playlist_id=? order by pos", (p["id"],))]
    return pls


LIKE_PRIOR_VIEWS = 1000  # a video's like ratio is pulled towards its channel's typical one as if from this many views


def like_scores(st):
    """How well liked each video is for its channel: likes per view, smoothed towards the channel's median ratio
    (so a video with a few hundred views is not judged on a handful of likes). Within a channel this says which of
    its videos its viewers liked best, without favouring the ones that went viral. Videos whose like count is
    hidden or not fetched yet are left out. Returns ({vid: score}, {channel: median ratio})."""
    raw = defaultdict(dict)
    for e in st.videos.values():
        if e.get("likes") is not None and e["views"]:
            raw[e["channel"]][e["vid"]] = (e["likes"], e["views"])
    scores, medians = {}, {}
    for ch, vs in raw.items():
        rs = sorted(l / v for l, v in vs.values())
        m = rs[len(rs) // 2]
        if not m:  # likes hidden or never given: nothing to tell its videos apart by
            continue
        medians[ch] = m
        for vid, (l, v) in vs.items():
            scores[vid] = (l + m * LIKE_PRIOR_VIEWS) / (v + LIKE_PRIOR_VIEWS)
    return scores, medians


def channel_pull(st):
    """How much the user's own marks lean towards each channel, as a multiplier for sampling weights (0.3 to 4):
    a like counts +1 and a dislike -1, watched videos +0.3 each (1.5 at most), saved ones +0.2 each (1 at most)."""
    lean, seen, saved = defaultdict(float), Counter(), Counter()
    for v, r in st.ratings.items():
        if v in st.videos:
            lean[st.videos[v]["channel"]] += r
    for v in st.watched:
        if v in st.videos:
            seen[st.videos[v]["channel"]] += 1
    for v in st.in_pl:
        if v in st.videos:
            saved[st.videos[v]["channel"]] += 1
    for ch, n in seen.items():
        lean[ch] += min(1.5, 0.3 * n)
    for ch, n in saved.items():
        lean[ch] += min(1.0, 0.2 * n)
    return {ch: min(4.0, max(0.3, math.exp(0.6 * x))) for ch, x in lean.items()}


def today_tally(c):
    """What has been played today: seconds of playback and how many videos got at least a minute of it."""
    r = c.execute("select coalesce(sum(secs), 0), coalesce(sum(secs >= 60), 0) from watchlog where day=?",
                  (date.today().isoformat(),)).fetchone()
    return {"secs": int(r[0]), "videos": int(r[1])}


def build_mix(c, length=""):
    """The home page: one large pick and a single grid of what the user already chose (videos they started, the
    next in their playlists, recent uploads from followed channels), older videos from followed channels, and one
    or two from channels they might like. It is a fixed, small page, stable for the whole day: each video gets a
    fixed random draw from (date, reshuffle count), so following a channel or watching something only nudges it
    instead of redealing."""
    st = snapshot(c)
    today = date.today()
    day0 = datetime.combine(today, datetime.min.time()).timestamp()
    seed = f"{today.isoformat()}:{kv_get(c, 'reshuffle:' + today.isoformat(), 0)}"
    done = {v for v, t in st.watched.items() if t < day0} | st.hidden  # watched today stays, shown as visited
    if st.hide_watched:
        done |= set(st.watched)
    done |= {v for v, r in st.ratings.items() if r < 0}
    reasons = {}

    def fits(e):  # an upload that may be on Home: not too long for the setting, and through the filter
        return not (st.home_max_len and (e["dur"] or 0) > st.home_max_len) and passes(e["vid"], st, length)

    # 0. Continue: started and not finished, most recent first. One played in the last day is always offered; an
    #    older one only on some days, ever fewer as it ages, so a video left unfinished on purpose fades from Home
    #    (all of them stay at the top of History).
    now = time.time()
    cont = [v for v, p in sorted(st.progress.items(), key=lambda x: -x[1]["ts"])
            if v not in st.watched and v not in st.hidden and st.available(v) and passes(v, st, length)
            and rnd(seed + "co", v) < 0.5 ** (max(0.0, (now - p["ts"]) / 86400 - 1) / CONTINUE_HALF_LIFE)]
    cont = cont[:HOME_CONTINUE]
    used = set(cont)

    # 1. Queue, part one: the next unwatched video of saved playlists, a different few each day
    # (not of playlists the user keeps off the home page).
    nexts = []
    for p in playlist_rows(c):
        if p["quiet"]:
            continue
        nxt = next((v for v in p["vids"] if v not in done and st.available(v)), None)
        if nxt and nxt not in used and nxt not in reasons and passes(nxt, st, length):
            reasons[nxt] = {"kind": "next", "text": tr("Next in: {name}", name=p["name"]), "playlist": p["id"], "pin": bool(p["pin"])}
            nexts.append(nxt)
    # Pinned playlists are all there, every day; the others fill what is left of the few places. "Watch later"
    # is the queue filled one click at a time, so its next video is always among them
    nexts = sorted(nexts, key=lambda v: (not reasons[v]["pin"], reasons[v]["playlist"] != st.later_id, rnd(seed + "pl", v)))
    nexts = nexts[:max(HOME_PLAYLISTS, sum(reasons[v]["pin"] for v in nexts))]
    used |= set(nexts)

    # 2. Queue, part two: recent uploads from followed channels, new ones first, one per channel
    # (not from channels the user keeps off the home page, and not longer than the limit set in Settings).
    recent = (today - timedelta(days=RECENT_DAYS)).isoformat()
    mine = [e for e in st.videos.values() if e["upload"] and e["channel"] in st.follows and e["channel"] not in st.quiet
            and e["vid"] not in done and e["vid"] not in used and fits(e)]
    ups = sorted((e for e in mine if (e["published"] or "") >= recent),
                 key=lambda e: (not st.is_new(e["vid"]), rnd(seed + "up", e["vid"])))
    uploads, per_channel = [], Counter()
    for e in ups:
        if len(uploads) >= HOME_UPLOADS:
            break
        if per_channel[e["channel"]]:
            continue
        per_channel[e["channel"]] += 1
        uploads.append(e["vid"])
        reasons[e["vid"]] = {"kind": "upload", "text": tr("New from a channel you follow") if st.is_new(e["vid"])
                             else tr("From a channel you follow")}
    used |= set(uploads)

    # 3. The back catalogs of followed channels: older videos, only the better-liked half of each channel's
    #    (like_scores(); all of a channel's while none of its like counts are known), sampled by how well liked
    #    they are and how much the user's own likes, watching and saving lean towards the channel; one per
    #    channel, and none from a channel that already has a recent upload above.
    pull = channel_pull(st)
    liked, median = like_scores(st)

    def catalog_weight(e):
        m = median.get(e["channel"])
        return pull.get(e["channel"], 1.0) * (1.0 if m is None else (liked[e["vid"]] / m) ** 2)
    old = [e for e in mine if e["vid"] not in used and (e["published"] or "") < recent
           and (e["channel"] not in median or liked.get(e["vid"], 0) >= median[e["channel"]])]
    ranked = sorted(old, key=lambda e: rnd(seed + "ca", e["vid"]) ** (1 / catalog_weight(e)), reverse=True)
    catalog = []
    for e in ranked:
        if len(catalog) >= HOME_CATALOG:
            break
        if per_channel[e["channel"]]:
            continue
        per_channel[e["channel"]] += 1
        catalog.append(e["vid"])
        reasons[e["vid"]] = {"kind": "catalog", "text": tr("From the back catalog of a channel you follow")}
    used |= set(catalog)

    # 4. From channels you might like: one recent upload each from a few of the suggested channels, the better
    #    suggestions more often.
    by_cid = defaultdict(list)
    for e in st.videos.values():
        if e["upload"] and e["channel_id"] and e["vid"] not in done and e["vid"] not in used and fits(e):
            by_cid[e["channel_id"]].append(e["vid"])
    cands = []
    for s in suggestions(st)[:SUGGEST_CHANNELS]:
        if by_cid[s["cid"]]:
            vid = max(by_cid[s["cid"]], key=lambda v: rnd(seed + "sg", v))
            cands.append((rnd(seed + "sc", s["cid"]) ** (1 / s["score"]), vid, s))
    sugg = []
    for _, vid, s in sorted(cands, key=lambda x: x[0], reverse=True)[:HOME_SUGGEST]:
        sugg.append(vid)
        reasons[vid] = {"kind": "suggest", "text": suggest_why(s, short=True), "discover": True}

    def out(vids):
        return [dict(card(v, st), reason=reasons.get(v)) for v in vids]
    for v in cont:
        reasons.setdefault(v, {"kind": "continue", "text": tr("Continue watching")})

    # The large pick: most days one from the back catalogs, some days a new upload or a suggestion instead.
    new_ups = [v for v in uploads if st.is_new(v)]
    r = rnd(seed, "lead")
    lead = ((new_ups[:1] if new_ups and r < 0.3 else sugg[:1] if sugg and r > 0.85 else [])
            or catalog[:1] or uploads[:1] or sugg[:1])
    rest = [[v for v in xs if v not in lead] for xs in (cont, nexts, uploads, catalog, sugg)]

    # Then a single grid, dealt like a riffle: each list keeps its own order, but they are interleaved by a
    # draw per video, so the kinds mix differently each day. The user's own things lean towards the top.
    def key(i, n, vid, own):
        return (i + rnd(seed + "ord", vid)) / n * (0.6 if own else 1.0)
    order = sorted(((key(i, len(xs), v, k < 3), v) for k, xs in enumerate(rest) for i, v in enumerate(xs)))
    return {"lead": out(lead), "items": out([v for _, v in order]), "today": today_tally(c)}


# ---------------------------------------------------------------- API

app = FastAPI(title="MyTube")


@app.middleware("http")
async def cloudflare_access(request: Request, call_next):
    """On the server, every request must carry a valid Cloudflare Access token (access.py); off on the laptop."""
    why = await run_in_threadpool(access.check, request.headers)  # fetching Cloudflare's keys must not block the loop
    if why:
        return JSONResponse({"detail": "Refused: " + why}, status_code=403)
    return await call_next(request)


@app.get("/api/boot")
def boot():
    with db() as c:
        st = snapshot(c)
        new_by = Counter(e["channel"] for e in st.videos.values() if st.is_new(e["vid"]))
        pls = []
        for p in playlist_rows(c):
            vids = [v for v in p["vids"] if st.available(v)]
            pls.append({"id": p["id"], "name": p["name"], "total": len(vids),
                        "done": sum(v in st.watched for v in vids)})
        return {"has_key": has_key(),
                "settings": st.settings, "home_max_len": st.home_max_len, "watch_later": st.later_id,
                "speed": st.speed, "dl_quality": st.dl_quality, "sb": st.sb,
                "sb_cats": {k: {"name": tr(d[0]), "color": d[2]} for k, d in SB_CATS.items()},
                "imported": {t: c.execute(f"select count(*) from {t} where src='takeout'").fetchone()[0]
                             for t in ("watched", "ratings")},
                "follows": [{"name": n, "new": new_by[n]} for n in sorted(st.follows, key=str.lower)],
                "playlists": pls, "today": date.today().isoformat(), "tally": today_tally(c),
                "profiles": {k: v["english"] for k, v in profiles().items()}}


@app.get("/api/mix")
def mix(len: str = ""):
    maybe_refresh_in_background()
    with db() as c:
        return build_mix(c, len)


@app.post("/api/reshuffle")
def reshuffle():
    with db() as c:
        k = "reshuffle:" + date.today().isoformat()
        kv_set(c, k, int(kv_get(c, k, 0)) + 1)
        c.execute("delete from kv where k like 'reshuffle:%' and k < ?", (k,))  # earlier days' counts are never read again
    return {"ok": True}


_vwords = {}  # (vid, title, channel) -> the word sets search matches against


def match(vid, toks, st):
    """Relevance of one of the user's own videos to the words of a search."""
    e = st.videos.get(vid)
    if not e or not st.own(vid):
        return 0.0
    key = (vid, e["title"], e["channel"])
    if key not in _vwords:
        t, ch = words(e["title"]), words(e["channel"])
        _vwords[key] = (frozenset(t), frozenset(ch), " ".join(t), " ".join(ch))
    return relevance(toks, _vwords[key])


def respell(toks, st):
    """For a search that found nothing: each word that no title or channel contains is replaced by the closest
    word that one does, the commoner the better. Returns the words unchanged when there is nothing close."""
    vocab = Counter()
    for e in st.videos.values():
        if st.own(e["vid"]):
            vocab.update(set(words(e["title"]) + words(e["channel"])))
    pool = [w for w in vocab if len(w) >= 3]
    out = []
    for t in toks:
        near = [] if t in vocab or len(t) < 4 or CJK.search(t) else difflib.get_close_matches(t, pool, n=5, cutoff=0.78)
        out.append(max(near, key=lambda w: (round(difflib.SequenceMatcher(None, t, w).ratio(), 1), vocab[w])) if near else t)
    return out


@app.get("/api/videos")
def videos(q: str = "", len: str = "", channel: str = "", unwatched: int = 0, page: int = 1, sort: str = ""):
    """A search of the user's own videos (q), a channel's page (every video of it the app knows), or, with neither,
    all of the user's own videos. Newest first, or best match first for a search; sort "date", "views" or "liked"
    (likes per view, like_scores(); videos without a like count last)."""
    q = "" if channel else q.strip()[:200]
    with db() as c:
        st = snapshot(c)

    def scan(toks):
        hits, rel = [], {}
        for e in st.videos.values():
            vid = e["vid"]
            if vid in st.hidden or ((unwatched or st.hide_watched) and vid in st.watched) or not passes(vid, st, len):
                continue
            if channel:
                if e["channel"] != channel:
                    continue
            elif not st.own(vid):
                continue
            if toks:
                r = match(vid, toks, st)
                if not r:
                    continue
                rel[vid] = r
            hits.append(vid)
        return hits, rel

    toks, corrected = words(q), None
    hits, rel = scan(toks) if toks or not q else ([], {})
    if toks and not hits:
        fixed = respell(toks, st)
        if fixed != toks:
            hits, rel = scan(fixed)
            corrected = " ".join(fixed) if hits else None
    # sorts are stable: newest first, then by what was asked for
    hits.sort(key=lambda vid: st.videos[vid]["published"] or "", reverse=True)
    if sort == "views":
        hits.sort(key=lambda vid: st.videos[vid]["views"] or 0, reverse=True)
    elif sort == "liked":
        liked = like_scores(st)[0]
        hits.sort(key=lambda vid: liked.get(vid, -1), reverse=True)
    elif toks and sort != "date":  # a search: best match first
        hits.sort(key=lambda vid: rel[vid], reverse=True)

    def out(vid):
        d = card(vid, st)
        if toks:  # say why a video is among the results
            if vid in st.in_pl:
                d["reason"] = {"kind": "own", "text": tr("In your playlist: {name}", name=st.in_pl[vid][1]), "playlist": st.in_pl[vid][0]}
            elif d["upload"] and d["followed"]:
                d["reason"] = {"kind": "own", "text": tr("From a channel you follow")}
        return d
    per = 48
    pages = max(1, -(-hits.__len__() // per))
    page = max(1, min(page, pages))
    ch = None
    if channel:
        cid = st.follows.get(channel) or next((e["channel_id"] for e in st.videos.values()
                                               if e["channel"] == channel and e["channel_id"]), None)
        s = next((s for s in suggestions(st) if s["cid"] == cid), None) if channel not in st.follows else None
        ch = {"name": channel, "cid": cid, "followed": channel in st.follows, "quiet": channel in st.quiet,
              "why": suggest_why(s) if s else None}
    return {"total": hits.__len__(), "page": page, "pages": pages, "corrected": corrected,
            "items": [out(v) for v in hits[(page - 1) * per: page * per]], "channel": ch}


def forget_old_searches(c):
    """Drop searches older than YT_SEARCH_KEEP, and the videos only they brought in: ones that are in no
    playlist, were never started, watched, rated or hidden, are no channel's upload, and are in no search still kept."""
    old = c.execute("select vids from ytsearch where ts < ?", (time.time() - YT_SEARCH_KEEP,)).fetchall()
    if not old:
        return
    c.execute("delete from ytsearch where ts < ?", (time.time() - YT_SEARCH_KEEP,))
    gone = {v for r in old for v in json.loads(r[0])}
    for r in c.execute("select vids from ytsearch"):
        gone -= set(json.loads(r[0]))
    for t in ("items", "watched", "ratings", "hidden", "progress"):
        gone -= {r[0] for r in c.execute(f"select vid from {t}")}
    c.executemany("delete from videos where vid=? and upload=0", [(v,) for v in gone])
    c.execute("delete from descs where vid not in (select vid from videos)")


def youtube_search(c, q):
    """Video ids YouTube returns for q, best first, without live streams and Shorts-length clips. They are stored
    as videos so they can be opened and played like any other."""
    key = " ".join(q.lower().split())
    row = c.execute("select vids, ts from ytsearch where q=?", (key,)).fetchone()
    if row and row["ts"] > time.time() - YT_SEARCH_FRESH:
        return json.loads(row["vids"])
    lang = prof_lang()
    where = {"relevanceLanguage": lang, **({"regionCode": profiles()[lang]["region"]} if profiles()[lang]["region"] else {})} if lang else {}
    r = yt("search", part="id", type="video", q=q, maxResults=50, **where)  # 100 quota units
    ids = list(dict.fromkeys(i["id"]["videoId"] for i in r.get("items", []) if i.get("id", {}).get("videoId")))
    known = {r["vid"]: r["dur"] for r in c.execute("select vid, dur from videos")}
    need = [v for v in ids if v not in known]
    for vid, i in (fetch_video_info(need) if need else {}).items():
        if playable(i):
            add_video(c, vid, i)
            known[vid] = i["dur"]
    vids = [v for v in ids if (known.get(v) or 0) >= MIN_UPLOAD_SECONDS]
    if lang:  # in a language profile, not the videos YouTube says are spoken in another language
        other = {r[0] for r in c.execute("select vid from videos where lang is not null and lang != ?", (lang.split("-")[0],))}
        vids = [v for v in vids if v not in other]
    c.execute("insert into ytsearch(q, vids, ts) values(?,?,?) on conflict(q) do update set vids=excluded.vids, ts=excluded.ts",
              (key, json.dumps(vids), time.time()))
    forget_old_searches(c)
    return vids


@app.get("/api/ytsearch")
def ytsearch(q: str = "", len: str = ""):
    """General YouTube results for a search, shown under the user's own. Videos the search above already lists
    (see match()) are left out."""
    q = q.strip()[:200]
    if not q:
        return {"items": []}
    toks = words(q)
    with db() as c:
        vids = youtube_search(c, q)
        st = snapshot(c)
    items = []
    for vid in vids:
        if (vid not in st.videos or vid in st.hidden or (st.hide_watched and vid in st.watched)
                or not passes(vid, st, len)):
            continue
        if toks and match(vid, toks, st):
            continue  # the results above already list it
        items.append(card(vid, st))
    return {"items": items[:YT_SEARCH_SHOW]}


@app.get("/api/video/{vid}")
def video(vid: str, pl: int | None = None):
    with db() as c:
        st = snapshot(c)
        if vid not in st.videos:
            raise HTTPException(404, tr("No such video"))
        d = card(vid, st)
        d["in_playlists"] = [r[0] for r in c.execute("select playlist_id from items where vid=?", (vid,))]
        d["today"] = today_tally(c)
        # The one thing offered when this video ends: what the user queued after it. Opened from a playlist
        # (`pl`), that playlist and no other. Otherwise the playlists the user is working through up to this
        # video (nothing unwatched before it) come first, then "Watch later", then the rest.
        skip = lambda x: x in st.watched or x in st.hidden or not st.available(x)
        pls = [p for p in playlist_rows(c) if vid in p["vids"]]
        if pl is not None and any(p["id"] == pl for p in pls):
            pls = [p for p in pls if p["id"] == pl]
        else:
            later = later_id(c)
            pls.sort(key=lambda p: (not all(skip(x) for x in p["vids"][:p["vids"].index(vid)]), p["id"] != later))
        for p in pls:
            nxt = next((x for x in p["vids"][p["vids"].index(vid) + 1:] if not skip(x)), None)
            if nxt:
                d["next_in"] = {"playlist": p["name"], "pid": p["id"], "vid": nxt, "title": card(nxt, st)["title"]}
                break
        # YouTube's own description, fetched the first time the video is opened (1 quota unit)
        r = c.execute("select text from descs where vid=?", (vid,)).fetchone()
        if r is None and has_key():
            try:
                it = (yt("videos", part="snippet", id=vid).get("items") or [{}])[0]
                r = (it.get("snippet", {}).get("description") or "",)
                c.execute("insert or replace into descs(vid, text, ts) values(?,?,?)", (vid, r[0], time.time()))
            except HTTPException:
                pass  # no description this time; the page works without
        d["desc"] = r[0] if r else None
    d["url"] = f"https://www.youtube.com/watch?v={vid}"
    e = st.videos[vid]
    if not d["followed"] and e["channel_id"]:
        s = next((s for s in suggestions(st) if s["cid"] == e["channel_id"]), None)
        d["suggested"] = suggest_why(s) if s else None
    d["cid"] = e["channel_id"]
    # More from the same channel: what the user has not seen yet first, the most watched on YouTube first
    more = [x for x in st.videos.values() if x["vid"] != vid and x["vid"] not in st.hidden
            and ((x["channel_id"] and x["channel_id"] == e["channel_id"]) or x["channel"] == e["channel"])
            and not (st.hide_watched and x["vid"] in st.watched)]
    more.sort(key=lambda x: (x["vid"] in st.watched, -(x["views"] or 0)))
    d["related"] = [card(x["vid"], st) for x in more[:8]]
    return d


@app.post("/api/watched/{vid}")
def set_watched(vid: str, payload: dict = Body(default={})):
    at = report_time(payload)
    with db() as c:
        if payload.get("watched", True):
            # watched here too: no longer only the Takeout import's, which /api/takeout/forget would take back
            c.execute("insert into watched(vid, ts) values(?, ?) on conflict(vid) do update set src=null", (vid, at))
            c.execute("delete from progress where vid=? and ts <= ?", (vid, at))
        else:
            c.execute("delete from watched where vid=?", (vid,))
    return {"ok": True}


@app.post("/api/progress/{vid}")
def set_progress(vid: str, payload: dict = Body(default={})):
    """Called by the player every few seconds: where playback is (to resume, and for "Continue watching") and
    how many seconds were actually played since the last call (for today's tally and the weekly review). A report
    kept back by the phone while offline carries "at": its seconds count for that day, and it does not move a
    position that a later report has set."""
    at = report_time(payload)
    try:
        pos, dur = float(payload.get("pos") or 0), float(payload.get("dur") or 0)
        played = min(max(float(payload.get("played") or 0), 0.0), 120.0)
    except (TypeError, ValueError):
        raise HTTPException(400, "pos, dur and played must be numbers")
    with db() as c:
        if dur:  # an upload found without the API key has no length until it is played
            c.execute("update videos set dur=? where vid=? and dur is null", (int(dur), vid))
        if dur and 30 < pos < dur * 0.9:
            c.execute("insert into progress(vid, pos, dur, ts) values(?,?,?,?) on conflict(vid) do update set "
                      "pos=excluded.pos, dur=excluded.dur, ts=excluded.ts where excluded.ts >= progress.ts",
                      (vid, pos, dur, at))
        else:
            c.execute("delete from progress where vid=? and ts <= ?", (vid, at))
        if played:
            c.execute("insert into watchlog(day, vid, secs) values(?,?,?) on conflict(day, vid) do update set "
                      "secs=secs+excluded.secs", (date.fromtimestamp(at).isoformat(), vid, played))
        return today_tally(c)


INTENTS = ("learn", "unwind", "one")


@app.post("/api/intent")
def set_intent(payload: dict = Body(default={})):
    if payload.get("intent") not in INTENTS:
        raise HTTPException(400, "unknown intent")
    with db() as c:
        c.execute("insert into intents(ts, intent) values(?, ?)", (time.time(), payload["intent"]))
    return {"ok": True}


@app.get("/api/review")
def review():
    """The last seven days, for the user to judge: time actually played, what was finished and whether it was
    rated worth it, why they came, and where the time went. Compared with the seven days before."""
    today = date.today()
    days = [(today - timedelta(days=i)).isoformat() for i in range(6, -1, -1)]
    t0 = datetime.combine(today - timedelta(days=6), datetime.min.time()).timestamp()
    with db() as c:
        st = snapshot(c)
        log = [tuple(r) for r in c.execute("select day, vid, secs from watchlog where day >= ?",
                                           ((today - timedelta(days=13)).isoformat(),))]
        intents = Counter(r[0] for r in c.execute("select intent from intents where ts >= ?", (t0,)))
    per_day, by_channel, prev = Counter(), Counter(), 0.0
    for day, vid, secs in log:
        if day < days[0]:
            prev += secs
            continue
        per_day[day] += secs
        by_channel[(st.videos.get(vid) or {}).get("channel") or tr("Unknown")] += secs
    done = sorted(((v, t) for v, t in st.watched.items() if t >= t0 and v in st.videos), key=lambda x: -x[1])
    rated = [st.ratings.get(v, 0) for v, _ in done]

    def top(cn):
        return [{"name": n, "secs": int(s)} for n, s in cn.most_common(5)]
    return {"days": [{"day": d, "secs": int(per_day[d])} for d in days], "total": int(sum(per_day.values())),
            "prev": int(prev), "finished": [card(v, st) for v, _ in done],
            "worth": sum(r > 0 for r in rated), "not_worth": sum(r < 0 for r in rated), "unrated": sum(r == 0 for r in rated),
            "intents": {k: intents[k] for k in INTENTS}, "channels": top(by_channel)}


@app.post("/api/hide/{vid}")
def hide(vid: str, payload: dict = Body(default={})):
    with db() as c:
        if payload.get("hidden", True):
            c.execute("insert or ignore into hidden(vid, ts) values(?, ?)", (vid, time.time()))
        else:
            c.execute("delete from hidden where vid=?", (vid,))
    return {"ok": True}


@app.post("/api/rate/{vid}")
def rate(vid: str, payload: dict = Body(default={})):
    r = payload.get("rating", 0)
    if r not in (1, 0, -1):
        raise HTTPException(400, "rating must be 1, 0 or -1")
    with db() as c:
        if r:
            c.execute("insert into ratings(vid, rating, ts) values(?,?,?) "
                      "on conflict(vid) do update set rating=excluded.rating, ts=excluded.ts, src=null",  # now the user's own
                      (vid, r, time.time()))
        else:
            c.execute("delete from ratings where vid=?", (vid,))
    return {"rating": r}


@app.get("/api/liked")
def liked():
    with db() as c:
        st = snapshot(c)
        rows = [tuple(r) for r in c.execute("select vid, rating from ratings order by ts desc")]
    rows = [(v, r) for v, r in rows if v in st.videos]
    return {"items": [card(v, st) for v, r in rows if r > 0], "disliked": [card(v, st) for v, r in rows if r < 0]}


@app.post("/api/settings")
def set_settings(payload: dict = Body(...)):
    with db() as c:
        for k in SETTINGS:
            if k in payload:
                kv_set(c, k, "1" if payload[k] else "0")
        if payload.get("home_max_len") in HOME_MAX_LEN_CHOICES:
            kv_set(c, "home_max_len", payload["home_max_len"])
        if payload.get("speed") in SPEED_CHOICES:
            kv_set(c, "speed", payload["speed"])
        if payload.get("dl_quality") in DL_QUALITY_CHOICES:
            kv_set(c, "dl_quality", payload["dl_quality"])
        for k, a in (payload.get("sb") or {}).items():
            if k in SB_CATS and a in SB_ACTIONS:
                kv_set(c, "sb:" + k, a)
        return snapshot(c).settings


# ---- DeArrow: crowdsourced plain titles and a representative frame instead of the uploader's thumbnail

def dearrow_lookup(vid):
    """Ask by hash prefix, so the DeArrow server is not told exactly which video. None means it could not be reached."""
    prefix = hashlib.sha256(vid.encode()).hexdigest()[:4]
    req = urllib.request.Request(f"https://sponsor.ajay.app/api/branding/{prefix}", headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            b = (json.load(r) or {}).get(vid) or {}
    except urllib.error.HTTPError as e:
        if e.code != 404:
            return None
        b = {}
    except (OSError, ValueError):
        return None

    def top(key):  # submissions come best first; trust the first only if locked or not voted down
        x = (b.get(key) or [None])[0]
        return x if x and (x.get("locked") or (x.get("votes") or 0) >= 0) else {}
    title, th = top("titles"), top("thumbnails")
    text = None
    if title.get("title") and not title.get("original"):
        text = re.sub(r"(^|\s)>(?=\S)", r"\1", title["title"]).strip() or None  # ">" marks words for auto-formatters
    return {"title": text, "time": None if th.get("original") else th.get("timestamp"), "original": bool(th.get("original"))}


@app.post("/api/dearrow")
def dearrow(payload: dict = Body(...)):
    with db() as c:
        st = snapshot(c)
    if not st.settings["dearrow"]:
        return {}
    vids = [v for v in dict.fromkeys(payload.get("vids") or [])
            if isinstance(v, str) and v in st.videos and v not in st.da][:60]
    with ThreadPoolExecutor(max_workers=8) as pool:
        got = {v: r for v, r in zip(vids, pool.map(dearrow_lookup, vids)) if r is not None}
    with db() as c:
        c.executemany("insert or replace into dearrow(vid, title, time, original, ts) values(?,?,?,?,?)",
                      [(v, r["title"], r["time"], int(r["original"]), time.time()) for v, r in got.items()])
        c.execute("delete from dearrow where ts < ?", (time.time() - DEARROW_TTL,))  # too old to be used: asked again when next on screen
    return got


# ---- SponsorBlock: crowdsourced segments (sponsor reads, intros, reminders to subscribe) that the player skips or
# offers to skip. Asked by hash prefix like DeArrow, cached in `sponsor`, nothing submitted.

def sb_lookup(vid):
    """The video's skip segments, best first as SponsorBlock sends them. None means it could not be reached."""
    prefix = hashlib.sha256(vid.encode()).hexdigest()[:4]
    q = urllib.parse.urlencode({"categories": json.dumps(list(SB_CATS)), "actionTypes": json.dumps(["skip"])})
    req = urllib.request.Request(f"https://sponsor.ajay.app/api/skipSegments/{prefix}?{q}", headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            data = json.load(r) or []
    except urllib.error.HTTPError as e:
        if e.code != 404:
            return None
        data = []
    except (OSError, ValueError):
        return None
    for x in data:
        if x.get("videoID") == vid:
            return [{"s": round(float(g["segment"][0]), 2), "e": round(float(g["segment"][1]), 2), "cat": g["category"]}
                    for g in x.get("segments") or []
                    if g.get("category") in SB_CATS and len(g.get("segment") or []) == 2 and g["segment"][1] > g["segment"][0]]
    return []


@app.get("/api/sponsor/{vid}")
def sponsor(vid: str):
    """The segments to act on while `vid` plays, each with what to do (skip, or ask with a Skip button), under the
    user's settings. Used by the web player and by the phone's native one."""
    with db() as c:
        if kv_get(c, "sponsorblock", "1") != "1":
            return {"segs": []}
        acts = {k: kv_get(c, "sb:" + k, d[1]) for k, d in SB_CATS.items()}
        r = c.execute("select segs, ts from sponsor where vid=?", (vid,)).fetchone()
    segs = json.loads(r["segs"]) if r and r["ts"] > time.time() - SB_TTL else None
    if segs is None:
        segs = sb_lookup(vid)
        if segs is None:  # unreachable: use what is cached, however old, and ask again next time
            segs = json.loads(r["segs"]) if r else []
        else:
            with db() as c:
                c.execute("insert or replace into sponsor(vid, segs, ts) values(?,?,?)", (vid, json.dumps(segs), time.time()))
                c.execute("delete from sponsor where ts < ?", (time.time() - SB_KEEP,))
    return {"segs": [dict(g, act=acts[g["cat"]], name=tr(SB_CATS[g["cat"]][0]), color=SB_CATS[g["cat"]][2])
                     for g in segs if acts.get(g["cat"]) in ("skip", "ask")]}


# ---- Downloads live on the phone (android/Downloads.kt), which the page asks through window.PTNative. The server
# only keeps the quality setting (dl_quality) and builds the cards of the downloaded videos (/api/cards).

@app.post("/api/cards")
def cards(payload: dict = Body(default={})):
    """Cards of the given videos, for those still known here; the phone fills in the rest from its own notes."""
    with db() as c:
        st = snapshot(c)
    vids = [v for v in payload.get("vids") or [] if isinstance(v, str)][:500]
    return {"items": [card(v, st) for v in vids if st.available(v)]}


DL_AHEAD_ALL = 50   # a playlist set to download "all unwatched" stops at this many
DL_SMART_MAX = 50


def dl_plan(c, ahead, smart, have):
    """What the phone's automatic downloads should hold (android/AutoDownloads.kt asks for it every few hours, and
    keeps the settings: they are each phone's own). `ahead` is {playlist id: how many of its next unwatched videos},
    0 or less meaning all of them; `smart` is how many Smart downloads: taken in turn from the next of Watch later,
    the newest uploads of followed channels (as on Home: not quiet channels, not over the length limit) and today's
    Home page. `have` are the automatic downloads already on the phone: those the user has started and not finished
    come back in `keep`, so the phone does not take one away mid-watch. The phone removes every other automatic
    download that is not in `items`, which is how a watched one makes room for the next."""
    st = snapshot(c)
    done = set(st.watched) | st.hidden | {v for v, r in st.ratings.items() if r < 0}
    ok = lambda v: v not in done and st.available(v)  # noqa: E731
    items, seen = [], set()

    def add(v, src, name=""):
        if v not in seen:
            seen.add(v)
            e = st.videos[v]
            items.append({"vid": v, "title": e["title"], "channel": e["channel"], "dur": e["dur"],
                          "thumb": f"https://i.ytimg.com/vi/{v}/hqdefault.jpg", "src": src, "name": name})

    pls = {str(p["id"]): p for p in playlist_rows(c)}  # ids of old playlists are numbers
    for pid, n in ahead.items():
        p = pls.get(pid)
        if not p:
            continue
        n = DL_AHEAD_ALL if n <= 0 else min(n, DL_AHEAD_ALL)
        for v in [v for v in p["vids"] if ok(v)][:n]:
            add(v, "pl:" + pid, p["name"])

    if smart > 0:
        later = [v for v in (pls.get(str(st.later_id)) or {"vids": []})["vids"] if ok(v)]
        mine = [e for e in st.videos.values() if e["upload"] and e["channel"] in st.follows and e["channel"] not in st.quiet
                and not (st.home_max_len and (e["dur"] or 0) > st.home_max_len) and ok(e["vid"])
                and (e["published"] or "") >= (date.today() - timedelta(days=RECENT_DAYS)).isoformat()]
        uploads = [e["vid"] for e in sorted(mine, key=lambda e: e["published"] or "", reverse=True)]
        mix = build_mix(c)
        home = [v["vid"] for v in mix["lead"] + mix["items"] if ok(v["vid"])]
        lists, k, smart = [later, uploads, home], 0, min(smart, DL_SMART_MAX)
        while k < smart and any(lists):
            for xs in lists:
                while xs and xs[0] in seen:
                    xs.pop(0)
                if xs and k < smart:
                    add(xs.pop(0), "smart")
                    k += 1
    keep = [v for v in have if isinstance(v, str) and v in st.progress and v not in st.watched]
    return {"items": items, "keep": keep, "quality": st.dl_quality}


@app.post("/api/dl/plan")
def download_plan(payload: dict = Body(default={})):
    maybe_refresh_in_background()  # the phone's run every few hours keeps the uploads fresh for the next one
    ahead = {str(k): to_int(v) or 0 for k, v in (payload.get("ahead") or {}).items()}
    with db() as c:
        return dl_plan(c, ahead, to_int(payload.get("smart")) or 0, (payload.get("have") or [])[:500])


@app.post("/api/learn")
def learn(payload: dict = Body(default={})):
    """Make videos known by id, so that saving, rating or opening them works like for any other (for Claude's MCP
    tools, which may name videos found elsewhere). Needs the API key for videos not known yet (1 quota unit per 50).
    "unavailable": YouTube would not describe them (deleted or private); "unknown": not known and no key."""
    vids = list(dict.fromkeys(v for v in payload.get("vids") or [] if isinstance(v, str) and re.fullmatch(r"[\w-]{11}", v)))[:200]
    with db() as c:
        dead = learn_videos(c, vids) if has_key() else set()
        known = {r[0] for r in c.execute("select vid from videos")}
    return {"known": [v for v in vids if v in known], "unavailable": sorted(dead),
            "unknown": [v for v in vids if v not in known and v not in dead]}


@app.get("/api/history")
def history():
    with db() as c:
        st = snapshot(c)
    # newest first, 300 at most; rows from a Takeout file without readable dates carry tiny timestamps and no day
    rows = sorted(((v, t) for v, t in st.watched.items() if v in st.videos), key=lambda x: -x[1])[:300]
    started = [v for v, _ in sorted(st.progress.items(), key=lambda x: -x[1]["ts"])
               if v not in st.watched and v not in st.hidden and st.available(v)]
    return {"items": [dict(card(v, st), when=datetime.fromtimestamp(t).strftime("%Y-%m-%d") if t > 86400 * 365 else "")
                      for v, t in rows],
            "started": [card(v, st) for v in started],
            "hidden": [card(v, st) for v in st.hidden if v in st.videos]}


# ---- channels

@app.post("/api/follow")
def follow(payload: dict = Body(...)):
    """Follow a channel (by the name its videos carry, with its channel id when the page knows it) or unfollow it.
    An unfollowed channel's kept uploads are forgotten, unless it is among the suggestions."""
    name, cid = (payload.get("channel") or "").strip(), payload.get("cid") or None
    if not name:
        raise HTTPException(400, tr("No channel given"))
    with db() as c:
        if payload.get("follow", True):
            c.execute("insert or ignore into follows(channel, channel_id, ts) values(?,?,?)",
                      (name, channel_id_for(c, name, cid), time.time()))
            kv_set(c, "last_refresh", 0)  # pick up its uploads (and its back catalog) on the next mix
            kv_set(c, "last_catalog", 0)
        else:
            c.execute("delete from follows where channel=?", (name,))
            prune_channels(c, {s["cid"] for s in suggestions(State(c))[:SUGGEST_CHANNELS]})
    return {"ok": True}


@app.post("/api/follow/quiet")
def follow_quiet(payload: dict = Body(...)):
    """Keep a followed channel off the home page (its videos stay on Following and on its own page), or let it back."""
    with db() as c:
        c.execute("update follows set quiet=? where channel=?", (1 if payload.get("quiet", True) else 0, payload.get("channel")))
    return {"ok": True}


def find_channel(s):
    """The channels.list item for a channel URL, channel id or @handle (needs the API key)."""
    s = (s or "").strip()
    m = re.search(r"UC[\w-]{22}", s)
    if m:
        r = yt("channels", part="snippet", id=m.group(0))
    else:
        h = re.search(r"@([\w.-]+)", s)
        handle = h.group(1) if h else s
        if not re.fullmatch(r"[\w.-]+", handle):
            raise HTTPException(400, tr("Paste a channel URL like https://www.youtube.com/@handle"))
        r = yt("channels", part="snippet", forHandle="@" + handle)
    if not r.get("items"):
        raise HTTPException(404, tr("YouTube has no channel matching that"))
    return r["items"][0]


@app.post("/api/follow_url")
def follow_url(payload: dict = Body(...)):
    """Follow any YouTube channel by URL, channel id or @handle (needs the API key)."""
    it = find_channel(payload.get("url"))
    with db() as c:
        c.execute("insert into follows(channel, channel_id, ts) values(?,?,?) "
                  "on conflict(channel) do update set channel_id=excluded.channel_id",
                  (it["snippet"]["title"], it["id"], time.time()))
        kv_set(c, "last_refresh", 0)  # pick up its uploads (and its back catalog) on the next mix
        kv_set(c, "last_catalog", 0)
    return {"channel": it["snippet"]["title"]}


def parse_subs(text):
    """(channel id, title) pairs from a Google Takeout subscriptions.csv. The header is localised, so rows are
    read by shape: the cell that is a channel id, next to a URL holding it, and the last other cell that is not a
    URL. (Other Takeout files, such as comments.csv, hold channel ids without the URL.)"""
    out = {}
    for row in csv.reader(io.StringIO(text.lstrip("﻿"))):
        cells = [x.strip() for x in row]
        cid = next((x for x in cells if re.fullmatch(r"UC[\w-]{22}", x)), None)
        if cid and any(re.match(r"https?://", x) and cid in x for x in cells):
            rest = [x for x in cells if x and x != cid and not re.match(r"https?://", x)]
            out.setdefault(cid, (rest[-1] if rest else cid)[:200])
    return list(out.items())


def follow_subs(c, subs):
    """Follow the (channel id, name) pairs not followed yet; returns how many that was."""
    st = snapshot(c)
    ids = set(st.follows.values())
    new = {n: cid for cid, n in subs if n not in st.follows and cid not in ids}
    c.executemany("insert or ignore into follows(channel, channel_id, ts) values(?,?,?)",
                  [(n, cid, time.time()) for n, cid in new.items()])
    if new:
        kv_set(c, "last_refresh", 0)  # pick up their uploads (and back catalogs) on the next mix
        kv_set(c, "last_catalog", 0)
    return len(new)


@app.get("/api/following")
def following():
    with db() as c:
        st = snapshot(c)
        checked = {r[0]: r[1] for r in c.execute("select channel, checked_ts from follows")}
    n, unseen, new = Counter(), Counter(), Counter()
    for e in st.videos.values():
        if e["upload"] and e["channel"] in st.follows:
            n[e["channel"]] += 1
            unseen[e["channel"]] += e["vid"] not in st.watched
            new[e["channel"]] += st.is_new(e["vid"])
    chans = [{"name": ch, "videos": n[ch], "unwatched": unseen[ch], "new": new[ch], "checked": bool(checked.get(ch)),
              "quiet": ch in st.quiet} for ch in sorted(st.follows, key=str.lower)]
    recent = (date.today() - timedelta(days=RECENT_DAYS)).isoformat()
    ups = sorted((e for e in st.videos.values() if e["upload"] and e["channel"] in st.follows
                  and (e["published"] or "") >= recent and e["vid"] not in st.watched and e["vid"] not in st.hidden),
                 key=lambda e: e["published"] or "", reverse=True)[:60]
    return {"channels": chans, "uploads": [card(e["vid"], st) for e in ups]}


@app.post("/api/refresh_uploads")
def api_refresh_uploads():
    return refresh_uploads()


@app.get("/api/discover")
def discover():
    """The suggested channels, each with why and a few of its videos (newest first, unwatched ones first), and the
    channels the user said "not interested" to."""
    with db() as c:
        st = snapshot(c)
        checked = bool(kv_get(c, "last_suggest"))
    by_cid = defaultdict(list)
    for e in st.videos.values():
        if e["channel_id"] and e["vid"] not in st.hidden:
            by_cid[e["channel_id"]].append(e)
    out = []
    for s in suggestions(st)[:SUGGEST_CHANNELS]:
        vids = sorted(by_cid[s["cid"]], key=lambda e: (e["upload"], e["published"] or ""), reverse=True)  # its uploads first
        vids.sort(key=lambda e: e["vid"] in st.watched)
        name = s["name"] or (vids[0]["channel"] if vids else None)
        if not name:
            continue  # featured by a followed channel, not looked at yet
        out.append({"cid": s["cid"], "name": name, "why": suggest_why(s), "followed": False,
                    "items": [card(e["vid"], st) for e in vids[:4]]})
    dismissed = sorted(({"cid": x, "name": r["name"] or x} for x, r in st.suggest.items() if r["dismissed"]),
                       key=lambda r: r["name"].lower())
    return {"channels": out, "dismissed": dismissed, "checked": checked}


@app.post("/api/suggest/dismiss")
def suggest_dismiss(payload: dict = Body(...)):
    """"Not interested" in a suggested channel (dismissed true), or take that back."""
    cid = payload.get("cid")
    if not isinstance(cid, str) or not re.fullmatch(r"UC[\w-]{22}", cid):
        raise HTTPException(400, tr("No channel given"))
    with db() as c:
        c.execute("insert into suggest(cid, name, dismissed) values(?,?,?) on conflict(cid) do update set "
                  "dismissed=excluded.dismissed, name=coalesce(suggest.name, excluded.name)",
                  (cid, payload.get("name"), 1 if payload.get("dismissed", True) else 0))
    return {"ok": True}


@app.post("/api/suggest/refresh")
def suggest_refresh():
    """Discover's "Look again": what followed channels feature, and the suggested channels' latest uploads."""
    with db() as c:
        kv_set(c, "last_suggest_try", time.time())
    return refresh_suggest(force=True)


def yt_key_check():
    if not has_key():
        raise HTTPException(400, tr("This needs a YouTube API key: start the app with YOUTUBE_API_KEY set (see Settings)."))


# ---- playlists

def playlist_detail(c, pid, st=None):
    p = c.execute("select * from playlists where id=?", (pid,)).fetchone()
    if not p:
        raise HTTPException(404, tr("No such playlist"))
    st = st or snapshot(c)
    vids = [r[0] for r in c.execute("select vid from items where playlist_id=? order by pos", (pid,))]
    pending = sum(v not in st.videos for v in vids)  # imported without a key: no details yet
    vids = [v for v in vids if st.available(v)]
    nxt = next((v for v in vids if v not in st.watched), None)
    return {"id": p["id"], "name": p["name"], "yt_id": p["yt_id"], "next": nxt, "pending": pending,
            "quiet": bool(p["quiet"]), "pin": bool(p["pin"]),
            "done": sum(v in st.watched for v in vids), "items": [card(v, st) for v in vids]}


@app.get("/api/playlists")
def playlists():
    with db() as c:
        out, st = [], snapshot(c)  # one snapshot for all of them
        for r in c.execute("select id from playlists order by ts").fetchall():
            d = playlist_detail(c, r[0], st)
            d["next"] = next((i for i in d["items"] if i["vid"] == d["next"]), None)
            d["total"] = len(d.pop("items"))
            out.append(d)
        return {"items": out}


@app.post("/api/playlists")
def playlist_create(payload: dict = Body(...)):
    name = (payload.get("name") or "").strip()[:120]
    if not name:
        raise HTTPException(400, tr("Give the playlist a name"))
    with db() as c:
        pid = c.execute("insert into playlists(id, name, ts) values(?, ?, ?)", (new_pid(), name, time.time())).lastrowid
        if payload.get("vid"):
            c.execute("insert into items(playlist_id, vid, pos) values(?, ?, 1)", (pid, payload["vid"]))
    return {"id": pid}


def set_items(c, pid, vids):
    c.execute("delete from items where playlist_id=?", (pid,))
    c.executemany("insert into items(playlist_id, vid, pos) values(?,?,?)", [(pid, v, i) for i, v in enumerate(vids, 1)])


def sync_playlist(c, pid):
    """Three-way merge of an imported playlist with YouTube. What YouTube gained since the last sync is added next
    to its YouTube neighbour, what it lost is removed, and local edits stay: videos saved here from elsewhere are
    kept and videos removed here do not come back. Also fills in videos that were imported without a key."""
    p = c.execute("select * from playlists where id=?", (pid,)).fetchone()
    if not p:
        raise HTTPException(404, tr("No such playlist"))
    yt_key_check()
    order = [r[0] for r in c.execute("select vid from items where playlist_id=? order by pos", (pid,))]
    listed, new, drop = [], [], set()
    if p["yt_id"]:
        listed = yt_playlist_vids(p["yt_id"])
        seen = set(json.loads(p["yt_seen"])) if p["yt_seen"] else None  # None: imported before syncing existed
        drop = (seen or set()) - set(listed)
        have = set(order) | (seen or set())
        new = [v for v in listed if v not in have]
    dead = learn_videos(c, order + new)
    new = [v for v in new if v not in dead]
    removed, unavailable = sum(v in drop for v in order), sum(v in dead and v not in drop for v in order)
    order = [v for v in order if v not in drop and v not in dead]
    for v in new:
        before = next((x for x in reversed(listed[:listed.index(v)]) if x in order), None)
        order.insert(order.index(before) + 1 if before else 0, v)
    set_items(c, pid, order)
    if p["yt_id"]:
        c.execute("update playlists set yt_seen=? where id=?", (json.dumps(listed), pid))
    return {"id": pid, "name": p["name"], "added": len(new), "removed": removed, "unavailable": unavailable}


@app.post("/api/playlists/import")
def playlist_import(payload: dict = Body(...)):
    s = (payload.get("url") or "").strip()
    m = re.search(r"[?&]list=([\w-]+)", s) or re.fullmatch(r"([\w-]{13,})", s)
    if not m:
        raise HTTPException(400, tr("Paste a YouTube playlist URL (it should contain list=...)"))
    yt_id = m.group(1)
    with db() as c:
        old = c.execute("select id from playlists where yt_id=?", (yt_id,)).fetchone()
        if old:  # already imported: bring it up to date instead of making a second copy
            return {**sync_playlist(c, old[0]), "synced": True}
    info = yt("playlists", part="snippet", id=yt_id)
    if not info.get("items"):
        raise HTTPException(404, tr("YouTube has no public playlist with that id"))
    name = info["items"][0]["snippet"]["title"]
    vids = yt_playlist_vids(yt_id)
    with db() as c:
        dead = learn_videos(c, vids)
        keep = [v for v in vids if v not in dead]
        pid = c.execute("insert into playlists(id, name, yt_id, yt_seen, ts) values(?,?,?,?,?)",
                        (new_pid(), name, yt_id, json.dumps(vids), time.time())).lastrowid
        set_items(c, pid, keep)
    return {"id": pid, "name": name, "count": len(keep), "skipped": len(vids) - len(keep)}


@app.post("/api/playlists/channel")
def channel_playlists(payload: dict = Body(...)):
    """The public playlists of a channel, to pick from; each is then imported through /api/playlists/import."""
    ch = find_channel(payload.get("url"))
    items, token = [], None
    while len(items) < 500:
        extra = {"pageToken": token} if token else {}
        r = yt("playlists", part="snippet,contentDetails", channelId=ch["id"], maxResults=50, **extra)
        items += [{"yt_id": i["id"], "name": i["snippet"]["title"], "total": i["contentDetails"]["itemCount"]}
                  for i in r.get("items", [])]
        token = r.get("nextPageToken")
        if not token:
            break
    with db() as c:
        have = {r[0] for r in c.execute("select yt_id from playlists where yt_id is not null")}
    for i in items:
        i["existing"] = i["yt_id"] in have
    return {"channel": ch["snippet"]["title"], "items": items}


@app.post("/api/playlists/{pid}/sync")
def playlist_sync(pid: int):
    with db() as c:
        return sync_playlist(c, pid)


# Google Takeout puts playlists in "YouTube and YouTube Music/playlists/": one "<title>-videos.csv" per playlist
# (video id, time added) and a playlists.csv index (playlist id, title, ...). Older exports have one "<title>.csv"
# per playlist with the playlist's own row above the videos. Headers are localised, so everything is read by shape.
YT_VID = re.compile(r"[\w-]{11}")
YT_PLAYLIST = re.compile(r"PL[\w-]{16,34}")
TAKEOUT_MAX_VIDEOS = 5000


def loose(s):
    return re.sub(r"[\W_]+", "", s).lower()


def parse_takeout(files):
    lists, ids = [], {}
    for f in files:
        fname = str(f.get("name") or "")
        try:
            rows = [[x.strip() for x in row] for row in csv.reader(io.StringIO(str(f.get("csv") or "").lstrip("﻿")))]
        except csv.Error:
            continue
        # a playlist row is the video id and when it was added; other Takeout CSVs that start with a video id
        # (the metadata of your own uploads, for one) carry more columns
        vids = list(dict.fromkeys(r[0] for r in rows if r and YT_VID.fullmatch(r[0])
                                  and sum(bool(x) for x in r) <= 2))[:TAKEOUT_MAX_VIDEOS]
        own = None
        for r in rows:
            pl = next((x for x in r if YT_PLAYLIST.fullmatch(x)), None)
            if pl and vids:
                own = own or pl
            elif pl:  # a row of the index: remember the id under every other cell, one of which is the title
                for x in r:
                    if x != pl and loose(x):
                        ids.setdefault(loose(x), (pl, x))
        name = re.sub(r"-videos$", "", re.sub(r"\.csv$", "", fname.rsplit("/", 1)[-1], flags=re.I)).strip()[:120]
        if vids:
            lists.append({"name": name or "Imported playlist", "yt_id": own, "vids": vids})
    for p in lists:  # file names are sanitised titles; the index has the id and the title as written
        if not p["yt_id"] and loose(p["name"]) in ids:
            p["yt_id"], p["name"] = ids[loose(p["name"])][0], ids[loose(p["name"])][1][:120]
    return lists


def takeout_match(c, p):
    """The playlist a Takeout playlist would be merged into: the same YouTube playlist, else the same name."""
    r = p["yt_id"] and c.execute("select id from playlists where yt_id=?", (p["yt_id"],)).fetchone()
    r = r or c.execute("select id from playlists where lower(name)=lower(?) and (yt_id is null or ? is null) "
                       "order by ts", (p["name"], p["yt_id"])).fetchone()
    return r[0] if r else None


def playlists_preview(c, st, lists):
    """What importing each Takeout playlist would do, for the summary."""
    out = []
    for i, p in enumerate(lists):
        pid = takeout_match(c, p)
        have = {r[0] for r in c.execute("select vid from items where playlist_id=?", (pid,))} if pid else set()
        out.append({"i": i, "name": p["name"], "total": len(p["vids"]),
                    "unknown": sum(v not in st.videos for v in p["vids"]),
                    "existing": pid, "new": sum(v not in have for v in p["vids"])})
    out.sort(key=lambda p: (p["existing"] is not None and not p["new"], p["name"].lower()))
    return out


def import_playlists(c, lists, dead):
    """Add Takeout playlists, merging each into the playlist takeout_match() finds. dead: what learn_videos() said
    YouTube would not describe, asked for by the caller before it wrote anything."""
    out = {"created": 0, "updated": 0, "videos": 0, "unavailable": 0, "pending": 0, "ids": []}
    # Without a key the videos not known yet are stored anyway; they stay out of sight until a later sync
    # (playlist page) fetches their details.
    known = {r[0] for r in c.execute("select vid from videos")}
    for p in lists:
        vids = [v for v in p["vids"] if v not in dead]
        out["unavailable"] += len(p["vids"]) - len(vids)
        pid = takeout_match(c, p)
        if pid:
            order = [r[0] for r in c.execute("select vid from items where playlist_id=? order by pos", (pid,))]
            have = set(order)
            add = [v for v in vids if v not in have]
            if p["yt_id"]:
                c.execute("update playlists set yt_id=? where id=? and yt_id is null", (p["yt_id"], pid))
            out["updated"] += bool(add)
        else:
            order, add = [], vids
            pid = c.execute("insert into playlists(id, name, yt_id, yt_seen, ts) values(?,?,?,?,?)",
                            (new_pid(), p["name"], p["yt_id"], json.dumps(p["vids"]) if p["yt_id"] else None,
                             time.time())).lastrowid
            out["created"] += 1
        set_items(c, pid, order + add)
        out["videos"] += len(add)
        out["pending"] += sum(v not in known for v in add)
        out["ids"].append(pid)
    return out


@app.get("/api/playlists/{pid}")
def playlist_get(pid: int):
    with db() as c:
        return playlist_detail(c, pid)


@app.post("/api/playlists/{pid}/quiet")
def playlist_quiet(pid: int, payload: dict = Body(...)):
    """Keep a playlist's next video off the home page (the playlist itself is untouched), or let it back."""
    quiet = 1 if payload.get("quiet", True) else 0
    with db() as c:
        c.execute("update playlists set quiet=? where id=?", (quiet, pid))
        if quiet:   # off Home and pinned to it cannot both hold
            c.execute("update playlists set pin=0 where id=? and pin=1", (pid,))
    return {"ok": True}


@app.post("/api/playlists/{pid}/pin")
def playlist_pin(pid: int, payload: dict = Body(...)):
    """Pin a playlist to the home page (its next video is there every day, not just some days), or unpin it."""
    pin = 1 if payload.get("pin", True) else 0
    with db() as c:
        c.execute("update playlists set pin=? where id=?", (pin, pid))
        if pin:
            c.execute("update playlists set quiet=0 where id=? and quiet=1", (pid,))
    return {"ok": True}


@app.post("/api/playlists/{pid}/rename")
def playlist_rename(pid: int, payload: dict = Body(...)):
    name = (payload.get("name") or "").strip()[:120]
    if not name:
        raise HTTPException(400, tr("Give the playlist a name"))
    with db() as c:
        if not c.execute("update playlists set name=? where id=?", (name, pid)).rowcount:
            raise HTTPException(404, tr("No such playlist"))
    return {"ok": True}


@app.post("/api/playlists/{pid}/order")
def playlist_order(pid: int, payload: dict = Body(...)):
    """Reorder a playlist at once: the videos listed come first, in that order; the others follow in their order."""
    with db() as c:
        if not c.execute("select 1 from playlists where id=?", (pid,)).fetchone():
            raise HTTPException(404, tr("No such playlist"))
        vids = [r[0] for r in c.execute("select vid from items where playlist_id=? order by pos", (pid,))]
        first = [v for v in dict.fromkeys(x for x in payload.get("vids") or [] if isinstance(x, str)) if v in vids]
        set_items(c, pid, first + [v for v in vids if v not in first])
    return {"ok": True}


@app.delete("/api/playlists/{pid}")
def playlist_delete(pid: int):
    with db() as c:
        c.execute("delete from items where playlist_id=?", (pid,))
        c.execute("delete from playlists where id=?", (pid,))
    return {"ok": True}


@app.post("/api/playlists/{pid}/add")
def playlist_add(pid: int, payload: dict = Body(...)):
    with db() as c:
        if not c.execute("select 1 from playlists where id=?", (pid,)).fetchone():
            raise HTTPException(404, tr("No such playlist"))
        pos = c.execute("select coalesce(max(pos), 0) + 1 from items where playlist_id=?", (pid,)).fetchone()[0]
        c.execute("insert or ignore into items(playlist_id, vid, pos) values(?,?,?)", (pid, payload["vid"], pos))
    return {"ok": True}


@app.post("/api/playlists/{pid}/remove")
def playlist_remove(pid: int, payload: dict = Body(...)):
    with db() as c:
        c.execute("delete from items where playlist_id=? and vid=?", (pid, payload["vid"]))
    return {"ok": True}


@app.post("/api/playlists/{pid}/move")
def playlist_move(pid: int, payload: dict = Body(...)):
    """Move one video: dir "up"/"down" by one place, "top"/"bottom", or "before" another video (null: to the end)."""
    with db() as c:
        vids = [r[0] for r in c.execute("select vid from items where playlist_id=? order by pos", (pid,))]
        vid, d = payload.get("vid"), payload.get("dir")
        if vid in vids:
            i = vids.index(vid)
            if "before" in payload or d in ("top", "bottom"):
                vids.remove(vid)
                b = payload.get("before")
                vids.insert(0 if d == "top" else vids.index(b) if b in vids else len(vids), vid)
            else:
                j = i + (-1 if d == "up" else 1)
                if 0 <= j < len(vids):
                    vids[i], vids[j] = vids[j], vids[i]
            c.executemany("update items set pos=? where playlist_id=? and vid=?",
                          [(n, pid, v) for n, v in enumerate(vids, 1)])
    return {"ok": True}


@app.get("/api/playlists/of/{vid}")
def playlists_of(vid: str):
    """The ids of the playlists that hold a video, for the ticks in the Save picker."""
    with db() as c:
        return {"ids": [r[0] for r in c.execute("select playlist_id from items where vid=?", (vid,))]}


@app.post("/api/later/{vid}")
def set_later(vid: str, payload: dict = Body(default={})):
    """The one-click queue: put a video in the "Watch later" playlist (made on first use) or take it out."""
    on = bool(payload.get("on", True))
    with db() as c:
        pid = later_id(c, create=on)
        if pid and on:
            pos = c.execute("select coalesce(max(pos), 0) + 1 from items where playlist_id=?", (pid,)).fetchone()[0]
            c.execute("insert or ignore into items(playlist_id, vid, pos) values(?,?,?)", (pid, vid, pos))
        elif pid:
            c.execute("delete from items where playlist_id=? and vid=?", (pid, vid))
    return {"on": on, "id": pid}


# ---- Google Takeout: one export, sorted out by what each file is
#
# The frontend sends the files of a "YouTube and YouTube Music" export one at a time to /api/takeout/file
# (read out of the .zip in the browser, or picked as a folder), all under one token; /summary says what they hold
# and /import brings in the parts the user kept ticked. File names and headers are localised, so files are told
# apart by shape:
# - watch history (history/watch-history.json or .html): every video opened. Imported videos count as watched;
#   rows get src='takeout' so this can be taken back.
# - subscriptions.csv: channels to follow.
# - playlist CSVs (and playlists.csv, the index with their ids and titles); one whose name starts with "Liked"
#   turns into likes instead, also src='takeout'.

_takeout = {}  # token -> what the files sent so far hold; only the latest token is kept, in memory
TAKEOUT_SKIP = re.compile(r"search|comment|chat", re.I)  # json/html files that link to videos but are no history


def parse_when(s):
    """The timestamp of a date as watch-history.html prints it ("Jan 5, 2024, 3:04:05 PM EST"), or None."""
    s = html.unescape(s).replace("\u202f", " ").replace("\xa0", " ").strip()
    s = re.sub(r"\s+(?:[A-Z]{2,5}|(?:GMT|UTC)[+-]\d+(?::\d+)?)$", "", s).replace("Sept ", "Sep ")
    for f in ("%b %d, %Y, %I:%M:%S %p", "%d %b %Y, %H:%M:%S", "%b %d, %Y, %H:%M:%S", "%d %b %Y, %I:%M:%S %p",
              "%B %d, %Y, %I:%M:%S %p", "%d %B %Y, %H:%M:%S", "%Y-%m-%d %H:%M:%S", "%d.%m.%Y, %H:%M:%S"):
        try:
            return datetime.strptime(s, f).timestamp()
        except ValueError:
            pass
    return None


def parse_history(data):
    """(video id, timestamp or None) for each video in a Takeout watch history, newest first, once per video.
    Advertisements and YouTube Music plays are left out."""
    text = data.decode("utf-8", "replace").lstrip("\ufeff").lstrip()
    rows = {}
    if text[:1] == "[":
        try:
            items = json.loads(text)
        except ValueError:
            raise HTTPException(400, tr("That file is not complete JSON. Pick watch-history.json from a Takeout export."))
        for r in items:
            if not isinstance(r, dict) or r.get("header") == "YouTube Music":
                continue
            if any(isinstance(d, dict) and d.get("name") == "From Google Ads" for d in r.get("details") or []):
                continue
            m = re.search(r"[?&]v=([\w-]{11})", str(r.get("titleUrl") or ""))
            if not m:
                continue
            try:
                ts = datetime.fromisoformat(str(r.get("time")).replace("Z", "+00:00")).timestamp()
            except ValueError:
                ts = None
            rows.setdefault(m.group(1), ts)
    else:
        for m in re.finditer(r'href="https?://www\.youtube\.com/watch\?v=([\w-]{11})', text):
            end = text.find("</div>", m.end(), m.end() + 2000)
            cell = text[m.end():end if end > 0 else m.end() + 600]
            if "From Google Ads" in text[m.end():m.end() + 1200].split('class="outer-cell', 1)[0]:
                continue
            parts = [p for p in (re.sub(r"<[^>]+>", "", x).strip() for x in cell.split("<br>")) if p]
            rows.setdefault(m.group(1), parse_when(parts[-1]) if parts else None)
    out = list(rows.items())
    return [(v, t if t else float(len(out) - i)) for i, (v, t) in enumerate(out)]


def is_likes(p):
    return loose(p["name"]).startswith("liked")


@app.post("/api/takeout/file")
async def takeout_file(request: Request, token: str, name: str):
    """One file of an export, as the request body (watch histories run to tens of megabytes)."""
    data = await request.body()
    if len(data) > 300_000_000:
        raise HTTPException(400, tr("{name} is too large to be part of a YouTube export", name=name))
    for k in [k for k in _takeout if k != token]:
        del _takeout[k]
    t = _takeout.setdefault(token, {"history": {}, "subs": {}, "csv": []})
    low, kind = name.lower(), None
    if low.endswith(".csv"):
        text = data.decode("utf-8", "replace")
        subs = parse_subs(text)
        if subs:
            t["subs"].update(subs)
            kind = "subs"
        else:
            t["csv"].append({"name": name, "csv": text})  # playlists are read together: the index names them
            kind = "csv"
    elif low.endswith((".json", ".html", ".htm")) and not TAKEOUT_SKIP.search(low.rsplit("/", 1)[-1]):
        try:
            rows = parse_history(data)
        except HTTPException:
            rows = []
        for v, ts in rows:
            t["history"].setdefault(v, ts)
        kind = "history" if rows else None
    return {"kind": kind}


def takeout_parts(t):
    """The playlists and the liked videos in the CSVs sent."""
    lists = parse_takeout(t["csv"])
    likes = list(dict.fromkeys(v for p in lists if is_likes(p) for v in p["vids"]))
    return [p for p in lists if not is_likes(p)], likes


def takeout_get(token):
    t = _takeout.get(token)
    if t is None:
        raise HTTPException(400, tr("Pick the files again: the app restarted since they were read."))
    return t


@app.get("/api/takeout/summary")
def takeout_summary(token: str):
    t = takeout_get(token)
    lists, likes = takeout_parts(t)
    hist = t["history"]
    if not (hist or likes or t["subs"] or lists):
        raise HTTPException(400, tr("Nothing from YouTube in there. Pick the Takeout .zip, its unzipped folder, "
                                    "or files from its \"YouTube and YouTube Music\" folder."))
    out = {}
    with db() as c:
        st = snapshot(c)
        if hist:
            dated = sorted(ts for ts in hist.values() if ts > 86400 * 365)
            day = lambda ts: datetime.fromtimestamp(ts).strftime("%Y-%m-%d")
            out["history"] = {"videos": len(hist), "new": sum(v not in st.watched for v in hist),
                              "first": day(dated[0]) if dated else None, "last": day(dated[-1]) if dated else None}
        if likes:
            new = [v for v in likes if v not in st.ratings]
            out["likes"] = {"videos": len(likes), "new": len(new)}
        if t["subs"]:
            ids = set(st.follows.values())
            items = [{"id": cid, "name": n, "followed": n in st.follows or cid in ids} for cid, n in t["subs"].items()]
            items.sort(key=lambda i: (i["followed"], i["name"].lower()))
            out["subs"] = items
        if lists:
            out["playlists"] = playlists_preview(c, st, lists)
    return out


@app.post("/api/takeout/import")
def takeout_import(payload: dict = Body(...)):
    """Bring in the parts asked for: history and likes (true/false), subs (channel ids), playlists (indexes)."""
    token = payload.get("token")
    t = takeout_get(token)
    lists, likes = takeout_parts(t)
    out = {}
    pick = {i for i in payload.get("playlists") or [] if isinstance(i, int)}
    chosen = [p for i, p in enumerate(lists) if i in pick]
    with db() as c:
        # YouTube first, before anything is written: a write holds the database locked until the end of the block
        dead = learn_videos(c, [v for p in chosen for v in p["vids"]]) if chosen and has_key() else set()
        c.commit()
        if payload.get("history") and t["history"]:
            before = c.execute("select count(*) from watched").fetchone()[0]
            c.executemany("insert or ignore into watched(vid, ts, src) values(?,?,'takeout')", t["history"].items())
            c.execute("delete from progress where vid in (select vid from watched)")
            out["watched"] = c.execute("select count(*) from watched").fetchone()[0] - before
        if payload.get("likes") and likes:
            now = time.time()
            before = c.execute("select count(*) from ratings").fetchone()[0]
            c.executemany("insert or ignore into ratings(vid, rating, ts, src) values(?,1,?,'takeout')",
                          [(v, now - i) for i, v in enumerate(likes)])
            out["liked"] = c.execute("select count(*) from ratings").fetchone()[0] - before
        want = set(payload.get("subs") or [])
        subs = [(cid, n) for cid, n in t["subs"].items() if cid in want]
        if subs:
            out["followed"] = follow_subs(c, subs)
        if chosen:
            out["playlists"] = import_playlists(c, chosen, dead)
    _takeout.pop(token, None)
    return out


@app.post("/api/takeout/forget")
def takeout_forget():
    """Take back everything a Takeout history or likes import added."""
    with db() as c:
        w = c.execute("delete from watched where src='takeout'").rowcount
        r = c.execute("delete from ratings where src='takeout'").rowcount
    return {"watched": w, "ratings": r}


@app.get("/")
def index():
    """The page, told which profile it is: window.PT (see the top of app.js) carries the profile's address prefix,
    its language and its translations, and the list of profiles to switch between."""
    p = PROFILE.get()
    all_ = profiles()
    pt = {"base": "/" + p if p else "", "lang": all_[p]["lang"], "dict": lang_dict(p) if p else None,
          "profiles": [{"base": "/" + k if k else "", "lang": v["lang"], "name": v["name"], "english": v["english"]}
                       for k, v in all_.items()]}
    page = (ROOT / "static" / "index.html").read_text("utf-8")
    js = json.dumps(pt, ensure_ascii=False).replace("</", "<\\/")
    page = page.replace('<html lang="en">', f'<html lang="{all_[p]["lang"]}">', 1)
    if all_[p]["color"]:  # the tab icon in the colour of the profile's phone app
        page = page.replace("fill='%230b8574'", "fill='" + all_[p]["color"].replace("#", "%23") + "'", 1)
    page = page.replace('<script src="/static/app.js">', f'<script>window.PT = {js};</script>\n<script src="/static/app.js">', 1)
    return HTMLResponse(page, headers={"Cache-Control": "no-cache"})


class Static(StaticFiles):
    """The app's files, checked against the server on every load (a 304 when unchanged): with no Cache-Control a
    browser, and the phone's WebView, guesses how long to keep them and shows an old app.js for hours after a deploy."""
    async def get_response(self, path, scope):
        r = await super().get_response(path, scope)
        r.headers.setdefault("Cache-Control", "no-cache")
        return r


app.mount("/static", Static(directory=ROOT / "static"), name="static")


class ProfilePrefix:
    """/<lang>/... is the language profile <lang> (one with an i18n/<lang>.json): the prefix is taken off the path,
    so the routes above serve every profile, and PROFILE is set for the request (db() then opens that profile's
    database). /<lang> alone is sent on to /<lang>/, where the page's relative world begins."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope["path"]
            seg = path.split("/", 2)[1]
            if seg and seg != "api" and seg != "static" and re.fullmatch(r"[a-z]{2,3}(-[A-Za-z]{2,4})?", seg) \
                    and (I18N / f"{seg}.json").exists():
                if path == "/" + seg:
                    return await RedirectResponse("/" + seg + "/")(scope, receive, send)
                rest = path[len(seg) + 1:]
                scope = dict(scope, path=rest, raw_path=rest.encode())
                tok = PROFILE.set(seg)
                try:
                    return await self.app(scope, receive, send)
                finally:
                    PROFILE.reset(tok)
        await self.app(scope, receive, send)


app.add_middleware(ProfilePrefix)  # (added last, so it runs first: before the Access check)
