# MyTube

A personal YouTube front page that is on your side rather than YouTube's. The channels you follow and your own playlists come first, suggestions are few and explained, and the player is built to end instead of keeping you watching. It's a single-user web app (FastAPI and plain JavaScript) that runs on my own small server behind a login, with an Android app that shows the same pages and adds a native player, downloads and an offline list of them.

```bash
pixi run start   # a local copy at http://127.0.0.1:8780
docker compose up -d --build   # the server copy (see compose.yml and .env.example)
```

The Android app is released as a signed APK on this repository's releases page (tags `android-v*`).

## How this was built

Built with [Claude Code](https://claude.com/claude-code), and most commits say so. I decide what to make, write the specification, review the changes and use the result every day.

## Data and credits

The app holds no video data of its own: it shows the channels you follow, your playlists and history, and a few channels near those, all looked up from YouTube (its public feeds, and the YouTube Data API when a key is set). Earlier versions were built around the data export of [HackerTube](https://hackertube.org) (videos recommended on Hacker News, ODC-By 1.0); it is no longer part of the app, though it is still in this repository's history.

When the app runs, it looks up crowd-sourced titles and thumbnails from [DeArrow](https://dearrow.ajay.app) and segments from [SponsorBlock](https://sponsor.ajay.app). Both are CC BY-NC-SA 4.0, and none of their data is stored in this repository. YouTube API data is never committed.

Not affiliated with YouTube or Google.

## License

The code is [MIT](LICENSE).
