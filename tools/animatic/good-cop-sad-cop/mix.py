# Sound track for "Good Cop, Sad Cop": the score (music/*.strudel, rendered by
# tools/music/render.sh) and the scratch VO, placed by the cues in schedule.json.
# The gag is in the mix: the walking police bed stops dead every time Ray
# overshares, a lone sax takes the room, and the bed comes back with business.
# Effects are real CC0 recordings (art/sfx/, credits there). Writes track.wav and ends.json {end}.
#   python3 mix.py [--music-only]
import json, os, subprocess, sys, wave
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__)); SR = 44100
S = json.load(open(os.path.join(HERE, 'schedule.json')))
P = {p['n']: p for p in S['panels']}; C = {c['name']: c['t'] for c in S['cues']}
END = S['end'] + 6.6; N = int(END * SR); BAR = 3.2
def load(path):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-ac', '2', '-ar', str(SR), '-f', 's16le', '-'], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.int16).astype(float).reshape(-1, 2) / 32768
M = {k: load(os.path.join(HERE, 'music', k + '.ogg')) for k in ('theme', 'alley', 'walk', 'lament', 'sting')}
music, voice = np.zeros((N, 2)), np.zeros((N, 2))
def cue(name, t, d, gain, off=0.0, fin=0.02, fout=0.05):
    # play d seconds of a cue from `off`, at time t
    x = M[name][int(off * SR):int((off + d) * SR)].copy(); n = len(x)
    a, b = min(n, int(fin * SR)), min(n, int(fout * SR))
    if a: x[:a] *= np.linspace(0, 1, a)[:, None]
    if b: x[-b:] *= np.linspace(1, 0, b)[:, None]
    i = int(t * SR); j = min(N, i + n); music[i:j] += x[:j - i] * gain
line = lambda s: next(l for l in S['lines'] if s in l['sub'])
# the bed: segments of the walk, each picking up where it left off
WALK, SAX = 0.42, 0.62; pos = [0.0]
def walk(a, b):
    d = b - a
    if pos[0] + d > 36.9: pos[0] = 0.0
    cue('walk', a, d, WALK, pos[0], 0.02, 0.04); pos[0] = (pos[0] + d)
def sax(t, bar, bars, gain=SAX, until=None):
    d = bars * BAR + 0.9
    if until: d = min(d, until - t)
    cue('lament', t, d, gain, bar * BAR, 0.01, 0.7)
cue('alley', 0, C['title'] - 0.4, 0.5, 0, 0.6, 0.12); sax(C['sad1'], 0, 1.3)
cue('theme', C['title'], 7.6, 0.95, 0, 0.0, 1.4)
walk(P[3]['start'] + 0.4, C['beat3b']); sax(C['sad2'] - 0.2, 2, 1, until=P[4]['start'] + 0.2)
walk(P[4]['start'], C['sit'] + 0.1); sax(C['sad3'] - 0.6, 4, 3.4, until=P[5]['start'] + 0.1)
walk(P[5]['start'], C['sip'] + 0.05)                          # stops for the sip; "It's a divorce." is dry
walk(P[6]['start'], C['sting']); cue('sting', C['sting'], 3.4, 0.9, 0, 0, 1.5)
sax(C['sad4'] - 0.3, 8, 1, until=P[7]['start'] + 0.1)
walk(P[7]['start'], C['beat7']); sax(line("That's what Carol")['t'] + 1.2, 10, 1, until=P[8]['start'] + 0.3)
walk(C['write'], C['read']); sax(C['beat8'] - 0.3, 11, 1.2, until=C['lamp'])
sax(C['sob'], 13, 1.4, 0.8, until=C['clock'])                 # the sax does the sobbing
walk(P[10]['start'], C['hope'] - 0.25); sax(C['hope'], 15, 2.2, until=C['door'] + 0.2)
walk(C['door'], S['lines'][-1]['t'] - 0.15)     # the last line: Denise says "I did it" too
cue('sting', C['credits'], 3.0, 0.95, 0, 0, 1.2); cue('theme', C['credits'] + 2.4, 5.6, 0.8, 7 * BAR, 0.3, 1.2)
for l in S['lines']:
    with wave.open(os.path.join(HERE, l['wav'])) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(float) / 32768; sr = w.getframerate()
    x = np.interp(np.arange(0, len(x), sr / SR), np.arange(len(x)), x)
    body = x[np.abs(x) > 0.02]; x *= 0.15 / (np.sqrt((body ** 2).mean()) + 1e-9)     # every voice at one level
    i = int(l['t'] * SR); j = min(N, i + len(x)); voice[i:j] += x[:j - i, None]
