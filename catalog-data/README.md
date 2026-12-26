# CinemaBox catalog snapshot

Generated: 2026-12-26T14:50:15.605Z

This folder contains read-only JSON snapshots fetched directly from the public CinemaBox API.
Movie and series details are intentionally fetched directly by the app; this snapshot stores catalog rows only.
The app should cache these rows locally (Room/SQLite) and use the live API when a detail is missing or needs refresh.

- `index.json`: section directory and metadata
- `home.json`: original home response
- `sections/{id}.json`: complete section rows where pagination is available; otherwise the home rows

No Cloudflare, D1, R2, KV, Worker, or separate server is used by this builder.
