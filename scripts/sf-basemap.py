"""Refresh the embedded public street map. Optional, never run at page load or deploy.

Run with Python 3.11+, curl, shapely 2.2, numpy and pyshp 3.2 installed.
    python scripts/sf-basemap.py
    node --test tests/sf-power-outages.cjs
Review the data diff and test the map before publishing.

Sources: DataSF (Public Domain Dedication and License), plus 2025 Census TIGER/Line
area water polygons for the neighboring counties. Work in a fresh temporary directory on each run.
"""

import base64
import json
import re
import subprocess
from collections import defaultdict
from contextlib import chdir
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import shapefile
import shapely as s

# Local metric axes for simplification at SF's latitude.
origin = np.array([-122.44, 37.77])
scale = np.array([88100.0, 111000.0])


def download(url):
    path = Path(url.split("/")[-1].split("?")[0])
    if not path.exists():
        path.write_bytes(
            subprocess.check_output(["curl", "-fsSL", "--retry", "2", url])
        )
    return path


def local(g):
    return s.transform(g, lambda p: (p - origin) * scale)


def datasf(dataset):
    path = download(f"https://data.sfgov.org/resource/{dataset}.geojson")
    for f in json.loads(path.read_text())["features"]:
        g = local(s.geometry.shape(f["geometry"]))
        yield f["properties"], s.set_precision(s.make_valid(g), 0.1)


def polygons(g):
    if g.geom_type == "Polygon":
        yield g
    elif hasattr(g, "geoms"):
        for p in g.geoms:
            yield from polygons(p)


def largest(g):
    return max(polygons(g), key=lambda p: p.area)


def write(layer, pairs):
    features = []
    for name, geom in pairs:
        g = s.transform(geom, lambda p: np.round(p / scale + origin, 6))
        if not g.is_valid:
            g = largest(s.make_valid(g))
        assert g.is_valid and g.geom_type == "Polygon", name
        features.append(
            {
                "type": "Feature",
                "properties": {"name": name},
                "geometry": s.geometry.mapping(g),
            }
        )
    data = {"type": "FeatureCollection", "features": features}
    Path(layer + ".geojson").write_text(json.dumps(data, separators=(",", ":")))


def city():
    bounds = local(s.box(-122.53, 37.707, -122.35, 37.84))
    shoreline = next(datasf("txuc-3kzm"))[1]
    land = sorted(
        (p for p in polygons(shoreline) if p.area > 2000 and bounds.contains(p)),
        key=lambda p: -p.area,
    )
    labels = [
        "San Francisco",
        "Treasure Island and Yerba Buena Island",
        "Alcatraz Island",
    ]
    write("land", zip(labels, [p.simplify(10) for p in land], strict=True))

    # Preserve shared edges between neighborhoods while dropping detached pier fragments.
    areas = {p["nhood"]: largest(g) for p, g in datasf("j2bu-swwd")}
    coverage = s.coverage_clean(
        list(areas.values()), gap_width=1.5, snapping_distance=0.5
    )
    assert s.coverage_is_valid(coverage)
    simplified = s.coverage_simplify(coverage, tolerance=22)
    write(
        "neighborhoods",
        zip(areas, [s.Polygon(largest(g).exterior) for g in simplified]),
    )

    parks = []
    for p, g in datasf("gtr9-ntp6"):
        name = p["property_name"]
        if (
            not bounds.intersects(g)
            or g.area < 16000
            or name.startswith("Golden Gate Park - Section")
        ):
            continue
        for part in polygons(g.intersection(s.union_all(land))):
            if part.area > 12000:
                parks.append((name, s.Polygon(part.exterior).simplify(18)))
    for name in ["Presidio", "Golden Gate Park"]:
        parks.append((name, s.Polygon(areas[name].exterior).simplify(18)))
    write("parks", sorted(parks, key=lambda row: -row[1].area))

    lakes = [
        (p["body_name"].replace("Stow Lake", "Blue Heron Lake"), largest(g).simplify(9))
        for p, g in datasf("xgse-mjer")
        if p["body_type"] == "LAKES" and g.area >= 5500
    ]
    write("lakes", lakes)


