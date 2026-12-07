# WorldLayer

**Interactive 3D trek maps for tour operators.** WorldLayer turns a written itinerary into a map that walks visitors through the route day by day, on real terrain, and ends at your booking button.

**Website:** [worldlayer.si](https://worldlayer.si/) · **Live demo:** [Everest Base Camp, 12 days](https://worldlayer.si/treks/everest-base-camp/)

The map engine and data pipeline in this repository are open source under the MIT license. WorldLayer also builds and hosts maps for operators as a service; see [Services](#services-for-tour-operators).

---

## Contents

- [What the map does](#what-the-map-does)
- [Services for tour operators](#services-for-tour-operators)
- [Embedding a map](#embedding-a-map)
- [Running locally](#running-locally)
- [Adding a trek](#adding-a-trek)
- [How it works](#how-it-works)
- [Project structure](#project-structure)
- [Data sources and attribution](#data-sources-and-attribution)
- [License](#license)

## What the map does

- **Real terrain.** Elevation data and OpenStreetMap footpaths, glaciers and rivers, rendered as a lit 3D diorama with snow, rock, shadows and contour lines.
- **Day by day.** Each day of the itinerary has its own camera view, route section, distance, walking time, ascent, descent and overnight stop.
- **Altitude profile.** A chart of the whole route with day bands and the sleeping altitude for every night, which is what trekkers ask about most on high routes.
- **Flyover.** One button follows the route from the first day to the last.
- **Booking.** A persistent button links to the operator's booking page or enquiry form.
- **Share and embed.** Links can open on a specific day, any view can be saved as an image, and the map embeds in any website with one line of HTML.
- **Works everywhere.** Phone layout with a bottom sheet; a 2D map is shown automatically on devices without WebGL 2. The page respects reduced motion and reduced transparency settings, and the itinerary is fully usable with a keyboard and a screen reader.
- **Light and private.** No build step, no third-party scripts, no cookies and no analytics. The Everest map loads about 1.7 MB of data.

## Services for tour operators

WorldLayer builds these maps for trekking, hiking and expedition companies. You send the itinerary; you get back a map that is ready to put on your tour page.

**Each map includes**

| | |
|---|---|
| Route | Your itinerary routed on real trails, with every overnight stop, viewpoint and side trip |
| Itinerary | Day-by-day text, highlights, distances, walking times, ascent and descent, written from your material |
| Profile | Altitude chart with sleeping altitudes and the high point marked |
| Branding | Your booking link and button text |
| Delivery | A hosted page and an embed code for your website, plus still images for brochures and social posts |
| Changes | Itinerary updates when your tour changes |

**How it works**

1. **Send the itinerary.** A PDF, a page on your website or a GPX track is enough.
2. **Review a preview.** You get a private link to check the route, the stops and the wording.
3. **Embed it.** Paste one line of HTML into your tour page, or link to the hosted map.

Pricing is per route and quoted on request. To ask about a map for one of your tours, email **batcontact.help@gmail.com** with the tour name and a link to its page.

Prefer to build it yourself? Everything you need is in this repository under the MIT license; start with [Adding a trek](#adding-a-trek).

## Embedding a map

Add `?embed` to a trek URL for a compact layout made for iframes:

```html
<iframe src="https://worldlayer.si/treks/everest-base-camp/?embed"
        title="Everest Base Camp trek map" width="100%" height="640"
        loading="lazy" allow="fullscreen" style="border:0;border-radius:20px"></iframe>
```

In embed mode the page does not capture scrolling: visitors hold Ctrl or ⌘ to zoom with the wheel, and use two fingers to move the map on touch screens. The share dialog on every map generates this code.

| URL option | Effect |
|---|---|
| `?embed` | Compact layout for iframes, with cooperative scroll and touch gestures |
| `#day-4` | Opens on a given day |
| `?flat` | Forces the 2D map |

| Key | Action |
|---|---|
| `←` `→` or `K` `J` | Previous or next day |
| `Esc` | Back to the trek overview |
| `Space` | Play or pause the flyover |
| Arrow keys, `+`, `-` | Rotate, tilt and zoom when the map has focus |

## Running locally

The site is static and needs only Python 3 to preview:

```bash
python3 preview.py
```

Then open <http://127.0.0.1:4312/> for the homepage or <http://127.0.0.1:4312/treks/everest-base-camp/> for the demo. The preview server serves only `public/` and applies the same security headers as production (`vercel.json`).

## Adding a trek

A trek starts as a hand-written source file in `treks/` and is baked into static files in `public/treks/<id>/`.

**1. Write the source file.** Copy `treks/everest-base-camp.json` and edit it. The main fields:

| Field | Description |
|---|---|
| `id`, `title`, `subtitle`, `region`, `country`, `season`, `grade`, `summary` | Text shown on the page |
| `bounds` | `{ south, west, north, east }` in degrees: the area of terrain to include |
| `zoom` | Terrain tile zoom; 12 gives about 34 m per sample at Everest's latitude |
| `stops` | Places keyed by id: `name`, `lat`, `lon`, `ele` (metres), `kind` (`village`, `airport`, `camp`, `monastery`, `viewpoint`), `osm` (names to match in OpenStreetMap). Set `via: true` for waypoints that only guide the routing |
| `peaks` | Named summits with `name`, `lat`, `lon`, `ele`, `rank` (1 is always labelled) and `snap` (search radius in metres for the true summit) |
| `days` | One entry per day: `title`, `route` (stop ids in walking order), `sleep`, `hours`, `text`, `highlights`, and optionally `rest: true` or `flight: "in"` / `"out"` |
| `booking` | `label`, `short` (phone label), `url` (opens directly) or `note` (shown in a dialog) |
| `flights` | Optional: a `hub` city and the `airport` stop for fly-in treks |
| `attribution` | Credits shown on the map |

**2. Bake it.** The script needs Python 3.9+ and numpy:

```bash
python3 -m pip install numpy
python3 tools/bake.py treks/everest-base-camp.json
```

It downloads elevation tiles and OpenStreetMap data into `.cache/` (reused on later runs), routes each day along the trail network and writes `trek.json`, `terrain.png` and `overlay.png` to `public/treks/<id>/`. It prints each day's distance and climb so you can compare them with the operator's figures.

**3. Add the page.** Copy `public/treks/everest-base-camp/index.html` into the new folder and change the `data-trek` path, the title, the description and the map's `aria-label`.

## How it works

**Bake (Python, `tools/bake.py`).** Elevation tiles are stitched into one Web Mercator heightfield. An Overpass query fetches footpaths, rivers, lakes and glaciers in the bounds. Each stop is matched to a named OpenStreetMap place and snapped to the trail network; each day is routed with Dijkstra's algorithm over the footpaths, bridging small gaps in the data. The route is resampled every 25 m, its elevation profile is smoothed, and daily distance, ascent and descent are computed. Glaciers, water and paths are rasterised into an anti-aliased overlay texture.

**Render (WebGL 2, `public/engine/`).** No libraries. The terrain mesh is generated in the vertex shader from a 32-bit height texture. A GPU pass precomputes surface normals, ambient occlusion and soft sun shadows into a texture, in bands across several frames so the page stays responsive. The fragment shader combines altitude colour, rock on steep slopes, snow by altitude and aspect, glacier ice and debris, water, footpaths, contour lines and aerial perspective. Routes are screen-space ribbons that stay visible through ridges as a dashed line. Labels are HTML, hidden when terrain blocks them and thinned to avoid overlaps. The camera frames each day inside the area left free by the panels.

**Interface (`public/app/`).** The controls use a "liquid glass" style: frosted glass in CSS everywhere, with edge refraction from an SVG displacement filter in Chromium browsers. The itinerary, altitude profile, flyover, sharing, booking and the 2D fallback all share one trek model, so the same page works whichever renderer is available.

## Project structure

```
public/
  index.html, home.css, home.js               homepage
  engine/                                      map engine (WebGL 2 renderer, camera, labels, 2D fallback)
  app/                                         trek page interface (itinerary, profile, glass, dialogs)
  treks/everest-base-camp/                     the demo: page and baked data
  assets/                                      artwork drawn from the trek data
  fonts/                                       self-hosted fonts and their licences
treks/                                         trek source files
tools/bake.py                                  data pipeline
preview.py                                     local preview server
vercel.json                                    hosting and security headers
```

The site is deployed on Vercel as static files with no build step. Trek pages may be embedded in other websites; the rest of the site may not be framed.

## Data sources and attribution

- **Map data:** © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the Open Database License (ODbL 1.0). The trail and feature data in `public/treks/*/trek.json` and `overlay.png` is derived from OpenStreetMap and is available under the ODbL.
- **Elevation:** [Mapzen Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) via the AWS Registry of Open Data, built from SRTM, GMTED2010, ETOPO1 and other sources listed in the [attribution notes](https://github.com/tilezen/joerd/blob/master/docs/attribution.md).
- **Itinerary text** for the demo is original writing based on the standard route.
- **Fonts:** Space Grotesk and IBM Plex Mono, under the SIL Open Font License (`public/fonts/`).

Every map shows its data credits in the bottom corner.

## License

The source code is released under the [MIT License](LICENSE). Map data keeps the licences of its sources, listed above.
