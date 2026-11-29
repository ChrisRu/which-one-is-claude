import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parent.parent
LOG_DIR = ROOT / ".generation"
BRIEFS = ROOT / "briefs.json"
MODELS = {"claude": "claude-opus-5-5", "codex": "gpt-6.2-sol"}

SHARED = """Build a complete, playable, single-page browser app for the fictional brief below. Open directly to the working app. Use realistic seeded data and a coherent, original visual design. Deliver the meaningful controls and interactions described in the brief, with visible feedback and real state changes. No backend is necessary.

Return the full source of ONE standalone HTML document in your final answer. Include all CSS and vanilla JavaScript in the document. Use no dependencies, CDNs, or external network requests. State can reset on reload. The app will run in an embedded frame with a desktop viewport of 1000 × 760 and may also be used at smaller widths. Use the brief as your only product input. Omit model, tool, generator, or author attribution. Return the HTML itself, with no explanation. Do not use tools or write to the filesystem.

Brief:
"""


def codex_environment(session_home):
    login = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "auth.json"
    link = session_home / "auth.json"
    if login.is_file() and not link.exists():
        try:
            link.symlink_to(login.resolve(strict=True))
        except FileExistsError:
            pass
    return {**os.environ, "CODEX_HOME": str(session_home)}


def read_claude(dst):
    payload = json.loads((dst / "stdout").read_text())
    if payload.get("is_error") or not payload.get("result"):
        raise RuntimeError(f"No successful Claude result. Logs in {dst.name}")
    active = list(payload.get("modelUsage", {}))
    if not any(model.startswith(MODELS["claude"]) for model in active):
        raise RuntimeError(f"Unexpected Claude model {active!r}. Logs in {dst.name}")
    return payload["result"]


def write_document(dst, response):
    matched = re.search(r"<!doctype\s+html\s*>.*?</html>", response, re.I | re.S)
    if not matched:
        raise RuntimeError(f"No complete HTML document. Logs in {dst.name}")
    file = dst / "page.html"
    temporary = file.with_suffix(".tmp")
    temporary.write_text(matched.group() + "\n")
    temporary.replace(file)


def launch(agent, prompt, log_key, effort, executable, session_home, preflight=False):
    LOG_DIR.mkdir(exist_ok=True)
    dst = LOG_DIR / log_key
    dst.mkdir(exist_ok=True)
    start = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="which-claude-preview-") as folder:
        last = Path(folder) / "response.txt"
        if agent == "claude":
            command = [
                executable, "--print", "--safe-mode", "--no-session-persistence",
                "--strict-mcp-config", "--model", MODELS[agent], "--effort", effort,
                "--tools", "", "--output-format", "json"
            ]
            env = {
                **os.environ, "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
                "DISABLE_NONESSENTIAL_MODEL_CALLS": "1",
            }
            env.pop("CLAUDECODE", None)
        else:
            command = [
                executable, "exec", "--ignore-user-config", "--ignore-rules",
                "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
                "--disable", "shell_tool", "--disable", "skill_search", "--disable", "apps",
                "--disable", "hooks", "--disable", "memories", "--disable", "plugins",
                "--disable", "remote_plugin", "--enable", "skip_host_skill_discovery",
                "-c", "project_doc_max_bytes=0", "-c", 'web_search="disabled"',
                "-c", f'model_reasoning_effort="{effort}"', "--model", MODELS[agent],
                "--color", "never", "--json", "-o", str(last), "-"
            ]
            env = codex_environment(session_home)
        (dst / "prompt.txt").write_text(prompt)
        with (dst / "stdout").open("w") as stdout, (dst / "stderr").open("w") as stderr:
            cp = subprocess.run(command, cwd=folder, env=env, text=True, input=prompt,
                                stdout=stdout, stderr=stderr, timeout=780, check=False)
        if cp.returncode:
            raise RuntimeError(f"{agent} exited {cp.returncode}. Logs in {dst.name}")
        response = read_claude(dst) if agent == "claude" else last.read_text()
        if preflight:
            if response.strip() != "READY":
                raise RuntimeError(f"Unexpected preflight response from {agent}")
        else:
            write_document(dst, response)
        print(f"{log_key} complete in {round(time.monotonic() - start)}s", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["preflight", "batch"])
    parser.add_argument("agent", choices=MODELS)
    parser.add_argument("ids", nargs="*")
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--effort", choices=["medium", "high"], default="medium")
    args = parser.parse_args()
    executable = shutil.which(args.agent)
    if not executable:
        parser.error(f"Install {args.agent} and put it on PATH.")
    with tempfile.TemporaryDirectory(prefix="which-claude-session-") as session_home:
        return generate(args, parser, executable, Path(session_home))


def generate(args, parser, executable, session_home):
    variant = args.agent if args.effort == "medium" else f"{args.agent}-{args.effort}"
    if args.mode == "preflight":
        launch(args.agent, "Reply with exactly the word READY. Do not use tools.",
               f"preflight-{variant}", args.effort, executable, session_home, preflight=True)
        return 0
    jobs = json.loads(BRIEFS.read_text())
    selected = [job for job in jobs if not args.ids or job["id"] in args.ids]
    if not selected:
        parser.error("No matching briefs.")
    failed = False
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as executor:
        tasks = {}
        for job in selected:
            key = f"{job['id']}-{variant}"
            if not (LOG_DIR / key / "page.html").exists():
                future = executor.submit(
                    launch, args.agent, SHARED + job["brief"], key, args.effort, executable, session_home
                )
                tasks[future] = key
        for future in concurrent.futures.as_completed(tasks):
            try:
                future.result()
            except Exception as exc:
                failed = True
                print(f"{tasks[future]}: {exc}", flush=True)
    return int(failed)

if __name__ == "__main__":
    raise SystemExit(main())
