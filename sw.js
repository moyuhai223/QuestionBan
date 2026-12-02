/* QuestionBan PWA: only intercept this app's root resources. */
'use strict';
const ROOT = new URL('./', self.registration.scope);
const PREFIX = 'questionban-pwa:' + ROOT.href + ':';
const SHELL = PREFIX + 'shell-v2';
const BANKS = PREFIX + 'banks-v1';
const INDEX = new URL('index.html', ROOT).href;
const STATIC = new Set(['style.css', 'script.js', 'banks.js', 'database.js', 'pwa.js', 'backup.js', 'manifest.webmanifest', 'assets/icon-192.png', 'assets/icon-512.png']);
const REQUIRED = ['style.css', 'script.js', 'banks.js', 'database.js', 'pwa.js', 'backup.js', 'manifest.webmanifest'];

function relativePath(url) {
    if (url.origin !== ROOT.origin || !url.pathname.startsWith(ROOT.pathname)) return null;
    return url.pathname.slice(ROOT.pathname.length);
}
function isBank(path) { return typeof path === 'string' && /^database[^/]*\.js$/i.test(path); }
function isNavigation(path, request) { return request.mode === 'navigate' && (path === '' || path === 'index.html'); }
function shellUrls(markup) {
    const found = new Map();
    const attr = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
    let match;
    while ((match = attr.exec(markup))) {
        try {
            const url = new URL(match[1], ROOT);
            const path = relativePath(url);
            if (STATIC.has(path)) found.set(path, url.href);
        } catch (_) {}
    }
    for (const path of REQUIRED) if (!found.has(path)) throw new Error('Incomplete application shell: ' + path);
    for (const path of ['assets/icon-192.png', 'assets/icon-512.png']) found.set(path, new URL(path, ROOT).href);
    return [...found.values()];
}
async function network(url, timeout = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try { return await fetch(url, { cache: 'no-cache', signal: controller.signal }); }
    finally { clearTimeout(timer); }
}
function usable(response) {
    return response && response.status === 200 && response.type !== 'opaque'
        && (!response.url || new URL(response.url).origin === ROOT.origin);
}
async function validBank(response) {
    if (!usable(response)) return false;
    try {
        const text = await response.clone().text();
        const start = text.match(/\bquestionBank\s*=\s*\[/);
        if (!start) return false;
        const arr = JSON.parse(text.slice(start.index + start[0].lastIndexOf('['), text.lastIndexOf(']') + 1));
        const ids = new Set();
        return Array.isArray(arr) && arr.length > 0 && arr.every(q => {
            if (!q || !Number.isSafeInteger(q.id) || ids.has(q.id) ||
                !['单选题', '多选题', '判断题'].includes(q.type) ||
                typeof q.question !== 'string' || typeof q.answer !== 'string' ||
                !Array.isArray(q.options) || !q.options.every(o => typeof o === 'string')) return false;
            ids.add(q.id);
            return true;
        });
    } catch (_) { return false; }
}
async function validAsset(response, path) {
    if (!usable(response)) return false;
    if (isBank(path)) return validBank(response);
    return !/text\/html/i.test(response.headers.get('Content-Type') || '');
}
// Preserve one previous version of each asset/bank to limit growth without discarding the active release.
async function pruneVersions(cache, currentUrl) {
    const path = new URL(currentUrl).pathname;
    const old = (await cache.keys()).filter(r => new URL(r.url).pathname === path && r.url !== currentUrl);
    for (const request of old.slice(0, Math.max(0, old.length - 1))) await cache.delete(request);
}
async function ensureAsset(cache, url) {
    const existing = await cache.match(url);
    if (existing) return;
    const response = await network(url);
    if (!await validAsset(response, relativePath(new URL(url)))) throw new Error('Asset unavailable');
    await cache.put(url, response);
}
async function refreshShell(page) {
    if (!usable(page)) throw new Error('Application unavailable');
    const urls = shellUrls(await page.clone().text());
    const cache = await caches.open(SHELL);
    // Never replace the saved HTML until all its exact asset versions have been saved.
    await Promise.all(urls.map(url => ensureAsset(cache, url)));
    await cache.put(INDEX, page.clone());
    // Cache cleanup is best-effort and must not prevent navigation.
    await Promise.all(urls.map(url => pruneVersions(cache, url).catch(() => {})));
}
async function navigate() {
    let page;
    try {
        page = await network(INDEX, 5000);
        await refreshShell(page);
        return page;
    } catch (_) {
        try {
            const saved = await (await caches.open(SHELL)).match(INDEX);
            if (saved) return saved;
        } catch (_) {}
        if (usable(page)) return page;
        return new Response('QuestionBan 暂无离线缓存，请联网后重新打开。', {
            status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
    }
}
async function loadAsset(url, path, requireCache = false) {
    const cacheName = STATIC.has(path) ? SHELL : BANKS;
    let cache;
    try {
        cache = await caches.open(cacheName);
        const saved = await cache.match(url);
        if (saved) return saved;
    } catch (_) { if (requireCache) throw new Error('Cache unavailable'); }
    let response;
    try {
        response = await network(url);
        if (await validAsset(response, path)) {
            if (cache) {
                try {
                    await cache.put(url, response.clone());
                    await pruneVersions(cache, url).catch(() => {});
                    return response;
                } catch (_) { if (requireCache) throw new Error('Cache write failed'); }
            }
            if (!requireCache) return response;
        }
    } catch (_) {}
    if (requireCache) throw new Error('Unable to download bank');
    return response || new Response('Offline resource not downloaded', { status: 503 });
}

self.addEventListener('install', event => {
    event.waitUntil((async () => {
        await refreshShell(await network(INDEX));
        await self.skipWaiting();
    })());
});
self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.filter(key => key.startsWith(PREFIX + 'shell-') && key !== SHELL).map(key => caches.delete(key)));
        await self.clients.claim();
    })());
});
self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return; // OCR POST and all other writes are network-only.
    const url = new URL(event.request.url);
    const path = relativePath(url);
    if (isNavigation(path, event.request)) {
        event.respondWith(navigate());
    } else if (STATIC.has(path) || isBank(path)) {
        // Exact URL (including version query) only, never return another bank/version.
        event.respondWith(loadAsset(url.href, path));
    }
});
self.addEventListener('message', event => {
    if (!event.data || event.data.type !== 'CACHE_BANK' || !event.ports[0]) return;
    const port = event.ports[0];
    event.waitUntil((async () => {
        try {
            const url = new URL(event.data.url, ROOT);
            const path = relativePath(url);
            if (!isBank(path) || !url.searchParams.get('v')) throw new Error('Invalid bank URL');
            await loadAsset(url.href, path, true);
            port.postMessage({ ok: true });
        } catch (_) { port.postMessage({ ok: false }); }
    })());
});
