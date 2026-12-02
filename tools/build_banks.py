#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_banks.py —— 扫描仓库根目录的 database*.js，自动生成题库注册表 banks.js。

设计目标：新增题库不用改任何配置文件。
    1) 把 database.<任意名>.js 丢进仓库根目录（文件里写好 questionBankName 即可）
    2) 推送到 GitHub —— Actions（.github/workflows/rebuild-banks.yml）会自动重建并提交
    自建服务器：update.sh / deploy.sh 会自动调用本脚本
    本地也可以直接跑：python3 tools/build_banks.py [--stamp-index]

元数据写在题库文件自己的头部（"文件即配置"，不用维护第二份清单）：
    const questionBankName = "安全生产月 · 882题";   # 必填，下拉框显示名
    const questionBankId   = "aqsy882";            # 选填，唯一键；缺省由文件名推导
    const questionBankOrder = 1;                   # 选填，下拉排序，越小越前

规则：
  * id 优先取 questionBankId；没有则取文件名中 database. 与 .js 之间的部分
    （id 是错题本的 localStorage 分键，改动会让该题库的历史错题失效）
  * 默认题库 = 文件名为 database.js 的那个（index.html 用 <script> 直接载入，首屏免等待）
  * 内容不是合法 JSON 数组的文件会被跳过并告警，不会写进 banks.js
  * 同一个 id 被多个文件声明时：默认库优先，其次「文件名与 id 一致」的优先，
    其余跳过并告警（避免复制文件时忘了改 questionBankId，让副本把正牌题库顶掉）
