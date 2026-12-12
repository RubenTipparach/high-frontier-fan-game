# Lip sync + voice timing for the animatic.
# Per line: on / off = where the clip is actually voiced (energy), words = the
# Whisper word timings (align.py) stretched onto [on, off], and vis = a mouth
# shape (Preston Blair set) per 24 fps frame. Shapes come from the spoken text,
# spread over the voiced frames INSIDE words; gaps between words are rest.
import ast, json, os, re, wave
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
FPS = 24
src = open(os.path.join(HERE, 'voices.py')).read()
panels = ast.literal_eval(src[src.index('PANELS = [') + len('PANELS = '): src.index(']\n\ndef say') + 1])
spoken = [sp for _, _, lines in panels for (_, _, sp) in lines]
S = json.load(open(os.path.join(HERE, 'schedule.json')))
assert len(spoken) == len(S['lines'])

DIGRAPH = [('th', 'L'), ('oo', 'U'), ('ou', 'O'), ('ee', 'E'), ('ea', 'E'), ('ai', 'AI'), ('ay', 'E'), ('ph', 'FV'), ('ch', 'etc'), ('sh', 'etc'), ('qu', 'U')]
SINGLE = {'a': 'AI', 'i': 'AI', 'y': 'E', 'e': 'E', 'o': 'O', 'u': 'U', 'w': 'U', 'm': 'MBP', 'b': 'MBP', 'p': 'MBP', 'f': 'FV', 'v': 'FV', 'l': 'L'}
VOWELS = {'AI', 'E', 'O', 'U'}

def visemes(text):
    out = []
    for word in re.findall(r"[a-z']+", text.lower()):
        word = word.replace("'", '')
        if word.endswith('e') and len(word) > 2:
            word = word[:-1]
        i = 0
        while i < len(word):
            hit = next((v for d, v in DIGRAPH if d == word[i:i + 2]), None)
            if hit: out.append(hit); i += 2
            else: out.append(SINGLE.get(word[i], 'etc')); i += 1
    seq = []
    for v in out:
        if seq and seq[-1][0] == v: continue
        seq.append((v, 2.0 if v in VOWELS else 1.0))
    return seq

for line, text in zip(S['lines'], spoken):
    with wave.open(os.path.join(HERE, line['wav'])) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(float) / 32768
        sr = w.getframerate()
    # true voiced span from energy (10 ms windows)
    win = int(0.01 * sr)
    e = np.array([np.sqrt(np.mean(x[i:i + win] ** 2)) for i in range(0, len(x) - win, win)])
    thr = 0.1 * e.max()
    on = float(np.argmax(e > thr)) * 0.01
    off = (len(e) - float(np.argmax(e[::-1] > thr))) * 0.01
    line['on'], line['off'] = round(on, 3), round(off, 3)
    # Whisper word times mapped onto [on, off]
    ws = line.get('words') or []
    if ws:
        a, b = ws[0]['s'], max(ws[-1]['e'], ws[0]['s'] + 0.05)
        k = (off - on) / (b - a)
        for wd in ws:
            wd['s'] = round(on + (wd['s'] - a) * k, 3); wd['e'] = round(on + (wd['e'] - a) * k, 3)
    # per-frame voicing at 24 fps, limited to inside words
    hop = sr / FPS
    n = max(1, int(len(x) / hop))
    rms = np.array([np.sqrt(np.mean(x[int(i * hop):int((i + 1) * hop)] ** 2) + 1e-12) for i in range(n)])
    inword = np.zeros(n, bool)
    for wd in ws or [{'s': on, 'e': off}]:
        inword[int(wd['s'] * FPS):int(np.ceil(wd['e'] * FPS))] = True
    voiced = (rms > 0.12 * rms.max()) & inword
    idx = np.flatnonzero(voiced)
    frames = [None] * n
    seq = visemes(text)
    total = sum(wt for _, wt in seq) or 1
    acc = 0.0
    for v, wt in seq:
        if not len(idx): break
        a, b = int(acc / total * len(idx)), int((acc + wt) / total * len(idx))
        for kk in idx[a:max(b, a + 1)]:
            frames[kk] = v
        acc += wt
    for kk in range(n):
        if frames[kk] in ('AI', 'E') and rms[kk] < 0.35 * rms.max():
            frames[kk] = 'etc'
    line['vis'] = frames
json.dump(S, open(os.path.join(HERE, 'schedule.json'), 'w'), indent=1)
print('timed', len(S['lines']), 'lines')
