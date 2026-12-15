"""Build local controls from the exact V3 archive. Never contact Amazon or HN."""

import hashlib
import json
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile

SOURCE = "02312cbd27bf0b42abe1f0618626d686abf4fa366c80034cc1ee4dcc513f1469"
BACK = re.compile(r'<a href="nav.xhtml">(CONTENTS|Contents)</a>')
CHAPTER = "t101.xhtml"


def excerpt(book):
    small = {name: text for name, text in book.items()
             if not re.fullmatch(r"t[0-9]+\.xhtml", name) or name == CHAPTER}
    opf = small["book.opf"]
    for key, name in re.findall(r'<item id="(\w+)" href="([^"]+)"', opf):
        if name not in small:
            opf = re.sub(fr'<item id="{key}" [^>]+/>\s*', "", opf)
            opf = opf.replace(f'<itemref idref="{key}"/>\n', "")
    small["book.opf"] = opf
    small["nav.xhtml"] = re.sub(
        r'<li><a href="t(?!101\.)\d+\.xhtml">.*?</li>\s*', "", small["nav.xhtml"]
    )
    small["start.xhtml"] = small["start.xhtml"].replace(
        "644 comments · 214 threads", "Excerpt · 2 comments · thread 101 of 214"
    ).replace("All visible entries are included.", "Other threads omitted.")
    assert small[CHAPTER] == book[CHAPTER]
    assert small[CHAPTER].count("<blockquote>") == 2
    return small


def one_way(book, count):
    result = {name: BACK.sub(r"<span>\1</span>", text) for name, text in book.items()}
    assert sum(len(BACK.findall(text)) for text in book.values()) == count
    assert sum(result[k] != book[k] for k in book) == count
    assert result["nav.xhtml"] == book["nav.xhtml"]
    return result


def verify(book, count):
    docs = {k: ET.fromstring(v) for k, v in book.items()
            if k.endswith((".xml", ".opf", ".xhtml"))}
    opf = docs["book.opf"]
    manifest = {e.get("id"): e.get("href") for e in opf.findall(".//{*}item")}
    assert set(manifest.values()) == set(book) - {
        "book.opf", "META-INF/container.xml", "mimetype"
    }
    spine = [manifest[e.get("idref")] for e in opf.findall(".//{*}itemref")]
    assert spine == [e.get("href") for e in docs["nav.xhtml"].findall(".//{*}a")] + ["nav.xhtml"]
    ids = {k: {e.get("id") for e in doc.findall(".//*[@id]")} for k, doc in docs.items()}
    links = 0
    for name, doc in docs.items():
        for link in doc.findall(".//{*}a"):
            links += 1
            href = link.get("href")
            if href.startswith(("http:", "https:", "mailto:")):
                continue
            target, _, fragment = href.partition("#")
            assert (target or name) in docs
            assert not fragment or fragment in ids[target or name]
    assert links == count, links


def main(source, out):
    if hashlib.sha256(source.read_bytes()).hexdigest() != SOURCE:
        sys.exit("Expected the original V3 EPUB. SHA-256 mismatch.")
    out.mkdir(exist_ok=True, parents=True)
    with ZipFile(source) as z:
        info = z.infolist()
        original = {item.filename: z.read(item).decode() for item in info}
    small = excerpt(original)
    cases = {"V3": (original, 2187), "full-one-way": (one_way(original, 215), 1972),
             "tiny": (small, 10), "tiny-one-way": (one_way(small, 2), 8)}
    note = "<p>Counts include the opening comment of each thread.</p>"
    for name in ("V3", "tiny"):
        book, count = cases[name]
        nav = book["nav.xhtml"]
        assert nav.count(note) == 1
        fixed = dict(book)
        fixed["nav.xhtml"] = nav.replace(note, "").replace("</nav>", "</nav>" + note)
        cases[name + "-fixed"] = fixed, count
    for name, (book, count) in cases.items():
        verify(book, count)
        if name == "V3":
            continue
        dest = out / (name + ".epub")
        with ZipFile(dest, "w") as z:
            for item in info:
                if item.filename in book:
                    z.writestr(item, book[item.filename].encode())
        with ZipFile(dest) as z:
            assert not z.testzip() and z.infolist()[0].compress_type == 0
            assert {k: z.read(k).decode() for k in z.namelist()} == book
        print(dest, count, "links", flush=True)
    broken = dict(cases["tiny-fixed"][0])
    broken[CHAPTER] = broken[CHAPTER].replace("#c50891185", "#missing", 1)
    packages = {key: value[0] for key, value in cases.items()}
    packages["broken"] = broken
    audit = Path(__file__).with_name("hn-epub.cjs")
    log = subprocess.check_output(["node", audit, "audit"], input=json.dumps(packages), text=True)
    print(log, end="")
    reports = dict(line.split(" ", 1) for line in log.splitlines())
    for key in cases:
        expected = [] if key.endswith("-fixed") else ["TOC_STRUCTURE"]
        assert [i["code"] for i in json.loads(reports[key])] == expected
    issue, = json.loads(reports["broken"])
    assert issue["code"] == "TARGET" and issue["where"] == "t101.xhtml#r50891555"


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
