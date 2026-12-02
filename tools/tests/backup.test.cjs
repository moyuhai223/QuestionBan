function runBackupTests(api) {
    let n = 0;
    const assert = (ok, msg) => { if (!ok) throw new Error(msg); n++; };
    const rejects = (fn, msg) => { let threw = false; try { fn(); } catch (_) { threw = true; } assert(threw, msg); };
    function storage(entries = []) {
        const map = new Map(entries);
        return { get length() { return map.size; }, key: i => [...map.keys()][i],
            getItem: k => map.has(k) ? map.get(k) : null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
    }
    const s = storage([['qb_bank_v1','bank-a'], ['qb_wrong_v1__bank-a','[1,2,2]'], ['qb_wrong_v1__bank-b','[4]'], ['other-site-data','secret']]);
    const exported = api.collect(s);
    assert(exported.format === 'questionban.learning-backup' && exported.version === 1, 'Versioned backup');
    assert(exported.wrongQuestions.length === 2 && exported.wrongQuestions[0].ids.join() === '1,2', 'Only known wrong-record keys, deduplicated');
    assert(!JSON.stringify(exported).includes('secret'), 'Unrelated origin data not exported');
    const data = {...exported, selectedBankId:'bank-b', wrongQuestions:[{bankId:'bank-a',ids:[2,3]},{bankId:'bank-c',ids:[1]}]};
    const preview = api.plan(s,data,['bank-a','bank-b']);
    assert(preview.added === 2 && s.getItem('qb_wrong_v1__bank-a') === '[1,2,2]', 'Preview without writes');
    assert(api.merge(s,data,['bank-a','bank-b']).added === 2, 'Import adds records');
    assert(s.getItem('qb_wrong_v1__bank-a') === '[1,2,3]' && s.getItem('qb_wrong_v1__bank-c') === '[1]', 'Merge retains existing and isolates IDs');
    assert(s.getItem('qb_wrong_v1__bank-b') === '[4]' && s.getItem('qb_bank_v1') === 'bank-a' && s.getItem('other-site-data') === 'secret', 'Preserves unrelated keys and preference');
    assert(api.merge(s,data,[]).added === 0, 'Idempotent import');
    rejects(() => api.normalize({...data,version:2}), 'Reject unsupported version');
    rejects(() => api.normalize({...data,wrongQuestions:[{bankId:'bank-a',ids:['1']}]}), 'Reject malformed IDs');
    rejects(() => api.normalize({...data,wrongQuestions:[{bankId:'bank-a',ids:[1]},{bankId:'bank-a',ids:[2]}]}), 'Reject duplicate bank');
    rejects(() => api.normalize({...data,wrongQuestions:[{bankId:'\x00',ids:[1]}]}), 'Reject invalid bank ID');
    const rollback = storage([['qb_wrong_v1__bank-a','[1]']]);
    const originalSet = rollback.setItem;
    rollback.setItem = (key,value) => { if (key === 'qb_wrong_v1__bank-c') throw new Error('quota'); originalSet(key,value); };
    rejects(() => api.merge(rollback,data,[]), 'Quota error reported');
    assert(rollback.getItem('qb_wrong_v1__bank-a') === '[1]' && rollback.getItem('qb_wrong_v1__bank-c') === null, 'Rollback prior writes');
    const empty = storage();
    api.merge(empty,data,['bank-b']);
    assert(empty.getItem('qb_bank_v1') === 'bank-b', 'Restore known preference only when absent');
    const unknown = storage();
    api.merge(unknown,data,[]);
    assert(unknown.getItem('qb_bank_v1') === null, 'Do not select unknown bank');
    const corrupt = storage([['qb_wrong_v1__bank-a','bad']]);
    rejects(() => api.merge(corrupt,data,[]), 'Corrupted existing data not overwritten');
    assert(corrupt.getItem('qb_wrong_v1__bank-a') === 'bad', 'Validation before mutation');
    return n;
}
module.exports = runBackupTests;
if (require.main === module) console.log('PASS: ' + runBackupTests(require('../../backup.js')) + ' backup assertions');
