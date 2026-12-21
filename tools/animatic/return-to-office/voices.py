# Scratch VO for the animatic: one wav per line with Piper, then a schedule that
# fits each panel's lines inside the panel. Writes vo/*.wav and schedule.json.
import json, os, subprocess, wave

HERE = os.path.dirname(os.path.abspath(__file__))
# Voices and the Python env live in tools/animatic/.cache (setup.sh, git-ignored).
CACHE = os.path.join(HERE, '..', '.cache')
V = os.path.join(CACHE, 'voices')
PIPER = os.path.join(CACHE, 'venv', 'bin', 'piper')
VO = os.path.join(HERE, 'vo'); os.makedirs(VO, exist_ok=True)
VOICE = {
    'DUKE': (os.path.join(V, 'en_GB-northern_english_male-medium.onnx'), 0.8),
    'ANSELM': (os.path.join(V, 'en_GB-alan-medium.onnx'), 0.92),
}
# (panel start, panel end, [(speaker, subtitle, spoken text)])
PANELS = [
    (4, 8, [('DUKE', 'Padre. Email from corporate.', 'Padre! Email from corporate.')]),
    (8, 12, [('ANSELM', 'We are four billion kilometres from corporate.', 'We are four billion kilometres. From corporate.')]),
    (12, 17, [('DUKE', '"To boost collaboration, all colonists will return to the office three days a week."', 'To boost collaboration, all colonists will return to the office, three days a week.')]),
    (17, 23, [('ANSELM', 'The office is in LEO. That is a thirty-year Hohmann transfer.', 'The office is in low Earth orbit. That is a thirty year Hohmann transfer.'),
              ('DUKE', '"We value your flexibility."', 'We value your flexibility.')]),
    (23, 29, [('ANSELM', 'If we leave today, we arrive for Tuesday... of 2056.', 'If we leave today, we arrive for Tuesday. Of twenty fifty six.'),
              ('DUKE', "And then we're late for Wednesday.", "And then we're late for Wednesday."),
              ('ANSELM', 'Of 2086.', 'Of twenty eighty six.')]),
    (29, 35, [('DUKE', 'Ooh, commuter benefit!', 'Ooh! Commuter benefit!'), ('ANSELM', 'What is it?', 'What is it?'),
              ('DUKE', 'One aqua.', 'One aqua.'), ('ANSELM', 'For thirty years of fuel?', 'For thirty years of fuel?'), ('DUKE', '"Taxable."', 'Taxable.')]),
    (35, 41, [('ANSELM', 'Who decided this?', 'Who decided this?'), ('DUKE', "Brent. Joined last week. He's hybrid.", "Brent. Joined last week. He's hybrid."),
              ('ANSELM', 'From the building... next to the office.', 'From the building. Next to the office.')]),
    (41, 46, [('DUKE', 'Mandatory fun. Pizza party Friday.', 'Mandatory fun! Pizza party Friday.'), ('ANSELM', 'Will it arrive?', 'Will it arrive?'),
              ('DUKE', 'In thirty years. Cold.', 'In thirty years. Cold.')]),
    (46, 50, [('ANSELM', 'I took a vow of obedience, Duke. Not this.', 'I took a vow of obedience, Duke. Not this.')]),
    (50, 56, [('DUKE', 'I\'m replying "Per my last email."', "I'm replying. Per my last email."), ('ANSELM', 'We have never sent an email.', 'We have never sent an email.'),
              ('DUKE', "They don't know that.", "They don't know that.")]),
    (56, 59.5, [('DUKE', '...Wanna call in sick?', 'Wanna call in sick?'), ('ANSELM', 'Until 2086.', 'Until twenty eighty six.')]),
]

def say(i, who, text, scale):
    model, base = VOICE[who]
    out = os.path.join(VO, f'{i:02d}.wav')
    subprocess.run([PIPER, '-m', model, '--length-scale', f'{base * scale:.3f}', '-f', out],
                   input=text.encode(), check=True, capture_output=True)
    with wave.open(out) as w:
        return out, w.getnframes() / w.getframerate()

# Panels stretch to fit natural reads (the cut follows the voice track).
LEAD = {4: 0.4, 8: 0.4, 12: 0.4, 17: 0.4, 23: 0.3, 29: 0.4, 35: 0.3, 41: 0.4, 46: 0.6, 50: 0.3, 56: 0.6}
TAIL = {4: 0.3, 8: 0.4, 12: 0.4, 17: 0.3, 23: 0.5, 29: 0.5, 35: 0.4, 41: 0.4, 46: 0.7, 50: 0.6, 56: 0.8}
GAP = 0.15
sched, panels, i = [], [{'n': 1, 'start': 0, 'dur': 4}], 0
cursor = 4.0
for n, (start, end, lines) in enumerate(PANELS, start=2):
    clips = [say(i + k, who, spoken, 1.0) for k, (who, _, spoken) in enumerate(lines)]
    t = cursor + LEAD[start]
    pause = 0.7 if start == 56 else GAP   # the beat before "Until 2086"
    for k, ((who, sub, _), (path, d)) in enumerate(zip(lines, clips)):
        sched.append({'who': who, 'sub': sub, 'wav': os.path.relpath(path, HERE), 't': round(t, 3), 'd': round(d, 3), 'panel': n})
        t += d + (pause if k < len(lines) - 1 else 0)
    need = t + TAIL[start] - cursor
    dur = round(max(end - start, need), 2)
    panels.append({'n': n, 'start': round(cursor, 3), 'dur': dur})
    print(f'panel {n:>2}: {cursor:6.2f} + {dur:.2f} (board {end - start})')
    cursor += dur
    i += len(lines)
json.dump({'lines': sched, 'panels': panels, 'end': round(cursor, 3)}, open(os.path.join(HERE, 'schedule.json'), 'w'), indent=1)
print('runtime', round(cursor, 2))
