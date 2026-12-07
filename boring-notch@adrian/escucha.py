"""Dictado natural: graba, corta solo al callar, transcribe y saca el texto.

Lee el wav de pw-record EN CRUDO (la cabecera de un wav en crecimiento
miente: dice 0 muestras hasta que se cierra) y mide la energia RMS en
ventanas de 200 ms: con voz detectada y ~1.3 s de silencio, corta y
transcribe. Tope de 20 s; sin voz en 6 s, sale sin texto.
"""
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

VENTANA_S = 0.2
SILENCIO_CORTE_S = 1.3
ESPERA_VOZ_S = 6.0
TOPE_S = 20.0
CABECERA = 44          # cabecera RIFF estandar de pw-record

wav = str(Path(tempfile.gettempdir()) / f'notch-dictado-{time.monotonic_ns()}.wav')
grab = subprocess.Popen(
    ['pw-record', '--rate', '16000', '--channels', '1', wav],
    stderr=subprocess.DEVNULL)

hablo = False
silencio = 0.0
inicio = time.monotonic()
pos = CABECERA
# Umbrales RELATIVOS al suelo de ruido de la sala, medido en las primeras
# ventanas: con musica de fondo un umbral fijo o no corta nunca o corta
# siempre. Voz = muy por encima del suelo; silencio = cerca del suelo.
piso_muestras = []
umbral_voz = 99999.0
umbral_sil = 0.0
try:
    while True:
        time.sleep(VENTANA_S)
        t = time.monotonic() - inicio
        # Los topes van ANTES de leer nada: un `continue` tras leer los
        # saltaba y el bucle no acababa nunca.
        if (hablo and silencio >= SILENCIO_CORTE_S) or t >= TOPE_S:
            break
        if not hablo and t >= ESPERA_VOZ_S:
            break
        try:
            tam = os.path.getsize(wav)
        except OSError:
            continue
        if tam <= pos:
            continue
        with open(wav, 'rb') as f:
            f.seek(pos)
            crudo = f.read((tam - pos) & ~1)
        pos += len(crudo)
        if not crudo:
            continue
        datos = np.frombuffer(crudo, dtype=np.int16)
        rms = float(np.sqrt(np.mean(datos.astype(np.float64) ** 2)))
        if len(piso_muestras) < 3:
            piso_muestras.append(rms)
            if len(piso_muestras) == 3:
                piso = float(np.median(piso_muestras))
                umbral_voz = max(400.0, piso * 1.8)
                umbral_sil = max(300.0, piso * 1.3)
            continue
        if rms >= umbral_voz:
            hablo = True
            silencio = 0.0
        elif hablo and rms < umbral_sil:
            silencio += VENTANA_S
        # entre ambos umbrales: zona neutra, ni voz ni silencio
finally:
    grab.terminate()
    grab.wait()

if hablo:
    from faster_whisper import WhisperModel
    modelo = WhisperModel('small', device='cpu', compute_type='int8')
    segs, _ = modelo.transcribe(wav, language='es', beam_size=1)
    print(' '.join(s.text.strip() for s in segs).strip())
Path(wav).unlink(missing_ok=True)
