# Scratch VO for "That's All, Fricks!": one wav per line with Piper, plus the
# studio audience's reaction slots (the laugh track is a cast member: it takes
# time in the cut like a line does). Writes vo/*.wav and schedule.json, where
# schedule.json carries lines (as every episode) and aud (crowd cues for mix.py).
import json, os, subprocess, wave

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, '..', '.cache')
V = os.path.join(CACHE, 'voices')
PIPER = os.path.join(CACHE, 'venv', 'bin', 'piper')
VO = os.path.join(HERE, 'vo'); os.makedirs(VO, exist_ok=True)
VOICE = {
    'GARY': (os.path.join(V, 'en_US-joe-medium.onnx'), 0.98),       # sitcom dad
    'LINDA': (os.path.join(V, 'en_US-amy-medium.onnx'), 0.95),      # sitcom mom, dry
    'KYLE': (os.path.join(V, 'en_US-bryce-medium.onnx'), 1.0),      # teen
    'DOUG': (os.path.join(V, 'en_GB-alan-medium.onnx'), 0.84),      # wacky neighbour, fast
}
# Panel 1: the "Starring the Fricks" title run. Beats inside it (anim.js reads
# the same numbers): logo, Gary, Linda, Kyle, Doug, couch wave, logo.
TITLE_BEATS = [('logo', 1.6), ('GARY', 1.3), ('LINDA', 1.3), ('KYLE', 1.3), ('DOUG', 1.5), ('couch', 1.4), ('logo2', 1.0)]
TITLE = round(sum(d for _, d in TITLE_BEATS), 2)
INTRO = [('DOUG', 'HEY-OOO!', 'Hay, ohhhh!', 'DOUG', 0.25)]     # (who, sub, spoken, beat, offset in beat)
INTRO_AUD = [('whoop', 'DOUG', 0.7, 1.2, 0.5)]               # (kind, beat, offset, dur, level)

# Panels 2..n: (minimum length, lead-in, tail, items). An item is a line
# (speaker, subtitle, spoken) or an audience slot ('AUD', kind, dur, hold, level):
# the crowd sounds for dur seconds, the next line comes in after hold seconds
# (dialogue steps on the tail of a laugh, as on a real taping).
# 'GARY&LINDA' voices both at once.
PANELS = [
    # 2 front door
    (2.5, 0.4, 0.2, [('GARY', "Frick yeah, I'm home!", "Frick yeah, I'm home!"),
                     ('AUD', 'applause', 2.2, 1.2, 0.8)]),
    # 3 couch
    (3.0, 0.2, 1.0, [('LINDA', 'Sit down, Gary. Kyle got arrested.', 'Sit down, Gary. Kyle got arrested.'),
                     ('LINDA', 'For shoplifting.', 'For shoplifting.'),
                     ('AUD', 'laugh', 2.4, 1.6, 0.8)]),
    # 4 the vest
    (3.0, 0.2, 0.2, [('GARY', 'Kyle! What did you steal?', 'Kyle! What did you steal?'),
                     ('KYLE', '...A sweater vest.', 'A sweater vest.'),
                     ('AUD', 'laugh', 3.0, 2.4, 0.95)]),
    # 5 not funny
    (3.0, 0.1, 0.3, [('GARY', "That's not funny, son.", "That's not funny, son."),
                     ('AUD', 'laugh', 2.6, 1.5, 1.0),
                     ('GARY', "It's NOT!", "It's not!"),
                     ('AUD', 'applause', 2.0, 1.4, 0.8)]),
    # 6 never home
    (3.0, 0.3, 0.2, [('LINDA', "This is your fault. You're never home.", "This is your fault. You're never home."),
                     ('GARY', "I'm home right now!", "I'm home right now!"),
                     ('AUD', 'laugh', 1.6, 0.9, 0.7),
                     ('LINDA', 'Barely.', 'Barely.'),
                     ('AUD', 'ooh', 2.2, 1.6, 0.85)]),
    # 7 divorce
    (3.0, 0.1, 1.2, [('GARY', 'You know what, Linda?', 'You know what, Linda?'),
                     ('LINDA', 'I want a divorce.', 'I want a divorce.'),
                     ('AUD', 'ovation', 4.0, 3.2, 1.0)]),
    # 8 who gets me
    (3.0, 0.3, 0.2, [('KYLE', 'So... who gets me?', 'So. Who gets me?'),
                     ('AUD', 'silence', 1.3, 1.3, 0),
                     ('GARY&LINDA', '...Doug.', {'GARY': 'Daag.', 'LINDA': 'Dug.'}),
                     ('AUD', 'laugh', 3.4, 2.8, 1.0)]),
    # 9 to camera
    (3.0, 0.4, 0.3, [('LINDA', 'What is WRONG with you people?', 'What is wrong with you people?'),
                     ('LINDA', 'Our family is falling apart!', 'Our family is falling apart!'),
                     ('AUD', 'aww', 2.0, 2.0, 0.8),
                     ('AUD', 'lone', 0.9, 0.9, 0.7),
                     ('AUD', 'laugh', 2.6, 2.2, 0.95)]),
    # 10 the crash (screech + crash are mix.py sound effects in the lead-in)
    (3.0, 3.4, 0.2, [('DOUG', 'HEY-OOOO! I heard I got a kid!', 'Hay, ohhhh! I heard I got a kid!'),
                     ('AUD', 'hysteria', 3.4, 2.4, 1.0),
                     ('DOUG', 'Sorry about the wall. Brakes.', 'Sorry about the wall. Brakes.'),
                     ('AUD', 'laugh', 1.8, 1.2, 0.8)]),
    # 11 are you happy now (then the freeze, mix.py / anim.js)
    (3.0, 0.6, 0.2, [('GARY', '...Are you happy now?', 'Are you happy now?'),
                     ('AUD', 'roar', 4.2, 2.6, 1.0)]),
]
GAP = 0.18

