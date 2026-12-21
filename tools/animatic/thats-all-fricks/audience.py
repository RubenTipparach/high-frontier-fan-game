# The studio audience for "That's All, Fricks!": a crowd built from many different
# speakers of Piper's multi-speaker LibriTTS voice. Each member says their own
# laugh / whoop / "ooh" / "aww", pitched and timed a little differently, and the
# crowd is summed, given a room, and rolled off above ~4 kHz so it never stabs the
# ears (owner, ep. 2: "the jingle is hard on my ears").
#
# Writes aud/bank/<kind>-<k>.wav (one member each, cached) and exposes
# crowd(kind, dur, size, seed) for mix.py. Run alone to write aud/test.wav.
import os, sys, wave
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, '..', '.cache')
MODEL = os.path.join(CACHE, 'voices', 'en_US-libritts_r-medium.onnx')
BANK = os.path.join(HERE, 'aud', 'bank'); os.makedirs(BANK, exist_ok=True)
SR = 44100
rng0 = np.random.default_rng(11)

# what each kind of audience member says (piper reads these as words)
LINES = {
    'laugh': ['ha ha ha ha ha!', 'hahaha hahaha!', 'ha ha ha!', 'heh heh heh heh!', 'ho ho ho ha ha!', 'ahahaha ha!', 'hah hah hah hah!'],
    'whoop': ['woo!', 'wooo hoo!', 'whoo!', 'yeah!', 'woo woo!'],
    'ooh': ['oooooooh!', 'ooooh!', 'ohhhhhh!'],
    'aww': ['awwwwww.', 'awwww!', 'aww.'],
    'gasp': ['huh!', 'hah!', 'oh!'],
    'cough': ['ahem.', 'hm hm.'],
}
_voice = None
def _load():
    global _voice
    if _voice is None:
        from piper import PiperVoice
        _voice = PiperVoice.load(MODEL)
    return _voice

def member(kind, k):
    """One audience member's clip (float mono at SR), cached on disk."""
    path = os.path.join(BANK, f'{kind}-{k:03d}.wav')
    if not os.path.exists(path):
        from piper import SynthesisConfig
        r = np.random.default_rng(hash((kind, k)) & 0xffffffff)
        text = LINES[kind][k % len(LINES[kind])]
        spk = int(r.integers(0, 904))
        ls = {'ooh': 1.9, 'aww': 1.7}.get(kind, 1.0) * r.uniform(0.75, 1.1)
        cfg = SynthesisConfig(speaker_id=spk, length_scale=ls, noise_scale=r.uniform(0.6, 0.9), noise_w_scale=r.uniform(0.7, 1.1))
        pcm = b''.join(c.audio_int16_bytes for c in _load().synthesize(text, syn_config=cfg))
        with wave.open(path, 'w') as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(_load().config.sample_rate); w.writeframes(pcm)
    with wave.open(path) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), np.int16) / 32768; sr = w.getframerate()
    return np.interp(np.arange(0, len(x), sr / SR), np.arange(len(x)), x)

def _pitch(x, ratio):                  # resample: a different throat, a little faster or slower
    return np.interp(np.arange(0, len(x) - 1, ratio), np.arange(len(x)), x)
def _lowpass(x, fc):                   # two one-pole passes: a soft, warm roll-off
    a = np.exp(-2 * np.pi * fc / SR)
    for _ in range(2): x = _iir(x, a)
    return x
def _iir(x, a):
    # y[n] = (1-a) x[n] + a y[n-1], computed in blocks for speed
    y = np.empty_like(x); prev = 0.0; b = 1 - a
    B = 4096; powers = a ** np.arange(1, B + 1)
    for i in range(0, len(x), B):
        blk = x[i:i + B]; n = len(blk)
        # y = b * conv(blk, a^k) + prev * a^(k+1)
        c = np.convolve(blk, a ** np.arange(n))[:n] * b
        y[i:i + n] = c + prev * powers[:n]
        prev = y[i + n - 1]
    return y
