# -*- coding: utf-8 -*-
"""把扩展篇 Ⅱ 的渲染数据（kb_ext2/*.json）还原为知识库 Markdown 源文件。"""
import os, json, sys, re

KB2 = r'D:\Marvis\Data\User\oAN1i2aIP2CorgRF5AydNjYJaKzk\workspace\conv_cec154b7a4f2428ba10a99f8492dce72\temp\kb_ext2'

# (json 文件, 输出文件基名, 学科)
FILES = [
    ('math2.json', '高中数学核心考点全典_扩展篇Ⅱ', '数学'),
    ('chinese2.json', '高中语文核心考点全典_扩展篇Ⅱ', '语文'),
    ('english2.json', '高中英语核心考点全典_扩展篇Ⅱ', '英语'),
    ('physics2.json', '高中物理核心考点全典_扩展篇Ⅱ', '物理'),
    ('chemistry2.json', '高中化学方程式全典_扩展篇Ⅱ', '化学'),
    ('biology2.json', '高中生物核心考点全典_扩展篇Ⅱ', '生物'),
]

def norm(s):
    return (s or '').replace('\u3000', ' ').strip()

def render_table(tb):
    head = tb['head']
    lines = ['| ' + ' | '.join(h.strip() for h in head) + ' |',
             '| ' + ' | '.join(['---'] * len(head)) + ' |']
    for row in tb['rows']:
        lines.append('| ' + ' | '.join(str(c).strip() for c in row) + ' |')
    return '\n'.join(lines)

def render_block(it):
    """ch00 内的内容块"""
    out = []
    if 'h' in it:
        out.append('## ' + it['h'].strip())
        out.append('')
    if 'paras' in it:
        out.append('\n\n'.join(p.strip() for p in it['paras']))
        out.append('')
    if 'table' in it:
        out.append(render_table(it['table']))
        out.append('')
    return out

def render_section(sec):
    out = ['## ' + sec['name'].strip(), '']
    k = sec['k']
    if k == 'sub':
        for it in sec['items']:
            out.append('**%s** %s' % (it['t'].strip(), it['p'].strip()))
            out.append('')
    elif k == 'table':
        out.append(render_table(sec))
        out.append('')
    elif k == 'bullets':
        for it in sec['items']:
            out.append('- ' + it.strip())
            out.append('')
    return out

def render(j, base, subject):
    lines = ['---', 'subject: ' + subject, 'source: ' + base, '---', '',
             '# ' + base, '']
    for s in j['cover'].get('sub', []):
        lines.append('- ' + s.strip())
    lines += ['', '# ' + j.get('ch00_title', '第 00 章 使用说明（扩展篇 Ⅱ）').strip(), '']
    for it in j.get('ch00', []):
        lines += render_block(it)
    for ch in j['chapters']:
        lines += ['# ' + norm(ch['title']), '']
        for sec in ch['sections']:
            lines += render_section(sec)
    text = '\n'.join(lines)
    text = re.sub(r'\n{3,}', '\n\n', text)
    return text.rstrip() + '\n'

def main():
    outdir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.getcwd(), 'temp')
    os.makedirs(outdir, exist_ok=True)
    for fn, base, subject in FILES:
        j = json.load(open(os.path.join(KB2, fn), encoding='utf-8'))
        md = render(j, base, subject)
        p = os.path.join(outdir, base + '.md')
        with open(p, 'w', encoding='utf-8', newline='\n') as f:
            f.write(md)
        h1 = sum(1 for l in md.split('\n') if l.startswith('# '))
        h2 = sum(1 for l in md.split('\n') if l.startswith('## '))
        print('%-42s %6d 字  H1=%d  H2=%d' % (base + '.md', len(md), h1, h2))

if __name__ == '__main__':
    main()
