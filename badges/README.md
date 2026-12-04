# CinemaBox stream badges

This directory contains an original Nuvio Stream Badges ruleset for CinemaBox stream metadata.

## Import into Nuvio

Nuvio currently treats Stream Badge rules as an app-level import, separate from addon installation. Import this JSON URL once in Nuvio's Stream Badge settings:

`https://raw.githubusercontent.com/HashimFaisal/CinemaBox2/feature/stream-specs-preview/badges/cinemabox-stream-badges.json`

The addon cannot silently install or activate this ruleset through its manifest.

## Metadata matching

The rules match the stream title and `behaviorHints.filename` in Nuvio. CinemaBox2 puts verified technical labels in the title so the badge matcher can see them; the description remains available as supplemental detail. Only values explicitly supplied by the provider are included—codec, HDR, audio format, channels, language, and file size are never guessed.

The ruleset is maintained in this repository and is independent of third-party badge artwork packs.