def context():
    region = s.box(-122.65, 37.65, -122.23, 37.89)
    water = []
    for county in ("001", "013", "041", "075", "081"):
        path = download(
            f"https://www2.census.gov/geo/tiger/TIGER2025/AREAWATER/tl_2025_06{county}_areawater.zip"
        )
        with shapefile.Reader(str(path)) as reader:
            for rec in reader.iterShapeRecords():
                if rec.record["MTFCC"] in ("H2051", "H2053", "H3010", "H2030", "H2040"):
                    g = s.geometry.shape(rec.shape.__geo_interface__)
                    if g.intersects(region):
                        water.append(s.make_valid(g).intersection(region))
    land = region.difference(s.union_all(water))
    pieces = []
    for p in sorted(polygons(land), key=lambda g: -g.area):
        # Exclude small offshore rocks, ocean outside TIGER's coastal limits, and SF islands.
        if (
            p.area * 9.8e9 < 100000
            or p.bounds[2] < -122.54
            or p.contains(s.Point(-122.37, 37.825))
        ):
            continue
        if p.contains(s.Point(-122.44, 37.77)):
            p = p.intersection(s.box(-122.53, 37.64, -122.34, 37.7085))
        pieces.append(
            (
                "Surrounding land",
                local(s.Polygon(largest(p).exterior).simplify(0.00055)),
            )
        )
    write("context", pieces)


def xy(p):
    return (round((p[0] + 122.53) * 88000), round((37.84 - p[1]) * 111000))


def read_roads():
    streets = defaultdict(list)
    path = download("https://data.sf.gov/resource/3psu-pn9h.geojson?$limit=50000")
    features = json.loads(path.read_text())["features"]
    assert 15000 < len(features) < 50000, "Incomplete or truncated SF street download"
    for f in features:
        p = f["properties"]
        if not p["active"] or p["layer"].startswith(
            ("PAPER", "PSEUDO", "UPROW", "PRIVATE_PARKING")
        ):
            continue
        name = re.sub(r"^0(?=\d)", "", p["streetname"] or "").title()
        name = re.sub(r"\d(St|Th|Nd|Rd)\b", lambda m: m[0].lower(), name)
        name = re.sub(" (North|South|East|West)bound$", "", name)
        name = re.sub(r"^Mc([a-z])", lambda m: "Mc" + m[1].upper(), name)
        rank = int(p["classcode"] or 0) or 5
        if " Ramp" in name:
            rank = 6
        path = s.LineString([xy(pt) for pt in f["geometry"]["coordinates"]]).simplify(
            1.5
        )
        if path.length < 2:
            continue
        addresses = [
            int(float(p[k] or 0))
            for k in ("lf_fadd", "rt_fadd", "lf_toadd", "rt_toadd")
        ]
        start = min((n for n in addresses[:2] if n), default=0)
        end = max(addresses[2:])
        if not start or not end:
            start = end = 0
        streets[(rank, name)].append(
            [start, end, *(int(n) for point in path.coords for n in point)]
        )
    return [
        [rank, name, sorted(parts)] for (rank, name), parts in sorted(streets.items())
    ]


# Block coordinates are integral local meters. Delta encode in street order,
# using signed variable-length integers. See readStreets() in the HTML.


def encode(roads):
    data = bytearray()

    def varint(x):
        n = x * 2 if x >= 0 else -2 * x - 1
        while n >= 128:
            data.append(128 | (n & 127))
            n >>= 7
        data.append(n)

    for rank, name, blocks in roads:
        data.append(rank)
        data.extend(name.encode() + b"\0")
        varint(len(blocks))
        x = y = a = 0
        for lo, hi, *points in blocks:
            varint(lo - a)
            varint(hi - lo)
            a = hi
            varint(len(points) // 2 - 2)
            for u, v in zip(points[::2], points[1::2]):
                varint(u - x)
                varint(v - y)
                x, y = u, v
    return bytes(data)


def pack_geo():
    layers = {}
    for name in ["land", "context", "parks", "lakes", "neighborhoods"]:
        layers[name] = []
        for f in json.loads(Path(name + ".geojson").read_text())["features"]:
            rings = [[xy(p) for p in ring] for ring in f["geometry"]["coordinates"]]
            layers[name].append(
                [f["properties"]["name"], rings] if name == "neighborhoods" else rings
            )
    return json.dumps(layers, separators=(",", ":"))


def main():
    page = Path(__file__).resolve().parents[1] / "sf-power-outages.html"
    with TemporaryDirectory() as temp, chdir(temp):
        city()
        context()
        data = {
            "geography": pack_geo(),
            "streets": base64.b64encode(encode(read_roads())).decode(),
        }
    html = page.read_text()
    for key, value in data.items():
        assert "<" not in value
        html, count = re.subn(
            f'(<script id="{key}" [^>]+>).*?(</script>)',
            lambda m, value=value: m[1] + value + m[2],
            html,
            flags=re.DOTALL,
        )
        assert count == 1
    page.write_text(html)


if __name__ == "__main__":
    main()
