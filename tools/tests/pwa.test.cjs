// Service worker contract test with simulated Cache Storage and network.
async function runPwaTests(source, URLImpl) {
    const assert = (condition, message) => { if (!condition) throw new Error(message); passed++; };
    let passed = 0, online = true;
    const scope = 'https://example.test/QuestionBan/';
    const listeners = {}, storage = new Map(), calls = [];
    const prefix = 'questionban-pwa:' + scope + ':';
    class Reply {
        constructor(text, opts = {}) { this.body = text; this.status = opts.status || 200; this.type = 'basic'; this.url = opts.url || ''; this.headers = { get: () => opts.mime || '' }; }
        clone() { return new Reply(this.body, { status: this.status, url: this.url, mime: this.headers.get() }); }
        async text() { return this.body; }
    }
    const cacheStorage = {
        async open(name) {
            if (!storage.has(name)) storage.set(name, new Map());
            const map = storage.get(name);
            const key = r => typeof r === 'string' ? r : r.url;
            return { match: async r => map.get(key(r)), put: async (r, res) => map.set(key(r), res.clone()),
                keys: async () => [...map.keys()].map(url => ({ url })), delete: async r => map.delete(key(r)) };
        },
        keys: async () => [...storage.keys()],
        delete: async name => storage.delete(name)
    };
    const page = version => ['style.css', 'script.js', 'banks.js', 'database.js', 'pwa.js']
        .map(path => '<script src="' + path + '?v=' + version + '"></script>').join('');
    const bank = 'const questionBank = [{"id":1,"type":"判断题","question":"测试","options":[],"answer":"√"}];';
    let version = 1, failScript = false;
    const network = async url => {
        calls.push(url);
        if (!online) throw new Error('offline');
        if (url === scope + 'index.html') return new Reply(page(version), { mime: 'text/html' });
        if (failScript && url.includes('script.js?v=2')) return new Reply('missing', { status: 404 });
        if (url.includes('database.bad.js')) return new Reply('<html>Error</html>', { mime: 'text/html' });
        if (url.includes('database')) return new Reply(bank);
        return new Reply('asset:' + url);
    };
    let claimed = false, skipped = false;
    const worker = { registration: { scope }, clients: { claim: async () => { claimed = true; } },
        skipWaiting: async () => { skipped = true; }, addEventListener: (name, cb) => { listeners[name] = cb; } };
    new Function('self','caches','fetch','URL','Response','AbortController','setTimeout','clearTimeout', source)(
        worker, cacheStorage, network, URLImpl, Reply, class { constructor(){ this.signal = {}; } abort(){} }, () => 1, () => {});
    async function wait(name, event = {}) {
        let pending; listeners[name]({ ...event, waitUntil: p => { pending = p; } }); await pending;
    }
    async function request(url, mode = 'same-origin', method = 'GET') {
        let reply; listeners.fetch({ request: { url, mode, method }, respondWith: p => { reply = p; } }); return reply ? await reply : undefined;
    }
    async function download(url) {
        let result; await wait('message', { data: { type: 'CACHE_BANK', url }, ports: [{ postMessage: v => { result = v; } }] }); return result;
    }
    await wait('install');
    assert(skipped, 'Installation completes only after shell is cached');
    storage.set('unrelated-cache', new Map());
    storage.set(prefix + 'shell-v2', new Map([[scope + 'backup.js?v=1', new Reply('old backup')], [scope + 'manifest.webmanifest?v=1', new Reply('old manifest')]]));
    storage.set(prefix + 'banks-v1', new Map([[scope + 'database.saved.js?v=1', new Reply(bank)]]));
    await wait('activate');
    assert(claimed && storage.has('unrelated-cache') && !storage.has(prefix + 'shell-v2'), 'Activation removes old shell including removed features, without touching other sites');
    assert(storage.has(prefix + 'banks-v1'), 'Previously downloaded banks preserved');
    assert(!calls.some(url => /backup\.js|manifest\.webmanifest|icon-(192|512)\.png/.test(url)), 'Removed resources not precached');
    online = false;
    assert((await request(scope, 'navigate')).body === page(1), 'Offline navigation serves saved index');
    assert((await request(scope + 'database.js?v=1')).body === bank, 'Default bank available offline');
    assert((await request(scope + 'script.js?v=1')).status === 200, 'Versioned script available offline');
    assert((await request(scope + 'database.other.js?v=1')).status === 503, 'Missing bank returns explicit failure');
    assert(await request(scope + 'umi-ocr', 'same-origin', 'POST') === undefined, 'OCR POST remains network-only');
    assert(await request(scope + 'backup.js?v=1') === undefined && await request(scope + 'manifest.webmanifest?v=1') === undefined, 'Removed resources not served by the worker');
    assert((await request(scope + 'database.saved.js?v=1')).body === bank, 'Previous offline bank still available');
    assert(await request('https://example.test/OtherApp/script.js?v=1') === undefined, 'Other application not intercepted');
    assert(await request('https://another.test/QuestionBan/database.js?v=1') === undefined, 'External host not intercepted');
    online = true;
    assert((await download(scope + 'database.other.js?v=1')).ok, 'Selected bank downloads');
    assert(!(await download(scope + 'database.bad.js?v=1')).ok, 'Invalid bank cannot be marked downloaded');
    assert(!(await download('https://another.test/database.js?v=1')).ok, 'External download rejected');
    online = false;
    assert((await request(scope + 'database.other.js?v=1')).body === bank, 'Downloaded bank available offline');
    assert((await request(scope + 'database.other.js?v=2')).status === 503, 'No silent cross-version fallback');
    online = true; version = 2; failScript = true;
    assert((await request(scope, 'navigate')).body === page(1), 'Incomplete update preserves previous complete shell');
    failScript = false;
    assert((await request(scope, 'navigate')).body === page(2), 'Complete update becomes active');
    online = false;
    assert((await request(scope, 'navigate')).body === page(2), 'New complete shell available offline');
    assert((await request(scope + 'script.js?v=2')).status === 200, 'Updated script cached before HTML switches');
    return passed;
}
module.exports = runPwaTests;
if (require.main === module) {
    const fs = require('node:fs'), path = require('node:path');
    runPwaTests(fs.readFileSync(path.resolve(__dirname, '../../sw.js'), 'utf8'), URL).then(n => {
        console.log('PASS: ' + n + ' service worker assertions');
    }).catch(err => { console.error(err); process.exitCode = 1; });
}
