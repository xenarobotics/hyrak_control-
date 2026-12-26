"""
In-memory zone engine - the single source of truth for "where can a drone
fly". Zones load from Postgres into shapely geometries with a spatial
index; checks are pure functions over lat/lng(/alt), deliberately free of
any session or drone state so the same engine serves one drone, a swarm,
mission validation, and (later) the enforcement monitor.

At the current scale an STRtree over every active zone answers point and
path queries in microseconds - no PostGIS needed until zone counts reach
the tens of thousands.
"""
import time
import logging
import threading

from shapely.geometry import LineString, Point, shape
from shapely.strtree import STRtree

logger = logging.getLogger("verocore.zones")

_SEVERITY = {"green": 0, "orange": 1, "red": 2}
_PREDICT_ERODE_M = 5.0   # red-breach prediction only counts ≥ this deep inside

_lock = threading.Lock()
_zones: list[dict] = []          # {id, name, zone_class, floor_m, ceiling_m, permission_required, geom}
_tree: STRtree | None = None
_tree_geoms: list = []
# True once a complete zone set is loaded (an empty set counts). False
# before the first load, or when a zone had to be skipped, so a check
# against _zones can say whether it checked against everything.
_loaded = False
# Where the zone rows come from must be complete too. None: the server's own
# database is the source (the cloud). False/True: the edge profile, whose
# rows are a copy pulled from the cloud; True only after a pull that
# brought the zones table with no row skipped (never persisted: after a
# reboot with no network the copy is unproven).
_source_ok: bool | None = None
_source_ok_at = 0.0
#: How long a clean pull vouches for the copy. Past it (offline, or the pull
#: loop stalled) the copy is unproven until the next clean pull.
SOURCE_MAX_AGE_S = 1800.0


def loaded() -> bool:
    if not _loaded or _source_ok is False:
        return False
    if _source_ok is True and time.monotonic() - _source_ok_at > SOURCE_MAX_AGE_S:
        return False
    return True


def require_source() -> None:
    """The zone rows are a copy (edge profile): not complete until a pull says so."""
    global _source_ok
    _source_ok = False


def set_source_ok(ok: bool) -> None:
    global _source_ok, _source_ok_at
    if _source_ok is not None:
        _source_ok = bool(ok)
        _source_ok_at = time.monotonic()


def _mark_incomplete() -> None:
    global _loaded
    with _lock:
        _loaded = False


async def reload() -> int:
    """(Re)load active zones from the DB. Safe to call any time."""
    from sqlalchemy import select
    from app.db import db_available, get_session
    from app.db.models import Zone

    if not db_available():
        _mark_incomplete()          # the old zones still apply, but unproven
        return 0
    try:
        async with get_session() as db:
            rows = (
                await db.execute(select(Zone).where(Zone.active == True))  # noqa: E712
            ).scalars().all()
    except Exception as e:
        logger.warning(f"Zone reload failed: {e}")
        _mark_incomplete()
        return len(_zones)

    return set_zones([
        {"id": z.id, "name": z.name, "zone_class": z.zone_class, "geometry": z.geometry,
         "floor_m": z.floor_m, "ceiling_m": z.ceiling_m,
         "permission_required": getattr(z, "permission_required", True) is not False}
        for z in rows
    ])


def set_zones(rows: list[dict]) -> int:
    """Replace the loaded zones with `rows` ({id, name, zone_class, geometry,
    floor_m?, ceiling_m?, permission_required?}). reload() feeds it from the
    database; tests feed it directly."""
    global _zones, _tree, _tree_geoms, _loaded
    zones, geoms = [], []
    skipped = 0
    for z in rows:
        try:
            geom = shape(z["geometry"])
            entry = {
                "id": z["id"], "name": z["name"], "zone_class": z["zone_class"],
                "floor_m": z.get("floor_m") or 0.0, "ceiling_m": z.get("ceiling_m"),
                "permission_required": z.get("permission_required", True) is not False,
                "geom": geom,
            }
            if z["zone_class"] == "red":
                # Eroded copy for breach *prediction*: skimming along the
                # boundary must not trigger the pushback - only a track
                # heading genuinely inside (≥ ~5 m deep) does.
                entry["geom_eroded"] = geom.buffer(-_PREDICT_ERODE_M / 111_320)
            zones.append(entry)
            geoms.append(geom)
        except Exception as e:
            logger.warning(f"Zone {z.get('id')} has bad geometry - skipped: {e}")
            skipped += 1

    with _lock:
        _loaded = skipped == 0
        _zones = zones
        _tree_geoms = geoms
        _tree = STRtree(geoms) if geoms else None
    logger.info(f"Zone engine loaded {len(zones)} active zones")
    return len(zones)


def snapshot() -> list[dict]:
    """Current zone list ({id, name, zone_class, floor_m, ceiling_m, geom}) -
    read-only view for the mission planner's cost rasteriser."""
    with _lock:
        return list(_zones)


def _public(z: dict) -> dict:
    """A zone as checks report it."""
    return {"id": z["id"], "name": z["name"], "zone_class": z["zone_class"],
            "permission_required": z.get("permission_required", True),
            "floor_m": z.get("floor_m") or 0.0, "ceiling_m": z.get("ceiling_m")}


