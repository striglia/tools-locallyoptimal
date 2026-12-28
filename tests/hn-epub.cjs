'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {JSDOM} = require('jsdom');
const source = fs.readFileSync(process.env.HN_TOOL || path.join(__dirname,'../url-to-epub.html'),'utf8');
const dom = new JSDOM(source,{runScripts:'outside-only',url:'https://example.org/'});
const w = dom.window;
Object.assign(w,{Blob,TextEncoder,AbortSignal,AbortController});
const doc = w.document;
const code = [...doc.scripts].at(-1).textContent;
const tool = w.Function(code + `
    const original = archive;
    let files;
    archive = entries => { files = new Map(entries); return original(entries); };
    return {build: data => ({...makeBook(data),files}),
            check: typeof preflight === 'function' ? preflight : null, run, reset};`)();

function fixture() {
    const root = {id:1,type:'story',by:'asker',title:'Q & A',text:'Body',kids:[2,4]};
    const items = new Map([[1,root],
        [2,{id:2,parent:1,by:'alice',text:'A &amp; B',kids:[3]}],
        [3,{id:3,parent:2,by:'bob',text:'&gt; A &amp; B<p>Text <a href="https://example.org/">source</a></p>'}],
        [4,{id:4,parent:1,deleted:true}]]);
    return {root,items};
}