def _room(x, rt=0.45):                 # a small studio: early reflections + a short decaying tail
    n = int(rt * SR); t = np.arange(n) / SR
    ir = rng0.standard_normal(n) * np.exp(-t / (rt / 4)) * 0.035
    ir[0] = 1.0
    for d, g in ((0.013, 0.35), (0.021, 0.25), (0.034, 0.18)): ir[int(d * SR)] += g
    return np.convolve(x, ir)[:len(x) + n]

def claps(dur, size, seed):
    """Applause: each person claps at their own rate; soft, band-limited claps."""
    r = np.random.default_rng(seed); N = int(dur * SR); out = np.zeros(N + SR)
    cl = int(0.012 * SR)
    for p in range(size):
        rate = r.uniform(3.2, 5.5); t = r.uniform(0, 0.25)
        amp = r.uniform(0.4, 1.0)
        while t < dur:
            i = int(t * SR); burst = r.standard_normal(cl) * np.exp(-np.arange(cl) / (0.0025 * SR)) * amp
            out[i:i + cl] += burst
            t += 1 / rate * r.uniform(0.85, 1.15)
    out = _iir(out, np.exp(-2 * np.pi * 2600 / SR)) - _iir(out, np.exp(-2 * np.pi * 500 / SR))   # band 500 Hz to 2.6 kHz
    return out

def shape(n, dur, rise=0.15, fall=0.6):
    t = np.arange(n) / SR
    return np.clip(t / rise, 0, 1) * np.clip((dur - t) / fall, 0, 1) ** 1.5

def crowd(kind, dur, size=24, seed=1, level=1.0):
    """A whole audience reaction, dur seconds (tails may ring a little past)."""
    r = np.random.default_rng(seed)
    N = int((dur + 0.8) * SR); out = np.zeros(N)
    if kind in ('laugh', 'whoop', 'ooh', 'aww', 'gasp'):
        pool = 40 if kind == 'laugh' else 24
        for m in range(size):
            x = _pitch(member(kind, int(r.integers(0, pool))), r.uniform(0.85, 1.2))
            # laughs keep going: a member may laugh twice across a long reaction
            t0 = r.uniform(0, 0.25 if kind != 'laugh' else min(0.5, dur * 0.3))
            reps = 1 if kind != 'laugh' else max(1, int(dur / max(0.4, len(x) / SR) + 0.5))
            for k in range(reps):
                i = int((t0 + k * len(x) / SR * r.uniform(0.85, 1.05)) * SR)
                if i >= N: break
                seg = x[: N - i] * r.uniform(0.35, 1.0) * (0.85 ** k)
                out[i:i + len(seg)] += seg
        out /= max(1.0, np.sqrt(size) * 0.9)
    if kind in ('applause', 'whoop'):
        c = claps(dur, 30 if kind == 'applause' else 18, seed)[:N]; out[:len(c)] += c * (0.22 if kind == 'applause' else 0.12)
    if kind == 'cough':
        x = member('cough', int(r.integers(0, 4))); out[:len(x)] += x * 0.8
    out *= shape(N, dur + 0.3)
    out = _lowpass(out, 4200)
    out = _room(out)[:N]
    pk = np.abs(out).max() or 1
    return out / pk * 0.5 * level

if __name__ == '__main__':
    seq = [('laugh', 2.2), ('ooh', 1.8), ('applause', 2.5), ('whoop', 2.2), ('aww', 2.0), ('laugh', 3.0), ('cough', 0.8)]
    parts = [np.concatenate([crowd(k, d, seed=i), np.zeros(int(0.3 * SR))]) for i, (k, d) in enumerate(seq)]
    x = np.concatenate(parts)
    with wave.open(os.path.join(HERE, 'aud', 'test.wav'), 'w') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes((np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes())
    print('wrote aud/test.wav', round(len(x) / SR, 1), 's')
