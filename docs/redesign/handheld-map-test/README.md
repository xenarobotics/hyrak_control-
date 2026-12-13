# Handheld map test

One static page that answers two questions on the handheld panel before the
real pages can run there: does a tap land under the finger, and is the map
imagery sharp, when the page is scaled x2 (the panel reports 2560 x 1504 at
devicePixelRatio 1).

Serve this folder from the unit on a loopback address, for example
`python3 -m http.server 8090 --bind 127.0.0.1`, and open
`http://127.0.0.1:8090/index.html` in the unit's Chromium. Leaflet is
bundled; the imagery tiles come from Esri, so the unit needs internet (a
tunnel) for the map to draw.

- Mode A: CSS zoom 2 on the whole page (what the app does with `scale=2`).
- Mode B: map left unzoomed, only the controls scaled.

Tap several known points in each mode. The orange ring should sit under the
finger. Compare how sharp the imagery looks in A and B.
