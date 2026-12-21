# Storyboard page for an animatic episode, for the owner's sign-off.
#   python3 tools/animatic/storyboard.py <episode-dir> <keyframes-dir> <out.html>
# Reads <episode>/storyboard.json (notes per panel, cast, sound palette) and
# <episode>/schedule.json (the voiced timings and dialogue), and embeds one key
# frame per panel rendered by the episode's own anim.js (frames.cjs, keyed by
# frame number in storyboard.json "keys" or the "frame" list), so the board is
# exactly what will animate. Writes one self-contained HTML file.
import base64, html, io, json, os, sys
from PIL import Image

ep, keys_dir, out = sys.argv[1], sys.argv[2], sys.argv[3]
B = json.load(open(os.path.join(ep, 'storyboard.json')))
S = json.load(open(os.path.join(ep, 'schedule.json')))
K = json.load(open(os.path.join(keys_dir, 'keys.json')))   # {panel: frame}
P = {p['n']: p for p in S['panels']}
END = S['end']

def img(path, crop=None, w=960):
    im = Image.open(path).convert('RGB')
    if crop: im = im.crop(tuple(crop))
    if im.width > w: im = im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)
    b = io.BytesIO(); im.save(b, 'JPEG', quality=80)
    return 'data:image/jpeg;base64,' + base64.b64encode(b.getvalue()).decode()

e = html.escape
fmt = lambda t: f'{int(t // 60)}:{int(t % 60):02d}'
COL = {'ttl': '#fff0a8', 'est': '#cfe0f7', 'dia': '#fbe3c8', 'ins': '#e6e1f5', 'btn': '#f6c9cb'}
bar = ''.join(f'<a class="seg" href="#panel-{n}" style="flex:{P[n]["dur"]};background:{COL[B["panels"][str(n)]["kind"]]}">{n}</a>' for n in sorted(P))
ticks = ''.join(f'<span>{fmt(END * k / 4)}</span>' for k in range(5))
cards = []
for n in sorted(P):
    note = B['panels'][str(n)]
    lines = [l for l in S['lines'] if l['panel'] == n]
    dia = ''.join(f'<b>{e(l["who"])}</b>{e(l["sub"])}<br>' for l in lines)
    a, b = P[n]['start'], P[n]['start'] + P[n]['dur']
    frame = img(os.path.join(keys_dir, f'{K[str(n)]:05d}.jpg'))
    # the 9:16 cut of the same frame (keys/v/), shown beside the wide one
    vp = os.path.join(keys_dir, 'v', f'{K[str(n)]:05d}.jpg')
    vert = f'<img class="vframe" src="{img(vp, None, 300)}" alt="Panel {n}, 9:16">' if os.path.exists(vp) else ''
    # extra beats inside a panel (keys.json "extra": {panel: [frames]}), as a small strip
    ex = K.get('extra', {}).get(str(n), [])
    beats = ''.join(f'<img src="{img(os.path.join(keys_dir, f"{x:05d}.jpg"), None, 360)}" alt="Panel {n}, beat {i + 1}">' for i, x in enumerate(ex))
    beats = f'<div class="beats">{beats}</div>' if beats else ''
    cards.append(f'''<article class="panel" id="panel-{n}">
  <div class="top"><span class="num">{n}</span><span class="tc">{a:.1f}s to {b:.1f}s</span><span class="shot">{e(note["shot"])}</span></div>
  <div class="pics"><img class="frame" src="{frame}" alt="Panel {n}">{vert}</div>{beats}
  <p class="act">{e(note["action"])}</p>
  {f'<div class="dia">{dia}</div>' if dia else ''}
  <dl class="row"><dt>Sound</dt><dd>{e(note["sound"])}</dd><dt>Voice</dt><dd>{e(note["voice"])}</dd></dl>
</article>''')
cast = ''.join(f'''<div class="who"><img src="{img(os.path.join(keys_dir, f'{c["frame"]:05d}.jpg'), c.get('crop'), 320)}" alt="{e(c['name'])}">
  <div><h3>{e(c["name"])}</h3><p class="shot">{e(c["card"])}</p>{''.join(f'<p>{e(x)}</p>' for x in c["notes"])}</div></div>''' for c in B['cast'])