if (process.argv[2] === 'audit') {
    const packages = JSON.parse(fs.readFileSync(0,'utf8'));
    for (const [name,entries] of Object.entries(packages)) {
        console.log(name, JSON.stringify(tool.check(new Map(Object.entries(entries)))));
    }
} else {
    const build = () => tool.build(fixture());
    test('reader defaults in export, styled preview, intact thread and quote',()=>{
        const {files,preview} = build();
        const css = files.get('style.css');
        assert.doesNotMatch(css,/\.book\s*\{[^}]*(?:font:|font-size:|line-height:)/);
        assert.match(source,/#paper\s*\{[^}]*Georgia/);
        assert.match(files.get('t1.xhtml'),/<blockquote>A &amp; B<\/blockquote>/);
        assert.match(files.get('t1.xhtml'),/href="#c2"/);
        assert.match(files.get('t1.xhtml'),/First reply/);
        assert.match(files.get('t1.xhtml'),/href="https:\/\/example.org\/"/);
        assert.match(files.get('t2.xhtml'),/\[deleted\]/);
        assert.match(preview,/First reply/);
        assert.equal(tool.check(files).length,0);
    });

    function differential(name,file,from,to,code,level='warning') {
        test(name,()=>{
            const {files} = build();
            const before = files.get(file);
            assert.ok(before.includes(from),from);
            files.set(file,before.replace(from,to));
            const issue = tool.check(files).find(i=>i.code===code);
            assert.ok(issue,code);
            assert.equal(issue.level,level);
            assert.ok(issue.where.includes(file));
            files.set(file,before);
            assert.equal(tool.check(files).length,0);
        });
    }
    const lang = '<dc:language>en</dc:language>';
    differential('Polish id report','book.opf',lang,'<dc:language id="l">pl</dc:language>','LANG_ATTR');
    differential('Polish xsi:type report','book.opf',lang,
        '<dc:language xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="dcterms:RFC3066">PL</dc:language>','LANG_ATTR');
    differential('Czech id report','book.opf',lang,'<dc:language id="l">cs</dc:language>','LANG_ATTR');
    differential('missing language','book.opf',lang,'','LANG_MISSING','error');
    differential('fixed layout','book.opf','</metadata>','<meta property="rendition:layout">pre-paginated</meta></metadata>','FIXED');
    differential('broken parent','t1.xhtml','href="#c2"','href="#absent"','TARGET','error');
    differential('broken XML','t1.xhtml','</article>','</section>','XML','error');
    differential('duplicate ID','t1.xhtml','id="c3"','id="c2"','DUP_ID','error');
    test('Kindle heading targets for opening post and Contents',()=>{
        const {files} = build();
        assert.match(files.get('start.xhtml'),/<h1 id="post">/);
        assert.match(files.get('nav.xhtml'),/<h1 id="contents">/);
        for (const file of ['start.xhtml','t1.xhtml','t2.xhtml']) {
            assert.ok(files.get(file).includes('href="nav.xhtml#contents"'));
        }
        assert.ok(files.get('t1.xhtml').includes('href="start.xhtml#post"'));
    });
    test('V3 TOC paragraph triggers Previewer W30013 and E24012',()=>{
        const {files} = build();
        const nav = files.get('nav.xhtml');
        const note = '<p>Counts include the opening comment of each thread.</p>';
        files.set('nav.xhtml',nav.replace('<ol>',note+'<ol>'));
        const bad = tool.check(files);
        assert.equal(bad.length,1);
        assert.equal(bad[0].level,'error');
        assert.equal(bad[0].code,'TOC_STRUCTURE');
        assert.match(bad[0].message,/W30013.*E24012.*<p>/);
        for (const fixed of [nav.replace('</nav>','</nav>'+note),nav.replace('<h1 id="contents">Contents</h1><ol>','<ol id="contents">')]) {
            files.set('nav.xhtml',fixed);
            assert.equal(tool.check(files).length,0);
        }
    });
    differential('TOC inversion','nav.xhtml','href="t2.xhtml"','href="start.xhtml"','TOC_ORDER','error');
    differential('body font override','style.css','.book {','.book { font-size:12pt;','BODY_STYLE');
    const risk = (name,markup,code) => differential(name,'t1.xhtml','A &amp; B',markup,code);
    risk('SVG','<svg xmlns="http://www.w3.org/2000/svg"/>','MEDIA');
    risk('video','<video/>','MEDIA');
    risk('equation','<math xmlns="http://www.w3.org/1998/Math/MathML"/>','MATH');
    risk('mixed table directions','<table><tr><td dir="rtl">a</td><td dir="ltr">b</td></tr></table>','TABLE_DIR');
    risk('nested notes','<aside epub:type="footnote"><aside epub:type="footnote">a</aside></aside>','NESTED_NOTE');
    risk('note citing another note','<aside epub:type="footnote"><a epub:type="noteref" href="t2.xhtml#c4">note</a></aside>','NESTED_NOTE');
    test('no false positives for syntax, plain quotes or escaped markup',()=>{
        const {files}=build();
        for (const val of ['pl','cs','<dc:language id="l">en</dc:language>','<dc:language id="l">de</dc:language>']) {
            files.set('book.opf',build().files.get('book.opf').replace(lang,val.startsWith('<')?val:lang.replace('en<',val+'<')));
            assert.equal(tool.check(files).length,0);
        }
        files.set('t1.xhtml',files.get('t1.xhtml').replace('A &amp; B',
            '<blockquote><blockquote>&lt;svg&gt;</blockquote></blockquote><aside epub:type="footnote">ok</aside>'));
        assert.equal(tool.check(files).length,0);
    });
    test('warnings allow download, broken parent stops it and clears previous URL',async()=>{
        const {items} = fixture();
        w.fetch = async url=>({ok:true,json:()=>items.get(Number(url.match(/(\d+)\.json/)[1]))});
        let revoked;
        w.URL.createObjectURL = ()=>'blob:fixture';
        w.URL.revokeObjectURL = url=>{ revoked=url; };
        doc.getElementById('source').value='1';
        const download = doc.getElementById('download');
        const checks = doc.getElementById('checks');
        const reader = doc.getElementById('reader');
        const original = reader.textContent;
        reader.textContent += 'body { font-size:12pt; }';
        // Simulate a serializer regression on the second build.
        const controlled = w.Function(code.replace('anchor(parent,',
            'anchor(window.brokenParent ? 9999 : parent,')+'\nreturn run;')();
        await controlled();
        assert.equal(download.href,'blob:fixture');
        const advisory = checks?.textContent;
        assert.equal(download.download,'HN-1.epub');
        reader.textContent = original;
        w.brokenParent = true;
        await controlled();
        assert.equal(revoked,'blob:fixture');
        assert.ok(!download.hasAttribute('href'),'bad parent must block download');
        assert.match(advisory,/BODY_STYLE/);
        assert.match(checks.textContent,/TARGET.*t1.xhtml#c3.*#c9999/);
        assert.ok(checks.open && !checks.hidden);
        assert.ok(doc.getElementById('result').hidden);

    });
}

if (process.argv[2] !== 'audit') {
    async function page(canShare,share,overrides='') {
        const win = new JSDOM(source,{runScripts:'outside-only',url:'https://example.org/'}).window;
        const {items} = fixture();
        let blob;
        Object.assign(win,{File,Blob,TextEncoder,AbortSignal,AbortController,
            fetch:async url=>({ok:true,json:()=>items.get(Number(url.match(/(\d+)\.json/)[1]))})});
        Object.assign(win.navigator,{canShare,share});
        win.URL.createObjectURL = data=>{ blob=data; return 'blob:fixture'; };
        win.URL.revokeObjectURL = ()=>{};
        const app = win.Function(code+'\n'+overrides+'\nreturn {run,reset,changeCover:typeof changeCover==="function"?changeCover:null};')();
        const el = id=>win.document.getElementById(id);
        el('source').value='1';
        await app.run();
        assert.equal(el('result').hidden,false);
        return {app,el,get blob(){return blob;},step:()=>win.document.querySelector('[aria-current]').textContent[0]};
    }
    test('share only the exact download file on tap',async()=>{
        let probe, sent;
        const {el,blob,step} = await page(data=>{probe=data.files[0];return true;},async data=>{sent=data;});
        assert.equal(sent,undefined);
        assert.equal(el('share').hidden,false);
        assert.equal(el('download').href,'blob:fixture');
        await el('share').onclick();
        assert.deepEqual(Object.keys(sent),['files']);
        assert.equal(sent.files.length,1);
        assert.equal(sent.files[0],probe);
        assert.equal(probe.name,'HN-1.epub');
        assert.equal(probe.type,'application/epub+zip');
        assert.deepEqual(await probe.arrayBuffer(),await blob.arrayBuffer());
        assert.equal(step(),'3');
    });
    for (const [name,probe] of [['absent',undefined],['unsupported',()=>false],
        ['blocked',()=>{throw Error('blocked');}]]) {
        test('download fallback when sharing is '+name,async()=>{
            const {el,step} = await page(probe,probe && assert.fail);
            assert.equal(el('share').hidden,true);
            assert.ok(el('download').classList.contains('primary'));
            assert.equal(el('download').download,'HN-1.epub');
            el('download').onclick();
            assert.equal(step(),'3');
        });
    }
    test('cancellation allows retry and access failure promotes download',async()=>{
        let calls=0;
        const {el,step} = await page(()=>true,async()=>{
            throw new DOMException('unavailable',++calls===1?'AbortError':'NotAllowedError');
        });
        await el('share').onclick();
        assert.equal(step(),'2');
        assert.match(el('exportNote').textContent,/canceled/);
        assert.equal(el('share').disabled,false);
        await el('share').onclick();
        assert.equal(calls,2);
        assert.ok(el('download').classList.contains('primary'));
        assert.equal(el('download').href,'blob:fixture');
        assert.equal(step(),'2');
    });
    test('ignore duplicate taps and stale completion after rebuild',async()=>{
        let resolve,calls=0;
        const {el,app,step} = await page(()=>true,()=>new Promise(done=>{calls++;resolve=done;}));
        const pending = el('share').onclick();
        assert.equal(el('share').disabled,true);
        await el('share').onclick();
        assert.equal(calls,1);
        await app.run();
        resolve();
        await pending;
        assert.equal(step(),'2');
        assert.equal(el('share').disabled,false);
        app.reset();
        assert.equal(el('share').hidden,true);
        assert.ok(!el('download').hasAttribute('href'));
    });
    if (!process.env.HN_TOOL) test('cover edits and sharing use one file and ignore stale image decodes',async()=>{
        let shared, endShare, decode;
        const first = 'data:image/jpeg;base64,/9j/4AAC/9k=';
        const second = 'data:image/jpeg;base64,/9j/4QAC/9k=';
        const view = await page(()=>true,({files})=>new Promise(done=>{
            shared=files[0]; endShare=done;
        }),`drawCover = (_,variant)=>variant ? '${second}' : '${first}';
            imageCover = file=>file;`);
        const {el,app} = view;
        const initial = view.blob;
        assert.equal(el('coverPreview').src,first);
        await el('nextCover').onclick();
        assert.equal(el('coverPreview').src,second);
        assert.notDeepEqual(await view.blob.arrayBuffer(),await initial.arrayBuffer());
        const pendingShare = el('share').onclick();
        assert.ok(el('chooseCover').disabled);
        assert.deepEqual(await shared.arrayBuffer(),await view.blob.arrayBuffer());
        endShare();
        await pendingShare;
        await el('resetCover').onclick();
        assert.equal(view.blob,initial);
        const pending = app.changeCover('image',new Promise(done=>{decode=done;}));
        assert.ok(el('share').disabled);
        assert.ok(!el('download').hasAttribute('href'));
        await app.run();
        const rebuilt = view.blob;
        decode(second);
        await pending;
        assert.equal(view.blob,rebuilt);
        assert.equal(el('coverPreview').src,first);
        assert.ok(!el('share').disabled);
    });
}

if (process.argv[2] !== 'audit' && !process.env.HN_TOOL) {
    const volume = w.Function(code + `
        let files;
        archive = entries => { files = new Map(entries); return true; };
        return {parseSource,readLetters,readLetterPages,build(data) {
            const result = makeLetters(data);
            return {...result,files};
        }};
    `)();
    function collection() {
        const keys = ['intro','a','b','c','d','e','f','g'];
        const person = k=>"['"+k+"','"+k+"','Biography']";
        const refs = Object.fromEntries(Array.from({length:28},(_,i)=>[i+1,'Note '+(i+1)]));
        const essays = Object.fromEntries(keys.map(k=>[k,[['p','R&amp;D <em>text</em>']]]));
        essays.a.push(['p',Object.keys(refs).map(n=>'<sup>'+n+'</sup>').join(' ')]);
        return '<script type="application/json" id="content">'+JSON.stringify({essays,refs})+'</script>'+
            'const L=['+keys.map(k=>"{k:'"+k+"',slug:'"+k+"',t:'Title',a:'"+k+"',ed:'editor'}").join(',\n')+'];'+
            'const BIO={'+keys.map(k=>k+':'+person(k)).join(',\n')+'};'+
            'const EDS=['+keys.slice(0,5).map(person).join(',\n')+'];'+
            'function ack(){<p style="a">Acknowledgement</p><p style="b">Thanks</p>\n}';
    }
    // jsdom has no canvas. Stub just the renderer, keeping the JPEG decoding,
    // publication metadata and preflight on the same path as browser builds.
    const jpeg = Buffer.from([0xff,0xd8,0xff,0xe0,0,2,0xff,0xd9]);
    const asJPEG = bytes => 'data:image/jpeg;base64,'+bytes.toString('base64');
    const covered = w.Function('dataURL',code + `
        drawCover = () => dataURL;
        archive = entries => new Map(entries);
        return data => data.root ? makeBook(data) : makeLetters(data);
    `)(asJPEG(jpeg));

    for (const kind of ['discussion','collection']) {
        test(kind+' embeds a single JPEG cover without changing the opening page',()=>{
            const data = kind==='discussion' ? fixture() : volume.readLetters(collection());
            if (data.chapters) data.images = data.chapters.map(c=>[c.person.image,new Uint8Array([255,216])]);
            const {blob:files,issues,withCover} = covered(data);
            assert.ok(!issues.some(i=>i.level==='error'));
            const opf = new w.DOMParser().parseFromString(files.get('book.opf'),'application/xml');
            const covers = opf.querySelectorAll('manifest > item[properties~="cover-image"]');
            const legacy = opf.querySelectorAll('metadata > meta[name="cover"]');
            assert.equal(covers.length,1);
            assert.equal(legacy.length,1);
            assert.ok(covers[0].id);
            assert.equal(legacy[0].getAttribute('content'),covers[0].id);
            assert.equal(covers[0].getAttribute('href'),'cover.jpg');
            assert.equal(covers[0].getAttribute('media-type'),'image/jpeg');
            assert.equal(opf.querySelectorAll('item[href="cover.jpg"]').length,1);
            assert.deepEqual(Buffer.from(files.get('cover.jpg')),jpeg);
            const first = opf.querySelector('spine > itemref').getAttribute('idref');
            assert.equal(opf.getElementById(first).getAttribute('href'),'start.xhtml');
            for (const [name,text] of files) if (name.endsWith('.xhtml')) assert.doesNotMatch(text,/cover\.jpg/);
            for (const [name,bytes] of data.images || []) assert.deepEqual(files.get(name),bytes);

            const custom = Buffer.from(jpeg);
            custom[3] = 0xe1;
            const updated = withCover(asJPEG(custom));
            assert.deepEqual(Buffer.from(updated.get('cover.jpg')),custom);
            assert.deepEqual(Buffer.from(files.get('cover.jpg')),jpeg);
            assert.equal(updated.size,files.size);
            for (const [name,value] of files) if (name!=='cover.jpg') assert.deepEqual(updated.get(name),value);

            legacy[0].setAttribute('content','missing');
            files.set('book.opf',new w.XMLSerializer().serializeToString(opf));
            assert.ok(tool.check(files).some(i=>i.code==='COVER' && i.level==='error'));
        });
    }
    test('only known section links select the whole volume and other hosts use article mode',()=>{
        assert.equal(volume.parseSource('https://lettersfromayoungtechnologist.com/#introduction').kind,'letters');
        assert.equal(volume.parseSource('https://lettersfromayoungtechnologist.com/i-went-online.html#n28').kind,'letters');
        assert.equal(volume.parseSource('https://lettersfromayoungtechnologist.com/where-is-the-gourd').kind,'letters');
        assert.throws(()=>volume.parseSource('https://lettersfromayoungtechnologist.com/other.html'));
        assert.equal(volume.parseSource('50890747').kind,'hn');
        assert.equal(volume.parseSource('https://lettersfromayoungtechnologist.com.example.org/').kind,'article');
        assert.equal(volume.parseSource('https://news.ycombinator.com/item?id=50890747').kind,'hn');
        assert.equal(volume.parseSource('https://news.ycombinator.com.example.org/item?id=5').kind,'article');
        assert.throws(()=>volume.parseSource('https://news.ycombinator.com/item?id=abc'));
    });
    function letterPages() {
        const slugs = ['introduction','in-praise-of-craft','minding-body-minding-things',
            'the-end-of-the-iterated-game','you-and-your-research','the-ambitions-of-a-public-technologist',
            'where-is-the-gourd','i-went-online'];
        const profile = name=>'<div class="pp"><img src="a/'+name+'.jpg"><p><b>'+name+'</b> writes.</p></div>';
        const numbers = Array.from({length:28},(_,i)=>i+1);
        const pages = new Map(slugs.map((slug,i)=>{
            const notes = i===7 ? numbers : [];
            const refs = notes.map(n=>`<sup><a id="r${n}" href="#n${n}" data-n="${n}">${n}</a></sup>`).join(' ');
            const entries = notes.map(n=>`<li id="n${n}"><span>${n}</span><span>Note ${n}</span></li>`).join('');
            return [slug+'.html',`<article><h1>Chapter ${i}</h1><div class="by">BY <span class="author">${slug}</span></div>
                ${i ? '<div class="ed">edited by Editor</div>' : ''}
                <div class="txt"><p>R&amp;D <em>text</em>${refs}</p>${i===3 ? '<figure><img src="a/dilemma.png"></figure>' : ''}</div>
                ${profile(slug)}<ol class="notes">${entries}</ol></article>`];
        }));
        pages.set('editorial-acknowledgement.html','<article><h1>Credits</h1><p>Thanks</p><p>Editors</p>'+
            '<div class="board">'+slugs.slice(0,5).map(profile).join('')+'</div></article>');
        const read = ()=>volume.readLetterPages(async path=>new Response(pages.get(path) || '',{status:pages.has(path)?200:404}));
        return {pages,read};
    }
    test('separate article pages produce a complete illustrated book with linked notes',async()=>{
        const data = await letterPages().read();
        assert.equal(data.chapters.length,8);
        assert.equal(data.board.length,5);
        assert.equal(Object.keys(data.refs).length,28);
        const images = data.chapters.map(c=>[c.person.image,jpeg]);
        images.push(['dilemma.png',new Uint8Array([137,80])]);
        const {blob:files,issues} = covered({...data,images});
        assert.ok(!issues.some(i=>i.level==='error'));
        assert.match(files.get('book.opf'),/properties="cover-image"/);
        assert.match(files.get(data.chapters[0].k+'.xhtml'),/R&amp;D <em>text<\/em>/);
        assert.match(files.get(data.chapters[3].k+'.xhtml'),/src="dilemma.png"/);
        const last = files.get(data.chapters[7].k+'.xhtml');
        assert.equal(last.match(/epub:type="noteref"/g).length,28);
        assert.match(last,/href="#n28".*href="#r28".*Note 28/s);
        assert.ok(last.includes('href="https://lettersfromayoungtechnologist.com/i-went-online.html"'));
        assert.match(files.get('credits.xhtml'),/Thanks/);
    });
    test('missing articles and external portraits stop the whole conversion',async()=>{
        const {pages,read} = letterPages();
        const path = 'in-praise-of-craft.html';
        const article = pages.get(path);
        pages.delete(path);
        await assert.rejects(read());
        pages.set(path,article.replace('src="a/','src="https://example.org/a/'));
        await assert.rejects(read());
    });
    test('collection includes every essay, notes, credits and escaped ampersands',()=>{
        const data = volume.readLetters(collection());
        data.chapters[1].person.bio = '<a href="https://example.org/">Blog</a> <a href="javascript:bad()">Bad</a>';
        const images = data.chapters.map(c=>[c.person.image,new Uint8Array([255,216])]);
        const {files,issues} = volume.build({...data,images});
        assert.ok(!issues.some(i=>i.level==='error'));
        assert.match(files.get('intro.xhtml'),/R&amp;D <em>text<\/em>/);
        assert.equal(files.get('nav.xhtml').match(/<li>/g).length,10);
        assert.match(files.get('a.xhtml'),/href="#r28"/);
        assert.ok(files.get('a.xhtml').includes('<a href="https://example.org/">Blog</a>'));
        assert.ok(!files.get('a.xhtml').includes('<a href="javascript:'));
        assert.match(files.get('credits.xhtml'),/Acknowledgement/);
        files.delete('g.jpg');
        assert.ok(tool.check(files).some(i=>i.code==='IMAGE_TARGET'));
    });
    test('incomplete collection data stops the export',()=>{
        assert.throws(()=>volume.readLetters(collection().replace('"intro":','"other":')));
        const data = volume.readLetters(collection().replace('"28":"Note 28"','"29":"Note 29"'));
        assert.throws(()=>volume.build({...data,images:[]}),/note 28/);
    });
    test('TOC byline outside a link is invalid',()=>{
        const {files} = tool.build(fixture());
        files.set('nav.xhtml',files.get('nav.xhtml').replace('</a></li>','</a> · Author</li>'));
        assert.ok(tool.check(files).some(i=>i.code==='TOC_ENTRY'));
    });
}
