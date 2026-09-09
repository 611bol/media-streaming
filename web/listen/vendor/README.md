# Vendored, on purpose

Nothing here is fetched at run time. The building's LAN may have no route out, and a page
that needs the internet to play a stream from the server in the next room is broken by
design. So the one library the Listen Page needs is committed to this repository and served
by the building's own Caddy, like every other asset the page loads.

| File | What | Version | Licence | Source |
|---|---|---|---|---|
| `hls.light.min.js` | hls.js, the "light" build | **1.5.20** | Apache-2.0 (`hls.js-LICENSE.txt`) | `https://cdn.jsdelivr.net/npm/hls.js@1.5.20/dist/hls.light.min.js` |

The light build is the right one: it drops alternate audio tracks, subtitles and EME, none of
which a single mono voice needs.

`web/listen/listen.js` loads it only where the browser cannot play the playlist itself. On
iOS, Safari plays HLS natively and this file is never fetched.

## To update it

Replace both files together, from the same tag, and change the version in the table above:

```sh
V=1.5.20   # the version you are moving to
curl -sSL -o web/listen/vendor/hls.light.min.js \
  "https://cdn.jsdelivr.net/npm/hls.js@$V/dist/hls.light.min.js"
curl -sSL -o web/listen/vendor/hls.js-LICENSE.txt \
  "https://raw.githubusercontent.com/video-dev/hls.js/v$V/LICENSE"
```

Then run `./test/run.sh`. The Listen Page's "audio actually plays" assertions exercise this
file on every run, because the test browser has no native HLS.
