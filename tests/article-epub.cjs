// Requires Playwright, a browser and unzip. Run node --test tests/article-epub.cjs.
// Set PW_BROWSER=firefox or webkit to change engines, or CHROMIUM_PATH for a system browser.
'use strict';
const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const engine = require('playwright')[process.env.PW_BROWSER || 'chromium'];

const tool = pathToFileURL(join(__dirname, '../url-to-epub.html')).href;
const article = 'https://journal.example.org/issues/reading';
const reader = 'https://r.jina.ai/' + article;
const html = `<!doctype html><html lang="en"><head>
<title>Reading &amp; Writing in the Park</title><meta name="author" content="River Lee">
<script>window.executed = true</script><link rel="stylesheet" href="https://tracker.example/style">
</head><body><nav>Navigation filler</nav><article><h1>Reading &amp; Writing in the Park</h1>
<p>On the first morning, we packed <em>two books</em> and walked to the park.
See the <a href="../notes" onclick="window.executed=true">field notes</a>.</p>
<img src="https://tracker.example/photo" onerror="window.executed=true">
<iframe src="https://tracker.example/embed"></iframe>
<p><a href="javascript:window.executed=true">A note</a> about the walk.</p>
${Array.from({length:8}, (_,i) => `<p>On day ${i+2}, we followed the long path through the redwoods,
left the trail near the abandoned station, and read aloud until the sun set.</p>`).join('')}
<p>We reached the last page together.</p></article><footer>Unrelated footer</footer></body></html>`;

let browser;
before(async () => {
    browser = await engine.launch(engine.name() === 'chromium' ? {executablePath:process.env.CHROMIUM_PATH} : {});
});
after(async () => { await browser?.close(); });

