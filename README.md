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

## Generate previews

Use the signed-in Claude Code and Codex CLIs on your `PATH`. Codex can reuse a file-backed login from its usual configuration directory. These commands send the briefs to the respective services and write the output and logs to `.generation/`.

```sh
python3 tools/generate.py batch claude --effort medium
python3 tools/generate.py batch codex --effort high
```

Pass the same round ID before the flags in both commands to generate a single pair. Copy reviewed output into the matching files under `previews/` to include it in a build.

## Verify the game

```sh
python3 build.py
python3 tools/audit.py
node tools/verify.mjs
```

The browser checks use Node.js 22 or later and Brave. Set `BRAVE_BIN` if Brave is installed at a custom path.
