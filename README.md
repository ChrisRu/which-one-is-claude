# Which one is Claude?

A browser game about spotting coding agents by their UI design. Each of the 12 rounds shows two playable takes on the same brief. Pick the one made by Claude Code and see the answer immediately.

[Play on Cloudflare Pages](https://which-one-is-claude.pages.dev/)

The matchup is Claude Opus 5.5 at medium versus GPT-6.2 Sol at high. The previews are labeled by agent in this repository, so browsing them reveals the answers.

## Build and run locally

```sh
python3 build.py
python3 -m http.server 8000 --directory dist
```

Open [the local game](http://localhost:8000). The build also works by opening `dist/index.html` directly in a browser.

`game.html` contains the game shell, `briefs.json` contains the shared briefs, and `previews/` contains the editable apps for each round.
