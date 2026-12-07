# Notch AI

Muesca estilo macOS para GNOME Shell 50, con asistente de IA por voz
integrado. Extensión escrita desde cero: los proyectos que la inspiran
([boring.notch](https://github.com/TheBoredTeam/boring.notch),
[Sapphire](https://github.com/cshariq/Sapphire)) son Swift y **solo
funcionan en macOS**.

```bash
./instalar.sh              # muesca + voz (pregunta antes de descargar)
./instalar.sh --solo-notch # solo la muesca
./desinstalar.sh
```

**Reinicia la sesión al terminar.** GNOME cachea los módulos de las
extensiones y en Wayland no se pueden recargar en caliente.

---

## La muesca

**Cerrada** — sustituye al reloj del panel: carátula girando como un
vinilo, fecha y hora, y un ecualizador que solo se mueve si suena algo.

**Al pasar el ratón** se despliega en una barra de widgets:

| Widget | Qué hace |
|---|---|
| Música | Carátula, título, artista, volumen, controles y **letra sincronizada** |
| Tiempo | Icono, temperatura, ciudad, condición, viento y humedad |
| Calendario | Semana navegable con la **rueda del ratón** |

Pulsando cada widget se abre su vista de detalle dentro de la propia
muesca: **letra a pantalla completa** (karaoke con la línea actual en
ámbar), **pronóstico por horas**, y **rejilla del mes** con meses
navegables hacia adelante y atrás.

También: **espejo de cámara**, notificaciones como actividad compacta
(sin duplicar el banner de GNOME), y botón directo al asistente.

### Diseño

La silueta se dibuja con Cairo, no con CSS: los filetes cóncavos
superiores usan **curvas de Bézier cuadráticas** —igual que Sapphire—
porque un arco de circunferencia entra al borde con curvatura constante y
se lee como un recorte de compás; la Bézier entra tangente y se afila.

Las animaciones son **muelles amortiguados reales**, con la fórmula de
SwiftUI y los parámetros medidos del código de Sapphire:

```
abrir   spring(response 0.40, damping 0.55)   rebota
cerrar  spring(response 0.30, damping 0.98)   asienta sin rebote
hover   spring(response 0.25, damping 0.55)   pre-expansión al acercarse
letra   spring(response 0.80, damping 0.80)   desplazamiento del karaoke
```

Clutter no tiene muelles, así que se lleva la línea de tiempo a mano y se
escriben los valores fotograma a fotograma.

---

## El asistente

| Atajo | Qué hace |
|---|---|
| `Ctrl+Alt+A` | Abre el panel |
| `Ctrl+Alt+E` | Pregunta sobre el **texto seleccionado** |
| `Ctrl+Alt+G` | Pregunta sobre la **pantalla** (captura adjunta) |

El panel es un cristal *liquid glass* pintado con Cairo: tinte, canto
especular doble, brillo interior y un barrido de luz al abrirse. Mientras
escucha o habla, el borde entero respira con los colores de Siri.

**Motores** (selector en la cabecera):

- **Rápido** — llamada directa a Ollama local. ~5 s.
- **Hermes** — el agente completo: terminal, ficheros, memoria. ~35 s,
  porque arranca todo su andamiaje en cada pregunta.
- **Claude** — vía el CLI de Claude Code, si lo tienes.

Las preguntas con captura se desvían solas a un motor con visión.

### Voz

Toca el micro (o di **"Hey Hermes"**) y entra en **modo Live**: hablas,
corta solo al callar, responde **hablando**, y vuelve a escuchar. Bucle
continuo hasta que te calles, digas "adiós", escribas o lo cierres.

Todo local: Whisper para entender, Piper para hablar. **El audio no sale
del equipo.** Con "Hey Hermes" activo, el indicador del micrófono queda
encendido de forma permanente — es lo honesto, está escuchando.

---

## Requisitos

- **GNOME Shell 50** en Wayland (usa APIs que no existen antes)
- PipeWire (`pw-record`, `pw-play`) para la voz
- Un motor de IA: [Ollama](https://ollama.com) local, o
  [Hermes](https://github.com/NousResearch/hermes-agent), o el CLI de Claude
- ~800 MB para los modelos de voz (se descargan al instalar, opcional)

Sin motor de IA la muesca funciona igual; solo el panel queda sin
respuestas. Sin la pila de voz, el panel funciona escribiendo.

---

## Ajustes

Constantes al principio de `extension.js`:

| Constante | Controla |
|---|---|
| `COLLAPSED_W/H` | Tamaño cerrada |
| `FILETE` | Anchura de los filetes cóncavos |
| `RADIO_CERRADA` / `RADIO_ABIERTA` | Redondeo inferior por estado |
| `HOVER_ESCALA` | Pre-expansión al acercar el ratón |
| `MUELLE_*` | Los muelles de cada animación |
| `NOTIF_*` | Tamaño y duración de las notificaciones |
| `LY_ALTO` / `LY_VISOR` | Altura de línea y visor del karaoke |
| `FRACCION_PANTALLA` | Ancho de la barra respecto a la pantalla |

Tras editar, reinicia la sesión.

---

## Limitaciones conocidas

- **Carátulas de navegadores snap**: Brave publica la imagen en
  `/tmp/snap-private-tmp/...` (root:root 0700). GNOME Shell no puede
  leerla y no hay arreglo posible desde la extensión — cae al icono de la
  aplicación. Spotify sí funciona (publica una URL).
- **Sin refracción en el cristal**: el desenfoque del Shell es
  rectangular y no se puede recortar en redondo. El material tiene todo
  lo demás (tinte, especular, brillo, barrido).
- **Dock**: Dash2Dock Animated tiene un fallo propio por el que se queda
  robando los clics del borde inferior. `tools/fix-dock.sh --vigilar` lo
  detecta y reconstruye solo.

## Licencia

Código propio bajo GPL-3.0, como el resto de extensiones de GNOME Shell.
No incluye recursos de Apple.
