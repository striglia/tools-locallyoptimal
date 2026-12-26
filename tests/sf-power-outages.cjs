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

function pgePoint(id, customers, coordinates, standalone = false) {
    const now = Date.now();
    return {
        type: 'Feature', geometry: { type: 'Point', coordinates },
        properties: {
            [standalone ? 'F_OUTAGE_ID' : 'OUTAGE_ID']: id,
            OUTAGE_START: now - 35 * 60000, CURRENT_ETOR: now + 17 * 60000,
            EST_CUSTOMERS: customers, OUTAGE_CAUSE: 'STORM', CREW_CURRENT_STATUS: 'Crew On Site',
            LAST_UPDATE: now - 7 * 60000
        }
    };
}
const pgeArea = (id, x) => ({
    type: 'Feature', properties: { OUTAGE_ID: id }, geometry: { type: 'Polygon', coordinates: area(x) }
});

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

    // Only simulated outage reports and aggregate counts for public polygons are allowed.
    await page.route(/^https?:/, async route => {
        const url = new URL(route.request().url());
        const headers = { 'Access-Control-Allow-Origin': '*' };
        if (url.origin + url.pathname === 'https://data.sf.gov/resource/3mea-di5p.json') {
            const where = url.searchParams.get('$where');
            if (!/^count\(\*\) as n$/i.test(url.searchParams.get('$select')) ||
                !/^within_polygon\(point,\s*'(?:MULTI)?POLYGON[\d\s(),.\-]+'\)$/i.test(where)) {
                errors.push('Expected an aggregate address count for a polygon');
            }
            feed.queries?.push(where);
            const json = feed.addresses ? await feed.addresses(where) : [{ n: '100' }];
            return route.fulfill({ json, headers });
        }
        const direct = url.hostname === 'ags.pge.esriemcs.com' &&
            url.pathname.match(/\/43\/outages\/MapServer\/([234578])\/query$/);
        const state = url.hostname === 'services.arcgis.com' &&
            url.pathname.match(/\/Power_Outages_\(View\)\/FeatureServer\/([01])\/query$/);
        if (!direct && !state) {
            errors.push('Unexpected request to ' + url);
            return route.abort();
        }
        const layer = Number((direct || state)[1]);
        feed.calls?.push(layer);
        let json;
        if (direct) {
            const id = [3, 5].includes(layer) ? 'F_OUTAGE_ID' : 'OUTAGE_ID';
            if (!url.searchParams.get('geometry')) errors.push('Missing SF bounds');
            if (!url.searchParams.get('outFields')?.split(',').includes(id)) errors.push('Missing ' + id);
            // Unspecified PG&E fixtures exercise Cal OES failover in the original tests.
            json = feed.pge ? (feed.pge[layer] ?? collection()) : error;
        } else {
            if (!/SAN FRANCISCO/i.test(url.searchParams.get('where'))) errors.push('Missing SF filter');
            headers['Last-Modified'] = new Date(Date.now() - (feed.ageMinutes || 0) * 60000).toUTCString();
            json = layer === 0 ? feed.points : feed.areas;
        }
        return route.fulfill({ json: await json, headers });
    });
    await page.goto(tool, { waitUntil: 'domcontentloaded' });
    return page;
}

test('One estimated customer has an approximate marker and no footprint on either feed', async t => {
    const point = pgePoint('101', 1, [-122.415, 37.74]);
    const feed = { calls: [], queries: [], pge: { 4: collection(point), 8: collection(pgeArea('101', -122.415)) },
        points: collection(incident('A', 1, point.geometry.coordinates)), areas: shapes };
    const page = await open(t, feed, 375);
    for (const source of [/PG&E/, /Cal OES/]) {
        await page.locator('#stamp').filter({ hasText: source }).waitFor();
        await page.waitForSelector('#refresh:enabled');
        assert.match(await page.innerText('#summary'), /est.*1 customer|1 customer.*est/i);
        assert.equal(await page.evaluate(() => outages[0].paths.length), 0);
        await page.locator('#incidents button').first().click();
        assert.match(await page.innerText('#scope'), /approximate|exact|specific|address/i);
        if (feed.pge) {
            feed.pge = null;
            await page.click('#refresh');
        }
    }
    assert.deepEqual(feed.calls.filter(n => [1, 7, 8].includes(n)), []);
    assert.deepEqual(feed.queries, []);
});

test('Shading compares customers with street addresses across the whole incident', async t => {
    const feed = { queries: [], pge: {
        4: collection(pgePoint('A', 40, [-122.415, 37.74]), pgePoint('B', 16, [-122.45, 37.74])),
        8: collection(pgeArea('A', -122.415), pgeArea('A', -122.413), pgeArea('B', -122.45))
    }, addresses: where => [{ n: where.includes('-122.45') ? '20' : '200' }] };
    const page = await open(t, feed);
    await page.waitForFunction(() => outages.length === 2 && outages.every(o => o.addressCount));
    assert.equal(feed.queries.length, 2);
    assert.ok(feed.queries.some(q => q.includes('-122.415') && q.includes('-122.413')));
    const [lower, higher] = await page.evaluate(() => outages.map(shadeFor));
    assert.ok(lower > 0 && lower < higher);
    await page.locator('#incidents button').first().click();
    assert.match(await page.innerText('#scope'), /200.*address/i);
    assert.doesNotMatch(await page.innerText('#scope'), /20\s*%/);
});

