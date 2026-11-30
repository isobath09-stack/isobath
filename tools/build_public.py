"""Build the PUBLIC site: one index.html with the live oracle's public addresses inlined and NO references to
local-only files (rehearsal.js, keeper.local.js). Never ships a key. Usage: python3 tools/build_public.py"""
import pathlib, json
root = pathlib.Path(__file__).resolve().parent.parent
ORACLE = {"chainId": 99901, "rpc": "https://rpc.elysium.kinetiq.xyz",
          "source": "0x6fa690FAff6901CD047BACA961ccf81423a0895f",
          "marketId": "0xa8631acbe37917ccaaf28385e6997f2db9e3876151964f689ee4762ac40f71b8"}
html = (root / 'index.html').read_text()
for tag in ['<script src="rehearsal.js"></script>', '<script src="oracle.mainnet.js"></script>', '<script src="keeper.local.js"></script>']:
    assert tag in html, tag
    html = html.replace(tag + '\n', '').replace(tag, '')
html = html.replace("'use strict';\nconst __m = {};", "'use strict';\nwindow.ISOBATH_ORACLE = " + json.dumps(ORACLE) + ";\nconst __m = {};", 1)
assert 'ISOBATH_ORACLE = {' in html and 'src="keeper.local.js"' not in html and 'ISOBATH_KEEPER = {' not in html
out = root.parent / 'isobath-public'; out.mkdir(exist_ok=True)
(out / 'index.html').write_text(html)
print('public/index.html', len(html), 'bytes')
