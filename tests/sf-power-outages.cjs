// With Playwright and Chromium installed, run node --test tests/sf-power-outages.cjs.
// PW_BROWSER=webkit or firefox switches engines. CHROMIUM_PATH overrides Chromium.
'use strict';
const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const engine = require('playwright')[process.env.PW_BROWSER || 'chromium'];

const tool = pathToFileURL(join(__dirname, '../sf-power-outages.html')).href;
const collection = (...features) => ({ type: 'FeatureCollection', features });
function incident(id, customers, point) {
    return {
        type: 'Feature', geometry: { type: 'Point', coordinates: point },
        properties: {
            IncidentId: id, ImpactedCustomers: customers, OutageStatus: 'Active',
            StartDate: Date.now() - 3600000, EstimatedRestoreDate: Date.now() + 3600000,
            Cause: 'STORM', OutageType: 'Not Planned'
        }
    };
}
const a = incident('A', 40, [-122.415, 37.74]);
const b = incident('B', 2, [-122.45, 37.76]);
const area = x => [[[x, 37.74], [x, 37.741], [x + .001, 37.74], [x, 37.74]]];
const shapes = collection({
    ...a, geometry: { type: 'MultiPolygon', coordinates: [area(-122.415), area(-122.413)] }
});
const error = { error: { code: 503, message: 'Feed unavailable' } };

let browser;
before(async () => {
    browser = await engine.launch(engine.name() === 'chromium' ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); });

async function open(t, feed, width = 1100) {
    const page = await browser.newPage({ viewport: { width, height: 812 }, deviceScaleFactor: 2, hasTouch: width < 600 });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });

    // No external requests, even if a future change introduces a map or address service.
    await page.route(/^https?:/, async route => {
        const url = new URL(route.request().url());
        const match = url.pathname.match(/\/Power_Outages_\(View\)\/FeatureServer\/([01])\/query$/);
        if (!match || url.hostname !== 'services.arcgis.com') {
            errors.push('Unexpected request to ' + url);
            return route.abort();
        }
        if (!/SAN FRANCISCO/i.test(url.searchParams.get('where'))) errors.push('Missing SF filter');
        const json = await (match[1] === '0' ? feed.points : feed.areas);
        return route.fulfill({ json, headers: {
            'Access-Control-Allow-Origin': '*',
            'Last-Modified': new Date(Date.now() - (feed.ageMinutes || 0) * 60000).toUTCString()
        } });
    });
    await page.goto(tool, { waitUntil: 'domcontentloaded' });
    return page;
}

test('A slow feed does not block the high-DPI map, local search or zoom', async t => {
    let finish;
    const page = await open(t, { points: new Promise(resolve => { finish = resolve; }) }, 375);
    await page.locator('#scale').filter({ hasText: /\d/ }).waitFor();
    const scale = page.locator('#scale');
    const city = await scale.innerText();
    const search = page.locator('#search');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await page.locator('#map').evaluate(c => c.width > c.clientWidth));
    assert.doesNotMatch(await page.innerText('#status'), /no outages/i);
    for (const query of ['Bernal Heights', '123 Market St']) {
        await search.fill(query);
        await search.press('Enter');
        await page.waitForFunction(text => document.querySelector('#scale').innerText !== text, city);
        await page.click('#city');
        await page.waitForFunction(text => document.querySelector('#scale').innerText === text, city);
        assert.equal(await search.inputValue(), '');
    }
    await page.click('#zoomIn');
    await page.waitForFunction(text => document.querySelector('#scale').innerText !== text, city);
    finish(collection());
    await page.locator('#summary').filter({ hasText: /no outages reported/i }).waitFor();
});

test('A tap selects an autocomplete result on mobile', async t => {
    const page = await open(t, { points: collection() }, 375);
    await page.tap('#search');
    await page.fill('#search', 'Bernal');
    await page.getByRole('option', { name: /Bernal Heights.*Neighborhood/ }).tap();
    assert.equal(await page.inputValue('#search'), 'Bernal Heights');
    assert.equal(await page.getAttribute('#search', 'aria-expanded'), 'false');
});

