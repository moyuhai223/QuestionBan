/* Real browser checks of the static application, on a local HTTP origin only.
 * Run: npm install --no-save --package-lock=false playwright@1.56.1
 *      npx playwright install chromium webkit
 *      node tools/tests/browser.test.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const ROOT = path.resolve(__dirname, '../..');
const PREFIX = '/QuestionBan/';
const mime = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8',
    '.css':'text/css; charset=utf-8' };
function staticServer() {
    return http.createServer(async (req, res) => {
        try {
            if (!['GET','HEAD'].includes(req.method)) { res.writeHead(405).end(); return; }
            const pathname = new URL(req.url, 'http://localhost').pathname;
            if (!pathname.startsWith(PREFIX)) { res.writeHead(404).end(); return; }
            const relative = decodeURIComponent(pathname.slice(PREFIX.length)) || 'index.html';
            const file = path.resolve(ROOT, relative);
            if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403).end(); return; }
            const data = await fs.readFile(file);
            res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream',
                'Cache-Control':'no-cache', 'Content-Length':data.length });
            res.end(req.method === 'HEAD' ? undefined : data);
        } catch (_) { res.writeHead(404).end(); }
    });
}
const waitForText = async (page, selector, needle) => {
    await page.waitForFunction(({selector,needle})=>document.querySelector(selector)?.textContent.includes(needle),{selector,needle});
};
async function noHorizontalOverflow(page,label) {
    const sizes = await page.evaluate(()=>({ scroll:document.documentElement.scrollWidth, client:document.documentElement.clientWidth }));
    assert.ok(sizes.scroll <= sizes.client + 2, label + ' horizontal overflow: ' + JSON.stringify(sizes));
}
async function exercise(engine, name, mobile, base) {
    const browser = await engine.launch({headless:true});
    let context;
    try {
        context = await browser.newContext(mobile ? {
            viewport:{width:390,height:844}, deviceScaleFactor:3, isMobile:true, hasTouch:true, colorScheme:'dark',
            reducedMotion:'reduce', acceptDownloads:true
        } : {
            viewport:{width:1366,height:900}, colorScheme:'light', reducedMotion:'reduce', acceptDownloads:true
        });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror',error=>errors.push(String(error)));
        page.setDefaultTimeout(20000);
        page.setDefaultNavigationTimeout(30000);
        await page.goto(base,{waitUntil:'load'});
        await waitForText(page,'#bankInfo','当前题库');
        const bank = await page.locator('#bankSelect').inputValue();
        assert.ok(bank,'Initial bank selected');
        const nav = await page.evaluate(()=> {
            const entry=performance.getEntriesByType('navigation')[0];
            return entry ? {domContentLoadedMs:Math.round(entry.domContentLoadedEventEnd),loadMs:Math.round(entry.loadEventEnd)} : {};
        });
        await noHorizontalOverflow(page,name+' initial');
        const searchStart=Date.now();
        await page.locator('#searchInput').fill('安全生产');
        await page.locator('#resultsList li[data-id]').first().waitFor();
        const localSearchMs=Date.now()-searchStart;
        assert.ok((await page.locator('#resultsList li[data-id]').count())>0,'Keyword matches');
        // Compare results against the selected bank, and ensure removed controls are absent.
        assert.equal(await page.locator('#searchScope, .backup-panel, #installAppBtn, link[rel="manifest"]').count(),0,'Removed controls and app manifest absent');
        const expectedMatches = arr => arr.filter(q=>(q.question+' '+q.options.join(' ')).toLowerCase().includes('安全生产'));
        const defaultCount=await page.evaluate(()=>questionBank.filter(q=>(q.question+' '+q.options.join(' ')).toLowerCase().includes('安全生产')).length);
        await waitForText(page,'.results-panel h2','（'+defaultCount+'）');
        const second=await page.evaluate(id=>QB_BANKS.find(b=>b.id!==id&&b.count>0),bank);
        assert.ok(second,'Second bank registered');
        const raw=await fs.readFile(path.join(ROOT,second.file),'utf8');
        const arr=JSON.parse(raw.slice(raw.indexOf('['),raw.lastIndexOf(']')+1));
        const matches=expectedMatches(arr);
        await page.locator('#bankSelect').selectOption(second.id);
        await page.waitForFunction(id=>document.querySelector('#bankSelect').value===id&&!document.querySelector('#bankSelect').disabled,second.id);
        await waitForText(page,'.results-panel h2','（'+matches.length+'）');
        if (matches.length) {
            await page.locator('#resultsList li[data-id]').first().click();
            assert.equal(await page.locator('#detailsContent .question-text').textContent(),matches[0].question,'Only selected bank question displayed');
        }
        await page.locator('#bankSelect').selectOption(bank);
        await page.waitForFunction(id=>document.querySelector('#bankSelect').value===id&&!document.querySelector('#bankSelect').disabled,bank);
        await waitForText(page,'.results-panel h2','（'+defaultCount+'）');
        await noHorizontalOverflow(page,name+' search');
        await page.locator('#modeToggleBtn').click();
        await page.locator('.filter-btn[data-type="多选题"]').click();
        await page.locator('#practiceOptShuffle').check();
        const choice=page.locator('#practiceOptions .p-opt').first();
        await choice.waitFor();
        const stem=await page.locator('#practiceQ').textContent();
        const optionText=await choice.textContent();
        await choice.click();
        assert.equal(await choice.getAttribute('aria-pressed'),'true','Draft selected');
        await page.locator('#practiceNext').click();
        await page.locator('#practicePrev').click();
        assert.equal(await choice.textContent(),optionText,'Shuffled order preserved');
        assert.equal(await choice.getAttribute('aria-pressed'),'true','Draft survives navigation');
        await noHorizontalOverflow(page,name+' practice');
        await page.reload({waitUntil:'load'});
        await page.locator('#modeToggleBtn').click();
        assert.equal(await page.locator('#practiceQ').textContent(),stem,'Practice resumes same question after reload');
        assert.equal(await choice.textContent(),optionText,'Reload preserves option order');
        assert.equal(await choice.getAttribute('aria-pressed'),'true','Reload preserves multi draft');
        assert.equal(await page.locator('#practiceOptShuffle').isChecked(),true,'Practice setting restored');
        await page.locator('#practiceSubmit').click();
        await waitForText(page,'#practiceProgress','已答 1');
        assert.ok(await choice.isDisabled(),'Answered question locked');
        await page.locator('#modeToggleBtn').click();
        await page.locator('#modeToggleBtn').click();
        await waitForText(page,'#practiceProgress','已答 1');
        await page.locator('#modeToggleBtn').click();
        if (!mobile) {
            // Chromium verifies actual Service Worker and Cache Storage, not mocked requests.
            await page.waitForFunction(()=>!!navigator.serviceWorker.controller,null,{timeout:30000});
            await waitForText(page,'#offlineStatus','可离线使用');
            await context.setOffline(true);
            await page.reload({waitUntil:'load'});
            await waitForText(page,'#bankInfo','当前题库');
            await page.locator('#searchInput').fill('安全生产');
            await page.locator('#resultsList li[data-id]').first().waitFor();
            await page.locator('#modeToggleBtn').click();
            await waitForText(page,'#practiceProgress','已答 1');
            assert.ok(await choice.isDisabled(),'Saved answer survives offline reload');
            await context.setOffline(false);
        }
        assert.deepEqual(errors,[],'No uncaught browser exceptions');
        console.log('PASS '+name+' '+JSON.stringify({viewport:mobile?'390x844':'1366x900',...nav,localSearchMs,offlineChecked:!mobile}));
    } finally {
        if(context) await context.close();
        await browser.close();
    }
}
(async()=>{
    const server=staticServer();
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    try {
        const base='http://127.0.0.1:'+server.address().port+PREFIX;
        await exercise(chromium,'Chromium desktop',false,base);
        await exercise(webkit,'WebKit mobile emulation',true,base);
    } finally { await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{console.error(error);process.exitCode=1;});
