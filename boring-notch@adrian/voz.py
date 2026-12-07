"""Transcriptor de voz del panel: wav -> texto por stdout.

Usa faster-whisper (el mismo que trae Hermes) con el modelo 'base' en CPU:
suficiente para dictado y no toca la GPU. Idioma fijado a espanol para no
gastar tiempo detectandolo.
"""
import sys

from faster_whisper import WhisperModel

model = WhisperModel('small', device='cpu', compute_type='int8')
segments, _info = model.transcribe(sys.argv[1], language='es', beam_size=1)
print(' '.join(s.text.strip() for s in segments).strip())
