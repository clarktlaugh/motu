# Bundles src/ into a single self-contained index.html (the file Netlify serves).
js = open('src/sim.js').read() + '\n' + open('src/shaders.js').read() + '\n' + open('src/main.js').read()
page = open('src/page.html').read().replace('/*__JS__*/', js)
assert '</script>' not in js
head = ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        '<style>body{margin:0;font:14px system-ui}[hidden]{display:none!important}</style></head><body>')
open('index.html', 'w').write(head + page + '</body></html>')
print('index.html', len(page), 'bytes')
