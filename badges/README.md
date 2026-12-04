# CinemaBox stream badges

This directory contains an original Nuvio Stream Badges ruleset for CinemaBox stream metadata.

## Import into Nuvio

Nuvio currently treats Stream Badge rules as an app-level import, separate from addon installation. Import this JSON URL once in Nuvio's Stream Badge settings:

`https://raw.githubusercontent.com/HashimFaisal/CinemaBox2/feature/stream-specs-preview/badges/cinemabox-stream-badges.json`

The addon cannot silently install or activate this ruleset through its manifest.

## Metadata matching

The rules match text in the stream's name, title, description, and `behaviorHints.filename`. CinemaBox2 should only include values actually supplied by a provider; do not infer codec, HDR, audio format, channels, language, or file size when the provider does not provide them.

The ruleset is maintained in this repository and is independent of third-party badge artwork packs.
