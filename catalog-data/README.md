# CinemaBox catalog snapshot

Generated: 2026-12-31T11:02:15.903Z

This folder contains read-only JSON snapshots fetched directly from the public CinemaBox API.
Movie and series details are intentionally fetched directly by the app; this snapshot stores catalog rows only.
The app should cache these rows locally (Room/SQLite) and use the live API when a detail is missing or needs refresh.

- `index.json`: section directory, page counts, and page paths
- `home.json`: original home response
- `sections/{id}/page-NNN.json`: one page per file; fetch page 1 for home and later pages only when needed

No Cloudflare, D1, R2, KV, Worker, or separate server is used by this builder.