def say(i, who, text):
    model, scale = VOICE[who]
    out = os.path.join(VO, f'{i:02d}{who[0].lower()}.wav')
    subprocess.run([PIPER, '-m', model, '--length-scale', f'{scale:.3f}', '-f', out],
                   input=text.encode(), check=True, capture_output=True)
    with wave.open(out) as w:
        return out, w.getnframes() / w.getframerate()

beat_t, c = {}, 0.0
for name, d in TITLE_BEATS:
    beat_t[name] = c; c += d
sched, aud, i = [], [], 0
for who, sub, spoken, beat, off in INTRO:
    path, d = say(i, who, spoken); i += 1
    sched.append({'who': who, 'sub': sub, 'spoken': spoken, 'wav': os.path.relpath(path, HERE), 't': round(beat_t[beat] + off, 3), 'd': round(d, 3), 'panel': 1})
for kind, beat, off, d, lvl in INTRO_AUD:
    aud.append({'kind': kind, 't': round(beat_t[beat] + off, 3), 'd': d, 'level': lvl, 'panel': 1})

panels = [{'n': 1, 'start': 0, 'dur': TITLE, 'beats': [{'name': n, 't': round(beat_t[n], 3), 'd': d} for n, d in TITLE_BEATS]}]
cursor = TITLE
for n, (mind, lead, tail, items) in enumerate(PANELS, start=2):
    t = cursor + lead
    for k, it in enumerate(items):
        last = k == len(items) - 1
        if it[0] == 'AUD':
            _, kind, d, hold, lvl = it
            if kind != 'silence':
                aud.append({'kind': kind, 't': round(t, 3), 'd': d, 'level': lvl, 'panel': n})
            t += hold if not last else hold
            continue
        who, sub, spoken = it
        ds = []
        for w in who.split('&'):
            sp = spoken[w] if isinstance(spoken, dict) else spoken   # per-voice spelling (Piper mispronounces some words)
            path, d = say(i, w, sp); i += 1; ds.append(d)
            sched.append({'who': w, 'sub': sub, 'spoken': sp, 'wav': os.path.relpath(path, HERE), 't': round(t, 3), 'd': round(d, 3), 'panel': n})
        t += max(ds) + (GAP if not last else 0)
    dur = round(max(mind, t + tail - cursor), 2)
    panels.append({'n': n, 'start': round(cursor, 3), 'dur': dur})
    print(f'panel {n:>2}: {cursor:6.2f} + {dur:.2f}')
    cursor += dur
json.dump({'lines': sched, 'aud': aud, 'panels': panels, 'end': round(cursor, 3)}, open(os.path.join(HERE, 'schedule.json'), 'w'), indent=1)
print('runtime', round(cursor, 2))
