# Synthesized sound track for the animatic: room tone, the storyboard's effects,
# a plucked sitcom bass, and the scratch VO from schedule.json. Writes track.wav.
import json, os, wave
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
SR = 44100
S = json.load(open(os.path.join(HERE, 'schedule.json')))
P = {p['n']: p for p in S['panels']}
CUT = P[12]['start'] + P[12]['dur']          # smash to black
END = CUT + 2.6                              # black card with one bar of bass
N = int(END * SR)
mix = np.zeros(N)
rng = np.random.default_rng(7)

def put(sig, t, gain=1.0):
    i = int(t * SR)
    if i >= N: return
    j = min(N, i + len(sig))
    mix[i:j] += sig[: j - i] * gain
def tt(d): return np.arange(int(d * SR)) / SR
def env(d, a=0.005, r=0.2):
    t = tt(d); e = np.minimum(1, t / max(a, 1e-4)) * np.exp(-t / r); return e

import re
def word_t(sub, pat, edge='s'):
    # absolute time of a word (Whisper times mapped onto the voiced span, lipsync.py)
    l = next(x for x in S['lines'] if sub in x['sub'])
    w = next((w for w in l.get('words', []) if re.search(pat, w['w'], re.I)), None)
    return l['t'] + (w[edge] if w else l.get('on', 0))
def chime():
    out = np.zeros(int(0.9 * SR))
    for k, f in enumerate((1318.5, 1568.0, 2093.0)):
        t = tt(0.6); s = (np.sin(2 * np.pi * f * t) + 0.3 * np.sin(2 * np.pi * 2 * f * t)) * env(0.6, 0.003, 0.18)
        i = int(k * 0.11 * SR); out[i:i + len(s)] += s
    return out * 0.35
def clink():
    t = tt(0.12); return sum(np.sin(2 * np.pi * f * t) for f in (2310, 3720, 5130)) * env(0.12, 0.001, 0.025) * 0.18
def noise(d): return rng.standard_normal(int(d * SR))
def bandnoise(d, lo, hi):
    x = noise(d); X = np.fft.rfft(x); f = np.fft.rfftfreq(len(x), 1 / SR)
    X[(f < lo) | (f > hi)] = 0; return np.fft.irfft(X, len(x))
def whoosh(d):
    x = bandnoise(d, 300, 3000); t = tt(d); e = np.sin(np.pi * t / d) ** 2; return x / (np.abs(x).max() + 1e-9) * e * 0.4
def glide(d, f0, f1, wave='sine'):
    t = tt(d); f = f0 + (f1 - f0) * (t / d) ** 0.8; ph = 2 * np.pi * np.cumsum(f) / SR
    return np.sin(ph) * np.minimum(1, t / 0.03) * np.minimum(1, (d - t) / 0.05)
def riffle(d):
    out = np.zeros(int(d * SR)); k = 0
    while (k * 0.045) < d - 0.05:
        b = bandnoise(0.03, 1500 + k * 120, 6000) * env(0.03, 0.001, 0.01); i = int(k * 0.045 * SR); out[i:i + len(b)] += b; k += 1
    return out / (np.abs(out).max() + 1e-9) * 0.25
def bloop(): return glide(0.14, 900, 280) * env(0.14, 0.002, 0.06) * 0.5
def squeak(): t = tt(0.3); return np.sin(2 * np.pi * (2200 + 500 * np.sin(2 * np.pi * 14 * t)) * t) * env(0.3, 0.01, 0.12) * 0.12
def organ(d=3.2):
    t = tt(d); out = np.zeros(len(t))
    for f in (65.4, 98.0, 130.8, 164.8, 196.0):
        for h, a in ((1, 1), (2, 0.5), (4, 0.25), (8, 0.1)): out += a * np.sin(2 * np.pi * f * h * t)
    return out / np.abs(out).max() * np.minimum(1, t / 0.08) * np.minimum(1, (d - t) / 0.8) * 0.4
def click(): return bandnoise(0.03, 800, 5000) * env(0.03, 0.0005, 0.006) * 0.25
def wood(): t = tt(0.09); return (np.sin(2 * np.pi * 720 * t) + 0.6 * np.sin(2 * np.pi * 1130 * t)) * env(0.09, 0.0005, 0.018) * 0.7
def pluck(f, d=0.5):
    n = int(SR / f); buf = rng.uniform(-1, 1, n); out = np.zeros(int(d * SR))
    for i in range(len(out)):
        out[i] = buf[i % n]; buf[i % n] = 0.5 * (buf[i % n] + buf[(i + 1) % n]) * 0.996
    return out * 0.6
