#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""知识库分片构建：把 sync_kb.py 输出的 entries.json 拆为
「轻量索引 entries.json + kb/data/parts/pNNN.json 正文分片」。

规则
----
1. chunk = 40，按 entries 现有顺序（学科、标题排序）连续切分。
2. 索引条目保留 id/subject/title/tags/summary/author/createdAt/updatedAt
   及占位字段 stage/grade/block，新增 part（所属分片号）；body 从索引中剥离。
3. 分片文件结构 {part, chunk, entries:{id: body}}，供前端按需预取。
"""
import argparse
import json
import os
import shutil

CHUNK = 40


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'kb', 'data'))
    ap.add_argument('--chunk', type=int, default=CHUNK)
    args = ap.parse_args()

    idx_path = os.path.join(args.data, 'entries.json')
    with open(idx_path, encoding='utf-8') as f:
        data = json.load(f)

    entries = data['entries']
    parts_dir = os.path.join(args.data, 'parts')
    if os.path.isdir(parts_dir):
        shutil.rmtree(parts_dir)
    os.makedirs(parts_dir, exist_ok=True)

    total = len(entries)
    n_parts = (total + args.chunk - 1) // args.chunk
    slim = []
    for i in range(n_parts):
        batch = entries[i * args.chunk:(i + 1) * args.chunk]
        bodies = {}
        for e in batch:
            body = e.pop('body', '')
            bodies[e['id']] = body
            e.setdefault('stage', '')
            e.setdefault('grade', '')
            e.setdefault('block', '')
            e['part'] = i
            slim.append(e)
        pname = 'p%03d.json' % i
        with open(os.path.join(parts_dir, pname), 'w', encoding='utf-8', newline='\n') as f:
            json.dump({'part': i, 'chunk': args.chunk, 'entries': bodies},
                      f, ensure_ascii=False, separators=(',', ':'))
        print('  %s  %d 条  %.1f KB' % (pname, len(bodies), os.path.getsize(os.path.join(parts_dir, pname)) / 1024))

    # 保持字段顺序与既有线上格式一致
    out = {
        'source': data.get('source', '学科知识库原文件同步'),
        'generatedAt': data.get('generatedAt'),
        'count': total,
        'files': data['files'],
        'chunk': args.chunk,
        'parts': n_parts,
        'entries': slim,
    }
    with open(idx_path, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(out, f, ensure_ascii=False, separators=(',', ':'))
    print('索引：%d 条 / %d 片；entries.json %.1f KB' % (total, n_parts, os.path.getsize(idx_path) / 1024))
    assert all('body' not in e for e in slim)


if __name__ == '__main__':
    main()
