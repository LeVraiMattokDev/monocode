# Captures MonoCode V2

- `before/` : `upstream/main` (09d04436), avant les changements.
- `after/` : `feature/monocode-v2`.

Les captures montrent la vraie UI React, servie par Vite (`--mode benchmark`) et photographiée par Chromium headless. Les appels natifs Tauri sont simulés (`tests/browser/screens.tsx`) et Windows est émulé (`navigator.platform = Win32`, user agent Windows).

Pour les refaire : `npx vite --mode benchmark --port 1436 --host 127.0.0.1`, puis `node scripts/capture-screens.mjs screens/after`.

| Scénario | Contenu |
| --- | --- |
| classic | layout classique |
| focused | layout Focused |
| wallpaper-classic, wallpaper-focused | fond d'écran pixel art |
| pixel-new-thread | nouveau thread (Ctrl+T) avec l'effet dither |
| light | thème clair |
| empty | aucun projet |
| settings-mcp | Réglages → MCP, accès assistant externe activé (après uniquement) |

Tailles : 1280x800, 1920x1080, small-900x600.