"""
import argparse
import hashlib
import io
import json
import os
import re
import sys

DEFAULT_ORDER = 999

RE_NAME = re.compile(r'questionBankName\s*=\s*["\']([^"\']+)["\']')
RE_ID = re.compile(r'questionBankId\s*=\s*["\']([^"\']+)["\']')
RE_ORDER = re.compile(r'questionBankOrder\s*=\s*(\d+)')
RE_BANKS_VER = re.compile(r'((?:banks|database)\.js\?v=)[0-9A-Za-z_.-]+')


def read_text(path):
    with io.open(path, encoding='utf-8') as f:
        return f.read()


def stamp_index(index_path, ver):
    """把 index.html 里 banks.js/database.js 的版本号换成内容指纹，返回是否改动。

    换行符原样保留（newline=''），避免在 Windows 上把 CRLF 洗成 LF 造成整文件 diff。
    """
    with io.open(index_path, encoding='utf-8', newline='') as f:
        text = f.read()
    new = RE_BANKS_VER.sub(lambda m: m.group(1) + ver, text)
    if new == text:
        return False
    with io.open(index_path, 'w', encoding='utf-8', newline='') as f:
        f.write(new)
    return True


def bank_id_from_file(base):
    """由文件名推导 id：database.<id>.js → <id>，非法字符剔除。"""
    stem = base[:-3] if base.endswith('.js') else base
    derived = stem[len('database.'):] if stem.startswith('database.') else stem
    return re.sub(r'[^0-9A-Za-z_-]', '', derived) or 'default'


def parse_bank(path):
    """解析单个题库文件，返回 (entry, digest) 或抛 ValueError。"""
    text = read_text(path)
    a, b = text.find('['), text.rfind(']')
    if a < 0 or b <= a:
        raise ValueError('找不到题目数组')
    try:
        arr = json.loads(text[a:b + 1])
    except Exception as exc:
        raise ValueError('题目数组不是合法 JSON：%s' % exc)
    if not isinstance(arr, list) or not arr:
        raise ValueError('题目数组为空')

    base = os.path.basename(path)
    derived = bank_id_from_file(base)

    m_id = RE_ID.search(text)
    bank_id = (m_id.group(1).strip() if m_id else derived) or derived
    m_name = RE_NAME.search(text)
    name = (m_name.group(1).strip() if m_name else '') or bank_id
    m_order = RE_ORDER.search(text)
    order = int(m_order.group(1)) if m_order else DEFAULT_ORDER

    entry = {
        'id': bank_id,
        'file': base,
        'name': name,
        'count': len(arr),
        'order': order,
    }
    return entry, hashlib.md5(text.encode('utf-8')).hexdigest()


def build(src_dir, out_path, quiet=False, stamp=False, index_path=None):
    def log(msg):
        if not quiet:
            print(msg)

    files = sorted(
        f for f in os.listdir(src_dir)
        if f.startswith('database') and f.endswith('.js')
    )
    if not files:
        log('✖ 没有找到任何 database*.js')
        return 1

    entries, digests, skipped = [], [], []
    for fn in files:
        try:
            entry, digest = parse_bank(os.path.join(src_dir, fn))
        except ValueError as exc:
            skipped.append((fn, str(exc)))
            log('⚠ 跳过 %s：%s' % (fn, exc))
            continue
        entries.append(entry)
        digests.append(digest)

    if not entries:
        log('✖ 没有任何可用的题库文件')
        return 1

    # 同 id 冲突的取舍：默认库优先；其次「文件名与 id 一致」的优先。
    # 后者是为了避免复制文件时忘了改 questionBankId，导致随便一个副本把正牌题库顶掉。
    def rank(e):
        return (1 if e['file'] == 'database.js' else 0,
                1 if bank_id_from_file(e['file']) == e['id'] else 0)

    seen = {}
    deduped = []
    for e in entries:
        if e['id'] not in seen:
            seen[e['id']] = e
            deduped.append(e)
            continue
        keep = seen[e['id']]
        if rank(e) > rank(keep):
            deduped[deduped.index(keep)] = e
            seen[e['id']] = e
            log('⚠ id "%s" 重复：改用 %s，跳过 %s' % (e['id'], e['file'], keep['file']))
        else:
            log('⚠ id "%s" 重复：保留 %s，跳过 %s' % (e['id'], keep['file'], e['file']))
    entries = deduped

    entries.sort(key=lambda e: (e['order'], e['name']))

    default = next((e['id'] for e in entries if e['file'] == 'database.js'), entries[0]['id'])
    # 只对内容摘要排序后取哈希：改文件名不会无谓地使缓存失效，改内容才会
    ver = hashlib.md5(''.join(sorted(digests)).encode('utf-8')).hexdigest()[:10]

    lines = [
        '// ⚠ 本文件由 tools/build_banks.py 自动生成，请勿手动修改（下次部署会被覆盖）。',
        '// 新增题库：把 database.<名>.js 放进仓库根目录即可，无需改任何配置；',
        '// 文件内写好 const questionBankName = "..."; 可选 questionBankId / questionBankOrder。',
        'const QB_BANKS = [',
    ]
    for e in entries:
        lines.append('    { id: %s, file: %s, name: %s, count: %d },'
                     % (json.dumps(e['id'], ensure_ascii=False),
                        json.dumps(e['file'], ensure_ascii=False),
                        json.dumps(e['name'], ensure_ascii=False),
                        e['count']))
    lines.append('];')
    lines.append('')
    lines.append('// 默认题库：文件名为 database.js 的那个，index.html 已用 <script> 直接载入')
    lines.append('const QB_DEFAULT_BANK = %s;' % json.dumps(default, ensure_ascii=False))
    lines.append('')
    lines.append('// 题库内容指纹：内容变了才会变，用作 fetch 的缓存键，免去手动改版本号')
    lines.append('const QB_BANK_VER = %s;' % json.dumps(ver))
    lines.append('')

    out_dir = os.path.dirname(os.path.abspath(out_path))
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir)
    with io.open(out_path, 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(lines))

    log('✔ 已生成 %s' % out_path)
    for e in entries:
        mark = '  ← 默认' if e['id'] == default else ''
        log('    %-22s %-26s %4d 题%s' % (e['id'], e['file'], e['count'], mark))
    if skipped:
        log('  跳过 %d 个文件' % len(skipped))

    if stamp:
        idx = index_path or os.path.join(src_dir, 'index.html')
        if os.path.isfile(idx):
            if stamp_index(idx, ver):
                log('✔ 已更新 index.html 的题库版本号 → %s' % ver)
            else:
                log('  index.html 的 banks.js 版本号已是 %s，无需改动' % ver)
        else:
            log('⚠ 未找到 %s，跳过版本号更新' % idx)
    return 0


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(here)
    ap = argparse.ArgumentParser(description='扫描 database*.js 并生成 banks.js')
    ap.add_argument('--src', default=root, help='题库所在目录（默认仓库根目录）')
    ap.add_argument('--out', default=None, help='输出路径（默认 <src>/banks.js）')
    ap.add_argument('--stamp-index', action='store_true',
                    help='同时把 index.html 里的题库版本号换成内容指纹，避免浏览器缓存旧注册表')
    ap.add_argument('--index', default=None, help='index.html 路径（默认 <src>/index.html）')
    ap.add_argument('--quiet', action='store_true')
    args = ap.parse_args()
    out = args.out or os.path.join(args.src, 'banks.js')
    sys.exit(build(args.src, out, args.quiet, args.stamp_index, args.index))


if __name__ == '__main__':
    main()
