# Notch AI

A macOS-style **Dynamic Island / notch for GNOME Shell 50** with a built-in **voice AI assistant**, written from scratch. The projects that inspired it (boring.notch, Sapphire) are Swift and only run on macOS.

```bash
./instalar.sh              # notch + voice assistant
./instalar.sh --solo-notch # notch only
./desinstalar.sh
```

## The notch

- **Closed:** replaces the panel clock with spinning album art, date and time, and an equalizer that only moves while audio is playing.
- **On hover:** expands into widgets for music (controls plus **synced lyrics**), weather and a calendar you can scroll through.
- **Detail views:** full-screen karaoke lyrics, an hourly forecast and a month grid. Also includes a camera mirror and compact notifications.

**Design details:** the silhouette is drawn with Cairo using quadratic Bézier fillets instead of circular arcs. The motion uses real damped springs with SwiftUI's formula, stepped frame by frame because Clutter has no springs.

## The assistant

| Shortcut | Action |
|---|---|
| `Ctrl+Alt+A` | Open the panel |
| `Ctrl+Alt+E` | Ask about the **selected text** |
| `Ctrl+Alt+G` | Ask about the **screen** (screenshot attached) |

Spanish docs: [README.es.md](README.es.md)