def geometries(ids) -> dict:
    """{zone id: shapely geometry} for the loaded zones among `ids`."""
    want = set(ids)
    with _lock:
        zones = _zones
    return {z["id"]: z["geom"] for z in zones if z["id"] in want}


def zone_info(ids) -> dict:
    """{zone id: {zone_class, permission_required, floor_m, ceiling_m}} for
    the loaded (active) zones among `ids` - the live state permits are
    checked against."""
    want = set(ids)
    with _lock:
        zones = _zones
    return {z["id"]: {"zone_class": z["zone_class"],
                      "permission_required": z.get("permission_required", True),
                      "floor_m": z.get("floor_m") or 0.0, "ceiling_m": z.get("ceiling_m")}
            for z in zones if z["id"] in want}


def _alt_applies(z: dict, alt_m: float | None) -> bool:
    if alt_m is None:
        return True
    if alt_m < z["floor_m"]:
        return False
    if z["ceiling_m"] is not None and alt_m > z["ceiling_m"]:
        return False
    return True


def check_point(lat: float, lng: float, alt_m: float | None = None) -> dict:
    """
    Worst zone class at a position. GeoJSON is (lng, lat) order.
    Returns {"zone_class": "green"|"orange"|"red", "zones": [...]} -
    outside every zone counts as green (unrestricted airspace).
    """
    with _lock:
        tree, zones = _tree, _zones
    if tree is None:
        return {"zone_class": "green", "zones": []}

    p = Point(lng, lat)
    hits = []
    for idx in tree.query(p):
        z = zones[idx]
        if z["geom"].covers(p) and _alt_applies(z, alt_m):
            hits.append(z)

    worst = max((h["zone_class"] for h in hits), key=lambda c: _SEVERITY[c], default="green")
    return {
        "zone_class": worst,
        "zones": [_public(h) for h in sorted(hits, key=lambda h: -_SEVERITY[h["zone_class"]])],
    }


def ceiling_at(lat: float, lng: float, alt_m: float) -> float | None:
    """The lowest altitude above alt_m where restricted airspace (red or
    orange) starts over this point - the height nothing automatic may climb
    through. None = no restricted layer overhead."""
    with _lock:
        tree, zones = _tree, _zones
    if tree is None:
        return None
    p = Point(lng, lat)
    best = None
    for idx in tree.query(p):
        z = zones[idx]
        if z["zone_class"] not in ("red", "orange") or not z["geom"].covers(p):
            continue
        floor = float(z["floor_m"] or 0.0)
        if floor > alt_m and (best is None or floor < best):
            best = floor
    return best


def predict_red(lat: float, lng: float, alt_m: float | None = None) -> bool:
    """True only if the point is meaningfully INSIDE a red zone (eroded by
    ~5 m) - used for breach prediction so boundary-skimming doesn't trip."""
    return bool(predict_red_ids(lat, lng, alt_m))


def predict_red_ids(lat: float, lng: float, alt_m: float | None = None) -> set[str]:
    """The red zones the point is meaningfully inside (eroded by ~5 m), so
    the monitor can tell a permitted zone from an unpermitted one."""
    with _lock:
        zones = _zones
    p = Point(lng, lat)
    out = set()
    for z in zones:
        if z["zone_class"] != "red":
            continue
        eroded = z.get("geom_eroded")
        if eroded is not None and not eroded.is_empty and eroded.covers(p) \
                and _alt_applies(z, alt_m):
            out.add(z["id"])
    return out


def nearest_exit(lat: float, lng: float, extra_m: float = 20.0,
                 exclude: set | frozenset = frozenset()) -> tuple[float, float] | None:
    """
    For a point inside red zone(s): the nearest location outside them, pushed
    `extra_m` beyond the boundary. None if the point isn't in any red zone.
    Used by the enforcement monitor to command a drone back out. `exclude`:
    red zones the aircraft is permitted in right now (not pushed out of).
    """
    import math
    with _lock:
        zones = [z for z in _zones if z["id"] not in exclude]
    p = Point(lng, lat)
    reds = [z for z in zones if z["zone_class"] == "red" and z["geom"].covers(p)]
    if not reds:
        return None

    best = None
    for z in reds:
        b = z["geom"].boundary
        bp = b.interpolate(b.project(p))
        d = p.distance(bp)
        if best is None or d < best[0]:
            best = (d, bp)
    bp = best[1]

    deg_extra = extra_m / 111_320
    dx, dy = bp.x - p.x, bp.y - p.y
    n = math.hypot(dx, dy) or 1e-9
    ux, uy = dx / n, dy / n
    # Extend until clear of every red zone (a boundary point can sit inside a
    # second overlapping red zone) - give up after widening 5×.
    for k in range(1, 6):
        ex, ey = bp.x + ux * deg_extra * k, bp.y + uy * deg_extra * k
        if not any(z["geom"].covers(Point(ex, ey)) for z in zones if z["zone_class"] == "red"):
            return (ey, ex)  # (lat, lng)
    return (bp.y + uy * deg_extra, bp.x + ux * deg_extra)


