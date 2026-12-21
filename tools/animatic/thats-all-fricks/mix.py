# Sound track for "That's All, Fricks!": a soft studio room tone, the show's sax
# and slap-bass theme, a door, the crash, the studio audience (audience.py; the
# laugh track is a cast member and gets its cues from schedule.json 'aud') and the
# scratch VO. Writes track.wav and ends.json {freeze, cut, end}.
import json, os, re, sys, wave
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from audience import crowd

HERE = os.path.dirname(os.path.abspath(__file__))
SR = 44100
S = json.load(open(os.path.join(HERE, 'schedule.json')))
P = {p['n']: p for p in S['panels']}
LAST = max(P)
roar = next(a for a in S['aud'] if a['panel'] == LAST)
FREEZE = roar['t'] + 0.9                       # the yellowed freeze frame, on the roar
CUT = P[LAST]['start'] + P[LAST]['dur']        # the logo card slams on
BLACK = CUT + 3.6                              # black, silence
END = BLACK + 2.6                              # ... a lone "wooo"
N = int(END * SR)
mix = np.zeros(N)
rng = np.random.default_rng(7)

def put(sig, t, gain=1.0):
    i = int(t * SR)
    if i >= N or i + len(sig) <= 0: return
    if i < 0: sig, i = sig[-i:], 0
    j = min(N, i + len(sig)); mix[i:j] += sig[: j - i] * gain
def tt(d): return np.arange(int(d * SR)) / SR
def env(d, a=0.005, r=0.2):
    t = tt(d); return np.minimum(1, t / max(a, 1e-4)) * np.exp(-t / r)
def noise(d): return rng.standard_normal(int(d * SR))
def bandnoise(d, lo, hi):
    x = noise(d); X = np.fft.rfft(x); f = np.fft.rfftfreq(len(x), 1 / SR)
    X[(f < lo) | (f > hi)] = 0; return np.fft.irfft(X, len(x))
def glide(d, f0, f1):
    t = tt(d); f = f0 + (f1 - f0) * (t / d) ** 0.8; ph = 2 * np.pi * np.cumsum(f) / SR
    return np.sin(ph) * np.minimum(1, t / 0.03) * np.minimum(1, (d - t) / 0.05)
def word_t(sub, pat, edge='s'):
    l = next(x for x in S['lines'] if sub in x['sub'])
    w = next((w for w in l.get('words', []) if re.search(pat, w['w'], re.I)), None)
    return l['t'] + (w[edge] if w else l.get('on', 0))
def pluck(f, d=0.5, bright=0.5):
    n = int(SR / f); buf = rng.uniform(-1, 1, n); out = np.zeros(int(d * SR))
    for i in range(len(out)):
        out[i] = buf[i % n]; buf[i % n] = bright * buf[i % n] + (1 - bright) * buf[(i + 1) % n]; buf[i % n] *= 0.997
    return out * 0.6
def slap(f, d=0.35):
    # slap bass: a plucked string plus a short thumb thump, soft on top
    t = tt(d); thump = np.sin(2 * np.pi * f * 2 * t) * env(d, 0.002, 0.03) * 0.4
    return pluck(f, d, 0.62) + thump
def bass_bar(t0, notes, beat=0.25, gain=0.75):
    for k, f in enumerate(notes):
        if f: put(slap(f), t0 + k * beat, gain)
def sax(f, d, gain=0.16):
    # a breathy alto: odd-heavy harmonics, slow vibrato after the attack, rolled off
    t = tt(d); vib = 1 + 0.006 * np.sin(2 * np.pi * 5.2 * t) * np.clip((t - 0.15) / 0.2, 0, 1)
    ph = 2 * np.pi * np.cumsum(f * vib) / SR
    x = sum(a * np.sin(h * ph) for h, a in ((1, 1), (2, 0.45), (3, 0.5), (4, 0.18), (5, 0.2), (6, 0.06)))
    x = x + bandnoise(d, 900, 3200) * 0.08
    e = np.clip(t / 0.06, 0, 1) * np.clip((d - t) / 0.12, 0, 1)
    return x * e * gain
def phrase(t0, notes, beat=0.25):
    for f, b in notes:
        if f: put(sax(f, b * beat * 0.95), t0)
        t0 += b * beat
def brush(t0, bars, beat=0.25):
    for k in range(bars * 8):
        put(bandnoise(0.07, 2000, 6000) * env(0.07, 0.003, 0.025) * (0.05 if k % 2 else 0.08), t0 + k * beat)
        if k % 4 == 2: put(bandnoise(0.12, 300, 2500) * env(0.12, 0.002, 0.05) * 0.16, t0 + k * beat)
def wood(): t = tt(0.09); return (np.sin(2 * np.pi * 720 * t) + 0.6 * np.sin(2 * np.pi * 1130 * t)) * env(0.09, 0.0005, 0.018) * 0.7

E, G, A, B, D = 82.4, 98.0, 110.0, 123.5, 146.8           # the show bass (episode 1)
e4, g4, a4, b4, d5, e5 = 329.6, 392.0, 440.0, 493.9, 587.3, 659.3

def theme(t0, bars=4):
    # four bars: the episode-1 bass line under a sax hook, brushes on the backbeat
    for k in range(bars):
        bass_bar(t0 + k * 2, [E, 0, E, G, A, 0, A, G] if k % 2 == 0 else [E, 0, E, G, B, A, G, E])
    brush(t0, bars)
    hook = [(b4, 1), (a4, 1), (g4, 1), (e4, 3), (0, 2), (g4, 1), (a4, 1), (b4, 2), (d5, 2), (b4, 2),
            (e5, 2), (d5, 1), (b4, 1), (a4, 2), (g4, 2), (a4, 1), (g4, 1), (e4, 4)]
    phrase(t0 + 0.0, hook[: bars * 5])

