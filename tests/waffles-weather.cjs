// Run: CHROMIUM_PATH=/usr/bin/chromium node --test tests/waffles-weather.cjs
// Uses the same standalone page and canvas that the e-paper renderer fetches.
// If a browser executable is unavailable: WAFFLES_NATIVE_CANVAS=1 node --test tests/waffles-weather.cjs
// Native mode runs the same inline script on a real Canvas with a minimal browser fixture.
'use strict';
const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const nativeMode = process.env.WAFFLES_NATIVE_CANVAS==='1';
const engine = nativeMode?null:require('playwright')[process.env.PW_BROWSER || 'chromium'];

const tool = pathToFileURL(join(__dirname, '../waffles-weather.html')).href;
const colors = { white: [255,255,255,255], yellow: [255,255,0,255], red: [255,0,0,255] };
const dateFormat = new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
const clock = ms => dateFormat.format(ms).split(' ');
function fixture(now, rainByDate = {}, condition = 'sun') {
    const start = Date.parse(now) - 48 * 3600000;
    const hourly = Object.fromEntries(['time','temperature_2m','weather_code','precipitation_probability','wind_gusts_10m','is_day','rain','showers'].map(k=>[k,[]]));
    for(let h=0;h<240;h++) {
        const ms = start + h*3600000;
        // Accumulated rain and gust forecast values end at this timestamp.
        const [date, hour] = clock(ms-3600000);
        const [, lightHour] = clock(ms);
        const schedule = rainByDate[date] || {};
        const rain = Number(schedule[Number(hour)] || 0);
        const windy = condition === 'wind';
        hourly.time.push(ms/1000);
        hourly.rain.push(rain);
        hourly.showers.push(0);
        hourly.precipitation_probability.push(rain>0?90:5);
        hourly.weather_code.push(rain>0?63:condition==='cloud'?3:0);
        hourly.temperature_2m.push(Number(lightHour)>=8&&Number(lightHour)<18?61:48);
        hourly.wind_gusts_10m.push(windy?32:10);
        hourly.is_day.push(Number(lightHour)>=8&&Number(lightHour)<18?1:0);
    }
    return {hourly};
}
let browser;
before(async () => {
    if(nativeMode)return;
    browser = await engine.launch(engine.name()==='chromium' ?
        {executablePath:process.env.CHROMIUM_PATH, args:['--no-sandbox']} : {});
});
after(async () => { await browser?.close(); });
async function open(t,{now='2027-01-02T17:00:00Z',rain={},condition='sun'}={}) {
    if(nativeMode)return openNative({now,rain,condition});
    const page=await browser.newPage({viewport:{width:800,height:480},deviceScaleFactor:1});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text());});
    t.after(async()=>{await page.close();assert.deepEqual(errors,[]);});
    await page.addInitScript(ms=>{Date.now=()=>ms;},Date.parse(now));
    await page.route(/https:\/\/api\.open-meteo\.com\//,route=>route.fulfill({json:fixture(now,rain,condition),headers:{'Access-Control-Allow-Origin':'*'}}));
    await page.goto(tool,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('canvas[data-ready=yes]');
    return page;
}
async function openNative({now,rain,condition}) {
    const { createCanvas, Image } = require('@napi-rs/canvas');
    const { readFileSync } = require('node:fs');
    const vm = require('node:vm');
    const board=createCanvas(800,480);
    board.dataset={};
    const attrs=new Map();
    board.setAttribute=(k,v)=>attrs.set(k,v);
    board.getAttribute=k=>attrs.get(k);
    // Read the actual sprite from the repository, regardless of the test's cwd.
    class LocalImage extends Image {
        set src(path){super.src=join(__dirname,'..',path);}
    }
    class Clock extends Date {static now(){return Date.parse(now);}}
    const script=readFileSync(join(__dirname,'../waffles-weather.html'),'utf8').split('<script>')[1].split('</script>')[0];
    const errors=[];
    vm.runInNewContext(script,{
        document:{querySelector:()=>board},Image:LocalImage,AbortSignal,Date:Clock,Intl,
        fetch:async()=>({ok:true,json:async()=>fixture(now,rain,condition)}),
        console:{error:e=>errors.push(String(e))},setTimeout:()=>0
    });
    for(let j=0;j<300&&!board.dataset.ready;j++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(board.dataset.ready,'yes');
    assert.deepEqual(errors,[]);
    return {locator:()=>({evaluate:fn=>fn(board)})};
}
const info = page=>page.locator('canvas').evaluate(c=>({
    tone:c.dataset.rainBanner,date:c.dataset.rainAheadDate,aria:c.getAttribute('aria-label'),
    pixel:Array.from(c.getContext('2d').getImageData(14,386,1,1).data),
    afternoonInk:Array.from(c.getContext('2d').getImageData(274,77,1,1).data)
}));

for(const [label,mm,tone] of [['dry',0,'white'],['below half-inch',12.6,'white'],['exactly half-inch',12.7,'yellow'],['between thresholds',20,'yellow'],['exactly one inch',25.4,'yellow'],['above one inch',25.5,'red']]) {
    test('Tomorrow: '+label,async t=>{
        const page=await open(t,{rain:{'2027-01-03':{12:mm}}});
        const r=await info(page);
        assert.equal(r.tone,tone);
        assert.deepEqual(r.pixel,colors[tone]);
        assert.equal(r.date,tone==='white'?'':'2027-01-03');
        if(tone!=='white')assert.match(r.aria,/SUN, JAN 3/);
        if(mm===25.5)assert.match(r.aria,/>1\.00″/);
    });
}
test('Tomorrow takes priority over a heavier later day',async t=>{
    const page=await open(t,{rain:{'2027-01-03':{12:15},'2027-01-04':{12:32}}});
    const r=await info(page);
    assert.equal(r.tone,'yellow');
    assert.equal(r.date,'2027-01-03');
});
test('Earliest significant day after a dry tomorrow is still labeled',async t=>{
    const page=await open(t,{rain:{'2027-01-05':{12:35}}});
    const r=await info(page);
    assert.equal(r.tone,'red');
    assert.equal(r.date,'2027-01-05');
    assert.match(r.aria,/TUE, JAN 5/);
});
test('Today’s heavy block remains red even when the upcoming banner is white',async t=>{
    const page=await open(t,{rain:{'2027-01-02':{12:30}}});
    const r=await info(page);
    assert.equal(r.tone,'white');
    assert.deepEqual(r.afternoonInk,colors.red);
    assert.match(r.aria,/SATURDAY, JAN 2/);
});
test('Evening switch to tomorrow does not skip tomorrow’s warning',async t=>{
    const page=await open(t,{now:'2027-01-03T03:00:00Z',rain:{'2027-01-03':{12:26}}});
    const r=await info(page);
    assert.match(r.aria,/SUNDAY, JAN 3/);
    assert.equal(r.tone,'red');
    assert.equal(r.date,'2027-01-03');
});
test('Active evening rain retains today; banner still describes tomorrow',async t=>{
    const page=await open(t,{now:'2027-01-03T03:00:00Z',rain:{'2027-01-02':{20:30},'2027-01-03':{12:18}}});
    const r=await info(page);
    assert.match(r.aria,/SATURDAY, JAN 2/);
    assert.equal(r.tone,'yellow');
    assert.equal(r.date,'2027-01-03');
});
const holidayInfo=page=>page.locator('canvas').evaluate(c=>{
    const ctx=c.getContext('2d');
    const gutter=ctx.getImageData(18,123,24,38).data;
    let colored=0;
    for(let i=0;i<gutter.length;i+=4)if(gutter[i]!==255||gutter[i+1]!==255||gutter[i+2]!==255)colored++;
    return {holiday:c.dataset.holiday,colored,aria:c.getAttribute('aria-label')};
});
for(const [date,theme] of [
    ['2026-12-31','new-year'],['2027-01-01','new-year'],['2027-01-02','new-year'],
    ['2027-01-03',''],['2027-02-14','valentine'],['2027-03-28','easter'],
    ['2027-07-04','july-fourth'],['2027-10-31','halloween'],
    ['2027-11-25','thanksgiving'],['2027-12-25','christmas'],['2027-12-27','']
]) {
    test('Holiday accents: '+date,async t=>{
        const page=await open(t,{now:date+'T17:00:00Z',condition:'wind'});
        const r=await holidayInfo(page);
        assert.equal(r.holiday,theme);
        assert.equal(r.colored>0,Boolean(theme));
    });
}
test('New Year stays themed until Pacific Jan 2 ends, even on tomorrow’s forecast',async t=>{
    const page=await open(t,{now:'2027-01-03T04:00:00Z',condition:'wind'});
    const r=await holidayInfo(page);
    assert.match(r.aria,/SUNDAY, JAN 3/);
    assert.equal(r.holiday,'new-year');
});
