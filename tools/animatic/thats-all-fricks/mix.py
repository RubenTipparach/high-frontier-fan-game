# Sound track for "That's All, Fricks!": a soft studio room tone, the show's sax
# and slap-bass theme, a door, the crash, the studio audience (real CC0 recordings in art/sfx/; the
# laugh track is a cast member and gets its cues from schedule.json 'aud') and the
# scratch VO. Writes track.wav and ends.json {freeze, cut, end}.
import json, os, re, sys, wave
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

HERE = os.path.dirname(os.path.abspath(__file__))
SR = 44100
S = json.load(open(os.path.join(HERE, 'schedule.json')))
P = {p['n']: p for p in S['panels']}
LAST = max(P)
roar = next(a for a in S['aud'] if a['panel'] == LAST)
FREEZE = roar['t'] + 0.9                       # the yellowed freeze frame, on the roar
CUT = P[LAST]['start'] + P[LAST]['dur']        # the logo card slams on
BLACK = CUT + 3.6                              # black, silence
END = BLACK + 2.6                              # ... one last little cheer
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
# every sound effect and every audience reaction is a real CC0 recording
# (art/sfx/, sources in art/sfx/CREDITS.md). Owner: the synthesized laugh track,
# cheers and effects were awful; "all audience reactions MUST use real audio".
def load_sfx(name):
    import subprocess
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', os.path.join(HERE, 'art', 'sfx', name), '-ac', '1', '-ar', str(SR), '-f', 's16le', '-'], capture_output=True, check=True).stdout
    x = np.frombuffer(raw, dtype=np.int16).astype(float) / 32768
    return x / np.abs(x).max()
def fit(x, d, tail=0.5):
    # cut a clip to its cue length plus a tail, fading out (never stretched)
    x = x[:int((d + tail) * SR)].copy()
    f = min(len(x), int(tail * SR)); x[-f:] *= np.linspace(1, 0, f)
    return x
def mixdown(*parts):
    n = max(len(p) for p, _ in parts); out = np.zeros(n)
    for p, g in parts: out[:len(p)] += p * g
    return out / np.abs(out).max()
SFX = {k: load_sfx(f) for k, f in {
    'aww': 'aww-phmiller42-cc0.mp3', 'clap1': 'applause1-jayfrosting-cc0.mp3', 'clap2': 'applause2-jayfrosting-cc0.mp3',
    'big': 'laugh-big.mp3', 'lone': 'laugh-lone.mp3', 'cheer': 'cheer.mp3', 'cheer2': 'cheer-short.mp3', 'ooh': 'ooh.mp3',
    'crash': 'crash.mp3', 'door_open': 'door-open.mp3', 'door_shut': 'door-shut.mp3'}.items()}
LAUGHS = [load_sfx(f'laugh-{c}.mp3') for c in 'abcdf']        # one radio-show audience, burst by burst
BIG = [load_sfx('laugh-e.mp3'), load_sfx('laugh-g.mp3')]       # its two longest, loudest bursts
# P2 the front door: open, then shut behind Gary
put(SFX['door_open'] * 0.35, P[2]['start'] + 0.05); put(SFX['door_shut'] * 0.4, word_t("I'm home", 'home', 'e') + 0.3)
# P10 the crash: tyres squeal, then the car through the wall (the clip's impact is 1.37 s in)
s10 = P[10]['start']; hit = s10 + 1.5
put(SFX['crash'] * 0.6, hit - 1.37)
# the studio audience
def reaction(a, seed):
    k, d, lv = a['kind'], a['d'], a['level']
    if k == 'laugh': x = fit(LAUGHS[seed % len(LAUGHS)], d)
    elif k == 'lone': x = fit(SFX['lone'], d, 0.3)
    elif k == 'applause': x = fit(SFX['clap1' if seed % 2 else 'clap2'], d)
    elif k == 'aww': x = fit(SFX['aww'], d)
    elif k == 'ooh': x = fit(SFX['ooh'], d)
    elif k == 'whoop': x = fit(SFX['cheer2'], d)
    elif k == 'ovation': x = mixdown((fit(SFX['clap1'], d), 1.0), (fit(SFX['cheer'], d), 0.8))
    elif k == 'roar': x = mixdown((fit(BIG[seed % 2], d), 1.0), (fit(SFX['clap2'], d), 0.6))
    elif k == 'hysteria': x = mixdown((fit(SFX['big'], d), 1.0), (fit(BIG[(seed + 1) % 2], d), 0.8))
    else: return np.zeros(1)                    # 'silence'
    # level by loudness, not peak: a sitcom laugh sits a few dB under the lines
    body = x[:int(d * SR)] if len(x) > int(d * SR) else x
    target = {'lone': -27.0}.get(k, -19.0) + 20 * np.log10(max(lv, 0.05))
    x = x * 10 ** ((target - 20 * np.log10(np.sqrt((body ** 2).mean()) + 1e-9)) / 20)
    return x / max(1.0, np.abs(x).max() / 0.95)
for i, a in enumerate(S['aud']):
    put(reaction(a, i), a['t'])
# the freeze, the logo card, black, one last little cheer
theme(FREEZE, 2)
put(wood(), CUT - 0.02); put(slap(E, 0.8), CUT, 0.8)
put(fit(SFX['cheer2'], 1.2) * 0.25, BLACK + 1.0, 0.7)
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
