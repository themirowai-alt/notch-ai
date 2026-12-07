#!/usr/bin/env python3
"""Palabra de activacion "Hey Hermes" — version de flujo continuo.

Un UNICO pw-record volcando a stdout: el indicador del microfono queda
FIJO en vez de parpadear (antes se grababa en trozos de 2.4 s y el icono
aparecia y desaparecia sin parar). El flujo se analiza en ventanas de
2.4 s con suelo de ruido adaptativo; lo que sobresale se transcribe con
Whisper tiny y, si suena "hermes", abre el panel en modo dictado.
"""
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

import numpy as np
from faster_whisper import WhisperModel

VENTANA_S = 2.4
BYTES_VENTANA = int(16000 * 2 * VENTANA_S)
ENFRIAMIENTO_S = 10

modelo = WhisperModel('tiny', device='cpu', compute_type='int8')
historial_rms = []
wav_tmp = str(Path(tempfile.gettempdir()) / 'hey-hermes-trozo.wav')

flujo = subprocess.Popen(
    ['pw-record', '--rate', '16000', '--channels', '1', '-'],
    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
flujo.stdout.read(44)          # cabecera RIFF del flujo
print('hey-hermes: escuchando (flujo continuo)', flush=True)


def leer_ventana():
    falta = BYTES_VENTANA
    partes = []
    while falta > 0:
        trozo = flujo.stdout.read(falta)
        if not trozo:
            raise EOFError('pw-record se cerro')
        partes.append(trozo)
        falta -= len(trozo)
    return b''.join(partes)


while True:
    try:
        crudo = leer_ventana()
    except EOFError:
        sys.exit(1)                    # systemd lo reinicia

    datos = np.frombuffer(crudo, dtype=np.int16)
    rms = float(np.sqrt(np.mean(datos.astype(np.float64) ** 2)))
    historial_rms.append(rms)
    if len(historial_rms) > 15:
        historial_rms.pop(0)
    piso = float(np.percentile(historial_rms, 25))
    if rms < max(400.0, piso * 1.6):
        continue

    with wave.open(wav_tmp, 'w') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(crudo)
    try:
        segmentos, _ = modelo.transcribe(wav_tmp, language='es', beam_size=1)
        texto = ' '.join(s.text for s in segmentos).lower()
    except Exception as e:
        print('hey-hermes:', e, file=sys.stderr, flush=True)
        continue

    # tiny translitera el nombre de mil maneras: se acepta cualquier cosa
    # que suene a "ermes" (hermes, ermes, hermés, hermez, airmes, hermas...)
    import re
    # Diagnostico: se registra TODO lo que se transcribe, para poder ver
    # como escribe whisper-tiny el nombre en la practica.
    print(f'hey-hermes: oido -> {texto.strip()!r}', flush=True)

    # Frontera de palabra al inicio, pero final flexible: tiny suele
    # pegar el nombre a lo siguiente ("hermeso", "hermesabre") y la
    # frontera final lo descartaba. Sigue sin colar "mes" ni "duermes"
    # porque exige el arranque er-/her-/air-.
    if re.search(r'\b(?:h?[eaéo]r|air)\s?m[eéa][sz]', texto):
        print('hey-hermes: activado ->', texto.strip(), flush=True)
        subprocess.run([
            'gdbus', 'call', '--session', '--dest', 'org.gnome.Shell',
            '--object-path', '/com/adrian/BoringNotch',
            '--method', 'com.adrian.BoringNotch.AbrirPanelIAVoz',
        ], capture_output=True)
        # durante el enfriamiento se sigue LEYENDO el flujo (si no, la
        # tuberia se llena y pw-record se atasca), pero se tira todo
        fin = time.monotonic() + ENFRIAMIENTO_S
        while time.monotonic() < fin:
            leer_ventana()