test('Tapping a second polygon well away from the incident dot opens its details', async t => {
    const point = incident('C', 35, [-122.408, 37.740]);
    // The second area contains the center of Bernal Heights. The dot is over 500 m east.
    const west = [[[-122.418, 37.738], [-122.412, 37.738], [-122.415, 37.743], [-122.418, 37.738]]];
    const areas = collection({ ...point, geometry: { type: 'MultiPolygon', coordinates: [area(-122.408), west] } });
    const page = await open(t, { points: collection(point), areas }, 375);
    await page.locator('#status').filter({ hasText: /35 customers/i }).waitFor();
    await page.waitForSelector('#refresh:enabled');
    await page.fill('#search', 'Bernal Heights');
    await page.press('#search', 'Enter');
    await page.tap('#map');
    await page.locator('#detail').filter({ hasText: /35 customers/i }).waitFor();
    assert.match(await page.innerText('#facts'), /restoration\s*[^\n]*\d{1,2}:\d{2}/i);
});

test('Count each incident once and keep details when areas are unavailable', async t => {
    const feed = { points: collection(a, a, b), areas: shapes };
    const page = await open(t, feed);
    await page.locator('#status').filter({ hasText: /42 customers/i }).waitFor();
    assert.match(await page.innerText('#summary'), /2 outages/i);
    await page.locator('#incidents button').first().click();
    await page.locator('#detail').filter({ hasText: /storm/i }).waitFor();
    feed.areas = error;
    feed.points = collection(b);
    await page.click('#refresh');
    await page.locator('#status').filter({ hasText: /1 outage\b/i }).waitFor();
    await page.locator('#warning').filter({ hasText: /boundaries/i }).waitFor();
    assert.equal(await page.locator('#incidents button').count(), 1);
});

test('A failed update preserves the last snapshot and warns the reader', async t => {
    const feed = { points: collection(a), areas: shapes };
    const page = await open(t, feed);
    await page.locator('#status').filter({ hasText: /40 customers/i }).waitFor();
    feed.points = error;
    await page.reload();
    await page.locator('#warning').filter({ hasText: /refresh failed/i }).waitFor();
    assert.match(await page.innerText('#status'), /40 customers/i);
});

test('An ArcGIS error with HTTP 200 is not an all-clear', async t => {
    const page = await open(t, { points: error });
    await page.locator('#status').filter({ hasText: /unavailable/i }).waitFor();
    assert.doesNotMatch(await page.innerText('#status'), /no outages/i);
});

test('A truncated data set is not treated as a complete count', async t => {
    const page = await open(t, { points: { ...collection(a), properties: { exceededTransferLimit: true } } });
    await page.locator('#status').filter({ hasText: /unavailable/i }).waitFor();
    assert.doesNotMatch(await page.innerText('#status'), /40 customers/i);
});

test('An old source timestamp is flagged, even on a successful request', async t => {
    const page = await open(t, { points: collection(), ageMinutes: 75 });
    await page.locator('#warning').filter({ hasText: /stale|delayed|out of date|outdated/i }).waitFor();
    assert.doesNotMatch(await page.innerText('#status'), /no outages/i);
});

test('Neighborhood bookmarks reopen and never include address searches', async t => {
    const page = await open(t, { points: collection() }, 390);
    await page.fill('#search', 'Bernal Heights');
    await page.press('#search','Enter');
    assert.equal(new URL(page.url()).hash, '#bernal-heights');
    await page.reload();
    assert.equal(await page.inputValue('#search'), 'Bernal Heights');
    await page.fill('#search','123 Market St San Francisco CA');
    await page.press('#search','Enter');
    assert.equal(await page.inputValue('#search'), '123 Market St');
    assert.equal(page.url(),tool);
});

test('Expanded view keeps stale status visible and zooms around the selected outage', async t => {
    const page = await open(t, { points: collection(a), areas: shapes, ageMinutes: 75 }, 375);
    await page.locator('#incidents button').first().click();
    await page.click('#expand');
    await page.locator('#expandedStatus').filter({ hasText: /delayed/i }).waitFor();
    // The canvas resizes on the first ResizeObserver delivery after expansion.
    await page.waitForFunction(() => w === innerWidth && h === innerHeight);
    const marker = () => page.evaluate(() => screen(outages[0].point));
    const [x,y] = await marker();
    await page.click('#zoomIn');
    await page.click('#zoomIn');
    const [xx,yy] = await marker();
    assert.ok(Math.hypot(xx-x,yy-y) < 1);
});
