# Word timing for every VO clip (faster-whisper, word timestamps). Adds to each
# line in schedule.json: words [{w, s, e}] relative to the clip start, and
# on / off (first word start, last word end) so subtitles, mouths and gags sit on
# the voice, not on the clip's silent head and tail.
import json, os
from faster_whisper import WhisperModel

HERE = os.path.dirname(os.path.abspath(__file__))
S = json.load(open(os.path.join(HERE, 'schedule.json')))
model = WhisperModel('base.en', device='cpu', compute_type='int8')
for l in S['lines']:
    segs, _ = model.transcribe(os.path.join(HERE, l['wav']), word_timestamps=True, language='en', beam_size=5)
    words = [{'w': w.word.strip(), 's': round(w.start, 3), 'e': round(w.end, 3)} for seg in segs for w in seg.words]
    l['words'] = words
    if words:
        l['on'], l['off'] = words[0]['s'], words[-1]['e']
    print(f"{l['sub'][:34]:36s} {' '.join(w['w'] + '@' + str(w['s']) for w in words)}")
json.dump(S, open(os.path.join(HERE, 'schedule.json'), 'w'), indent=1)