def bass_bar(t0, notes, beat=0.25):
    for k, f in enumerate(notes):
        if f: put(pluck(f, 0.4), t0 + k * beat, 0.8)

# room tone: whole short, cut dead at the smash
t = tt(CUT); hum = 0.04 * np.sin(2 * np.pi * 55 * t) + 0.02 * np.sin(2 * np.pi * 110 * t) + 0.012 * bandnoise(CUT, 80, 400) / 3
put(hum, 0)
def bell(f0=1320.0, d=0.6):
    # a soft, low jingle (owner: the bright one was hard on the ears): no partials above ~3.5 kHz,
    # a 6 ms attack instead of a click, and quiet
    t = tt(d); return sum(a * np.sin(2 * np.pi * f0 * k * t) for k, a in ((1, 1), (2.0, 0.25), (2.76, 0.08))) * env(d, 0.006, 0.18) * 0.05
def sleigh(t0, n=8, gap=0.12):
    for k in range(n): put(bell(1320 + 90 * (k % 3), 0.4), t0 + k * gap + rng.uniform(0, 0.02))
# P1 title: the show's sitcom bass, two bars, the same as episode 1 (owner 2026-12-13)
E, G, A, B, D = 82.4, 98.0, 110.0, 123.5, 146.8
bass_bar(0.2, [E, 0, E, G, A, 0, A, G]); bass_bar(2.2, [E, 0, E, G, B, A, G, E])
# the camera drone buzzes whenever it is in the scene, and stops dead on the cut to panel 10
def buzz(d):
    t = tt(d); x = np.sign(np.sin(2 * np.pi * 180 * t)) * 0.5 + np.sin(2 * np.pi * 360 * t) * 0.3
    return x * (0.6 + 0.4 * np.sin(2 * np.pi * 3 * t)) * 0.025
for n in (2, 3, 4, 6, 7, 8):
    put(buzz(P[n]['dur']), P[n]['start'])
# P5 wrapping paper, then the bag pops out
s5 = P[5]['start']; put(riffle(0.5) * 1.4, s5 + 0.15); put(bloop(), s5 + 0.9)
# P8 Malcolm drops the bag: it hits the deck (fall 0.45 s after he lets go) with a wet splat
splat = bandnoise(0.2, 150, 1400) * env(0.2, 0.002, 0.12) * 0.55 + glide(0.2, 230, 80) * env(0.2, 0.003, 0.15) * 0.35
put(splat, P[8]['start'] + 0.5 + (2 * (156 - 92) / 618) ** 0.5)
# P10 the loose wire: a spring sproing
put(glide(0.5, 300, 900) * env(0.5, 0.01, 0.2) * 0.25, P[10]['start'] + 0.15)
# P11 one sleigh bell on "Christmas"
xm = next(l for l in S['lines'] if l['sub'].startswith('Merry'))
w = next((w for w in xm.get('words', []) if 'hrist' in w['w']), None)
sleigh((xm['t'] + w['s']) if w else xm['t'] + xm.get('on', 0), 4, 0.09)
# P12 flapping hands: quick swishes
for k in range(int(P[12]['dur'] / 0.19)): put(whoosh(0.12) * 0.5, P[12]['start'] + k * 0.19)
put(wood(), CUT - 0.05)
bass_bar(CUT + 0.6, [E, 0, G, A, 0, 0, E, 0])   # the closing bar, as episode 1
# VO
for l in S['lines']:
    with wave.open(os.path.join(HERE, l['wav'])) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(float) / 32768
        sr = w.getframerate()
    x = np.interp(np.arange(0, len(x), sr / SR), np.arange(len(x)), x)
    put(x, l['t'], 0.95)
mix /= max(1.0, np.abs(mix).max() / 0.92)
with wave.open(os.path.join(HERE, 'track.wav'), 'w') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((mix * 32767).astype(np.int16).tobytes())
json.dump({'cut': CUT, 'end': END}, open(os.path.join(HERE, 'ends.json'), 'w'))
print('track', round(END, 2), 's')