test('Zero, invalid and incompatible address totals leave outlines unshaded', async t => {
    const xs = [-122.415, -122.43, -122.45];
    const feed = { queries: [], pge: {
        4: collection(...xs.map(x => pgePoint(String(x), 8, [x, 37.74]))),
        8: collection(...xs.map(x => pgeArea(String(x), x)))
    }, addresses: where => [{ n: where.includes('-122.415') ? '0' : where.includes('-122.43') ? '99?' : '2' }] };
    const page = await open(t, feed);
    await page.waitForSelector('#refresh:enabled');
    await page.waitForLoadState('networkidle');
    assert.equal(feed.queries.length, 3);
    assert.match(await page.innerText('#summary'), /24 customers/i);
    assert.deepEqual(await page.evaluate(() => outages.map(o => [o.paths.length, shadeFor(o)])),
        [[1, 0], [1, 0], [1, 0]]);
});

test('An old address count cannot recolor a replacement outage boundary', { timeout: 20000 }, async t => {
    let release, started;
    const pending = new Promise(resolve => { release = resolve; });
    const requested = new Promise(resolve => { started = resolve; });
    const feed = { pge: { 4: collection(pgePoint('A', 12, [-122.415, 37.74])),
        8: collection(pgeArea('A', -122.415)) }, addresses: () => { started(); return pending; } };
    const page = await open(t, feed);
    await requested;
    await page.waitForSelector('#refresh:enabled');
    feed.pge[8] = collection(pgeArea('A', -122.413));
    feed.addresses = () => [{ n: '20' }];
    await page.click('#refresh');
    await page.waitForFunction(() => outages[0].addressCount === 20);
    release([{ n: '200' }]);
    await page.waitForLoadState('networkidle');
    assert.equal(await page.evaluate(() => outages[0].addressCount), 20);
});

test('PG&E counts incidents once across ordinary, PSPS and point-only layers', async t => {
    const main = pgePoint('101', 40, [-122.415, 37.74]);
    const older = pgePoint('101', 99, [-122.415, 37.74], true);
    older.properties.LAST_UPDATE = main.properties.LAST_UPDATE - 60000;
    const dalyCity = pgePoint('105', 30, [-122.452, 37.7074]);
    const feed = { calls: [], pge: {
        2: collection(pgePoint('102', 7, [-122.45, 37.74])),
        3: collection(pgePoint('103', 1, [-122.46, 37.76], true)),
        4: collection(main, main, dalyCity),
        5: collection(older, pgePoint('104', 3, [-122.43, 37.76], true)),
        7: collection(pgeArea('102', -122.45)),
        8: collection(pgeArea('101', -122.415), pgeArea('101', -122.413))
    }};
    const page = await open(t, feed);
    await page.locator('#summary').filter({ hasText: /4 outages.*51 customers/i }).waitFor();
    await page.waitForSelector('#refresh:enabled');
    assert.deepEqual(feed.calls.sort(), [2, 3, 4, 5, 7, 8]);
    assert.match(await page.innerText('#stamp'), /PG&E/);
    assert.doesNotMatch(await page.innerText('#stamp'), /Cal OES/);
    assert.deepEqual(await page.evaluate(() => outages.map(o => o.paths.length)), [2, 1, 0, 0]);
    const rows = page.locator('#incidents button');
    await rows.first().click();
    const facts = (await page.innerText('#facts')).replace(/\s+/g, ' ');
    assert.match(facts, /crew on site/i);
    assert.match(facts, /storm/i);
    const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' });
    for (const key of ['OUTAGE_START', 'LAST_UPDATE', 'CURRENT_ETOR']) {
        assert.ok(facts.includes(clock.format(main.properties[key]).replace(/\s+/g, ' ')), 'Missing ' + key);
    }
    await rows.nth(1).click();
    assert.match(await page.innerText('#detail'), /public safety|PSPS/i);
});

test('A confirmed empty PG&E report needs neither boundaries nor a fallback', async t => {
    const feed = { pge: {}, calls: [], points: collection(a), areas: shapes };
    const page = await open(t, feed);
    await page.locator('#summary').filter({ hasText: /no outages reported/i }).waitFor();
    await page.waitForSelector('#refresh:enabled');
    assert.deepEqual(feed.calls.sort(), [2, 2, 3, 3, 4, 4, 5, 5]);
    assert.doesNotMatch(await page.innerText('#stamp'), /Cal OES/);
});

