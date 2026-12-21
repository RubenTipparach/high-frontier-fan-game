# Scratch VO for "Good Cop, Sad Cop": one wav per line with Piper. Writes vo/*.wav
# and schedule.json: lines, panels, and cues (named moments with a time: a photo
# slap, a sax phrase) that mix.py and anim.js both read, so a sound and its
# picture always share one number.
import json, os, subprocess, wave

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, '..', '.cache')
V = os.path.join(CACHE, 'voices')
PIPER = os.path.join(CACHE, 'venv', 'bin', 'piper')
VO = os.path.join(HERE, 'vo'); os.makedirs(VO, exist_ok=True)
v = lambda n: os.path.join(V, f'en_US-{n}-medium.onnx')
# model, length scale (bigger = slower), pitch (below 1 = deeper, same length)
VOICE = {
    # Ray was norman pitched down to 0.90: atmospheric, and nobody could make out a word
    # (owner: "hard to hear"). Clearest of eight in an audition over the score.
    'RAY': (v('hfc_male'), 1.1, 0.94),       # tired, sincere
    'OKAFOR': (v('ryan'), 0.98, 0.95),       # flat, has seen this before
    'DENISE': (v('hfc_female'), 1.0, 1.0),   # an accountant, calm
    'ROOKIE': (v('bryce'), 0.95, 1.06),      # first week
    'SUSPECT': (v('john'), 0.92, 1.0),
}
# Panels: (minimum length, lead-in, tail, items). An item is a line (speaker,
# subtitle, spoken) or a cue ('CUE', name, hold): it happens now, and the next
# item waits `hold` seconds.
PANELS = [
    # 1 the alley
    (3.0, 2.6, 0.5, [('OKAFOR', "Wallet's still here. Wasn't a robbery.", "Wallet's still here. Wasn't a robbery."),
                     ('CUE', 'look', 0.5),
                     ('RAY', 'He looks peaceful.', 'He looks peaceful.'),
                     ('CUE', 'sad1', 1.7),
                     ('RAY', 'My dad never looked peaceful.', 'My dad, never looked peaceful.'),
                     ('CUE', 'beat', 0.6),
                     ('OKAFOR', 'Ray.', 'Ray.')]),
    # 2 the title card
    (6.4, 0.0, 0.0, [('CUE', 'title', 6.4)]),
    # 3 the photo
    (3.0, 1.5, 0.2, [('CUE', 'slap', 0.5),
                     ('RAY', 'You recognize this man?', 'You recognize this man?'),
                     ('CUE', 'beat3', 0.5),
                     ('DENISE', 'No.', 'No.'),
                     ('CUE', 'beat3b', 0.6),
                     ('RAY', "That's my dad.", "That's my dad."),
                     ('CUE', 'sad2', 2.4)]),
    # 4 Tuesday night
    (3.0, 0.3, 0.3, [('RAY', 'Where were you Tuesday night?', 'Where were you Tuesday night?'),
                     ('DENISE', 'Home. Alone.', 'Home. Alone.'),
                     ('CUE', 'sit', 1.0),
                     ('RAY', 'Alone.', 'Alone.'),
                     ('CUE', 'sad3', 1.1),
                     ('RAY', 'Yeah.', 'Yeah.'),
                     ('RAY', 'Carol got the house.', 'Carol got the house.'),
                     ('RAY', 'Then the dog.', 'Then, the dog.'),
                     ('CUE', 'beat4', 0.45),
                     ('RAY', 'The dog got to choose.', 'The dog, got to choose.'),
                     ('CUE', 'dog', 1.5)]),
    # 5 behind the glass
    (3.0, 0.9, 0.7, [('ROOKIE', 'Is this a technique?', 'Is this a technique?'),
                     ('CUE', 'sip', 0.8),
                     ('OKAFOR', "It's a divorce.", "It's a divorce.")]),
    # 6 the confession
    (3.0, 0.5, 0.2, [('DENISE', 'Okay. I did it. I killed a man.', 'Okay. I did it. I killed a man.'),
                     ('CUE', 'sting', 1.3),
                     ('RAY', 'I killed a marriage.', 'I killed a marriage.'),
                     ('CUE', 'beat6', 0.4),
                     ('DENISE', 'With a wrench!', 'With a wrench!'),
                     ('CUE', 'beat6b', 0.45),
                     ('RAY', 'With silence.', 'With silence.'),
                     ('CUE', 'sad4', 2.2)]),
    # 7 the lawyer
    (3.0, 0.3, 0.9, [('DENISE', 'I want a lawyer.', 'I want a lawyer.'),
                     ('CUE', 'beat7', 0.7),
                     ('RAY', "That's what Carol said.", "That's what Carol said.")]),
    # 8 three pages
    (3.0, 0.2, 0.9, [('CUE', 'write', 2.6), ('CUE', 'slide', 0.8), ('CUE', 'read', 1.9),
                     ('RAY', 'Three pages.', 'Three pages.'),
                     ('CUE', 'beat8', 0.6),
                     ('RAY', "And you never once asked how I'M doing.", "And you never once asked, how I'm doing.")]),
    # 9 the lamp
    (3.0, 0.8, 0.8, [('CUE', 'lamp', 1.2),
                     ('DENISE', 'How are you doing, Ray?', 'How are you doing, Ray?'),
                     ('CUE', 'sob', 4.2), ('CUE', 'clock', 0.9),
                     ('DENISE', "And that's our time.", "And that's our time.")]),
    # 10 same time next week
    (3.0, 0.3, 0.2, [('CUE', 'cuffs', 1.4),
                     ('RAY', 'Same time next week?', 'Same time next week?'),
                     ('CUE', 'beat10', 0.4),
                     ('OKAFOR', "She's getting life, Ray.", "She's getting life, Ray."),
                     ('CUE', 'hope', 1.3),
                     ('RAY', 'Finally.', 'Finally.'),
                     ('CUE', 'beat10b', 0.35),
                     ('RAY', "Someone who'll stay.", "Someone who'll stay."),
                     ('CUE', 'sad5', 2.2)]),
    # 11 the tag
    (3.0, 0.4, 0.0, [('CUE', 'door', 1.5), ('CUE', 'tissues', 1.3),
                     ('SUSPECT', 'I did it.', 'I did it.'),
                     ('CUE', 'credits', 0.3)]),
]
GAP = 0.2
# Clarity: cut the rumble and the boxy 280 Hz, lift the consonants, even out the level.
# A low voice under a sax and a bass is lost without it.
CLEAR = {'RAY': 'highpass=f=90,equalizer=f=280:t=q:w=1:g=-3,equalizer=f=3000:t=q:w=0.9:g=5,acompressor=threshold=-24dB:ratio=3:attack=8:release=120:makeup=2',
         'OKAFOR': 'highpass=f=80,equalizer=f=3000:t=q:w=0.9:g=3'}

