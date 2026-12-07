#!/usr/bin/env python3
"""Bake a WorldLayer trek: real terrain, a routed trail and a day-by-day itinerary.

Reads a trek source file, downloads open elevation tiles and OpenStreetMap
features into a cache folder, and writes the static files the browser engine
loads:

  terrain.png  heights, Terrarium-encoded (metres = R*256 + G + B/256 - 32768)
  overlay.png  map features at twice the terrain resolution:
               R glacier, G water, B footpaths
  trek.json    georeference, routed trail with elevations, stops, peaks, days

Requires Python 3.9+ and numpy.

  python3 tools/bake.py treks/everest-base-camp.json
"""
from __future__ import annotations

import argparse
import heapq
import json
import math
import struct
import sys
import time
import urllib.parse
import urllib.request
import zlib
from pathlib import Path

import numpy as np

TILE = 256
EARTH_CIRCUMFERENCE = 40075016.686
TERRAIN_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
OVERPASS_URL = 'https://overpass-api.de/api/interpreter'
USER_AGENT = 'worldlayer-bake/1.0'
OVERLAY_SCALE = 2
ROUTE_STEP_M = 25
PATH_COST = {'path': 1.0, 'footway': 1.0, 'track': 1.15, 'steps': 1.1, 'bridleway': 1.05}


# ----------------------------------------------------------------------------- PNG

def png_decode(blob: bytes) -> np.ndarray:
    """Decode an 8-bit, non-interlaced PNG into an (h, w, channels) uint8 array."""
    if blob[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('not a PNG file')
    pos, idat, palette, header = 8, [], None, None
    while pos < len(blob):
        length, kind = struct.unpack('>I4s', blob[pos:pos + 8])
        body = blob[pos + 8:pos + 8 + length]
        pos += 12 + length
        if kind == b'IHDR':
            header = struct.unpack('>IIBBBBB', body)
        elif kind == b'PLTE':
            palette = np.frombuffer(body, np.uint8).reshape(-1, 3)
        elif kind == b'IDAT':
            idat.append(body)
        elif kind == b'IEND':
            break
    width, height, depth, color_type, _, _, interlace = header
    if depth != 8 or interlace:
        raise ValueError('only 8-bit, non-interlaced PNGs are supported')
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
    pixels = _unfilter(zlib.decompress(b''.join(idat)), width, height, channels)
    image = pixels.reshape(height, width, channels)
    return palette[image[..., 0]] if color_type == 3 else image


def _unfilter(data: bytes, width: int, height: int, bpp: int) -> np.ndarray:
    stride = width * bpp
    out = np.zeros((height, stride), np.uint8)
    prev = np.zeros(stride, np.int32)
    for y in range(height):
        start = y * (stride + 1)
        kind = data[start]
        row = np.frombuffer(data, np.uint8, stride, start + 1).astype(np.int32)
        if kind == 1:
            row = row.reshape(width, bpp).cumsum(axis=0).reshape(-1) & 255
        elif kind == 2:
            row = (row + prev) & 255
        elif kind in (3, 4):
            cur, up = row.tolist(), prev.tolist()
            for x in range(stride):
                a = cur[x - bpp] if x >= bpp else 0
                b = up[x]
                if kind == 3:
                    cur[x] = (cur[x] + ((a + b) >> 1)) & 255
                else:
                    c = up[x - bpp] if x >= bpp else 0
                    pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                    cur[x] = (cur[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
            row = np.array(cur, np.int32)
        out[y] = row
        prev = row
    return out


def png_encode(image: np.ndarray) -> bytes:
    """Encode an (h, w, 1|3|4) uint8 array, choosing a filter per row."""
    height, width, channels = image.shape
    raw = image.reshape(height, width * channels).astype(np.int16)
    filtered = []
    for top in range(0, height, 128):
        rows = raw[top:top + 128]
        up = raw[top - 1:top - 1 + len(rows)] if top else np.vstack([np.zeros((1, raw.shape[1]), np.int16), rows[:-1]])
        left = np.hstack([np.zeros((len(rows), channels), np.int16), rows[:, :-channels]])
        upleft = np.hstack([np.zeros((len(rows), channels), np.int16), up[:, :-channels]])
        pa, pb, pc = np.abs(up - upleft), np.abs(left - upleft), np.abs(left + up - 2 * upleft)
        paeth = np.where((pa <= pb) & (pa <= pc), left, np.where(pb <= pc, up, upleft))
        options = np.stack([rows, rows - left, rows - up, rows - ((left + up) >> 1), rows - paeth]) & 255
        cost = np.where(options < 128, options, 256 - options).sum(axis=2)
        choice = cost.argmin(axis=0)
        chosen = options[choice, np.arange(len(rows))].astype(np.uint8)
        filtered.append(np.hstack([choice.astype(np.uint8)[:, None], chosen]))
    payload = zlib.compress(np.vstack(filtered).tobytes(), 9)

    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body) & 0xFFFFFFFF)

    color_type = {1: 0, 3: 2, 4: 6}[channels]
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, color_type, 0, 0, 0))
            + chunk(b'IDAT', payload) + chunk(b'IEND', b''))