test('Recheck a transient citywide zero and show missing incident fields honestly', async t => {
    const point = pgePoint('101', 1, [-122.415, 37.74], true);
    point.properties.CREW_CURRENT_STATUS = null;
    point.properties.LAST_UPDATE = null;
    let attempts = 0;
    const feed = { pge: { get 5() { return ++attempts === 1 ? collection() : collection(point); } } };
    const page = await open(t, feed, 375);
    await page.locator('#incidents button').first().click();
    assert.equal(attempts, 2);
    assert.match(await page.innerText('#summary'), /1 outage/);
    assert.match(await page.innerText('#incidents'), /crew status unknown\s+update time unknown/i);
    assert.equal(await page.locator('#facts dd').filter({ hasText: 'Not reported' }).count(), 2);
});

test('One incomplete PG&E point layer switches the entire report to Cal OES until recovery', async t => {
    const feed = { pge: { 4: collection(pgePoint('101', 40, [-122.415, 37.74])) },
        points: collection(b), areas: collection(), ageMinutes: 10 };
    const page = await open(t, feed);
    await page.locator('#summary').filter({ hasText: /40 customers/i }).waitFor();
    feed.pge[3] = error;
    await page.click('#refresh');
    await page.locator('#summary').filter({ hasText: /1 outage\b.*2 customers/i }).waitFor();
    assert.match(await page.innerText('#stamp'), /Cal OES/i);
    assert.match(await page.innerText('#warning'), /PG&E|Cal OES/i);
    await page.locator('#incidents button').first().click();
    assert.doesNotMatch(await page.innerText('#facts'), /crew|last update/i);
    feed.pge[3] = collection();
    await page.click('#refresh');
    await page.locator('#summary').filter({ hasText: /1 outage\b.*40 customers/i }).waitFor();
    await page.waitForSelector('#refresh:enabled');
    assert.doesNotMatch(await page.innerText('#stamp'), /Cal OES/i);
    assert.equal(await page.locator('#incidents button').count(), 1);
});

test('Keep a recent PG&E report when the only available backup is stale', async t => {
    const point = pgePoint('101', 40, [-122.415, 37.74], true);
    point.properties.CREW_CURRENT_STATUS = 'T-Man Enroute';
    const feed = { pge: { 5: collection(point) }, points: collection(), ageMinutes: 90 };
    const page = await open(t, feed);
    await page.locator('#incidents button').first().click();
    assert.match(await page.innerText('#facts'), /technician en route/i);
    feed.pge[5] = error;
    await page.click('#refresh');
    await page.locator('#warning').filter({ hasText: /refresh failed/i }).waitFor();
    assert.match(await page.innerText('#summary'), /40 customers/);
    assert.match(await page.innerText('#stamp'), /PG&E/);
});

test('A failed PG&E boundary layer keeps the primary points and estimates', async t => {
    const point = pgePoint('101', 40, [-122.415, 37.74]);
    // A long-running incident need not have a recent crew update, even on a fresh query.
    point.properties.OUTAGE_START = Date.now() - 150 * 60000;
    point.properties.LAST_UPDATE = Date.now() - 90 * 60000;
    const feed = { pge: { 4: collection(point), 8: error },
        calls: [], points: collection(b), areas: collection() };
    const page = await open(t, feed);
    await page.locator('#warning').filter({ hasText: /boundaries/i }).waitFor();
    assert.match(await page.innerText('#summary'), /40 customers/i);
    assert.doesNotMatch(await page.innerText('#warning'), /delayed|out of date/i);
    assert.doesNotMatch(await page.innerText('#stamp'), /Cal OES/);
    assert.ok(!feed.calls.includes(0));
    assert.match(await page.innerText('#incidents'), /restoration\s*[^\n]*\d+:\d{2}/i);
});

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

test('Check an address at PG&E without sending the search text or leaving stale actions', async t => {
    const feed = { pge: {}, queries: [], calls: [] };
    const page = await open(t, feed, 375);
    await page.waitForSelector('#refresh:enabled');
    const calls = feed.calls.length;
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async text => { window.copied = text; } }
    }));
    const choose = async () => {
        await page.fill('#search', '123 Market St');
        await page.press('#search', 'Enter');
        await page.waitForSelector('#verify');
    };
    await choose();
    assert.match(await page.innerText('#verify'), /approximate|block/i);
    const link = page.locator('#verify a');
    assert.equal(await link.getAttribute('href'), 'https://pgealerts.alerts.pge.com/');
    assert.match(await link.getAttribute('rel'), /noreferrer/);
    assert.equal(await page.evaluate(() => window.copied), undefined);
    await page.tap('#copyAddress');
    assert.match(await page.evaluate(() => window.copied), /^123 Market St/);
    await page.fill('#search', 'Bernal');
    assert.ok(await page.isHidden('#verify'));
    await choose();
    await page.fill('#search', '');
    assert.ok(await page.isHidden('#verify'));
    await choose();
    await page.tap('#city');
    assert.ok(await page.isHidden('#verify'));
    assert.equal(page.url(), tool);
    assert.equal(feed.calls.length, calls);
    assert.deepEqual(feed.queries, []);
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