def say(i, who, text):
    model, scale, pitch = VOICE[who]
    raw, out = os.path.join(VO, 'raw.wav'), os.path.join(VO, f'{i:02d}{who[0].lower()}.wav')
    subprocess.run([PIPER, '-m', model, '--length-scale', f'{scale * pitch:.3f}', '-f', raw], input=text.encode(), check=True, capture_output=True)
    with wave.open(raw) as w: sr = w.getframerate()
    # deeper or higher by playing slower or faster; the length scale above cancels the change in speed
    subprocess.run(['ffmpeg', '-y', '-v', 'error', '-i', raw, '-af', f'asetrate={int(sr * pitch)},aresample={sr}' + (',' + CLEAR[who] if who in CLEAR else ''), '-ar', str(sr), out], check=True)
    os.remove(raw)
    with wave.open(out) as w: return out, w.getnframes() / w.getframerate()

sched, cues, panels, i, cursor = [], [], [], 0, 0.0
for n, (mind, lead, tail, items) in enumerate(PANELS, start=1):
    t = cursor + lead
    for k, it in enumerate(items):
        if it[0] == 'CUE':
            cues.append({'name': it[1], 't': round(t, 3), 'hold': it[2], 'panel': n}); t += it[2]; continue
        who, sub, spoken = it
        path, d = say(i, who, spoken); i += 1
        sched.append({'who': who, 'sub': sub, 'spoken': spoken, 'wav': os.path.relpath(path, HERE), 't': round(t, 3), 'd': round(d, 3), 'panel': n})
        t += d + (GAP if k < len(items) - 1 and items[k + 1][0] != 'CUE' else 0)
    dur = round(max(mind, t + tail - cursor), 2)
    panels.append({'n': n, 'start': round(cursor, 3), 'dur': dur})
    print(f'panel {n:>2}: {cursor:6.2f} + {dur:.2f}')
    cursor += dur
json.dump({'lines': sched, 'cues': cues, 'panels': panels, 'end': round(cursor, 3)}, open(os.path.join(HERE, 'schedule.json'), 'w'), indent=1)
print('runtime', round(cursor, 2))
