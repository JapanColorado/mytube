# The server copy of MyTube (https://yt.russelldwhite.com), run by compose.yml on the VPS.
# Build stage: pixi resolves the locked environment. Final stage: that environment and the code.
FROM ghcr.io/prefix-dev/pixi:0.72.0-bookworm-slim AS build
WORKDIR /app
COPY pixi.toml pixi.lock ./
RUN pixi install --locked && rm -rf /root/.cache/rattler

FROM debian:bookworm-slim
# tzdata so "today" (the daily mix, the tally) follows TZ; ca-certificates for YouTube, DeArrow, SponsorBlock, Cloudflare.
RUN apt-get update && apt-get install -y --no-install-recommends tzdata ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# The environment has its install path baked in, so it must stay at /app/.pixi/envs/default.
COPY --from=build /app/.pixi/envs/default /app/.pixi/envs/default
COPY server.py access.py ytkey.py ./
COPY static ./static
COPY i18n ./i18n
ENV PATH=/app/.pixi/envs/default/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PT_DATA=/app/data
# compose.yml sets the user, mounts ./data (state.db) and passes .env.
USER 1000:1000
EXPOSE 8000
# One worker: the server keeps its caches and background jobs in this one process.
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--log-level", "warning", "--no-access-log"]
