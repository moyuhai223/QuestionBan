/* Versioned local backup. No network and no unrelated localStorage keys. */
(() => {
    'use strict';
    const FORMAT = 'questionban.learning-backup';
    const WRONG_PREFIX = 'qb_wrong_v1__';
    const BANK_KEY = 'qb_bank_v1';
    const MAX_FILE_BYTES = 2 * 1024 * 1024;
    const MAX_BANKS = 256;
    const MAX_IDS = 100000;

    function bankId(value) {
        if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\x00-\x1f\x7f]/.test(value)) {
            throw new Error('无效的题库标识');
        }
        return value;
    }
    function ids(value) {
        if (!Array.isArray(value) || value.length > MAX_IDS || !value.every(Number.isSafeInteger)) {
            throw new Error('错题记录格式无效或数量过多');
        }
        return [...new Set(value)].sort((a, b) => a - b);
    }
    function normalize(data) {
        if (!data || data.format !== FORMAT || data.version !== 1 || !Array.isArray(data.wrongQuestions)) {
            throw new Error('不支持的 QuestionBan 备份格式或版本');
        }
        if (data.wrongQuestions.length > MAX_BANKS || typeof data.exportedAt !== 'string' ||
            !Number.isFinite(Date.parse(data.exportedAt))) throw new Error('备份元数据无效或题库过多');
        const seen = new Set();
        let total = 0;
        const wrongQuestions = data.wrongQuestions.map(record => {
            if (!record || typeof record !== 'object') throw new Error('无效的题库记录');
            const id = bankId(record.bankId);
            if (seen.has(id)) throw new Error('备份包含重复题库');
            seen.add(id);
            if (!Array.isArray(record.ids)) throw new Error('无效的错题列表');
            total += record.ids.length;
            if (total > MAX_IDS) throw new Error('备份错题数量超过上限');
            return { bankId: id, ids: ids(record.ids) };
        });
        return {
            format: FORMAT, version: 1, exportedAt: data.exportedAt,
            selectedBankId: data.selectedBankId == null ? null : bankId(data.selectedBankId),
            wrongQuestions
        };
    }
    function collect(storage) {
        const wrongQuestions = [];
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (key && key.startsWith(WRONG_PREFIX)) {
                wrongQuestions.push({ bankId: key.slice(WRONG_PREFIX.length), ids: JSON.parse(storage.getItem(key)) });
            }
        }
        return normalize({ format: FORMAT, version: 1, exportedAt: new Date().toISOString(),
            selectedBankId: storage.getItem(BANK_KEY), wrongQuestions });
    }
    function plan(storage, data, knownBanks = []) {
        const normalized = normalize(data);
        const changes = [];
        let imported = 0, added = 0;
        for (const record of normalized.wrongQuestions) {
            const key = WRONG_PREFIX + record.bankId;
            const before = storage.getItem(key);
            const existing = ids(before === null ? [] : JSON.parse(before));
            const merged = ids([...existing, ...record.ids]);
            imported += record.ids.length;
            added += merged.length - existing.length;
            // No write needed for empty or identical data; never delete existing records.
            if (merged.length !== existing.length) changes.push({ key, before, after: JSON.stringify(merged) });
        }
        const selected = storage.getItem(BANK_KEY);
        if (selected === null && normalized.selectedBankId !== null && knownBanks.includes(normalized.selectedBankId)) {
            changes.push({ key: BANK_KEY, before: null, after: normalized.selectedBankId });
        }
        return { bankCount: normalized.wrongQuestions.length, imported, added, changes };
    }
    function merge(storage, data, knownBanks) {
        // Build and validate the entire plan before touching storage.
        const result = plan(storage, data, knownBanks);
        const done = [];
        try {
            for (const change of result.changes) {
                storage.setItem(change.key, change.after);
                done.push(change);
            }
        } catch (_) {
            let restored = true;
            for (const change of done.reverse()) {
                try {
                    if (change.before === null) storage.removeItem(change.key);
                    else storage.setItem(change.key, change.before);
                } catch (_) { restored = false; }
            }
            throw new Error(restored ? '本地存储写入失败，已回滚本次导入' : '本地存储写入失败，回滚未完全成功，请检查错题记录');
        }
        return result;
    }
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { collect, normalize, plan, merge };
    }
    if (typeof document === 'undefined') return;
    document.addEventListener('DOMContentLoaded', () => {
        const exportBtn = document.getElementById('exportLearningBtn');
        const importBtn = document.getElementById('importLearningBtn');
        const fileInput = document.getElementById('learningBackupFile');
        const status = document.getElementById('backupStatus');
        if (!exportBtn || !importBtn || !fileInput || !status) return;
        exportBtn.addEventListener('click', () => {
            try {
                const data = collect(localStorage);
                const json = JSON.stringify(data, null, 2);
                const blob = new Blob([json], { type: 'application/json' });
                if (blob.size > MAX_FILE_BYTES) throw new Error('备份文件超过大小限制');
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = 'questionban-backup-' + new Date().toISOString().slice(0, 10) + '.json';
                document.body.appendChild(anchor);
                try { anchor.click(); } finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
                status.textContent = '已准备备份：' + data.wrongQuestions.length + ' 个题库，' +
                    data.wrongQuestions.reduce((n, r) => n + r.ids.length, 0) + ' 条错题记录。';
            } catch (error) { status.textContent = '导出失败：' + error.message; }
        });
        importBtn.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', async () => {
            const file = fileInput.files && fileInput.files[0];
            fileInput.value = '';
            if (!file) return;
            importBtn.disabled = true;
            try {
                if (file.size > MAX_FILE_BYTES) throw new Error('备份文件不得超过 2 MB');
                const data = normalize(JSON.parse(await file.text()));
                const knownBanks = typeof QB_BANKS !== 'undefined' ? QB_BANKS.map(b => b.id) : [];
                const preview = plan(localStorage, data, knownBanks);
                if (!confirm('将合并 ' + preview.bankCount + ' 个题库的 ' + preview.imported +
                    ' 条错题记录，预计新增 ' + preview.added + ' 条。\n不会删除已有错题或覆盖当前题库选择，正在进行的练习不会重启。继续导入？')) {
                    status.textContent = '已取消导入。'; return;
                }
                const result = merge(localStorage, data, knownBanks);
                document.dispatchEvent(new CustomEvent('questionban:backup-restored'));
                status.textContent = '已合并备份，新增 ' + result.added + ' 条错题记录。下次重新开始错题练习时使用更新后的范围。';
            } catch (error) { status.textContent = '导入失败：' + error.message; }
            finally { importBtn.disabled = false; }
        });
    });
})();