# ----------------------------------------------------------------------------- geo

def lonlat_to_px(lon: float, lat: float, zoom: int) -> tuple[float, float]:
    size = TILE * 2 ** zoom
    s = math.sin(math.radians(lat))
    return (lon + 180) / 360 * size, (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * size


def haversine(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 12742000 * math.asin(math.sqrt(a))


class Grid:
    """A cropped Web Mercator height grid. Grid coordinates put pixel centres on integers."""

    def __init__(self, heights: np.ndarray, origin: tuple[int, int], zoom: int, lat: float):
        self.heights, self.origin, self.zoom = heights, origin, zoom
        self.height, self.width = heights.shape
        self.mpp = EARTH_CIRCUMFERENCE * math.cos(math.radians(lat)) / (TILE * 2 ** zoom)

    def to_grid(self, lat: float, lon: float) -> tuple[float, float]:
        x, y = lonlat_to_px(lon, lat, self.zoom)
        return x - self.origin[0] - 0.5, y - self.origin[1] - 0.5

    def sample(self, u: float, v: float) -> float:
        u = min(max(u, 0), self.width - 1.001)
        v = min(max(v, 0), self.height - 1.001)
        i, j = int(u), int(v)
        fu, fv = u - i, v - j
        h = self.heights
        top = h[j, i] * (1 - fu) + h[j, i + 1] * fu
        bottom = h[j + 1, i] * (1 - fu) + h[j + 1, i + 1] * fu
        return float(top * (1 - fv) + bottom * fv)

    def inside(self, u: float, v: float, margin: float = 0) -> bool:
        return margin <= u <= self.width - 1 - margin and margin <= v <= self.height - 1 - margin


# ----------------------------------------------------------------------------- downloads

def fetch(url: str, path: Path, data: bytes | None = None) -> bytes:
    if path.exists():
        return path.read_bytes()
    request = urllib.request.Request(url, data=data, headers={'User-Agent': USER_AGENT})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(request, timeout=240) as response:
                blob = response.read()
            break
        except Exception as error:  # network hiccups and Overpass rate limits
            if attempt == 4:
                raise
            wait = 4 * 2 ** attempt
            print(f'  retrying in {wait}s ({error})', file=sys.stderr)
            time.sleep(wait)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(blob)
    return blob


def load_terrain(bounds: dict, zoom: int, cache: Path) -> Grid:
    x0, y0 = lonlat_to_px(bounds['west'], bounds['north'], zoom)
    x1, y1 = lonlat_to_px(bounds['east'], bounds['south'], zoom)
    px0, py0, px1, py1 = math.floor(x0), math.floor(y0), math.ceil(x1), math.ceil(y1)
    tx0, ty0, tx1, ty1 = px0 // TILE, py0 // TILE, (px1 - 1) // TILE, (py1 - 1) // TILE
    mosaic = np.zeros(((ty1 - ty0 + 1) * TILE, (tx1 - tx0 + 1) * TILE), np.float32)
    total = (tx1 - tx0 + 1) * (ty1 - ty0 + 1)
    print(f'terrain: {total} tiles at zoom {zoom}')
    for ty in range(ty0, ty1 + 1):
        for tx in range(tx0, tx1 + 1):
            blob = fetch(TERRAIN_URL.format(z=zoom, x=tx, y=ty), cache / 'terrarium' / str(zoom) / str(tx) / f'{ty}.png')
            rgb = png_decode(blob)[..., :3].astype(np.float32)
            tile = rgb[..., 0] * 256 + rgb[..., 1] + rgb[..., 2] / 256 - 32768
            mosaic[(ty - ty0) * TILE:(ty - ty0 + 1) * TILE, (tx - tx0) * TILE:(tx - tx0 + 1) * TILE] = tile
    crop = mosaic[py0 - ty0 * TILE:py1 - ty0 * TILE, px0 - tx0 * TILE:px1 - tx0 * TILE]
    lat = (bounds['north'] + bounds['south']) / 2
    return Grid(np.ascontiguousarray(crop), (px0, py0), zoom, lat)


def load_osm(bounds: dict, cache: Path) -> dict:
    box = f"{bounds['south']},{bounds['west']},{bounds['north']},{bounds['east']}"
    query = f"""[out:json][timeout:180];
(
  way["highway"~"^(path|footway|track|steps|bridleway|unclassified|service)$"]({box});
  way["natural"="glacier"]({box});
  relation["natural"="glacier"]({box});
  way["natural"="water"]({box});
  relation["natural"="water"]({box});
  way["waterway"~"^(river|stream)$"]({box});
  node["natural"~"^(peak|volcano)$"]({box});
  node["place"]({box});
  node["tourism"]({box});
  node["aeroway"="aerodrome"]({box});
  way["aeroway"="aerodrome"]({box});
);
out geom;"""
    blob = fetch(OVERPASS_URL, cache / f'osm-{box}.json', urllib.parse.urlencode({'data': query}).encode())
    return json.loads(blob)


# ----------------------------------------------------------------------------- OSM features

def feature_names(tags: dict) -> list[str]:
    keys = ('name:en', 'name', 'int_name', 'alt_name', 'official_name', 'old_name', 'short_name')
    return [tags[k] for k in keys if tags.get(k)]


def display_name(tags: dict) -> str:
    names = feature_names(tags)
    latin = [n for n in names if all(ord(ch) < 0x0250 for ch in n)]
    return (latin or names or [''])[0]


def assemble_rings(segments: list[list[tuple[float, float]]]) -> list[list[tuple[float, float]]]:
    pool = [list(s) for s in segments if len(s) >= 2]
    rings = []
    while pool:
        ring = pool.pop()
        joined = True
        while ring[0] != ring[-1] and joined:
            joined = False
            for index, seg in enumerate(pool):
                if seg[0] == ring[-1]:
                    ring = ring + seg[1:]
                elif seg[-1] == ring[-1]:
                    ring = ring + seg[::-1][1:]
                elif seg[-1] == ring[0]:
                    ring = seg[:-1] + ring
                elif seg[0] == ring[0]:
                    ring = seg[::-1][:-1] + ring
                else:
                    continue
                pool.pop(index)
                joined = True
                break
        if len(ring) >= 4:
            if ring[0] != ring[-1]:
                ring.append(ring[0])
            rings.append(ring)
    return rings


def area_features(osm: dict, key: str, value: str) -> list[list[list[tuple[float, float]]]]:
    """Polygons (each a list of rings, holes included) for natural=<value> areas."""
    features = []
    for el in osm['elements']:
        if el.get('tags', {}).get(key) != value:
            continue
        if el['type'] == 'way' and el.get('geometry'):
            ring = [(p['lat'], p['lon']) for p in el['geometry']]
            if len(ring) >= 4 and ring[0] == ring[-1]:
                features.append([ring])
        elif el['type'] == 'relation':
            segments = [[(p['lat'], p['lon']) for p in m['geometry']]
                        for m in el.get('members', []) if m['type'] == 'way' and m.get('geometry')]
            rings = assemble_rings(segments)
            if rings:
                features.append(rings)
    return features


def line_features(osm: dict, predicate) -> list[list[tuple[float, float]]]:
    return [[(p['lat'], p['lon']) for p in el['geometry']]
            for el in osm['elements'] if el['type'] == 'way' and el.get('geometry') and predicate(el.get('tags', {}))]


# ----------------------------------------------------------------------------- rasterising

def fill_polygons(features, to_px, shape) -> np.ndarray:
    """Even-odd scanline fill, sampled at pixel centres."""
    height, width = shape
    mask = np.zeros(shape, bool)
    for rings in features:
        edges = []
        for ring in rings:
            pts = np.array([to_px(lat, lon) for lat, lon in ring], np.float64)
            edges.append(np.hstack([pts[:-1], pts[1:]]))
        x0, y0, x1, y1 = np.vstack(edges).T
        top = max(0, int(math.floor(min(y0.min(), y1.min()))))
        bottom = min(height - 1, int(math.ceil(max(y0.max(), y1.max()))))
        for row in range(top, bottom + 1):
            yc = row + 0.5
            hit = (y0 <= yc) != (y1 <= yc)
            if not hit.any():
                continue
            xs = np.sort(x0[hit] + (yc - y0[hit]) * (x1[hit] - x0[hit]) / (y1[hit] - y0[hit]))
            for a, b in zip(xs[0::2], xs[1::2]):
                ia, ib = max(0, math.ceil(a - 0.5)), min(width, math.ceil(b - 0.5))
                if ib > ia:
                    mask[row, ia:ib] = True
    return mask


def stroke_lines(lines, to_px, shape, width_px: float) -> np.ndarray:
    """Anti-aliased polylines from a per-segment distance field."""
    height, width = shape
    out = np.zeros(shape, np.float32)
    radius = width_px / 2
    for line in lines:
        pts = [to_px(lat, lon) for lat, lon in line]
        for (ax, ay), (bx, by) in zip(pts[:-1], pts[1:]):
            x0, x1 = max(0, int(min(ax, bx) - radius - 1)), min(width, int(max(ax, bx) + radius + 2))
            y0, y1 = max(0, int(min(ay, by) - radius - 1)), min(height, int(max(ay, by) + radius + 2))
            if x1 <= x0 or y1 <= y0:
                continue
            gx, gy = np.meshgrid(np.arange(x0, x1) + 0.5, np.arange(y0, y1) + 0.5)
            dx, dy = bx - ax, by - ay
            t = np.clip(((gx - ax) * dx + (gy - ay) * dy) / max(dx * dx + dy * dy, 1e-9), 0, 1)
            coverage = np.clip(radius + 0.5 - np.hypot(gx - ax - t * dx, gy - ay - t * dy), 0, 1)
            np.maximum(out[y0:y1, x0:x1], coverage, out=out[y0:y1, x0:x1])
    return out


def build_overlay(grid: Grid, osm: dict) -> np.ndarray:
    scale = OVERLAY_SCALE
    shape = (grid.height * scale, grid.width * scale)

    def to_px(lat, lon):
        u, v = grid.to_grid(lat, lon)
        return (u + 0.5) * scale, (v + 0.5) * scale

    def supersampled_fill(features):
        fine = fill_polygons(features, lambda lat, lon: tuple(c * 2 for c in to_px(lat, lon)), (shape[0] * 2, shape[1] * 2))
        return fine.reshape(shape[0], 2, shape[1], 2).mean(axis=(1, 3))

    glacier = supersampled_fill(area_features(osm, 'natural', 'glacier'))
    lakes = supersampled_fill(area_features(osm, 'natural', 'water'))
    rivers = stroke_lines(line_features(osm, lambda t: t.get('waterway') == 'river'), to_px, shape, 2.6)
    streams = stroke_lines(line_features(osm, lambda t: t.get('waterway') == 'stream'), to_px, shape, 1.3)
    paths = stroke_lines(line_features(osm, lambda t: t.get('highway') in PATH_COST), to_px, shape, 1.4)
    water = np.maximum(lakes, np.maximum(rivers, streams * 0.8))
    stack = np.stack([glacier, water, paths], axis=2)
    return np.round(np.clip(stack, 0, 1) * 255).astype(np.uint8)


# ----------------------------------------------------------------------------- routing

class TrailGraph:
    def __init__(self, osm: dict):
        self.coords: dict[int, tuple[float, float]] = {}
        self.edges: dict[int, list[tuple[int, float]]] = {}
        for el in osm['elements']:
            tags = el.get('tags', {})
            if el['type'] != 'way' or tags.get('highway') not in PATH_COST or not el.get('geometry'):
                continue
            factor = PATH_COST[tags['highway']]
            nodes = el['nodes']
            for node, point in zip(nodes, el['geometry']):
                self.coords[node] = (point['lat'], point['lon'])
            for a, b in zip(nodes[:-1], nodes[1:]):
                length = haversine(*self.coords[a], *self.coords[b])
                self.edges.setdefault(a, []).append((b, length * factor))
                self.edges.setdefault(b, []).append((a, length * factor))
        self._bridge_gaps()

    def _bridge_gaps(self, reach: float = 60.0):
        """OSM trails sometimes stop a few metres short of each other: join loose ends."""
        cell = 0.001
        buckets: dict[tuple[int, int], list[int]] = {}
        for node, (lat, lon) in self.coords.items():
            buckets.setdefault((int(lat / cell), int(lon / cell)), []).append(node)
        for node, neighbours in list(self.edges.items()):
            if len(neighbours) != 1:
                continue
            lat, lon = self.coords[node]
            ci, cj = int(lat / cell), int(lon / cell)
            linked = {n for n, _ in neighbours} | {node}
            best, best_d = None, reach
            for di in (-1, 0, 1):
                for dj in (-1, 0, 1):
                    for other in buckets.get((ci + di, cj + dj), []):
                        if other in linked:
                            continue
                        d = haversine(lat, lon, *self.coords[other])
                        if d < best_d:
                            best, best_d = other, d
            if best is not None:
                self.edges[node].append((best, best_d * 3))
                self.edges[best].append((node, best_d * 3))

    def nearest(self, lat: float, lon: float) -> tuple[int, float]:
        best = min(self.coords, key=lambda n: (self.coords[n][0] - lat) ** 2 + ((self.coords[n][1] - lon) * 0.88) ** 2)
        return best, haversine(lat, lon, *self.coords[best])

    def shortest(self, start: int, goal: int) -> list[int]:
        dist, prev, queue = {start: 0.0}, {}, [(0.0, start)]
        while queue:
            d, node = heapq.heappop(queue)
            if node == goal:
                break
            if d > dist.get(node, math.inf):
                continue
            for nxt, w in self.edges.get(node, []):
                nd = d + w
                if nd < dist.get(nxt, math.inf):
                    dist[nxt], prev[nxt] = nd, node
                    heapq.heappush(queue, (nd, nxt))
        if goal not in dist:
            raise RuntimeError('no trail connection found')
        path = [goal]
        while path[-1] != start:
            path.append(prev[path[-1]])
        return path[::-1]


# ----------------------------------------------------------------------------- trek

def match_poi(osm: dict, spec: dict, kinds: tuple[str, ...], radius_m: float = 4000) -> dict | None:
    wanted = spec.get('osm')
    if not wanted:
        return None
    wanted = [w.lower() for w in ([wanted] if isinstance(wanted, str) else wanted)]
    best, best_score = None, math.inf
    for el in osm['elements']:
        if el['type'] != 'node' or not el.get('tags'):
            continue
        tags = el['tags']
        if not any(k in tags for k in kinds):
            continue
        names = [n.lower() for n in feature_names(tags)]
        exact = any(n == w or n.startswith(w + ' ') for w in wanted for n in names)
        if not exact and not any(w in n for w in wanted for n in names):
            continue
        d = haversine(spec['lat'], spec['lon'], el['lat'], el['lon'])
        if d > radius_m:
            continue
        # Prefer the place itself over a lodge or shop that carries its name.
        score = d + (0 if exact else 2500) + (0 if 'place' in tags or 'natural' in tags else 1200)
        if score < best_score:
            best, best_score = el, score
    return best


def refine_summit(grid: Grid, u: float, v: float, radius_m: float) -> tuple[float, float]:
    r = max(1, int(radius_m / grid.mpp))
    i0, i1 = max(0, int(u) - r), min(grid.width, int(u) + r + 1)
    j0, j1 = max(0, int(v) - r), min(grid.height, int(v) + r + 1)
    window = grid.heights[j0:j1, i0:i1]
    j, i = np.unravel_index(int(window.argmax()), window.shape)
    return float(i0 + i), float(j0 + j)


def resample(points: list[tuple[float, float]], grid: Grid) -> list[tuple[float, float]]:
    """Evenly spaced points (grid units) along a polyline."""
    step = ROUTE_STEP_M / grid.mpp
    out = [points[0]]
    carry = 0.0
    for (ax, ay), (bx, by) in zip(points[:-1], points[1:]):
        seg = math.hypot(bx - ax, by - ay)
        if seg == 0:
            continue
        t = step - carry
        while t <= seg:
            out.append((ax + (bx - ax) * t / seg, ay + (by - ay) * t / seg))
            t += step
        carry = seg - (t - step)
    if out[-1] != points[-1]:
        out.append(points[-1])
    return out


def climb(elevations: np.ndarray, threshold: float = 6.0) -> tuple[float, float]:
    up = down = 0.0
    ref = elevations[0]
    for e in elevations[1:]:
        if e - ref >= threshold:
            up += e - ref
            ref = e
        elif ref - e >= threshold:
            down += ref - e
            ref = e
    return up, down


def smooth(values: np.ndarray, window: int = 5) -> np.ndarray:
    if len(values) < window:
        return values
    kernel = np.ones(window) / window
    padded = np.pad(values, window // 2, mode='edge')
    return np.convolve(padded, kernel, mode='valid')


def bake(source_path: Path, out_dir: Path, cache: Path) -> None:
    source = json.loads(source_path.read_text())
    bounds, zoom = source['bounds'], source.get('zoom', 12)
    grid = load_terrain(bounds, zoom, cache)
    print(f'grid: {grid.width} x {grid.height} px, {grid.mpp:.1f} m/px, '
          f'{grid.heights.min():.0f}-{grid.heights.max():.0f} m')
    osm = load_osm(bounds, cache)
    print(f"osm: {len(osm['elements'])} elements")
    graph = TrailGraph(osm)
    print(f'trail graph: {len(graph.coords)} nodes')

    def grid_point(lat, lon):
        u, v = grid.to_grid(lat, lon)
        return [round(u, 2), round(v, 2)]

    # Stops: snap named places to OpenStreetMap, then to the trail network.
    stops = {}
    for key, spec in source['stops'].items():
        spec = dict(spec)
        match = match_poi(osm, spec, ('place', 'tourism', 'natural', 'aeroway', 'amenity'))
        if match:
            spec['lat'], spec['lon'] = match['lat'], match['lon']
        node, offset = graph.nearest(spec['lat'], spec['lon'])
        status = f"osm '{display_name(match['tags'])}'" if match else 'source coordinates'
        print(f"  stop {key:14s} {status:40s} trail {offset:5.0f} m away")
        stops[key] = {**spec, 'node': node}

    # Days: route every leg along the trail network.
    days_out, route_points, route_elev, route_dist = [], [], [], []
    distance_so_far = 0.0
    for number, day in enumerate(source['days'], start=1):
        sequence = day.get('route', [])
        polyline: list[tuple[float, float]] = []
        for a, b in zip(sequence[:-1], sequence[1:]):
            nodes = graph.shortest(stops[a]['node'], stops[b]['node'])
            leg = [grid.to_grid(*graph.coords[n]) for n in nodes]
            polyline.extend(leg if not polyline else leg[1:])
        entry = {k: v for k, v in day.items() if k != 'route'}
        entry['day'] = number
        entry['stops'] = [s for s in sequence if not stops[s].get('via')]
        if polyline:
            samples = resample(polyline, grid)
            elevations = np.array([grid.sample(u, v) for u, v in samples])
            smoothed = smooth(elevations)
            up, down = climb(smoothed)
            seg = [0.0] + [math.hypot(bx - ax, by - ay) * grid.mpp for (ax, ay), (bx, by) in zip(samples[:-1], samples[1:])]
            cumulative = np.cumsum(seg)
            start_index = len(route_points)
            route_points.extend(samples)
            route_elev.extend(smoothed.tolist())
            route_dist.extend((distance_so_far + cumulative).tolist())
            distance_so_far += float(cumulative[-1])
            entry.update({
                'range': [start_index, len(route_points) - 1],
                'distanceKm': round(float(cumulative[-1]) / 1000, 1),
                'ascent': int(round(up / 10) * 10),
                'descent': int(round(down / 10) * 10),
                'high': int(round(float(smoothed.max()))),
                'low': int(round(float(smoothed.min()))),
            })
            print(f"  day {number:2d} {entry['distanceKm']:5.1f} km  +{entry['ascent']:4d}  -{entry['descent']:4d}  "
                  f"high {entry['high']}")
        days_out.append(entry)

    # Peaks: OpenStreetMap position and height where available, nudged onto the DEM summit.
    peaks = []
    for spec in source.get('peaks', []):
        match = match_poi(osm, spec, ('natural',), 3000)
        lat, lon = (match['lat'], match['lon']) if match else (spec['lat'], spec['lon'])
        u, v = grid.to_grid(lat, lon)
        if not grid.inside(u, v, 2):
            continue
        u, v = refine_summit(grid, u, v, spec.get('snap', 400))
        ele = spec.get('ele')
        if match and not ele:
            try:
                ele = int(float(str(match['tags'].get('ele', '')).replace('m', '').strip()))
            except ValueError:
                ele = None
        peaks.append({'name': spec['name'], 'ele': ele or int(grid.heights[int(v), int(u)]),
                      'at': [round(u, 2), round(v, 2)], 'rank': spec.get('rank', 2)})
        print(f"  peak {spec['name']:16s} {'osm' if match else 'source':6s} dem {grid.heights[int(v), int(u)]:.0f} m")

    stops_out = {}
    for key, spec in stops.items():
        if spec.get('via'):
            continue
        u, v = grid.to_grid(spec['lat'], spec['lon'])
        stops_out[key] = {k: spec[k] for k in ('name', 'ele', 'kind', 'note') if k in spec}
        stops_out[key]['at'] = [round(u, 2), round(v, 2)]

    out_dir.mkdir(parents=True, exist_ok=True)
    # Whole metres: the source data is no finer, and the file compresses far better.
    h = np.clip(np.round(grid.heights) + 32768, 0, 65535)
    encoded = np.stack([h // 256, h % 256, np.zeros_like(h)], axis=2).astype(np.uint8)
    terrain_png = png_encode(encoded)
    overlay_png = png_encode(build_overlay(grid, osm))
    (out_dir / 'terrain.png').write_bytes(terrain_png)
    (out_dir / 'overlay.png').write_bytes(overlay_png)

    trek = {
        'version': 1,
        **{k: source[k] for k in ('id', 'title', 'subtitle', 'region', 'country', 'summary', 'season', 'grade', 'booking', 'camera', 'flights') if k in source},
        'terrain': {
            'heights': 'terrain.png', 'overlay': 'overlay.png', 'overlayScale': OVERLAY_SCALE,
            'width': grid.width, 'height': grid.height, 'metresPerPixel': round(grid.mpp, 4),
            'zoom': zoom, 'origin': list(grid.origin),
            'min': int(math.floor(grid.heights.min())), 'max': int(math.ceil(grid.heights.max())),
            'verticalScale': source.get('verticalScale', 1.0),
            'bytes': [len(terrain_png), len(overlay_png)],
        },
        'route': {
            'points': [round(c, 2) for p in route_points for c in p],
            'elevation': [int(round(e)) for e in route_elev],
            'distance': [int(round(d)) for d in route_dist],
            'lengthKm': round(distance_so_far / 1000, 1),
        },
        'stops': stops_out,
        'peaks': peaks,
        'days': days_out,
        'attribution': source.get('attribution', []),
    }
    (out_dir / 'trek.json').write_text(json.dumps(trek, ensure_ascii=False, separators=(',', ':')))
    sizes = ', '.join(f"{p.name} {p.stat().st_size / 1024:.0f} KB" for p in sorted(out_dir.iterdir()) if p.suffix in ('.png', '.json'))
    print(f'wrote {out_dir}: {sizes}')
    print(f'route: {distance_so_far / 1000:.1f} km, {len(route_points)} points')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('source', type=Path, help='trek source file, e.g. treks/everest-base-camp.json')
    parser.add_argument('--out', type=Path, help='output folder (default: public/treks/<id>)')
    parser.add_argument('--cache', type=Path, default=Path('.cache'), help='download cache folder')
    args = parser.parse_args()
    trek_id = json.loads(args.source.read_text())['id']
    bake(args.source, args.out or Path('public/treks') / trek_id, args.cache)


if __name__ == '__main__':
    main()
