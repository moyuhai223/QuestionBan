// Run from the project root: node tools/tests/search.test.cjs
async function runSearchTests(source) {
    let passed = 0;
    const assert = (condition, msg) => { if (!condition) throw new Error(msg); passed++; };
    const makeQuestion = (id, type, question, options, answer) => ({ id, type, question, options, answer });
    const q1 = makeQuestion(1, '单选题', '安全生产 单选', ['A. 正确答案甲', 'B. 干扰'], 'A');
    const q2 = makeQuestion(2, '判断题', '安全生产 判断', [], '√');
    const q3 = makeQuestion(1, '多选题', '安全生产 多选', ['A. <img src=x>', 'B. 答案乙'], 'AB');
    const q4 = makeQuestion(1, '单选题', '其他题目', ['A. 安全生产', 'B. 无'], 'A');
    const banks = [
        { id: 'a', file: 'database.js', name: '题库甲' },
        { id: 'b', file: 'database.b.js', name: '题库<乙>' },
        { id: 'c', file: 'database.c.js', name: '题库丙' },
        { id: 'd', file: 'database.d.js', name: '故障题库' }
    ];
    class Element {
        constructor(id) {
            this.id = id; this.value = ''; this.children = []; this.dataset = {};
            this.style = {}; this.events = {}; this.attributes = {}; this.checked = false;
            this._html = ''; this._text = '';
            this.classList = { add() {}, remove() {}, toggle() {} };
        }
        set textContent(value) { this._text = value; this.children = []; this._html = ''; }
        get textContent() { return this._text; }
        set innerHTML(value) { this._html = value; this.children = []; }
        get innerHTML() { return this._html; }
        get options() { return this.children; }
        addEventListener(name, cb) { this.events[name] = cb; }
        setAttribute(name, value) { this.attributes[name] = value; }
        appendChild(child) { if (child.id === 'fragment') this.children.push(...child.children); else this.children.push(child); return child; }
        scrollIntoView() {}
        focus() {}
        querySelector() { return null; }
        querySelectorAll() { return []; }
    }
    const elements = new Map();
    const element = id => { if (!elements.has(id)) elements.set(id, new Element(id)); return elements.get(id); };
    const doc = {
        getElementById: element,
        querySelector: element,
        querySelectorAll: () => [],
        createElement: id => new Element(id),
        createDocumentFragment: () => new Element('fragment'),
        addEventListener(name, cb) { if (name === 'DOMContentLoaded') this.ready = cb; }
    };
    const storage = { getItem: () => null, setItem() {}, removeItem() {} };
    const fetchCounts = {};
    let releaseB;
    const holdB = new Promise(resolve => { releaseB = resolve; });
    let failD = true;
    const fakeFetch = async url => {
        const file = url.split('?')[0];
        fetchCounts[file] = (fetchCounts[file] || 0) + 1;
        if (file === 'database.b.js') await holdB;
        if (file === 'database.d.js' && failD) return { ok: false, status: 503 };
        const arr = file === 'database.b.js' ? [q3] : file === 'database.c.js' ? [q4] : [makeQuestion(1, '判断题', '安全生产', [], '×')];
        return { ok: true, text: async () => 'const questionBank = ' + JSON.stringify(arr) + ';' };
    };
    const inject = source.lastIndexOf('});');
    if (inject < 0) throw new Error('Cannot find DOMContentLoaded end');
    const code = source.slice(0, inject) + '\n document.testAPI = { performSearch, setFilterType, showDetails, loadBank, getBank, setMode, visibleResults, startPractice, getPracticeList: () => practiceList }; \n' + source.slice(inject);
    const run = new Function('document', 'localStorage', 'sessionStorage', 'location', 'navigator', 'window', 'fetch', 'AbortController', 'setTimeout', 'clearTimeout', 'questionBank', 'questionBankName', 'QB_BANKS', 'QB_DEFAULT_BANK', 'QB_BANK_VER', 'alert', code);
    run(doc, storage, storage, { hostname: 'localhost', pathname: '/' }, {}, {}, fakeFetch,
        class { constructor(){ this.signal = {}; } abort() {} }, () => 1, () => {}, [q1, q2], '题库甲', banks, 'a', 'test', () => {});
    doc.ready();
    const api = doc.testAPI;
    const input = element('searchInput'), details = element('detailsContent');
    input.value = '安全生产';
    api.performSearch();
    assert(api.visibleResults.size === 2, 'All types in current bank');
    assert(Object.keys(fetchCounts).length === 0, 'Keyword search does not load other banks');
    api.setFilterType('判断题');
    api.performSearch();
    assert(api.visibleResults.size === 1 && api.visibleResults.get('0').q === q2, 'Type filter');
    api.setFilterType('');
    input.value = '安全生产 单选';
    api.performSearch();
    assert(api.visibleResults.size === 1 && api.visibleResults.get('0').q === q1, 'Multiple keywords AND search');
    input.value = '安全生产';
    const first = api.loadBank('b');
    api.performSearch();
    assert(api.visibleResults.size === 0, 'No previous bank results while a selected bank loads');
    await api.loadBank('a');
    releaseB();
    await first;
    assert(api.visibleResults.size === 2 && api.visibleResults.get('0').q === q1, 'Stale bank response cannot replace selected bank');
    await api.loadBank('b');
    assert(api.visibleResults.size === 1 && api.visibleResults.get('0').q.question === q3.question, 'Search only the newly selected bank with identical ID');
    assert(fetchCounts['database.b.js'] === 1 && !fetchCounts['database.c.js'], 'Cached bank reused and unselected bank untouched');
    api.showDetails('0');
    assert(details.innerHTML.includes('答案乙') && details.innerHTML.includes('&lt;img') && !details.innerHTML.includes('<img'), 'Answer rendering remains escaped');
    api.setFilterType('判断题');
    api.performSearch();
    assert(api.visibleResults.size === 0, 'No results from other banks when selected type is absent');
    api.setFilterType('');
    await api.loadBank('c');
    assert(api.visibleResults.size === 1 && api.visibleResults.get('0').q.question === q4.question, 'Option-only matches in selected bank');
    assert(element('resultsList').children[0].innerHTML.includes('hit-opt'), 'Matched option snippet shown');
    assert(!details.innerHTML.includes('答案乙'), 'Details cannot leak from previous bank');
    await api.loadBank('d');
    assert(api.visibleResults.size === 1 && api.visibleResults.get('0').q.question === q4.question, 'Failed bank selection retains active bank');
    failD = false;
    await api.loadBank('d');
    assert(api.visibleResults.size === 1 && api.visibleResults.get('0').q.answer === '×', 'Failed bank can be retried successfully');
    await api.loadBank('a');
    assert(api.visibleResults.size === 2 && api.visibleResults.get('0').q === q1, 'Switch back preserves search query and current bank');
    api.setMode('practice');
    assert(api.getPracticeList().length === 2, 'Mixed-type current bank practice retained');
    api.setMode('search');
    input.value = ''; api.performSearch();
    assert(api.visibleResults.size === 0, 'Empty query clears result map');
    return passed;
}
module.exports = runSearchTests;
if (require.main === module) {
    const fs = require('node:fs');
    const path = require('node:path');
    runSearchTests(fs.readFileSync(path.resolve(__dirname, '../../script.js'), 'utf8')).then(n => {
        console.log('PASS: ' + n + ' search integration assertions');
    }).catch(err => { console.error(err); process.exitCode = 1; });
}
