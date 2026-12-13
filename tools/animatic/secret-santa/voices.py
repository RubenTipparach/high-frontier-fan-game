# Scratch VO for "Secret Santa" (Bernal Family ep. 2): one wav per line with
# Piper, panels sized to the natural read. Writes vo/*.wav and schedule.json.
import json, os, subprocess, wave

HERE = os.path.dirname(os.path.abspath(__file__))
# Voices and the Python env live in tools/animatic/.cache (setup.sh, git-ignored).
CACHE = os.path.join(HERE, '..', '.cache')
V = os.path.join(CACHE, 'voices')
PIPER = os.path.join(CACHE, 'venv', 'bin', 'piper')
VO = os.path.join(HERE, 'vo'); os.makedirs(VO, exist_ok=True)
VOICE = {
    'VEE': (os.path.join(V, 'en_US-amy-medium.onnx'), 0.86),        # bright, quick streamer
    'MALCOLM': (os.path.join(V, 'en_US-joe-medium.onnx'), 1.02),    # slow, flat, half asleep
}
TITLE = 4.2   # panel 1: the title card over the exterior, long enough for the two-bar theme
# Panels 2..n: (minimum length, lead-in, tail, [(speaker, subtitle, spoken text)])
PANELS = [
    (3.0, 0.5, 0.4, [('VEE', "Hi chat! It's Secret Santa on the Bernal!", "Hi chat! It's Secret Santa on the Bernal!")]),
    (2.0, 0.3, 0.4, [('MALCOLM', "Please don't stream this.", "Please don't stream this.")]),
    (2.0, 0.2, 0.5, [('VEE', 'Chat says open it!', 'Chat says open it!')]),
    (2.5, 1.1, 0.6, [('MALCOLM', '...A bag of water.', 'A bag of water.')]),
    (3.0, 0.3, 0.5, [('VEE', 'Budget was twenty aqua!', 'Budget was twenty aqua!'),
                     ('MALCOLM', 'This is from my tank.', 'This is from my tank.')]),
    (2.0, 0.2, 0.6, [('VEE', "Chat says it's sustainable!", "Chat says it's sustainable!")]),
    (3.0, 0.8, 0.4, [('MALCOLM', 'I knitted you a jumper.', 'I knitted you a jumper.'),
                     ('VEE', 'Aww! What from?', 'Aww! What from?')]),
    (2.0, 0.3, 0.9, [('MALCOLM', 'Your camera drone.', 'Your camera drone.')]),
    (2.5, 1.3, 0.8, [('VEE', "...We're offline.", "We're offline.")]),
    (2.0, 0.4, 0.6, [('MALCOLM', 'Merry Christmas.', 'Merry Christmas.')]),
    (2.5, 0.3, 0.9, [('VEE', 'What do I do with my hands?', 'What do I do with my hands?')]),
]
GAP = 0.18

def say(i, who, text):
    model, scale = VOICE[who]
    out = os.path.join(VO, f'{i:02d}.wav')
    subprocess.run([PIPER, '-m', model, '--length-scale', f'{scale:.3f}', '-f', out],
                   input=text.encode(), check=True, capture_output=True)
    with wave.open(out) as w:
        return out, w.getnframes() / w.getframerate()

# Panels stretch to fit natural reads (the cut follows the voice track).
sched, panels, i = [], [{'n': 1, 'start': 0, 'dur': TITLE}], 0
cursor = TITLE
for n, (mind, lead, tail, lines) in enumerate(PANELS, start=2):
    clips = [say(i + k, who, spoken) for k, (who, _, spoken) in enumerate(lines)]
    t = cursor + lead
    for k, ((who, sub, spoken), (path, d)) in enumerate(zip(lines, clips)):
        sched.append({'who': who, 'sub': sub, 'spoken': spoken, 'wav': os.path.relpath(path, HERE), 't': round(t, 3), 'd': round(d, 3), 'panel': n})
        t += d + (GAP if k < len(lines) - 1 else 0)
    dur = round(max(mind, t + tail - cursor), 2)
    panels.append({'n': n, 'start': round(cursor, 3), 'dur': dur})
    print(f'panel {n:>2}: {cursor:6.2f} + {dur:.2f}')
    cursor += dur
    i += len(lines)
json.dump({'lines': sched, 'panels': panels, 'end': round(cursor, 3)}, open(os.path.join(HERE, 'schedule.json'), 'w'), indent=1)
print('runtime', round(cursor, 2))
