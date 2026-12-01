"""Build a single self-contained index.html from dev.html + css/ + js/ modules (works from file://, any static host, or an embedded preview).
Usage: python3 tools/build.py"""
import re, pathlib
root = pathlib.Path(__file__).resolve().parent.parent
order = ['config', 'fmt', 'hl', 'depth', 'oracle', 'risk', 'amm', 'store', 'charts', 'chain', 'evm', 'keeper', 'credit', 'rpcfast', 'docs', 'stats', 'cine', 'liquidity', 'app']
imp = re.compile(r"import\s*\{([^}]*)\}\s*from\s*'\./(\w+)\.js';", re.S)
exp_decl = re.compile(r"^export\s+(?:async\s+)?(function|const|let|class)\s+([A-Za-z_$][\w$]*)", re.M)
exp_list = re.compile(r"^export\s*\{([^}]*)\};?\s*$", re.M)
parts = []
for name in order:
    src = (root / 'js' / f'{name}.js').read_text()
    def rewire(m):
        binds = []
        for piece in m.group(1).split(','):
            piece = piece.strip()
            if not piece: continue
            a, _, b = piece.partition(' as ')
            binds.append(f"{a.strip()}: {b.strip()}" if b else a.strip())
        return f"const {{ {', '.join(binds)} }} = __m.{m.group(2)};"
    src = imp.sub(rewire, src)
    names = [m.group(2) for m in exp_decl.finditer(src)]
    for m in exp_list.finditer(src): names += [x.strip() for x in m.group(1).split(',') if x.strip()]
    src = exp_list.sub('', src)
    src = exp_decl.sub(lambda m: m.group(0).replace('export ', '', 1), src)
    left = [l for l in src.split('\n') if l.startswith('export ') or re.match(r"\s*import\s", l)]
    assert not left, (name, left)
    parts.append(f"__m.{name} = (() => {{\n{src}\nreturn {{ {', '.join(names)} }};\n}})();")
js = "'use strict';\nconst __m = {};\n" + "\n".join(parts)
html = (root / 'dev.html').read_text()
html = html.replace('<link rel="stylesheet" href="css/app.css">', '<style>\n' + (root / 'css' / 'app.css').read_text() + '</style>')
html = html.replace('<script type="module" src="js/app.js"></script>', '<script>\n' + js + '\n</script>')
assert '__m.app' in html and '<style>' in html
(root / 'index.html').write_text(html)
print('index.html', len(html), 'bytes')
