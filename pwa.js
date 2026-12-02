/* Offline UI kept separate from the existing search/practice logic. */
document.addEventListener('DOMContentLoaded', () => {
    const panel = document.getElementById('offlineControls');
    const status = document.getElementById('offlineStatus');
    const download = document.getElementById('offlineBankBtn');
    const install = document.getElementById('installAppBtn');
    const bank = document.getElementById('bankSelect');
    if (!panel || !bank || !('serviceWorker' in navigator) || !window.isSecureContext || !window.caches) return;
    panel.hidden = false;
    const root = new URL('./', location.href);
    const prefix = 'questionban-pwa:' + root.href + ':';
    let registration, busy = false, installPrompt, revision = 0;
    const bankUrl = () => {
        const file = bank.dataset.bankFile;
        if (!file || !/^database[^/]*\.js$/i.test(file)) return null;
        const version = typeof QB_BANK_VER !== 'undefined' ? QB_BANK_VER : '1';
        return new URL(file + '?v=' + encodeURIComponent(version), root).href;
    };
    async function refresh(message = '') {
        const current = ++revision;
        const url = bankUrl();
        const online = navigator.onLine !== false;
        download.disabled = busy || !online || !url || bank.disabled || !registration || !registration.active;
        let saved = false;
        if (url) {
            try {
                const names = (await caches.keys()).filter(name => name.startsWith(prefix));
                for (const name of names) {
                    if (await caches.match(url, { cacheName: name })) { saved = true; break; }
                }
            } catch (_) {}
        }
        if (current !== revision) return;
        download.textContent = saved ? '当前题库已下载' : '下载当前题库';
        if (saved) download.disabled = true;
        status.textContent = message || (online ? '在线' : '离线') + ' · ' +
            (saved ? '当前版本题库可离线使用' : '当前版本题库尚未下载') +
            (!online ? '；拍照搜题需要联网' : '');
    }
    window.addEventListener('online', () => refresh());
    window.addEventListener('offline', () => refresh());
    if (typeof MutationObserver === 'function') new MutationObserver(() => refresh())
        .observe(bank, { attributes: true, attributeFilter: ['data-bank-file', 'disabled'] });
    bank.addEventListener('change', () => refresh());
    navigator.serviceWorker.addEventListener('controllerchange', () => refresh());
    navigator.serviceWorker.register('./sw.js', { scope: './' }).then(reg => {
        registration = reg;
        const observe = worker => { if (worker) worker.addEventListener('statechange', () => refresh()); };
        observe(reg.installing);
        reg.addEventListener('updatefound', () => observe(reg.installing));
        refresh();
    }).catch(() => {
        status.textContent = '离线应用初始化失败；在线查询仍可使用。';
    });
    download.addEventListener('click', async () => {
        const url = bankUrl();
        if (!url || busy || bank.disabled || !registration || !registration.active || navigator.onLine === false) return;
        busy = true;
        download.disabled = true;
        status.textContent = '正在下载题库…';
        let result = '题库下载失败，请检查网络或浏览器存储空间。';
        try {
            const channel = new MessageChannel();
            const ok = await new Promise(resolve => {
                const timer = setTimeout(() => { channel.port1.close(); resolve(false); }, 15000);
                channel.port1.onmessage = e => {
                    clearTimeout(timer);
                    channel.port1.close();
                    resolve(!!(e.data && e.data.ok));
                };
                registration.active.postMessage({ type: 'CACHE_BANK', url }, [channel.port2]);
            });
            if (ok) result = '题库下载完成，可断网查询与练习。';
        } catch (_) {}
        finally { busy = false; refresh(result); }
    });
    window.addEventListener('beforeinstallprompt', event => {
        event.preventDefault();
        installPrompt = event;
        install.hidden = false;
    });
    install.addEventListener('click', async () => {
        if (!installPrompt) return;
        const prompt = installPrompt;
        installPrompt = null;
        install.hidden = true;
        try { await prompt.prompt(); } catch (_) {}
    });
    window.addEventListener('appinstalled', () => { installPrompt = null; install.hidden = true; });
    refresh();
});