def _ring_latlng(poly) -> list[tuple[float, float]]:
    """A polygon's exterior as an unclosed (lat, lng) list. Stored coords are
    (lng, lat), so they are flipped here."""
    coords = list(poly.exterior.coords)
    if coords and coords[0] == coords[-1]:
        coords = coords[:-1]
    return [(lat, lng) for lng, lat in coords]


def red_polygon_rings(max_total_vertices: int | None = None
                      ) -> list[list[tuple[float, float]]]:
    """Exterior rings of all red zones as (lat, lng) lists - for uploading
    PX4 exclusion geofences (the FC-level backstop).

    max_total_vertices caps the combined vertex count: PX4 rejects a geofence
    with too many points (TOO_MANY_GEOFENCE_ITEMS) and then NO fence uploads
    at all - four detailed red zones at ~49 vertices each blew past the limit
    and left the aircraft with no FC backstop. When the raw rings exceed the
    cap they are simplified (Douglas-Peucker) with an escalating tolerance
    until they fit. Each polygon is buffered OUTWARD by the tolerance before
    simplifying, so the result strictly CONTAINS the real zone: a safety fence
    may over-cover, never expose a real no-fly corner."""
    with _lock:
        zones = _zones
    polys = []
    for z in zones:
        if z["zone_class"] != "red":
            continue
        geom = z["geom"]
        parts = [geom] if geom.geom_type == "Polygon" \
            else list(getattr(geom, "geoms", []))
        polys.extend(p for p in parts if p is not None and not p.is_empty)

    def rings_of(ps):
        out = [_ring_latlng(p) for p in ps if p is not None and not p.is_empty]
        return [r for r in out if len(r) >= 3]

    rings = rings_of(polys)
    total = sum(len(r) for r in rings)
    if max_total_vertices is None or total <= max_total_vertices:
        return rings

    tol = 1e-5  # ~1.1 m at the equator
    for _ in range(24):
        # mitre join keeps corners sharp (round buffering would re-inflate the
        # vertex count we are trying to shed).
        simplified = [p.buffer(tol, join_style=2).simplify(tol,
                      preserve_topology=True) for p in polys]
        srings = rings_of(simplified)
        stotal = sum(len(r) for r in srings)
        if stotal <= max_total_vertices:
            logger.info("Red geofence simplified %d -> %d vertices "
                        "(tol %.1f m) to fit the FC limit",
                        total, stotal, tol * 111_320)
            return srings
        tol *= 1.6
    logger.warning("Red geofence still %d vertices after simplification - "
                   "uploading best effort (FC may reject)", stotal)
    return srings


def check_path(
    points: list[tuple[float, float]],
    corridor_m: float = 20.0,
    red_margin_m: float = 2.0,
) -> dict:
    """
    Zones crossed by a path of (lat, lng) waypoints. Used for pre-arm
    mission validation. Two tolerances on purpose:

      corridor_m   - wide safety corridor; touching it flags ORANGE zones
                     (a warning costs nothing).
      red_margin_m - tight margin for RED rejection, so a legal path
                     hugging a red zone's boundary (zones drawn
                     edge-to-edge) isn't falsely blocked. In-flight, the
                     monitor + FC fence still guard the actual boundary.

    Returns {"zone_class": worst, "zones": [...]}.
    """
    with _lock:
        tree, zones = _tree, _zones
    if tree is None or len(points) == 0:
        return {"zone_class": "green", "zones": []}

    lnglat = [(lng, lat) for lat, lng in points]
    path = LineString(lnglat) if len(lnglat) > 1 else Point(lnglat[0])
    # ~degrees per metre at the path's latitude (fine for corridor-sized buffers)
    lat0 = points[0][0]
    import math
    m2deg = 1.0 / (111_320 * max(0.2, math.cos(math.radians(lat0))))
    corridor = path.buffer(corridor_m * m2deg)
    red_strip = path.buffer(red_margin_m * m2deg)

    hits = []
    for idx in tree.query(corridor):
        z = zones[idx]
        probe = red_strip if z["zone_class"] == "red" else corridor
        if z["geom"].intersects(probe):
            hits.append(z)

    worst = max((h["zone_class"] for h in hits), key=lambda c: _SEVERITY[c], default="green")
    return {
        "zone_class": worst,
        "zones": [_public(h) for h in sorted(hits, key=lambda h: -_SEVERITY[h["zone_class"]])],
    }


def check_area(geojson: dict) -> dict:
    """Zones an area (GeoJSON Polygon / MultiPolygon) overlaps - what an
    area permit has to name. Same shape as check_path."""
    with _lock:
        tree, zones = _tree, _zones
    if tree is None:
        return {"zone_class": "green", "zones": []}
    area = shape(geojson)
    hits = [zones[i] for i in tree.query(area) if zones[i]["geom"].intersects(area)]
    worst = max((h["zone_class"] for h in hits), key=lambda c: _SEVERITY[c], default="green")
    return {
        "zone_class": worst,
        "zones": [_public(h) for h in sorted(hits, key=lambda h: -_SEVERITY[h["zone_class"]])],
    }