# effects: a real recording per named moment, peak-levelled
sfxb = np.zeros((N, 2))
def sfx(name, t, peak, d=None, fin=0.0, fout=0.05):
    x = load(os.path.join(HERE, 'art', 'sfx', name + '.mp3'))
    if d: x = np.tile(x, (int(np.ceil(d * SR / len(x))), 1))[:int(d * SR)].copy()
    x = x / (np.abs(x).max() + 1e-9) * peak
    a, b = min(len(x), int(fin * SR)), min(len(x), int(fout * SR))
    if a: x[:a] *= np.linspace(0, 1, a)[:, None]
    if b: x[-b:] *= np.linspace(1, 0, b)[:, None]
    i = int(t * SR); j = min(N, i + len(x)); sfxb[i:j] += x[:j - i]
sfx('rain', 0, 0.17, C['title'], 0.5, 0.15); sfx('siren', 0.2, 0.12)
sfx('type', 0.5, 0.2, 0.95); sfx('type', C['title'] + 2.4, 0.32, 2.2)
sfx('type', P[3]['start'] + 0.1, 0.2, 0.85); sfx('type', P[5]['start'] + 0.05, 0.18, 0.55)
sfx('slap', C['slap'] - 0.05, 0.75); sfx('chair', C['sit'] + 0.1, 0.3); sfx('sip', C['sip'] + 0.02, 0.45)
sfx('chair', line('Okay. I did it.')['t'] + 1.75, 0.22)
sfx('pen', C['write'], 0.3, 2.5); sfx('slide', C['slide'] + 0.05, 0.35); sfx('pages', C['read'] + 0.1, 0.3)
sfx('lamp', C['lamp'] + 0.3, 0.32); sfx('click', C['lamp'] + 0.95, 0.3)
sfx('clock', C['clock'] - 0.1, 0.42, line("And that's our time")['t'] - C['clock'] + 0.1, 0.02, 0.1)
sfx('cuffs', C['cuffs'] + 0.1, 0.32); sfx('door', C['door'], 0.4); sfx('slide2', C['tissues'], 0.35)
# the room itself: the wall clock, barely there, so a dead stop is a silence and not a dropout
sfx('clock', P[3]['start'], 0.035, C['clock'] - 0.1 - P[3]['start'], 0.3, 0.05); sfx('clock', line("And that's our time")['t'], 0.035, S['end'] - line("And that's our time")['t'])
# the music ducks 11 dB under a line, 120 ms in and 350 ms out
e = np.abs(voice[:, 0]) > 0.01; duck = np.zeros(N // 441 + 1)
for k in range(len(duck)): duck[k] = e[k * 441:(k + 1) * 441].any()
g, cur = np.zeros(len(duck)), 0.0
for k, v in enumerate(duck): cur += (v - cur) * (0.12 if v > cur else 0.03); g[k] = cur
gain = 10 ** (-11 * np.interp(np.arange(N) / 441, np.arange(len(g)), g) / 20)
mix = music * gain[:, None] + (0 if '--music-only' in sys.argv else voice + sfxb)
mix = np.tanh(mix * 1.15) ; mix /= max(1.0, np.abs(mix).max() / 0.92)
with wave.open(os.path.join(HERE, 'track.wav'), 'w') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((mix * 32767).astype(np.int16).tobytes())
json.dump({'end': round(END, 3)}, open(os.path.join(HERE, 'ends.json'), 'w'))
sec = [20 * np.log10(np.sqrt((mix[k * SR:(k + 1) * SR] ** 2).mean()) + 1e-6) for k in range(int(END))]
print('track', round(END, 2), 's; dB per second:', ' '.join(f'{x:.0f}' for x in sec))
