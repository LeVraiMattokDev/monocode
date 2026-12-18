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
| focused-statuses | layout Focused avec un thread qui attend une approbation, un en cours et un terminé non lu (1280x800, avant et après) |
| settings-mcp | Réglages → MCP, accès assistant externe activé (après uniquement) |

Tailles : 1280x800, 1920x1080, small-900x600.

## Scénario focused-statuses

Avec `?statuses`, le harnais :
- ajoute une approbation en attente à « Relecture du serveur MCP » ;
- marque « Tests des raccourcis Windows » comme en cours ;
- fait terminer un vrai tour Claude sur « Refonte de la barre latérale » grâce à une fausse CLI Claude (stdout simulé). Le tour se termine pendant qu'un autre thread a le focus, ce qui le marque « terminé non lu » par le même chemin que dans l'app.

La capture `before` a été faite sur `upstream/main` (09d04436) avec ce même harnais, et la capture `after` sur `feature/monocode-v2` (90658bb).

`after/classic-1280x800.png` a été refaite : la version précédente était vide, parce qu'elle avait été prise avant que React ait fini de monter après un redémarrage à froid de Vite. Le script attend maintenant que l'UI soit rendue avant de capturer.