async function open(t, scenario, width = 375, query = '') {
    const page = await browser.newPage({viewport:{width, height:812}, hasTouch:width < 600});
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    // Even resources requested while parsing the source document must stay offline.
    await page.route(/^https?:/, route => {
        errors.push('Unexpected network request ' + route.request().url());
        return route.abort();
    });
    t.after(async () => {
        assert.equal(await page.evaluate(() => !!window.executed), false);
        await page.close();
        assert.deepEqual(errors, []);
    });
    await page.addInitScript(({article, reader, html, scenario}) => {
        window.calls = [];
        window.fetch = async (input, options) => {
            const req = new Request(input, options);
            window.calls.push(req.url);
            if (scenario === 'slow') {
                // Ignore abort until explicitly released to exercise the stale result guard.
                window.signal = req.signal;
                await new Promise(resolve => { window.release = resolve; });
            }
            if (scenario === 'login') {
                const login = '<title>Sign in</title><article><p>' +
                    'Sign in to continue reading this article. '.repeat(12) + '</p></article>';
                return new Response(login, {headers:{'Content-Type':'text/html'}});
            }
            if (req.url === article && scenario !== 'relay' && scenario !== 'blocked')
                return new Response(html, {headers:{'Content-Type':'text/html'}});
            if (req.url === reader && scenario === 'relay' && req.headers.get('X-Respond-With') === 'html')
                return new Response(html, {headers:{'Content-Type':'text/plain'}});
            throw new TypeError('Failed to fetch');
        };
    }, {article, reader, html, scenario});
    await page.goto(tool + query);
    return page;
}
const calls = page => page.evaluate(() => window.calls);
async function fits(page) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'horizontal overflow');
}
async function ready(page) {
    await page.locator('#result:visible, #status[role="alert"]:visible').first().waitFor();
    assert.ok(await page.isVisible('#result'), await page.innerText('#status'));
    assert.match(await page.getAttribute('#download','href'), /^blob:/);
    await fits(page);
}
async function download(page) {
    const [file] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    assert.match(file.suggestedFilename(), /\.epub$/);
    const path = await file.path();
    const read = name => execFileSync('unzip', ['-p', path, name], {encoding:'utf8'});
    assert.equal(read('mimetype'), 'application/epub+zip');
    const opf = read('book.opf');
    assert.match(opf, /properties="cover-image"/);
    assert.match(read('nav.xhtml'), /href="start\.xhtml/);
    return {opf, body:read('start.xhtml')};
}

test('A public URL needs a tap, then exports the full article with safe links and a cover', async t => {
    const page = await open(t, 'direct', 375, '?url=' + encodeURIComponent(article));
    assert.equal(await page.inputValue('#source'), article);
    assert.deepEqual(await calls(page), []);
    await page.click('#load');
    await ready(page);
    assert.deepEqual(await calls(page), [article]);
    assert.equal(await page.innerText('#title'), 'Reading & Writing in the Park');
    assert.match(await page.innerText('#stats'), /\d.+words/i);
    const preview = await page.innerHTML('#paper');
    const {opf,body} = await download(page);
    assert.match(opf, /<dc:creator>River Lee<\/dc:creator>/);
    assert.match(opf, /<dc:title>Reading &amp; Writing in the Park<\/dc:title>/);
    for (const text of [preview, body]) {
        assert.match(text, /On the first morning/);
        assert.match(text, /We reached the last page together/);
        assert.match(text, /href="https:\/\/journal\.example\.org\/notes"/);
        assert.doesNotMatch(text, /tracker\.example|window\.executed|javascript:|<iframe|<script|Navigation filler|Unrelated footer/i);
    }
});

test('A blocked direct request can use the reader for public HTML', async t => {
    const page = await open(t, 'relay', 1100);
    await page.fill('#source', article);
    await page.click('#load');
    await ready(page);
    assert.deepEqual(await calls(page), [article, reader]);
    assert.match(await page.innerText('#paper'), /We reached the last page together/);
});

test('An unavailable article gives a visible alert and a working local text fallback', async t => {
    const page = await open(t, 'blocked', 320);
    await page.fill('#source', article);
    await page.click('#load');
    await page.locator('#status[role="alert"]:visible').waitFor();
    assert.ok((await page.innerText('#status')).trim());
    const alert = await page.locator('#status').boundingBox();
    assert.ok(alert.y >= 0 && alert.y + alert.height <= page.viewportSize().height);
    assert.equal(await page.getAttribute('#source','aria-invalid'), 'true');
    assert.equal(await page.isVisible('#result'), false);
    assert.equal(await page.getAttribute('#download','href'), null);
    await fits(page);
    assert.deepEqual(await calls(page), [article, reader]);
    await page.click('#pasteFallback');
    await page.fill('#pasteTitle', 'Journal & Notes');
    await page.fill('#pasteAuthor', 'Alex Chen');
    await page.fill('#pasteText', 'First paragraph.\n\nSecond paragraph, with <b>literal markup</b> & punctuation.');
    await page.click('#load');
    await ready(page);
    assert.match(await page.innerText('#paper'), /<b>literal markup<\/b>/);
    const {opf, body} = await download(page);
    assert.match(opf, /<dc:title>Journal &amp; Notes<\/dc:title>/);
    assert.match(opf, /<dc:creator>Alex Chen<\/dc:creator>/);
    assert.match(body, /First paragraph\.<\/p>\s*<p>Second paragraph/);
    assert.match(body, /&lt;b&gt;literal markup&lt;\/b&gt; &amp; punctuation/);
    assert.deepEqual(await calls(page), [article, reader]);
    await page.click('#urlMode');
    assert.equal(await page.getAttribute('#download','href'), null);
});

test('Disabling the reader keeps a failed fetch between the browser and the publisher', async t => {
    const page = await open(t, 'blocked');
    await page.fill('#source', article);
    await page.uncheck('#useReader');
    await page.click('#load');
    await page.waitForSelector('#pasteFallback');
    assert.deepEqual(await calls(page), [article]);
});

test('Invalid, private and signed links are rejected without a request', async t => {
    const page = await open(t, 'direct');
    for (const url of ['not a URL', 'javascript:alert(1)', 'https://127.0.0.1/', 'https://intranet.local/',
        'https://user:password@journal.example.org/', article + '?access_token=hidden']) {
        await page.fill('#source', url);
        await page.click('#load');
        await page.waitForSelector('#status[role="alert"]');
        assert.equal(await page.isVisible('#result'), false);
    }
    assert.deepEqual(await calls(page), []);
});

test('A sign-in prompt cannot become the book even if the site returns HTTP 200', async t => {
    const page = await open(t, 'login');
    await page.fill('#source', article);
    await page.click('#load');
    await page.waitForSelector('#pasteFallback');
    assert.match(await page.innerText('#status'), /login|sign in|subscription|no readable/i);
    assert.equal(await page.getAttribute('#download','href'), null);
});

test('Cancel stops a pending build and a late response cannot replace pasted text', async t => {
    const page = await open(t, 'slow');
    await page.fill('#source', article);
    await page.click('#load');
    await page.waitForFunction(() => !!window.release);
    assert.match(await page.innerText('#load'), /cancel/i);
    assert.ok(await page.isVisible('#status'));
    assert.ok(await page.isVisible('#meter'));
    await page.click('#load');
    assert.ok(await page.evaluate(() => window.signal.aborted));
    await page.click('#pasteMode');
    await page.fill('#pasteTitle', 'Independent book');
    await page.fill('#pasteText', 'A small local story, written while waiting for the page to load.');
    await page.click('#load');
    await ready(page);
    const link = await page.getAttribute('#download','href');
    await page.evaluate(() => { window.release(); });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.innerText('#title'), 'Independent book');
    assert.equal(await page.getAttribute('#download','href'), link);
    assert.deepEqual(await calls(page), [article]);
});
