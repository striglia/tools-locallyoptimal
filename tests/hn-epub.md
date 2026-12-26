# Reproducing the HN export checks

Use an existing Node environment with jsdom available and Python 3. The tests use
fake HN responses. No account, Kindle access, or live HN connection is needed.
Run from the checkout root. For a separate existing jsdom installation, set
NODE_PATH to its node_modules directory.

```sh
node --test tests/hn-epub.cjs
python3 tests/hn-repro.py /path/to/HN-AI-Anxiety-V3.epub /tmp/hn-controls
```

The second command checks the V3 SHA-256, builds five diagnostic files, reads
the archives back, checks the manifest, spine, TOC, internal links and CRCs,
and runs the actual web preflight on their contents. It also breaks one parent
in memory. Expect TARGET at t101.xhtml#r50891555 pointing to t101.xhtml#missing.
The corrected excerpt passes. The original fails TOC_STRUCTURE. The integration test checks that a second build
with a dangling parent clears the previous download and shows the error.

To reproduce the two observed regressions on the merged page, run

```sh
base=$(mktemp)
git show bb6d554:hn-to-epub.html > "$base"
HN_TOOL="$base" node --test --test-name-pattern='warnings allow|reader defaults' tests/hn-epub.cjs
```

Those tests fail because the old export sets body typography and permits an
injected broken link. Neither finding demonstrates the cause of E016.

## Cover checks

The jsdom suite stubs canvas encoding and image decoding. It checks both
sources, the shared JPEG reference in the manifest and metadata, and replacement
of the image without changing the markup or reading order. The title page
remains first in the spine. Kindle can use the package cover directly.

In a browser, build both examples and check the preview. Try **New design**,
**Use image…** with a portrait JPEG, PNG or WebP, then **Reset cover**. Changing
the cover should never refetch the source. A bad image should leave the last
good download available. Check the actual file with these commands.

```sh
unzip -p book.epub cover.jpg > preview.jpg
epubcheck book.epub
```

Compare the extracted JPEG with the preview. On a device with file sharing,
check that Share sends the same book as Download. Check the library thumbnail
after downloading the converted document in Kindle.

## Conversion experiment

| File | Entries | Contents backlinks | Previewer 4.0.6 |
|---|---:|---:|---|
| Original V3 | 644 | 215 | E24012 / W30013 |
| full-one-way.epub | 644 | 0 | E24012 / W30013 |
| tiny.epub | 2 | 2 | E24012 / W30013 |
| tiny-one-way.epub | 2 | 0 | E24012 / W30013 |
| V3-fixed.epub (V4) | 644 | 215 | KPF, Enhanced Typesetting supported |
| tiny-fixed.epub | 2 | 2 | KPF, Enhanced Typesetting supported |

The small case keeps the opening post and thread 101, including comments
484 and 485 and two blockquotes. The one-way variants replace Contents
backlinks with spans. Both still fail. Each fixed variant moves the explanatory
paragraph from between the heading and ordered list to after the closing nav.
No other resource changes. V4 retains all 2,187 anchors in V3. The only
Previewer notice on V4 was W14016 (no cover).

EPUBCheck 5.4.0 reports RSC-005 in nav.xhtml on V1, V2 and V3. The paragraph
violates the TOC content model. The check on V4 is clean. The web page at
bb6d554 already emits a heading and ordered list with no intervening paragraph.
The web check guards against importing the Python regression.

To repeat on each case, create a fresh output directory first. For example

```sh
epubcheck HN-AI-Anxiety-V3.epub
mkdir -p logs-v3
kindlepreviewer4 HN-AI-Anxiety-V3.epub --convert --output logs-v3
```

Read the Conversion Status field and individual log. Previewer returned a
successful shell exit code even on V3 failure and reported a zero error
count in its summary. Omit --qualitychecks for offline work because it can
check external links. The controlled results establish a Previewer failure.
Only the original three books have known Send to Kindle E016 results.
The next independent check would be the full fixed EPUB, verifying adjustable
font size and changed line breaks on a device.

## Limits

The page checks its own flat generated resources before creating the ZIP.
It does not import arbitrary EPUBs, execute Kindle conversion, estimate Kindle
page counts, inspect image pixels, or infer footnotes from arbitrary links.
The language warning covers reported Polish id or xsi:type and Czech id cases
only. All three failed files have plain English metadata.
