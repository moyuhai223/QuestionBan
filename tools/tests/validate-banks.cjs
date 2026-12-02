// Validate the on-disk bank schema without executing the bank JavaScript.
function validateBanks(files) {
    const bankIds = new Set();
    const errors = [];
    let total = 0;
    for (const [filename, source] of files) {
        const problem = message => errors.push(filename + ': ' + message);
        const idMatch = source.match(/\bquestionBankId\s*=\s*["']([^"']+)["']/);
        const bankId = idMatch ? idMatch[1].trim() : filename.replace(/\.js$/i, '').replace(/^database\./, '').replace(/[^0-9A-Za-z_-]/g, '') || 'default';
        if (!bankId || bankIds.has(bankId)) problem('Duplicate or empty bank ID: ' + bankId);
        bankIds.add(bankId);
        const start = source.match(/\bquestionBank\s*=\s*\[/);
        if (!start) { problem('Missing questionBank array'); continue; }
        let arr;
        try { arr = JSON.parse(source.slice(start.index + start[0].lastIndexOf('['), source.lastIndexOf(']') + 1)); }
        catch (err) { problem('Invalid JSON array: ' + err.message); continue; }
        if (!Array.isArray(arr) || !arr.length) { problem('Empty or non-array questionBank'); continue; }
        const ids = new Set();
        for (const q of arr) {
            if (!q || !Number.isSafeInteger(q.id)) { problem('Invalid integer question ID'); continue; }
            const fail = message => problem('Question ' + q.id + ': ' + message);
            if (ids.has(q.id)) fail('Duplicate question ID');
            ids.add(q.id);
            if (!['单选题', '多选题', '判断题'].includes(q.type)) fail('Unknown type');
            if (typeof q.question !== 'string' || !q.question.trim()) fail('Empty or invalid stem');
            if (!Array.isArray(q.options) || !q.options.every(o => typeof o === 'string') || typeof q.answer !== 'string') {
                fail('Invalid options or answer type');
                continue;
            }
            if (q.type === '判断题') {
                if (!['√', '×'].includes(q.answer)) fail('Judgment answer must be √ or ×');
            } else {
                const letters = q.options.map(o => o.trim().charAt(0));
                if (!/^[A-Z]+$/.test(q.answer) || new Set(q.answer).size !== q.answer.length ||
                    (q.type === '单选题' && q.answer.length !== 1) ||
                    [...q.answer].some(a => !letters.includes(a))) fail('Answer does not match options or type');
            }
        }
        total += arr.length;
    }
    if (!files.some(([filename]) => filename === 'database.js')) errors.push('Missing default database.js');
    return { bankCount: files.length, questionCount: total, errors };
}
module.exports = validateBanks;
if (require.main === module) {
    const fs = require('node:fs'), path = require('node:path');
    const root = path.resolve(__dirname, '../..');
    const names = fs.readdirSync(root).filter(name => /^database.*\.js$/i.test(name)).sort();
    const result = validateBanks(names.map(name => [name, fs.readFileSync(path.join(root, name), 'utf8')]));
    if (result.errors.length) {
        console.error(result.errors.join('\n'));
        process.exitCode = 1;
    } else {
        console.log('PASS: ' + result.bankCount + ' banks, ' + result.questionCount + ' questions');
    }
}
