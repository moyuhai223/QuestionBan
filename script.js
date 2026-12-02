// script.js - 最终功能完整版 (修正初始加载逻辑)

document.addEventListener('DOMContentLoaded', () => {

    // --- 本地存储封装 ---
    // 浏览器「阻止所有 Cookie」或部分隐私模式下，访问 localStorage 会直接抛 SecurityError。
    // 之前裸调 getItem 会在初始化最前面抛错，导致整个回调中断、页面完全不可用。
    const LS = {
        get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
        set(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
    };
    // 探测一次可用性：不可用时后续在题库信息条上提示「错题本无法保存」
    const storageOK = (() => {
        try { localStorage.setItem('__qb_probe__', '1'); localStorage.removeItem('__qb_probe__'); return true; }
        catch (e) { return false; }
    })();

    // --- 模糊匹配助手（用于拍照识别后在题库中找题）---
    // 只保留中文/字母/数字，去掉标点与空格，抵消 OCR 的标点误差
    const normText = (s) => (s || '').toLowerCase().replace(/[^0-9a-z一-鿿]/g, '');
    const bigrams = (s) => {
        const set = new Set();
        if (s.length === 1) set.add(s);
        for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
        return set;
    };
    const dice = (a, b) => {
        if (!a.size || !b.size) return 0;
        let inter = 0;
        for (const x of a) if (b.has(x)) inter++;
        return (2 * inter) / (a.size + b.size);
    };

    // 最长公共子串长度（连续命中的字数），顺序敏感、精度高，但对中间错字敏感
    const lcsLen = (a, b) => {
        const m = a.length, n = b.length;
        if (!m || !n) return 0;
        let prev = new Uint16Array(n + 1);
        let cur = new Uint16Array(n + 1);
        let best = 0;
        for (let i = 1; i <= m; i++) {
            const ci = a.charCodeAt(i - 1);
            for (let j = 1; j <= n; j++) {
                cur[j] = (ci === b.charCodeAt(j - 1)) ? prev[j - 1] + 1 : 0;
                if (cur[j] > best) best = cur[j];
            }
            const t = prev; prev = cur; cur = t;
        }
        return best;
    };
    // 三元组（连续3字）集合 + 交集计数：不计位置，OCR 散落错字只丢局部，鲁棒性强
    const trigrams = (s) => {
        const set = new Set();
        if (s.length < 3) { if (s) set.add(s); return set; }
        for (let i = 0; i + 3 <= s.length; i++) set.add(s.slice(i, i + 3));
        return set;
    };
    const interCount = (a, b) => { let c = 0; for (const x of a) if (b.has(x)) c++; return c; };

    // --- 题库引用（可切换）与索引构建 ---
    // QB 为当前生效题库；首值取 database.js 直接载入的 questionBank（默认库，首屏免等待）。
    let QB = (typeof questionBank !== 'undefined' && Array.isArray(questionBank)) ? questionBank : [];
    // 只建搜索必需的索引。bigram/trigram 改按需构建（见 stemTrigrams / normBigrams）：
    // 这两份集合占内存最多，而普通关键词搜索完全用不到，只有拍照搜题才需要。
    const buildIndexes = (arr) => {
        arr.forEach(q => {
            if (q._indexed) return;                        // 幂等：重复调用不再白算一遍
            const optionsText = q.options.join(' ');
            q.searchableText = (q.question + ' ' + optionsText).toLowerCase();
            q._normStem = normText(q.question);            // 仅题干（主匹配键，排除选项干扰）
            q._norm = normText(q.searchableText);          // 题干+选项（并列时的次判据）
            q._indexed = true;
        });
    };
    buildIndexes(QB);

    const stemTrigrams = (q) => q._stg || (q._stg = trigrams(q._normStem));
    const normBigrams = (q) => q._bg || (q._bg = bigrams(q._norm));

    // 用识别出的文字在题库里精确定位题目。综合评分：
    //   tgHit  = 题干三元组在 OCR 里命中数（主判据，抗散落错字、不计位置）
    //   lcs    = 与题干的最长连续命中（加权提升精度，区分“仅共享开头套话”的沾边题）
    // 题号/选项/单选圈(○)等干扰：○等符号已被 normText 滤除；题号前缀在此剥离；
    // 用“题干自身三元组的命中比例”度量，分母是题干，不受截图里选项/界面文字稀释。
    // scope：限定题型；传 null 表示全库搜（当前题型没命中时退一步用，避免“拍判断题却停在单选 tab”直接失败）
    const matchByText = (ocrText, topN = 8, scope = currentFilterType) => {
        const raw = (ocrText || '').replace(/^\s*\d{1,3}\s*[.．、]\s*/, '');  // 去掉考试题号"46."
        const q = normText(raw).slice(0, 240);
        if (q.length < 2) return [];
        const qbg = bigrams(q);
        const qtg = trigrams(q);
        // 阶段1：用便宜的 trigram 命中数粗筛 top-40（真匹配的题干三元组几乎全中，必在其中）
        const rough = (scope ? QB.filter(x => x.type === scope) : QB)
            .map(x => ({ x, tgHit: interCount(stemTrigrams(x), qtg) }))
            .filter(s => s.tgHit > 0)
            .sort((a, b) => b.tgHit - a.tgHit)
            .slice(0, 40);
        // 阶段2：只对候选跑较贵的 LCS，算综合分（排名规则与全量一致）
        const scored = rough
            .map(s => {
                const lcs = lcsLen(q, s.x._normStem);
                return { x: s.x, lcs, score: s.tgHit + 0.3 * lcs, d: dice(qbg, normBigrams(s.x)) };
            })
            .filter(s => s.score >= 4)                   // 几乎不相关的直接排除
            .sort((p, n) => (n.score - p.score) || (n.lcs - p.lcs) || (n.d - p.d));
        if (!scored.length) return [];
        // 有明显赢家时收紧：只留与最佳分接近的，丢掉仅共享开头套话的“沾边”题
        const cut = scored[0].score * 0.5;
        return scored.filter(s => s.score >= cut).slice(0, topN).map(s => s.x);
    };

    // --- 获取页面元素 ---
    const searchInput = document.getElementById('searchInput');
    const resultsList = document.getElementById('resultsList');
    const detailsContent = document.getElementById('detailsContent');
    const clearButton = document.getElementById('clearButton');
    const filterButtons = document.querySelectorAll('.filter-btn');
    const toggleViewBtn = document.getElementById('toggleViewBtn');
    const viewportMeta = document.querySelector('meta[name="viewport"]');
    const header = document.querySelector('.header');
    const ocrBtn = document.getElementById('ocrBtn');
    const ocrFile = document.getElementById('ocrFile');
    const ocrStatus = document.getElementById('ocrStatus');
    const searchScope = document.getElementById('searchScope');
    const searchStatus = document.getElementById('searchStatus');
    const setSearchStatus = (message = '') => { searchStatus.textContent = message; };
    let searchRevision = 0;
    const invalidateSearch = () => ++searchRevision;
    const isSearchCurrent = (revision) => revision === searchRevision && appMode === 'search';

    // --- 状态变量 ---
    let currentFilterType = ''; // 空字符串表示全部题型
    let isDesktopView = false;
    let appMode = 'search';                       // 'search' | 'practice'
    // 练习模式状态
    let practiceList = [], practiceIndex = 0;
    const practiceState = Object.create(null); // id -> { picked, correct }
    const practiceDrafts = Object.create(null); // 多选题未提交的选择
    let searchFilterType = ''; // 查询筛选与练习筛选独立
    let sess = { answered: 0, correct: 0 };
    // 题库选择 + 按题库隔离的错题本（不同题库题号都从 1 起，必须分键存）
    // bankList 由 tools/build_banks.py 扫描 database*.js 自动生成（banks.js）。
    // 这里再兜一层：banks.js 缺失/为空时也要能用默认库，不能把下拉框留空。
    const BANK_KEY = 'qb_bank_v1';
    const bankList = (typeof QB_BANKS !== 'undefined' && Array.isArray(QB_BANKS)) ? QB_BANKS.slice() : [];
    if (!bankList.length) {
        bankList.push({
            id: 'default',
            file: 'database.js',
            name: (typeof questionBankName !== 'undefined') ? questionBankName : '默认题库'
        });
    }
    const defaultBankId = (typeof QB_DEFAULT_BANK !== 'undefined' && bankList.some(b => b.id === QB_DEFAULT_BANK))
        ? QB_DEFAULT_BANK
        : bankList[0].id;
    const bankExists = (id) => bankList.some(b => b.id === id);
    const savedBankId = LS.get(BANK_KEY);
    const initialBankId = bankExists(savedBankId) ? savedBankId : defaultBankId;
    // 当前 ID 必须对应已经生效的 QB，不能在异步加载完成前指向其他题库。
    let currentBankId = defaultBankId;
    const wrongKeyFor = (id) => 'qb_wrong_v1__' + id;
    let wrongSet = new Set();
    const loadWrong = (id) => {
        try { wrongSet = new Set(JSON.parse(LS.get(wrongKeyFor(id), '[]'))); }
        catch (e) { wrongSet = new Set(); }
    };
    loadWrong(currentBankId);
    // 导入只更新已保存的错题集合，不打断正在进行的练习。
    document.addEventListener('questionban:backup-restored', () => loadWrong(currentBankId));

    // --- 事件监听 ---
    toggleViewBtn.addEventListener('click', () => {
        isDesktopView = !isDesktopView;
        if (isDesktopView) {
            viewportMeta.setAttribute('content', 'width=1200');
            toggleViewBtn.innerHTML = '📱';
            toggleViewBtn.title = '切换到移动视图';
        } else {
            viewportMeta.setAttribute('content', 'width=device-width, initial-scale=1.0');
            toggleViewBtn.innerHTML = '💻';
            toggleViewBtn.title = '切换到桌面视图';
        }
    });

    // 清理浏览器缓存并强制拉取最新版本（不动错题本等本地数据）
    const clearCacheBtn = document.getElementById('clearCacheBtn');
    if (clearCacheBtn) {
        clearCacheBtn.addEventListener('click', async () => {
            if (navigator.onLine === false) { alert('请联网后清理缓存，避免无法重新打开应用。'); return; }
            clearCacheBtn.disabled = true;
            clearCacheBtn.innerHTML = '⏳';
            try {
                const scope = new URL('./', location.href).href;
                if ('serviceWorker' in navigator) {
                    const regs = await navigator.serviceWorker.getRegistrations();
                    await Promise.all(regs.filter(r => r.scope === scope).map(r => r.unregister()));
                }
                if (window.caches && caches.keys) {
                    const keys = await caches.keys();
                    await Promise.all(keys.filter(k => k.startsWith('questionban-pwa:' + scope + ':')).map(k => caches.delete(k)));
                }
            } catch (e) { /* 忽略，继续强制刷新 */ }
            // 加一次性参数绕过缓存，重新拉取最新页面与资源
            location.replace(location.origin + location.pathname + '?_=' + Date.now());
        });
    }

    // 只切换题型状态与按钮高亮，不触发搜索（拍照搜题自动切题型时用）
    const setFilterType = (type) => {
        currentFilterType = type;
        filterButtons.forEach(btn => {
            const on = btn.dataset.type === type;
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
    };

    filterButtons.forEach(button => {
        button.addEventListener('click', () => {
            if (header) {
                header.classList.add('hidden');
            }
            if (button.dataset.type === currentFilterType) return;
            setFilterType(button.dataset.type);
            if (appMode === 'practice') resumePractice(false); // 每个题库/题型独立续练
            else performSearch();
        });
    });

    clearButton.addEventListener('click', () => {
        searchInput.value = '';
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        searchInput.focus();
        if (header) {
            header.classList.remove('hidden');
        }
    });

    // ↑↓ 选择搜索结果：只在查询视图、且列表有结果时接管。
    // 之前无条件 preventDefault，导致整页无法用方向键滚动、练习模式误触、
    // 焦点在题库下拉框时也改不了选项。
    document.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        if (appMode !== 'search') return;
        const t = event.target;
        if (t && t !== searchInput && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
        const items = resultsList.querySelectorAll('li[data-id]');
        if (items.length === 0) return;              // 没结果就别抢方向键
        event.preventDefault();
        const currentSelected = resultsList.querySelector('li.selected');
        let nextIndex = 0;
        if (currentSelected) {
            const currentIndex = Array.from(items).indexOf(currentSelected);
            if (event.key === 'ArrowDown' && currentIndex < items.length - 1) {
                nextIndex = currentIndex + 1;
            } else if (event.key === 'ArrowUp' && currentIndex > 0) {
                nextIndex = currentIndex - 1;
            } else {
                nextIndex = currentIndex;
            }
        }
        showDetails(items[nextIndex].dataset.id);
    });

    const debounce = (func, delay) => {
        let timeoutId;
        return (...args) => {
            clearTimeout(timeoutId);
            setTimeout(() => func.apply(this, args), delay);
        };
    };

    // --- 核心功能函数 ---
    const RESULT_LIMIT = 100;          // 单次渲染上限：关键词过宽时（如"的"命中 474 条）避免卡顿
    let currentTokens = [];            // 当前搜索词，用于结果列表高亮
    let selectedLi = null;             // 当前选中项，避免每次全量遍历清 class
    const visibleResults = new Map(); // 渲染序号 -> { q, bankId, bankName, li }，不使用跨库重复题号
    const resultsHeading = document.querySelector('.results-panel h2');

    const esc = (s) => String(s).replace(/[&<>"']/g,
        c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    // 在纯文本上算出命中区间，再分段转义拼接：这样高亮标记不会被 HTML 实体破坏
    const highlight = (text, tokens) => {
        const src = String(text);
        if (!tokens || !tokens.length) return esc(src);
        const lower = src.toLowerCase();
        const ranges = [];
        tokens.forEach(tk => {
            let i = 0;
            while ((i = lower.indexOf(tk, i)) !== -1) { ranges.push([i, i + tk.length]); i += tk.length; }
        });
        if (!ranges.length) return esc(src);
        ranges.sort((a, b) => a[0] - b[0]);
        const merged = [];
        for (const r of ranges) {
            const last = merged[merged.length - 1];
            if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
            else merged.push([r[0], r[1]]);
        }
        let out = '', pos = 0;
        merged.forEach(([s, e]) => {
            out += esc(src.slice(pos, s)) + '<mark>' + esc(src.slice(s, e)) + '</mark>';
            pos = e;
        });
        return out + esc(src.slice(pos));
    };

    const setHeading = (n) => {
        if (resultsHeading) resultsHeading.textContent = (typeof n === 'number') ? '搜索结果（' + n + '）' : '搜索结果';
    };

    const showPlaceholder = (listMsg, detailMsg) => {
        selectedLi = null;
        visibleResults.clear();
        resultsList.innerHTML = '<li class="placeholder" role="presentation">' + esc(listMsg) + '</li>';
        detailsContent.innerHTML = '<p class="placeholder">' + esc(detailMsg) + '</p>';
    };

    const entriesForBank = (arr, bankId, bankName, type, tokens) => arr
        .filter(q => (!type || q.type === type) && tokens.every(t => q.searchableText.includes(t)))
        .map(q => ({ q, bankId, bankName }));

    const performSearch = async () => {
        const revision = invalidateSearch();
        if (appMode !== 'search') return;
        setSearchStatus();
        setOcrStatus('');
        const raw = searchInput.value.trim().toLowerCase();
        if (!raw) {
            currentTokens = [];
            setHeading();
            showPlaceholder('请在上方输入关键词开始搜索...', '输入关键词后，结果将在此显示。');
            return;
        }
        const tokens = [...new Set(raw.split(/\s+/).filter(Boolean))];
        const type = currentFilterType;
        const bankId = currentBankId;
        currentTokens = tokens;

        if (searchScope.value !== 'all') {
            displayResults(entriesForBank(QB, bankId, bankNameOf(bankId), type, tokens));
            return;
        }

        const banks = bankList.slice();
        setHeading();
        showPlaceholder('正在搜索全部已注册题库…', '正在加载题库，请稍候。');
        setSearchStatus('正在搜索 ' + banks.length + ' 个题库…');
        const results = [];
        const failed = [];
        let loaded = 0;
        // 分批加载，复用缓存和共享中的请求；过时的查询不再安排后续批次。
        for (let offset = 0; offset < banks.length; offset += 3) {
            if (!isSearchCurrent(revision)) return;
            const group = await Promise.all(banks.slice(offset, offset + 3).map(async meta => {
                try {
                    const got = await getBank(meta);
                    return { meta, got };
                } catch (error) {
                    return { meta, error };
                }
            }));
            if (!isSearchCurrent(revision)) return;
            for (const item of group) {
                if (!item.got) {
                    failed.push(bankNameOf(item.meta.id));
                    continue;
                }
                loaded++;
                results.push(...entriesForBank(item.got.arr, item.meta.id, bankNameOf(item.meta.id), type, tokens));
            }
        }

        // 先展示命中题干较多的结果，再优先当前库；保留不同题库的重复题目以便比较答案。
        const ranked = results.map((entry, order) => ({
            entry, order,
            stemHits: tokens.reduce((n, t) => n + Number(entry.q.question.toLowerCase().includes(t)), 0)
        })).sort((a, b) => b.stemHits - a.stemHits
            || Number(b.entry.bankId === bankId) - Number(a.entry.bankId === bankId)
            || a.order - b.order).map(x => x.entry);
        if (!isSearchCurrent(revision)) return;
        if (!loaded) {
            setHeading();
            showPlaceholder('未能加载题库，请检查网络后重试。', '没有可用于本次搜索的数据。');
        } else {
            displayResults(ranked);
        }
        setSearchStatus('已搜索 ' + loaded + '/' + banks.length + ' 个题库'
            + (failed.length ? '；以下题库加载失败（结果可能不完整）：' + failed.join('、') : '。'));
    };

    // 关键词只命中选项、没命中题干时，补一段命中的选项原文，
    // 否则用户看到一条没有任何高亮的结果，不知道为什么会匹配上
    const optionSnippet = (q, tokens) => {
        if (!tokens || !tokens.length) return null;
        const stem = q.question.toLowerCase();
        if (tokens.some(t => stem.includes(t))) return null;
        for (const opt of q.options) {
            if (tokens.some(t => opt.toLowerCase().includes(t))) return opt;
        }
        return null;
    };

    // 批量渲染：DocumentFragment 一次插入 + 事件委托（监听在下方统一挂一次），
    // 超量时截断并提示，避免几百个节点逐个 append 反复触发布局。
    const displayResults = (results) => {
        selectedLi = null;
        visibleResults.clear();
        resultsList.textContent = '';
        if (results.length === 0) {
            setHeading(0);
            showPlaceholder('未找到相关题目。', '请尝试其他关键词或分类。');
            return;
        }
        setHeading(results.length);
        const shown = results.slice(0, RESULT_LIMIT);
        const frag = document.createDocumentFragment();
        shown.forEach((entry, index) => {
            const { q, bankName } = entry;
            const li = document.createElement('li');
            li.dataset.id = String(index);
            visibleResults.set(li.dataset.id, { ...entry, li });
            li.setAttribute('role', 'option');
            li.setAttribute('aria-selected', 'false');
            const tail = q.question.length > 50 ? '…' : '';
            let html = '[' + esc(q.type) + '] ' + highlight(q.question.slice(0, 50), currentTokens) + tail;
            const snip = optionSnippet(q, currentTokens);
            if (snip) html += '<span class="hit-opt">　↳ ' + highlight(snip.slice(0, 46), currentTokens) + '</span>';
            if (searchScope.value === 'all') html += '<span class="result-source">' + esc(bankName) + '</span>';
            li.innerHTML = html;
            frag.appendChild(li);
        });
        if (results.length > RESULT_LIMIT) {
            const more = document.createElement('li');
            more.className = 'placeholder';
            more.setAttribute('role', 'presentation');
            more.textContent = '仅显示前 ' + RESULT_LIMIT + ' 条，共 ' + results.length + ' 条 —— 请补充关键词缩小范围';
            frag.appendChild(more);
        }
        resultsList.appendChild(frag);      // 一次性插入，只触发一次布局
        showDetails('0');
    };

    const showDetails = (questionId) => {
        const entry = visibleResults.get(String(questionId));
        if (!entry) return;
        const currentListItem = entry.li;
        if (selectedLi && selectedLi !== currentListItem) {
            selectedLi.classList.remove('selected');
            selectedLi.setAttribute('aria-selected', 'false');
        }
        if (currentListItem) {
            currentListItem.classList.add('selected');
            currentListItem.setAttribute('aria-selected', 'true');
            selectedLi = currentListItem;
            currentListItem.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        const question = entry.q;
        let detailsHtml = `<div class="result-source">题库：${esc(entry.bankName)} · ${esc(question.type)}</div><div class="question-text">${esc(question.question)}</div>`;
        if (question.options && question.options.length > 0) {
            detailsHtml += '<ul class="options-list">';
            question.options.forEach(option => {
                const optionLetter = option.trim().charAt(0);
                if (question.answer.includes(optionLetter)) {
                    detailsHtml += `<li class="correct-answer">${esc(option)}</li>`;
                } else {
                    detailsHtml += `<li>${esc(option)}</li>`;
                }
            });
            detailsHtml += '</ul>';
        }
        // 答案和选项始终视为文本；只有本程序生成的 <br> 是 HTML。
        const { type, answer, options } = question;
        let formattedAnswer = esc(answer);
        if (type === '单选题') {
            const selected = options.find(opt => opt.trim().charAt(0) === answer);
            if (selected) formattedAnswer = esc(selected);
        } else if (type === '多选题') {
            const selected = options.filter(opt => answer.includes(opt.trim().charAt(0)));
            if (selected.length) formattedAnswer = selected.map(esc).join('<br>');
        }
        detailsHtml += '<div class="answer"><strong>答案：</strong> ' + formattedAnswer + '</div>';
        detailsContent.innerHTML = detailsHtml;
    };

    // 事件委托：一个监听覆盖全部结果项，替代过去「每项一个闭包」
    resultsList.addEventListener('click', (e) => {
        const li = e.target.closest('li[data-id]');
        if (li) showDetails(li.dataset.id);
    });

    // --- 拍照搜题（OCR）：调用服务端 RapidOCR；后端不存在/失败则提示手动搜索 ---
    const setOcrStatus = (msg) => {
        ocrStatus.textContent = msg || '';
        ocrStatus.style.display = msg ? 'block' : 'none';
    };

    // 服务端高精度 OCR（本地 Umi-OCR 或服务器上的 RapidOCR/PaddleOCR）。
    // 浏览器只请求同源的 /umi-ocr：本地由 ocr_server.py 代理，线上由反代到 127.0.0.1:1224。
    const blobToBase64 = (blob) => new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
        fr.onerror = () => reject(new Error('读图失败'));
        fr.readAsDataURL(blob);
    });
    // 上传前把大照片缩到长边 ≤1600 的 JPEG（自适应质量、体积封顶 ~380KB）：
    // 高像素拍照绝不原图上传，省流量、避免超出反代上限、并加速识别。
    const shrinkForUpload = (file) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(img.src);
            const maxSide = 1600;
            const longSide = Math.max(img.naturalWidth, img.naturalHeight) || 1;
            const scale = longSide > maxSide ? maxSide / longSide : 1;
            const w = Math.max(1, Math.round(img.naturalWidth * scale));
            const h = Math.max(1, Math.round(img.naturalHeight * scale));
            const cv = document.createElement('canvas');
            cv.width = w; cv.height = h;
            cv.getContext('2d').drawImage(img, 0, 0, w, h);
            const toBlob = (q) => new Promise(r => cv.toBlob(r, 'image/jpeg', q));
            (async () => {
                let blob = await toBlob(0.82);
                if (blob && blob.size > 380 * 1024) blob = await toBlob(0.6);   // 细节多的真照片再压一档
                blob ? resolve(blob) : reject(new Error('压缩失败'));
            })();
        };
        img.onerror = () => reject(new Error('图片读取失败'));
        img.src = URL.createObjectURL(file);
    });
    const umiOcr = async (file) => {
        const blob = await shrinkForUpload(file);
        setOcrStatus('已压缩至约 ' + Math.round(blob.size / 1024) + ' KB，上传识别中…');
        const b64 = await blobToBase64(blob);
        // 必须有超时：反代挂了但连接不断时，没有 abort 会让按钮一直处于禁用状态
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20000);
        let resp;
        try {
            resp = await fetch('/umi-ocr', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ base64: b64 }),
                signal: ctrl.signal
            });
        } catch (e) {
            throw new Error(e && e.name === 'AbortError' ? '识别超时（20 秒）' : '网络异常');
        } finally {
            clearTimeout(timer);
        }
        if (!resp.ok) throw new Error('后端 ' + resp.status);
        const j = await resp.json();
        if (j.code === 100) {
            return typeof j.data === 'string'
                ? j.data
                : (Array.isArray(j.data) ? j.data.map(x => x.text).join('\n') : '');
        }
        if (j.code === 101) return '';               // 未识别到文字
        throw new Error('OCR code ' + j.code);
    };

    if (ocrBtn && ocrFile) {
        ocrBtn.addEventListener('click', () => {
            if (navigator.onLine === false) { setOcrStatus('拍照搜题需要网络和 OCR 服务；离线时请使用关键词搜索。'); return; }
            ocrFile.click();
        });

        ocrFile.addEventListener('change', async (event) => {
            const file = event.target.files && event.target.files[0];
            ocrFile.value = '';                       // 允许重复选同一张图
            if (!file) return;
            if (appMode !== 'search') return;
            ocrBtn.disabled = true;
            const revision = invalidateSearch();
            // OCR 匹配器仍按当前库工作，不让跨库关键词搜索的状态产生误导。
            searchScope.value = 'current';
            setSearchStatus('拍照搜题范围：当前题库。');
            currentTokens = [];
            const manualTip = '请直接在上方输入框手动输入题目关键词搜索。';
            try {
                let text;
                try {
                    setOcrStatus('正在调用服务端 OCR 识别…');
                    text = await umiOcr(file);
                    if (!isSearchCurrent(revision)) return;
                } catch (e) {
                    if (!isSearchCurrent(revision)) return;
                    // 后端不存在 / 调用失败：不再本地识别，提示手动搜索
                    setOcrStatus('⚠️ OCR 服务不可用（' + (e && e.message ? e.message : e) + '）。' + manualTip);
                    displayResults([]);
                    return;
                }
                const shown = normText(text);
                if (shown.length < 4) {
                    setOcrStatus('没识别到足够文字。' + manualTip);
                    displayResults([]);
                    return;
                }
                // 先在当前题型里找；找不到就全库再找一次（用户很可能停在「单选」却拍了判断题）
                let matches = matchByText(text, 8, currentFilterType);
                let autoSwitched = false;
                if (!matches.length) {
                    matches = matchByText(text, 8, null);
                    if (matches.length) {
                        autoSwitched = true;
                        setFilterType(matches[0].type);
                    }
                }
                if (!matches.length) {
                    setOcrStatus('识别为「' + shown.slice(0, 24) + (shown.length > 24 ? '…' : '') + '」，题库未匹配到。' + manualTip);
                    displayResults([]);
                    return;
                }
                if (header) header.classList.add('hidden');
                setOcrStatus('［服务端OCR］识别：' + shown.slice(0, 46) + (shown.length > 46 ? '…' : '') +
                    (autoSwitched ? '　（已自动切到「' + currentFilterType + '」）' : '') +
                    '　—— 已跳到答案，绿色为正确项。');
                currentTokens = [];          // 拍照结果不沿用上一次搜索词做高亮
                displayResults(matches.map(q => ({ q, bankId: currentBankId, bankName: bankNameOf(currentBankId) })));
                // 识别成功后直接滚到答案：优先对准绿色正确项 / 答案框，手机上免去手动下滑
                requestAnimationFrame(() => {
                    if (!isSearchCurrent(revision)) return;
                    const target = document.querySelector('#detailsContent .correct-answer')
                        || document.querySelector('#detailsContent .answer')
                        || document.querySelector('.details-panel');
                    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                });
            } finally {
                ocrBtn.disabled = false;
            }
        });
    }

    // ===== 练习模式（即时判分）=====
    const searchView = document.getElementById('searchView');
    const practiceView = document.getElementById('practiceView');
    const modeToggleBtn = document.getElementById('modeToggleBtn');
    const pProgress = document.getElementById('practiceProgress');
    const pSaveStatus = document.getElementById('practiceSaveStatus');
    const pQ = document.getElementById('practiceQ');
    const pOptions = document.getElementById('practiceOptions');
    const pSubmit = document.getElementById('practiceSubmit');
    const pFeedback = document.getElementById('practiceFeedback');
    const pPrev = document.getElementById('practicePrev');
    const pNext = document.getElementById('practiceNext');
    const pRestart = document.getElementById('practiceRestart');
    const pClearWrong = document.getElementById('practiceClearWrong');
    const pShuffle = document.getElementById('practiceShuffle');
    const pOptShuffle = document.getElementById('practiceOptShuffle');
    const pWrongOnly = document.getElementById('practiceWrongOnly');

    const saveWrong = () => { LS.set(wrongKeyFor(currentBankId), JSON.stringify([...wrongSet])); };
    const shuffleArr = (arr) => {
        for (let i = arr.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0;[arr[i], arr[j]] = [arr[j], arr[i]]; }
        return arr;
    };
    // 每题的展示视图：opts=[{letter,text}]、correct=正确字母集合。
    // 判断题固定 √/×；开「选项乱序」时把选项内容打乱、重新编号 A/B/C…、重算正确字母。
    // 视图按题 id 缓存，保证同一题前后多次渲染（含锁定回看）顺序一致。
    const viewMap = Object.create(null);
    const clearObject = obj => Object.keys(obj).forEach(k => delete obj[k]);
    const TYPES = ['', '单选题', '多选题', '判断题'];
    const practiceKey = (id, type) => 'qb_practice_v1__' + JSON.stringify([id, type]);
    const lastPracticeKey = id => 'qb_practice_last_v1__' + id;
    const memorySessions = new Map();
    const memoryTypes = new Map();
    const fingerprints = new WeakMap();
    let sessionSettings = null;
    let sessionNotice = '';

    // 每个库独立计算内容指纹；题目/答案/顺序变更后不按旧题号恢复。
    const fingerprint = arr => {
        if (fingerprints.has(arr)) return fingerprints.get(arr);
        const content = JSON.stringify(arr.map(q => [q.id, q.type, q.question, q.options, q.answer]));
        let h = 2166136261;
        for (let i = 0; i < content.length; i++) h = Math.imul(h ^ content.charCodeAt(i), 16777619);
        const value = content.length + ':' + (h >>> 0).toString(16);
        fingerprints.set(arr, value);
        return value;
    };
    const settings = () => ({ shuffle: !!pShuffle.checked, optionShuffle: !!pOptShuffle.checked, wrongOnly: !!pWrongOnly.checked });
    const applySettings = s => { pShuffle.checked = s.shuffle; pOptShuffle.checked = s.optionShuffle; pWrongOnly.checked = s.wrongOnly; };
    const validSettings = s => s && ['shuffle', 'optionShuffle', 'wrongOnly'].every(k => typeof s[k] === 'boolean');
    const validOrder = (order, n) => Array.isArray(order) && order.length === n &&
        new Set(order).size === n && order.every(i => Number.isInteger(i) && i >= 0 && i < n);
    const buildView = (q, optionShuffle = pOptShuffle.checked, savedOrder = null) => {
        if (q.type === '判断题') {
            return { opts: [{ letter: '√', text: '正确（√）' }, { letter: '×', text: '错误（×）' }], correct: new Set([q.answer]), order: null };
        }
        const ansSet = new Set(q.answer.split(''));
        if (!optionShuffle) {
            return { opts: q.options.map(o => ({ letter: o.trim().charAt(0), text: o })), correct: ansSet, order: null };
        }
        const items = q.options.map(o => ({ orig: o.trim().charAt(0), text: o.replace(/^\s*[A-Fa-f]\s*[.．、:：]?\s*/, '') }));
        const order = savedOrder || shuffleArr(items.map((_, i) => i));
        const opts = [], correct = new Set();
        order.forEach((idx, pos) => {
            const L = String.fromCharCode(65 + pos);
            opts.push({ letter: L, text: L + '. ' + items[idx].text });
            if (ansSet.has(items[idx].orig)) correct.add(L);
        });
        return { opts, correct, order };
    };
    const getView = q => (viewMap[q.id] || (viewMap[q.id] = buildView(q)));
    const answerCorrect = (view, picked) => {
        const letters = Array.isArray(picked) ? picked : [picked];
        return letters.length === view.correct.size && letters.every(l => view.correct.has(l));
    };
    const saveStatus = message => { if (pSaveStatus) pSaveStatus.textContent = message; };

    const persistPractice = () => {
        const key = practiceKey(currentBankId, currentFilterType);
        const snapshot = {
            version: 1, bankId: currentBankId, type: currentFilterType, fingerprint: fingerprint(QB),
            settings: settings(), ids: practiceList.map(q => q.id), index: practiceIndex,
            answers: Object.entries(practiceState).map(([id, s]) => [Number(id), s.picked]),
            drafts: Object.entries(practiceDrafts).map(([id, letters]) => [Number(id), letters]),
            orders: Object.entries(viewMap).filter(([, v]) => v.order).map(([id, v]) => [Number(id), v.order]),
            savedAt: new Date().toISOString()
        };
        const encoded = JSON.stringify(snapshot);
        memorySessions.set(key, encoded);
        memoryTypes.set(currentBankId, currentFilterType);
        const saved = LS.set(key, encoded);
        const lastSaved = LS.set(lastPracticeKey(currentBankId), currentFilterType);
        saveStatus((sessionNotice ? sessionNotice + ' · ' : '') +
            (saved && lastSaved ? '练习进度已保存至本机' : '存储不可用或已满；本次进度仅保留在当前页面'));
        sessionNotice = '';
    };

    const restorePractice = () => {
        const key = practiceKey(currentBankId, currentFilterType);
        const raw = memorySessions.has(key) ? memorySessions.get(key) : LS.get(key);
        if (!raw) return false;
        try {
            const s = JSON.parse(raw);
            if (!s || s.version !== 1 || s.bankId !== currentBankId || s.type !== currentFilterType ||
                s.fingerprint !== fingerprint(QB) || !validSettings(s.settings) ||
                !Array.isArray(s.ids) || !s.ids.length || s.ids.length > QB.length ||
                new Set(s.ids).size !== s.ids.length || !Number.isInteger(s.index) ||
                s.index < 0 || s.index >= s.ids.length) throw new Error('session');
            const byId = new Map(QB.filter(q => (!currentFilterType || q.type === currentFilterType) && q.answer).map(q => [q.id, q]));
            const list = s.ids.map(id => byId.get(id));
            if (list.some(q => !q)) throw new Error('missing question');
            const pool = new Map(list.map(q => [q.id, q]));
            const views = Object.create(null), answered = Object.create(null), drafts = Object.create(null);
            const pairs = (rows, consume) => {
                if (!Array.isArray(rows) || rows.length > list.length) throw new Error('records');
                const seen = new Set();
                for (const row of rows) {
                    if (!Array.isArray(row) || row.length !== 2 || !pool.has(row[0]) || seen.has(row[0])) throw new Error('record');
                    seen.add(row[0]); consume(pool.get(row[0]), row[1]);
                }
            };
            pairs(s.orders, (q, order) => {
                if (!s.settings.optionShuffle || q.type === '判断题' || !validOrder(order, q.options.length)) throw new Error('order');
                views[q.id] = buildView(q, true, order);
            });
            const checkedView = q => {
                if (views[q.id]) return views[q.id];
                if (s.settings.optionShuffle && q.type !== '判断题') throw new Error('missing order');
                return (views[q.id] = buildView(q, false));
            };
            const validatePicked = (q, picked, draft) => {
                const multi = q.type === '多选题';
                if ((multi && !Array.isArray(picked)) || (!multi && typeof picked !== 'string') ||
                    (draft && !multi)) throw new Error('choice');
                const letters = multi ? picked : [picked];
                const view = checkedView(q);
                const valid = new Set(view.opts.map(o => o.letter));
                if ((!draft && !letters.length) || new Set(letters).size !== letters.length ||
                    !letters.every(l => valid.has(l))) throw new Error('invalid choice');
                return view;
            };
            pairs(s.answers, (q, picked) => {
                const view = validatePicked(q, picked, false);
                answered[q.id] = { picked, correct: answerCorrect(view, picked) };
            });
            pairs(s.drafts, (q, picked) => {
                if (answered[q.id]) throw new Error('answered draft');
                validatePicked(q, picked, true);
                drafts[q.id] = picked.slice();
            });
            // 全部校验通过后再替换运行状态，绝不按外部数据篡改错题本或判分。
            applySettings(s.settings);
            sessionSettings = settings();
            practiceList = list;
            practiceIndex = s.index;
            clearObject(practiceState); clearObject(practiceDrafts); clearObject(viewMap);
            Object.assign(practiceState, answered); Object.assign(practiceDrafts, drafts); Object.assign(viewMap, views);
            sess = { answered: Object.keys(answered).length, correct: Object.values(answered).filter(st => st.correct).length };
            sessionNotice = '已恢复上次练习';
            renderPractice();
            return true;
        } catch (_) {
            sessionNotice = '旧进度不兼容或题库已更新，已重新开始';
            return false;
        }
    };

    const startPractice = () => {
        sessionSettings = settings();
        let pool = QB.filter(q => (!currentFilterType || q.type === currentFilterType) && q.answer);
        if (pWrongOnly.checked) pool = pool.filter(q => wrongSet.has(q.id));
        practiceList = pShuffle.checked ? shuffleArr(pool.slice()) : pool.slice();
        practiceIndex = 0;
        clearObject(practiceState); clearObject(practiceDrafts); clearObject(viewMap);
        sess = { answered: 0, correct: 0 };
        renderPractice();
    };
    const resumePractice = (restoreType = true) => {
        if (restoreType) {
            const last = memoryTypes.has(currentBankId) ? memoryTypes.get(currentBankId) : LS.get(lastPracticeKey(currentBankId));
            if (TYPES.includes(last)) setFilterType(last);
        }
        if (!restorePractice()) startPractice();
    };
    const hasProgress = () => practiceIndex > 0 || sess.answered > 0 || Object.values(practiceDrafts).some(a => a.length);
    const restartPractice = () => {
        if (hasProgress() && !confirm('重新开始将替换当前题库与题型的练习进度，继续吗？')) return;
        startPractice();
    };
    const changePracticeSettings = () => {
        if (hasProgress() && !confirm('修改练习设置需要重新开始当前题型，是否继续？')) {
            if (sessionSettings) applySettings(sessionSettings);
            return;
        }
        startPractice();
    };

    const showFeedback = (q, st) => {
        if (st.correct) {
            pFeedback.textContent = '✓ 回答正确';
            pFeedback.className = 'practice-feedback ok';
        } else {
            pFeedback.textContent = '✗ 回答错误，正确答案：' + [...getView(q).correct].sort().join('');
            pFeedback.className = 'practice-feedback bad';
        }
    };

    const renderPractice = () => {
        const total = practiceList.length;
        pSubmit.style.display = 'none';
        pFeedback.textContent = ''; pFeedback.className = 'practice-feedback';
        pOptions.innerHTML = '';
        if (!total) {
            pProgress.textContent = '';
            pQ.textContent = pWrongOnly.checked
                ? '错题本里暂时没有「' + (currentFilterType || '全部题型') + '」的错题，先去做题或取消「只练错题」。'
                : '该题型暂无题目。';
            pPrev.disabled = pNext.disabled = true;
            persistPractice();
            return;
        }
        const rate = sess.answered ? Math.round(sess.correct / sess.answered * 100) : 0;
        pProgress.textContent = `第 ${practiceIndex + 1} / ${total} 题　已答 ${sess.answered}　正确 ${sess.correct}` +
            (sess.answered ? `（${rate}%）` : '');
        pPrev.disabled = practiceIndex === 0;
        pNext.disabled = practiceIndex === total - 1;

        const q = practiceList[practiceIndex];
        pQ.textContent = q.question;   // 题干原样显示（位置见上方进度条，避免与题干自带题号重复）
        const isMulti = q.type === '多选题';
        const st = practiceState[q.id];                     // 已答状态(锁定)或 undefined
        const view = getView(q);
        view.opts.forEach(o => {
            const div = document.createElement('button');
            div.type = 'button';
            div.dataset.letter = o.letter;
            div.textContent = o.text;
            div.className = 'p-opt';
            if (st) {
                const inPick = Array.isArray(st.picked) ? st.picked.includes(o.letter) : st.picked === o.letter;
                if (view.correct.has(o.letter)) div.classList.add('p-correct');
                else if (inPick) div.classList.add('p-wrong');
                div.disabled = true;
            } else {
                if (isMulti) {
                    const picked = (practiceDrafts[q.id] || []).includes(o.letter);
                    div.classList.toggle('p-sel', picked);
                    div.setAttribute('aria-pressed', String(picked));
                }
                div.addEventListener('click', () => {
                    if (!isMulti) { recordAndLock(q, o.letter, view.correct.has(o.letter)); return; }
                    const chosen = new Set(practiceDrafts[q.id] || []);
                    if (chosen.has(o.letter)) chosen.delete(o.letter); else chosen.add(o.letter);
                    practiceDrafts[q.id] = [...chosen];
                    div.classList.toggle('p-sel', chosen.has(o.letter));
                    div.setAttribute('aria-pressed', String(chosen.has(o.letter)));
                    persistPractice();
                });
            }
            pOptions.appendChild(div);
        });
        if (isMulti && !st) pSubmit.style.display = '';
        if (st) showFeedback(q, st);
        persistPractice();
    };

    function recordAndLock(q, picked, correct) {
        if (practiceState[q.id]) return;
        practiceState[q.id] = { picked, correct };
        delete practiceDrafts[q.id];
        sess.answered++;
        if (correct) { sess.correct++; wrongSet.delete(q.id); }
        else wrongSet.add(q.id);
        saveWrong();
        renderPractice();
    }

    const submitMulti = () => {
        const q = practiceList[practiceIndex];
        if (!q || practiceState[q.id]) return;
        const picked = (practiceDrafts[q.id] || []).slice().sort();
        if (!picked.length) { pFeedback.textContent = '请至少选择一个选项'; pFeedback.className = 'practice-feedback bad'; return; }
        const corr = [...getView(q).correct].sort();
        const correct = picked.length === corr.length && picked.every((l, i) => l === corr[i]);
        recordAndLock(q, picked, correct);
    };

    const setMode = (m) => {
        invalidateSearch();
        setOcrStatus('');
        setSearchStatus();
        if (appMode === m) return;
        if (m === 'practice') searchFilterType = currentFilterType;
        appMode = m;
        if (m === 'practice') {
            searchView.style.display = 'none';
            practiceView.style.display = 'block';
            modeToggleBtn.innerHTML = '🔍';
            modeToggleBtn.title = '返回查询';
            modeToggleBtn.setAttribute('aria-pressed', 'true');
            modeToggleBtn.classList.add('active');
            if (header) header.classList.add('hidden');
            resumePractice();
        } else {
            setFilterType(searchFilterType);
            practiceView.style.display = 'none';
            searchView.style.display = '';
            modeToggleBtn.innerHTML = '📝';
            modeToggleBtn.title = '练习 / 查询';
            modeToggleBtn.setAttribute('aria-pressed', 'false');
            modeToggleBtn.classList.remove('active');
            performSearch();
        }
    };

    if (modeToggleBtn) {
        modeToggleBtn.addEventListener('click', () => setMode(appMode === 'practice' ? 'search' : 'practice'));
        pPrev.addEventListener('click', () => { if (practiceIndex > 0) { practiceIndex--; renderPractice(); } });
        pNext.addEventListener('click', () => { if (practiceIndex < practiceList.length - 1) { practiceIndex++; renderPractice(); } });
        pSubmit.addEventListener('click', submitMulti);
        pRestart.addEventListener('click', restartPractice);
        pShuffle.addEventListener('change', changePracticeSettings);
        pOptShuffle.addEventListener('change', changePracticeSettings);
        pWrongOnly.addEventListener('change', changePracticeSettings);
        pClearWrong.addEventListener('click', () => {
            if (!wrongSet.size) { pFeedback.textContent = '错题本已是空的'; pFeedback.className = 'practice-feedback'; return; }
            if (!confirm('确定清空错题本（共 ' + wrongSet.size + ' 题）？')) return;
            wrongSet.clear(); saveWrong();
            if (pWrongOnly.checked) startPractice();
        });
    }

    // ===== 多题库：下拉选择与加载 =====
    const bankSelect = document.getElementById('bankSelect');
    const bankInfo = document.getElementById('bankInfo');
    const bankCache = Object.create(null); // id -> { arr, name }
    const bankPending = new Map();
    const bankQueue = [];
    let activeBankFetches = 0;
    const MAX_BANK_FETCHES = 3;

    // 默认库由 <script src="database.js"> 直接载入内存；其名字取自 questionBankName
    if (typeof questionBank !== 'undefined' && Array.isArray(questionBank)) {
        bankCache[defaultBankId] = {
            arr: questionBank,
            name: (typeof questionBankName !== 'undefined') ? questionBankName : '默认题库'
        };
    }
    // 题库名优先用 banks.js 里生成好的 name（下拉框立即显示，无需先下载题库文件）；
    // 只有旧版 banks.js（没有 name 字段）才会退回「先 fetch 再取名」。
    const bankNameOf = (id) => {
        const meta = bankList.find(b => b.id === id);
        return (meta && meta.name) || (bankCache[id] && bankCache[id].name) || id;
    };

    // 题库文件形如 `const questionBankName="X"; const questionBank=[...]`。const 不能重复声明，
    // 故 fetch 成文本后：正则读题库名 + 截取首个 `[` 到末个 `]` 再 JSON.parse 取题目数组。
    const fetchBank = async (meta) => {
        const ver = (typeof QB_BANK_VER !== 'undefined') ? QB_BANK_VER : '1';
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 10000);
        try {
            const res = await fetch(meta.file + '?v=' + encodeURIComponent(ver), { signal: ctrl.signal });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const text = await res.text();
            const start = text.match(/\bquestionBank\s*=\s*\[/);
            const a = start ? start.index + start[0].lastIndexOf('[') : -1;
            const b = text.lastIndexOf(']');
            if (a < 0 || b <= a) throw new Error('题库格式无法解析');
            const arr = JSON.parse(text.slice(a, b + 1));
            const ids = new Set();
            if (!Array.isArray(arr) || !arr.every(q => {
                if (!q || !Number.isSafeInteger(q.id) || ids.has(q.id) ||
                    !['单选题', '多选题', '判断题'].includes(q.type) ||
                    typeof q.question !== 'string' || typeof q.answer !== 'string' ||
                    !Array.isArray(q.options) || !q.options.every(o => typeof o === 'string')) return false;
                ids.add(q.id);
                return true;
            })) throw new Error('题库数据格式不合法或存在重复题号');
            const nm = (text.match(/questionBankName\s*=\s*["'](.+?)["']/) || [])[1] || meta.name || meta.id;
            buildIndexes(arr);
            return { arr, name: nm };
        } finally {
            clearTimeout(timer);
        }
    };

    const pumpBankQueue = () => {
        while (activeBankFetches < MAX_BANK_FETCHES && bankQueue.length) {
            const { meta, resolve, reject } = bankQueue.shift();
            activeBankFetches++;
            fetchBank(meta).then(got => {
                bankCache[meta.id] = got;
                if (!meta.name) meta.name = got.name;
                resolve(got);
            }, reject).finally(() => {
                bankPending.delete(meta.id);
                activeBankFetches--;
                pumpBankQueue();
            });
        }
    };

    const getBank = (meta) => {
        if (bankCache[meta.id]) return Promise.resolve(bankCache[meta.id]);
        if (bankPending.has(meta.id)) return bankPending.get(meta.id);
        const pending = new Promise((resolve, reject) => bankQueue.push({ meta, resolve, reject }));
        bankPending.set(meta.id, pending);
        pumpBankQueue();
        return pending;
    };

    const updateBankInfo = (arr, name) => {
        if (!bankInfo) return;
        const t = {};
        arr.forEach(q => { t[q.type] = (t[q.type] || 0) + 1; });
        const parts = [];
        ['单选题', '多选题', '判断题'].forEach(tp => { if (t[tp]) parts.push(tp.replace('题', '') + t[tp]); });
        bankInfo.textContent = '📚 当前题库：' + (name || '') + '　共 ' + arr.length + ' 题' +
            (parts.length ? '（' + parts.join(' / ') + '）' : '') +
            (storageOK ? '' : '　⚠ 浏览器禁用了本地存储，错题本无法保存');
    };

    const applyBank = (arr, bankId, name) => {
        invalidateSearch();
        setOcrStatus('');
        QB = arr;
        buildIndexes(QB);
        currentBankId = bankId;
        loadWrong(bankId);
        LS.set(BANK_KEY, bankId);
        if (bankSelect) {
            bankSelect.value = bankId;
            const meta = bankList.find(b => b.id === bankId);
            bankSelect.dataset.bankFile = meta ? meta.file : '';
        }
        updateBankInfo(arr, name || bankNameOf(bankId));
        currentTokens = [];
        if (appMode === 'practice') {
            resumePractice();
        } else {
            performSearch();
        }
    };

    const loadBank = async (bankId) => {
        const meta = bankList.find(b => b.id === bankId);
        if (!meta) return;
        invalidateSearch();
        setOcrStatus('');
        if (bankCache[bankId]) { applyBank(bankCache[bankId].arr, bankId, bankCache[bankId].name); return; }
        if (bankSelect) bankSelect.disabled = true;
        setSearchStatus('正在加载题库：' + bankNameOf(bankId));
        try {
            const got = await getBank(meta);
            const o = bankSelect && [...bankSelect.options].find(x => x.value === bankId);
            if (o) o.textContent = got.name;
            applyBank(got.arr, bankId, got.name);
        } catch (e) {
            alert('题库加载失败：' + (e && e.message ? e.message : e));
            if (bankSelect) bankSelect.value = currentBankId;   // 还原下拉
            if (appMode === 'search') performSearch();
        } finally {
            if (bankSelect) bankSelect.disabled = false;
        }
    };

    // 下拉框渲染与「缺名字题库预取」都做成可重入的：运行期发现新题库后要能重渲染，
    // 不用刷新页面。
    const renderBankOptions = () => {
        if (!bankSelect) return;
        bankSelect.textContent = '';
        bankList.forEach(b => {
            const opt = document.createElement('option');
            opt.value = b.id;
            opt.textContent = b.name || '加载中…';
            bankSelect.appendChild(opt);
        });
        bankSelect.value = currentBankId;
    };

    const prefetchBankNames = () => {
        if (!bankSelect) return;
        // 仅对「缺名字」的题库做预取；自动生成的 banks.js 已带 name，首屏不再多发请求
        bankList.filter(b => !b.name && !bankCache[b.id]).forEach(async (b) => {
            try {
                const got = await getBank(b);
                b.name = got.name;              // 记回元数据，下次重渲染不必再取
                const o = [...bankSelect.options].find(x => x.value === b.id);
                if (o) o.textContent = got.name;
            } catch (e) {
                const o = [...bankSelect.options].find(x => x.value === b.id);
                if (o) o.textContent = b.id;
            }
        });
    };

    if (bankSelect) {
        renderBankOptions();
        bankSelect.addEventListener('change', () => loadBank(bankSelect.value));
        prefetchBankNames();
    }

    // --- 运行期题库发现 ---
    // 静态托管没有构建步骤，新丢进目录的 database*.js 不会自动进 banks.js。
    // 正常情况由 GitHub Actions 重建注册表；这里再兜一层：CI 没开、还没跑完、
    // 或者换了托管，页面自己把漏掉的题库文件找出来补进下拉框。
    //
    // 数据来源：
    //   * GitHub Pages：由域名与路径推出 owner/repo，读 GitHub Contents API 的根目录列表
    //   * 其他托管：在 index.html 里写 const QB_BANK_REPO = "owner/repo" 即可启用
    //   * 不想联网：写 const QB_BANK_DISCOVER = false
    // 任何一步失败都静默返回——发现不了只是维持 banks.js 的现状，不影响已有题库。
    const discoverRepo = () => {
        if (typeof QB_BANK_DISCOVER !== 'undefined' && !QB_BANK_DISCOVER) return '';
        if (typeof QB_BANK_REPO === 'string' && QB_BANK_REPO.indexOf('/') > 0) return QB_BANK_REPO.trim();
        const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
        if (!m) return '';
        const seg = location.pathname.match(/^\/([^/]+)/);
        return m[1] + '/' + (seg ? seg[1] : m[1] + '.github.io');
    };

    // 与 tools/build_banks.py 的推导规则保持一致：database.<id>.js 取 <id>，非法字符剔除
    const bankIdFromFile = (file) => {
        const stem = file.replace(/\.js$/i, '');
        const raw = stem.indexOf('database.') === 0 ? stem.slice('database.'.length) : stem;
        return raw.replace(/[^0-9A-Za-z_-]/g, '') || 'default';
    };

    const discoverBanks = async () => {
        const repo = discoverRepo();
        if (!repo) return;
        // GitHub API 未认证限流 60 次/小时：5 分钟内查过且没发现新题库就不再重复请求。
        // 只缓存「没发现」这一结果——真发现了新题库就不缓存，下次刷新还能再查一遍。
        const cacheKey = 'qb_disc_v1__' + repo;
        try {
            const hit = JSON.parse(sessionStorage.getItem(cacheKey) || 'null');
            if (hit && hit.n === 0 && Date.now() - hit.t < 300000) return;
        } catch (e) { /* 隐私模式下 sessionStorage 可能不可用，忽略 */ }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        let list;
        try {
            const res = await fetch('https://api.github.com/repos/' + repo + '/contents', {
                headers: { 'Accept': 'application/vnd.github+json' },
                signal: ctrl.signal
            });
            if (!res.ok) return;                // 403 限流 / 404 私有库，都当没发现
            list = await res.json();
        } catch (e) {
            return;                             // 断网、超时、CORS 一律静默
        } finally {
            clearTimeout(timer);
        }
        if (!Array.isArray(list)) return;

        const knownFile = new Set(bankList.map(b => b.file));
        const knownId = new Set(bankList.map(b => b.id));
        const extra = [];
        list.forEach(x => {
            if (!x || x.type !== 'file' || !/^database.*\.js$/i.test(x.name)) return;
            if (knownFile.has(x.name)) return;
            const id = bankIdFromFile(x.name);
            if (knownId.has(id)) return;
            knownId.add(id);
            extra.push({ id: id, file: x.name, name: '' });
        });
        if (!extra.length) {
            try { sessionStorage.setItem(cacheKey, JSON.stringify({ t: Date.now(), n: 0 })); } catch (e) {}
            return;
        }

        extra.forEach(b => bankList.push(b));
        renderBankOptions();
        prefetchBankNames();                    // 名字靠已有的预取逻辑补齐
        if (appMode === 'search' && searchScope.value === 'all' && searchInput.value.trim()) performSearch();
        console.info('[题库发现] 补入 ' + extra.length + ' 个未注册题库：' + extra.map(b => b.file).join(', '));
    };

    // --- 初始化 ---
    const debouncedSearch = debounce(revision => { if (isSearchCurrent(revision)) performSearch(); }, 200);
    searchInput.addEventListener('input', () => {
        const revision = invalidateSearch();
        setSearchStatus();
        setOcrStatus('');
        setHeading();
        showPlaceholder('请稍候…', '正在更新搜索结果。');
        debouncedSearch(revision);
    });
    searchScope.addEventListener('change', performSearch);

    // 初始化页面提示信息，不主动调用 performSearch()
    showPlaceholder('请在上方输入关键词开始搜索...', '输入关键词后，结果将在此显示。');

    // 载入起始题库（默认库走内存，记忆的非默认库则 fetch），并显示当前题库信息
    if (bankSelect) {
        const meta = bankList.find(b => b.id === currentBankId);
        bankSelect.dataset.bankFile = meta ? meta.file : '';
    }
    updateBankInfo(QB, bankNameOf(currentBankId));
    loadBank(initialBankId);

    // 运行期发现放在最后，不阻塞首屏；失败也无所谓
    discoverBanks().catch(() => {});
});