sound = ''.join('<tr>' + ''.join(f'<td>{e(x)}</td>' for x in r) + '</tr>' for r in B['sound'])
voices = len(set(l['who'] for l in S['lines']))
SEARCH = "Storyboard for a short animated comedy with paper cut-out puppets over pre-rendered 3D sets: one rendered frame per panel on a timing strip, with shot, action, dialogue, sound and voice notes, cast cards and a sound palette. Laid out like a studio's storyboard sheet."
# "audio": an mp3 in the episode folder, playable on the page; the strip lights the panel being heard
audio = ''
if B.get('audio'):
    src = 'data:audio/mpeg;base64,' + base64.b64encode(open(os.path.join(ep, B['audio']), 'rb').read()).decode()
    starts = json.dumps([[n, P[n]['start']] for n in sorted(P)])
    audio = f'''<div class="listen"><audio id="track" controls preload="metadata" src="{src}"></audio><p>{e(B.get('audio_note', ''))}</p></div>
<script>{{const a=document.getElementById('track'),st={starts},seg=[...document.querySelectorAll('.seg')];
a.addEventListener('timeupdate',()=>{{let i=st.findLastIndex(x=>a.currentTime>=x[1]);seg.forEach((s,k)=>s.classList.toggle('on',!a.paused&&k===i));}});
seg.forEach((s,k)=>s.addEventListener('click',()=>{{a.currentTime=st[k][1]}}));}}</script>'''
page = f'''<title>{e(B["title"])} storyboard</title>
<meta name="claude:search" content="{e(B.get("search", SEARCH))}">
<meta name="claude:viewport-fit-sides" content="cover">
<link href="https://fonts.googleapis.com/css2?family=Courier+Prime:wght@400;700&family=Inter:wght@400;600;700&family=Permanent+Marker&display=swap" rel="stylesheet">
<style>
/* VOICE occasion, a working production document: the studio storyboard sheet
   IDEA the storyboard pages an animation studio pins to the wall
   PICTURE one rendered frame per panel (the real puppets on the real sets) plus the timing strip
   COLOUR paper, graphite ink, red pencil numbers
   TYPE Permanent Marker panel numbers, Courier Prime dialogue, Inter notes
   LAYOUT title + facts + strip first; panels two across on a laptop, one on a phone */
:root{{color-scheme:light dark;--bg:light-dark(#f4f1ea,#1c1d20);--ink:light-dark(#1f2023,#ecebe6);--soft:light-dark(#5d5f66,#a9abb2);--line:light-dark(#d6d1c4,#3a3c42);--card:light-dark(#fffdf8,#26282c);--red:light-dark(#c8202b,#ff5b5f)}}
:root[data-theme=light]{{color-scheme:light}}:root[data-theme=dark]{{color-scheme:dark}}
*{{box-sizing:border-box;min-width:0}}
body{{background:var(--bg);color:var(--ink);font:16px/1.55 Inter,system-ui,sans-serif;margin:0;overflow-x:clip}}
.band{{padding-block:clamp(24px,4vw,56px);padding-left:max(5vw,16px,env(safe-area-inset-left,0px));padding-right:max(5vw,16px,env(safe-area-inset-right,0px))}}
.wrap{{max-width:1240px;margin:0 auto}}
h1{{font:400 clamp(36px,6vw,64px)/1.02 "Permanent Marker",cursive;margin:0}}
h2{{font:700 26px/1.15 Inter,sans-serif;margin:0 0 14px}}
.ep{{color:var(--soft);margin:0 0 6px;font-size:15px}}
.head{{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:28px;align-items:end}}
.log{{font-size:17px;max-width:62ch;margin:12px 0 0}}
.facts{{display:grid;grid-template-columns:repeat(auto-fit,minmax(8em,1fr));gap:10px}}
.fact{{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}}
.fact b{{display:block;font-size:24px;line-height:1.1}}
.fact span{{font-size:13px;color:var(--soft)}}
.strip{{margin-top:26px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}}
.bar{{display:flex;height:54px;border-radius:6px;overflow:hidden;border:1.5px solid var(--ink)}}
.seg{{border-right:1.5px solid var(--ink);font:400 18px "Permanent Marker",cursive;color:#1f2023;display:flex;align-items:center;justify-content:center;text-decoration:none}}
.seg:last-child{{border-right:0}}
.seg:hover{{filter:brightness(.92)}}
.seg.on{{box-shadow:inset 0 -8px 0 var(--red)}}.listen{{display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;margin-top:12px}}.listen audio{{flex:1 1 280px}}.listen p{{margin:0;font-size:14px;color:var(--soft)}}
.ticks{{display:flex;justify-content:space-between;font:13px "Courier Prime",monospace;color:var(--soft);margin-top:6px}}
.key{{display:flex;flex-wrap:wrap;gap:14px;font-size:13px;color:var(--soft);margin-top:8px}}
.key i{{display:inline-block;width:12px;height:12px;border-radius:2px;border:1px solid #1f2023;margin-right:5px;vertical-align:-1px}}
.grid{{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:22px}}
.panel{{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;display:flex;flex-direction:column;gap:10px;scroll-margin-top:16px}}
.top{{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}}
.num{{font:400 30px/1 "Permanent Marker",cursive;color:var(--red)}}
.tc{{font:700 14px "Courier Prime",monospace;white-space:nowrap}}
.shot{{font-size:13px;color:var(--soft)}}
.frame{{width:100%;aspect-ratio:16/9;object-fit:cover;border:2px solid #1f2023;border-radius:4px;display:block}}
.pics{{display:flex;gap:8px;align-items:flex-start}}.pics .frame{{flex:1 1 0}}
.vframe{{flex:0 0 auto;width:24%;aspect-ratio:9/16;object-fit:cover;border:2px solid #1f2023;border-radius:4px;display:block}}
.beats{{display:grid;grid-template-columns:repeat(auto-fit,minmax(90px,1fr));gap:6px}}.beats img{{width:100%;aspect-ratio:16/9;object-fit:cover;border:1.5px solid #1f2023;border-radius:3px;display:block}}
.act{{margin:0;font-size:15px}}
.dia{{font:15px/1.45 "Courier Prime",monospace;padding:8px 10px;border-left:3px solid var(--ink);background:color-mix(in srgb,var(--ink) 5%,transparent)}}
.dia b{{display:block;font-weight:700}}
.row{{display:grid;grid-template-columns:4.6em minmax(0,1fr);gap:8px;font-size:14px;margin:0}}
.row dt{{font-weight:700;color:var(--soft)}}
.row dd{{margin:0}}
.cast{{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:22px}}
.who{{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;display:grid;grid-template-columns:150px minmax(0,1fr);gap:16px;align-items:center}}
.who img{{width:150px;border-radius:6px}}
.who h3{{margin:0 0 4px;font:400 24px "Permanent Marker",cursive}}
.who p{{margin:4px 0;font-size:15px}}
.scroll{{overflow-x:auto}}
table{{border-collapse:collapse;width:100%;font-size:14px;background:var(--card)}}
td{{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}}
.ok{{background:var(--ink);color:var(--bg);border-radius:10px;padding:18px 20px}}
.ok b{{font:400 22px "Permanent Marker",cursive}}
@media(max-width:900px){{.head{{grid-template-columns:1fr}}.grid,.cast{{grid-template-columns:1fr}}}}
@media(max-width:520px){{.who{{grid-template-columns:1fr;justify-items:center}}.seg{{font-size:13px}}}}
</style>
<section class="band"><div class="wrap">
  <div class="head"><div><p class="ep">{e(B["episode"])}</p><h1>{e(B["title"])}</h1><p class="log">{e(B["logline"])}</p></div>
  <div class="facts"><div class="fact"><b>{fmt(END)}</b><span>runtime (voiced)</span></div><div class="fact"><b>{len(P)}</b><span>panels</span></div>
  <div class="fact"><b>{voices}</b><span>voices</span></div><div class="fact"><b>16:9 + 9:16</b><span>two cuts, 24 fps</span></div></div></div>
  <div class="strip"><div class="bar">{bar}</div><div class="ticks">{ticks}</div>
  <div class="key"><span><i style="background:#cfe0f7"></i>Establishing</span><span><i style="background:#fff0a8"></i>Titles</span><span><i style="background:#fbe3c8"></i>Dialogue</span><span><i style="background:#e6e1f5"></i>Insert</span><span><i style="background:#f6c9cb"></i>Button</span></div>{audio}</div>
</div></section>
<section class="band" style="padding-top:0"><div class="wrap"><div class="grid">{''.join(cards)}</div></div></section>
<section class="band" style="padding-top:0"><div class="wrap"><h2>Cast and voices</h2><div class="cast">{cast}</div></div></section>
<section class="band" style="padding-top:0"><div class="wrap"><h2>Sound palette</h2><div class="scroll"><table><tbody>{sound}</tbody></table></div></div></section>
<section class="band" style="padding-top:0"><div class="wrap"><div class="ok"><b>Ready for animatic</b><br>{e(B.get('ready', 'Timings come from the scratch voices; the frames are the real render. Approve, or call out panel numbers.'))}</div></div></section>
'''
open(out, 'w').write(page)
print('storyboard', out, round(len(page) / 1024), 'KB')
