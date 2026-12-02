// Run from repository root: node tools/tests/practice.test.cjs
async function runPracticeTests(source) {
    let passed = 0;
    const assert = (ok, message) => { if (!ok) throw new Error(message); passed++; };
    const data = [
        {id:1,type:'单选题',question:'题目甲',options:['A. 甲','B. 乙','C. 丙'],answer:'B'},
        {id:2,type:'多选题',question:'题目乙',options:['A. 甲','B. 乙','C. 丙'],answer:'AC'},
        {id:3,type:'判断题',question:'题目丙',options:[],answer:'√'}
    ];
    const other = [{id:1,type:'单选题',question:'另一个库',options:['A. 甲','B. 乙'],answer:'A'}];
    function makeStorage(entries = []) {
        const map = new Map(entries);
        return {getItem: k => map.has(k) ? map.get(k) : null, setItem:(k,v) => map.set(k,String(v)),
            removeItem:k => map.delete(k), map};
    }
    const storage = makeStorage();
    function boot(store, bankData = data) {
        const elements = new Map();
        const confirmState = {accept:true};
        class Element {
            constructor(tag) {
                this.tagName = tag.toUpperCase(); this.value = ''; this.dataset = {}; this.children = [];
                this.style = {}; this.checked = false; this.disabled = false; this.events = {}; this.attributes = {};
                const classes = new Set();
                this.classList = {
                    add:c => classes.add(c), remove:c => classes.delete(c), contains:c => classes.has(c),
                    toggle:(c,on) => { const yes = on === undefined ? !classes.has(c) : on; if (yes) classes.add(c); else classes.delete(c); return yes; }
                };
                this._text = ''; this._html = '';
            }
            set textContent(v) {this._text = v; this.children = [];}
            get textContent(){return this._text;}
            set innerHTML(v){this._html = v; this.children = [];}
            get innerHTML(){return this._html;}
            get options(){return this.children;}
            addEventListener(k,cb){this.events[k]=cb;}
            setAttribute(k,v){this.attributes[k]=v;}
            appendChild(el){if(el.tagName==='FRAGMENT')this.children.push(...el.children);else this.children.push(el);return el;}
            querySelector(){return null;}
            querySelectorAll(){return [];}
            scrollIntoView(){}
            focus(){}
            click(){if(!this.disabled && this.events.click)this.events.click({target:this});}
        }
        const el = id => {if(!elements.has(id))elements.set(id,new Element(id));return elements.get(id);};
        el('searchScope').value='current';
        const filterButtons = ['', '单选题', '多选题', '判断题'].map(type=>{const b=new Element('button');b.dataset.type=type;return b;});
        const doc = {getElementById:el,querySelector:el,querySelectorAll:sel=>sel==='.filter-btn'?filterButtons:[],
            createElement:tag=>new Element(tag),createDocumentFragment:()=>new Element('fragment'),
            addEventListener(name,cb){if(name==='DOMContentLoaded')this.ready=cb;}};
        const inject = source.lastIndexOf('});');
        const code = source.slice(0,inject) + '\n document.testAPI = { setMode, loadBank, startPractice, get: () => ({list:practiceList.map(q=>q.id), index:practiceIndex, type:currentFilterType, bank:currentBankId, sess:{...sess}, answers:{...practiceState}, drafts:{...practiceDrafts}, settings:settings(), view:practiceList.length?getView(practiceList[practiceIndex]).opts.map(o=>o.text):[]}) }; \n' + source.slice(inject);
        const run = new Function('document','localStorage','sessionStorage','location','navigator','window','fetch','AbortController','setTimeout','clearTimeout','questionBank','questionBankName','QB_BANKS','QB_DEFAULT_BANK','QB_BANK_VER','alert','confirm',code);
        const banks=[{id:'a',file:'database.js',name:'甲库'},{id:'b',file:'database.b.js',name:'乙库'}];
        const fakeFetch=async()=>({ok:true,text:async()=>'const questionBank = '+JSON.stringify(other)+';'});
        run(doc,store,store,{hostname:'localhost',pathname:'/'},{},{},fakeFetch,
            class{constructor(){this.signal={};}abort(){}},()=>1,()=>{},JSON.parse(JSON.stringify(bankData)),'甲库',banks,'a','test',()=>{},()=>confirmState.accept);
        doc.ready();
        return {api:doc.testAPI,el,filterButtons,confirmState};
    }
    let t=boot(storage);
    const state=()=>t.api.get();
    t.api.setMode('practice');
    assert(state().list.join()==='1,2,3','Initial mixed practice');
    t.el('practiceOptShuffle').checked=true;t.el('practiceOptShuffle').events.change();
    const order1=state().view.join('|');
    t.el('practiceOptions').children[0].click();
    assert(state().sess.answered===1,'Answered state recorded');
    assert(JSON.parse(storage.getItem('qb_practice_v1__["a",""]')).answers.length===1,'Answer saved immediately');
    t.el('practiceNext').click();
    const order2=state().view.join('|');
    t.el('practiceOptions').children[0].click();
    assert(state().drafts[2].length===1 && t.el('practiceOptions').children[0].attributes['aria-pressed']==='true','Draft immediately saved and accessible');
    t.el('practicePrev').click();assert(state().view.join('|')===order1 && state().sess.answered===1,'Answer and shuffled options survive navigation');
    t.el('practiceNext').click();assert(state().view.join('|')===order2 && t.el('practiceOptions').children[0].attributes['aria-pressed']==='true','Multi draft survives navigation');
    t.api.setMode('search');t.api.setMode('practice');
    assert(state().index===1&&state().drafts[2].length===1&&state().view.join('|')===order2,'Mode switching restores session');
    t=boot(storage);t.api.setMode('practice');
    assert(state().index===1&&state().sess.answered===1&&state().settings.optionShuffle&&state().view.join('|')===order2,'Reload restores position, settings, answer and option order');
    assert(t.el('practiceOptions').children[0].attributes['aria-pressed']==='true','Reload restores draft selection UI');
    t.el('practiceSubmit').click();
    assert(state().sess.answered===2 && !state().drafts[2],'Multi submit clears draft and counts once');
    t.el('practiceSubmit').click();assert(state().sess.answered===2,'Duplicate submit does not double-count');
    t.filterButtons[3].click();assert(state().type==='判断题'&&state().list.join()==='3','Independent type session');
    t.el('practiceOptions').children[0].click();
    t.filterButtons[0].click();assert(state().sess.answered===2 && state().index===1,'Return to original type restores progress');
    await t.api.loadBank('b');assert(state().bank==='b'&&state().sess.answered===0&&state().list.join()==='1','Same question ID isolated in other bank');
    t.el('practiceOptions').children[0].click();
    await t.api.loadBank('a');assert(state().bank==='a'&&state().sess.answered===2,'Switch bank and return preserves state');
    t.confirmState.accept=false;t.el('practiceRestart').click();assert(state().sess.answered===2,'Cancel restart retains progress');
    const before=state().settings.optionShuffle;t.el('practiceOptShuffle').checked=!before;t.el('practiceOptShuffle').events.change();
    assert(state().settings.optionShuffle===before && state().sess.answered===2,'Cancel settings change restores settings');
    t.confirmState.accept=true;t.el('practiceRestart').click();assert(state().index===0&&state().sess.answered===0,'Confirmed restart clears session');
    t.el('practiceOptions').children[0].click();
    const changed=JSON.parse(JSON.stringify(data));changed[0].answer='C';
    t=boot(storage,changed);t.api.setMode('practice');
    assert(state().sess.answered===0&&t.el('practiceSaveStatus').textContent.includes('题库已更新'),'Content update invalidates unsafe old session');
    storage.setItem('qb_practice_v1__["a",""]','{broken');
    t=boot(storage,changed);t.api.setMode('practice');assert(state().sess.answered===0,'Corrupt local session handled safely');
    const blocked=makeStorage();blocked.setItem=()=>{throw new Error('quota');};
    t=boot(blocked);t.api.setMode('practice');t.el('practiceOptions').children[0].click();
    assert(t.el('practiceSaveStatus').textContent.includes('仅保留在当前页面'),'Storage failure explicit');
    t.api.setMode('search');t.api.setMode('practice');
    assert(state().sess.answered===1,'Memory fallback retains session within page');
    return passed;
}
module.exports=runPracticeTests;
if(require.main===module){
    const fs=require('node:fs'),path=require('node:path');
    runPracticeTests(fs.readFileSync(path.resolve(__dirname,'../../script.js'),'utf8')).then(n=>console.log('PASS: '+n+' practice session assertions')).catch(e=>{console.error(e);process.exitCode=1;});
}