# room: a quiet studio, gone at the logo card
t = tt(CUT); put(0.010 * bandnoise(CUT, 60, 500) + 0.012 * np.sin(2 * np.pi * 60 * t), 0)
# P1 title run: the theme, four bars, a wood block on each "starring" freeze
theme(0.25, 4)
t1 = {b['name']: b['t'] for b in P[1]['beats']}
for k in ('GARY', 'LINDA', 'KYLE', 'DOUG'): put(wood() * 0.5, t1[k] + 0.75)
# P2 the front door: open, then shut behind Gary
def door(close=False):
    d = 0.35; x = bandnoise(d, 80, 900) * env(d, 0.004, 0.08 if close else 0.14)
    x = x * (0.5 if close else 0.25)
    if not close:                              # the hinge
        c = glide(0.25, 500, 380) * env(0.25, 0.01, 0.1) * 0.06; x[:len(c)] += c
    return x
put(door(), P[2]['start'] + 0.05); put(door(True), word_t("I'm home", 'home', 'e') + 0.3)
# P10 the crash: tyres screech, a car through the wall, rubble, then nothing at all
s10 = P[10]['start']
d = 1.3; tsc = tt(d)
screech = np.sin(2 * np.pi * np.cumsum(1250 + 180 * np.sin(2 * np.pi * 7 * tsc) - 250 * tsc / d) / SR) * 0.5 + bandnoise(d, 900, 3200) * 0.6
put(screech * np.clip(tsc / 0.3, 0, 1) * np.clip((d - tsc) / 0.05, 0, 1) * 0.12, s10 + 0.2)
hit = s10 + 1.5
put(glide(0.8, 90, 35) * env(0.8, 0.002, 0.35) * 0.7, hit)                 # body thump
put(bandnoise(1.6, 120, 3500) * env(1.6, 0.002, 0.4) * 0.35, hit)           # wall coming in
for k in range(14):                                                          # bricks and plaster settling
    put(bandnoise(0.06, 300, 2500) * env(0.06, 0.002, 0.02) * rng.uniform(0.08, 0.2), hit + 0.4 + rng.uniform(0, 1.2))
put(np.sin(2 * np.pi * 1900 * tt(0.5)) * env(0.5, 0.002, 0.12) * 0.015, hit + 0.15)   # a hubcap
# the studio audience
def load_sfx(name):
    import subprocess
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', os.path.join(HERE, 'art', 'sfx', name), '-ac', '1', '-ar', str(SR), '-f', 's16le', '-'], capture_output=True, check=True).stdout
    x = np.frombuffer(raw, dtype=np.int16).astype(float) / 32768
    return x / np.abs(x).max()
AWW = load_sfx('aww-phmiller42-cc0.mp3')
def reaction(a, seed):
    k, d, lv = a['kind'], a['d'], a['level']
    if k == 'ovation':                         # a roar of laughs and cheering, one whistle (no claps: owner)
        x = crowd('laugh', d, 36, seed, 1.0); y = crowd('whoop', d, 28, seed + 1, 1.0)
        n = max(len(x), len(y)); out = np.zeros(n); out[:len(x)] += x; out[:len(y)] += y * 0.9
        w = glide(0.55, 1400, 2300) * env(0.55, 0.02, 0.3) * 0.08; out[int(0.5 * SR):int(0.5 * SR) + len(w)] += w
        return out / np.abs(out).max() * 0.5 * lv
    if k in ('hysteria', 'roar'):
        x = crowd('laugh', d, 40, seed, 1.0); y = crowd('whoop', d, 30, seed + 1, 1.0)
        n = max(len(x), len(y)); out = np.zeros(n); out[:len(x)] += x; out[:len(y)] += y * 0.55
        return out / np.abs(out).max() * 0.5 * lv
    if k == 'lone': return crowd('laugh', d, 1, seed, lv)
    if k == 'aww': return AWW * lv * 0.5        # a real studio-audience aww (CC0, see art/sfx/CREDITS.md)
    return crowd(k, d, 24, seed, lv)
for i, a in enumerate(S['aud']):
    put(reaction(a, 100 + i), a['t'], 0.7)
# the freeze, the logo card, black, a lone "...wooo"
theme(FREEZE, 2)
put(wood(), CUT - 0.02); put(slap(E, 0.8), CUT, 0.8)
put(crowd('whoop', 0.9, 1, 7, 0.45), BLACK + 1.0, 0.7)
# VO
for l in S['lines']:
    with wave.open(os.path.join(HERE, l['wav'])) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(float) / 32768
        sr = w.getframerate()
    x = np.interp(np.arange(0, len(x), sr / SR), np.arange(len(x)), x)
    put(x, l['t'], 0.95)
mix[int(BLACK * SR):int((BLACK + 1.0) * SR)] *= np.linspace(1, 0, int(SR * 1.0)) ** 2   # silence on black, then the lone woo
mix /= max(1.0, np.abs(mix).max() / 0.92)
with wave.open(os.path.join(HERE, 'track.wav'), 'w') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((mix * 32767).astype(np.int16).tobytes())
json.dump({'freeze': round(FREEZE, 3), 'cut': round(CUT, 3), 'black': round(BLACK, 3), 'end': round(END, 3)}, open(os.path.join(HERE, 'ends.json'), 'w'))
print('track', round(END, 2), 's')
