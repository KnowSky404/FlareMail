"""Render only the managed Wiki pages into an existing Wiki checkout."""

import argparse
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WIKI = "https://github.com/KnowSky404/FlareMail/wiki"
SOURCE = "https://github.com/KnowSky404/FlareMail/blob/main"
MIRRORS = {
    "docs/USER_GUIDE.md": "User-Guide",
    "DEPLOY.md": "Deployment",
    "docs/DEPLOY_WITH_AGENT.md": "Deploy-With-Agent",
    "docs/DEPLOYMENT.md": "Maintenance",
    "docs/PRODUCTION_CHECKLIST.md": "Production-Checklist",
    "docs/AI.md": "AI",
    "docs/TELEGRAM.md": "Telegram",
    "docs/MCP.md": "Remote-MCP",
    "docs/WORKFLOW.md": "Development-Workflow",
    "docs/wiki/README.md": "Documentation-Maintenance",
}
TRANSLATIONS = {
    "User-Guide": ("User-Guide-zh-CN",),
    "Deployment": ("Deployment-zh-CN",),
    "Maintenance": ("Maintenance-zh-CN",),
    "Production-Checklist": ("Maintenance-zh-CN",),
    "Telegram": ("Integrations-zh-CN",),
    "Remote-MCP": ("Integrations-zh-CN",),
}
LINK = re.compile(r"(\]\()([^\s)]+)(\))")


def rewrite_links(body, source):
    def replace(match):
        target = match[2]
        if target.startswith(("#", "/")) or re.match(r"^[\w+.-]+:", target):
            return match[0]
        path, separator, anchor = target.partition("#")
        relative = (ROOT / source).parent.joinpath(path).resolve().relative_to(ROOT)
        mirrored = MIRRORS.get(relative.as_posix())
        url = f"{WIKI}/{mirrored}" if mirrored else f"{SOURCE}/{relative.as_posix()}"
        return f"{match[1]}{url}{separator}{anchor}{match[3]}"

    return LINK.sub(replace, body)


def with_navigation(body, links):
    heading, newline, rest = body.partition("\n")
    return f"{heading}{newline}\n{' · '.join(links)}\n{rest}"


def render(destination):
    for source, page in MIRRORS.items():
        body = rewrite_links((ROOT / source).read_text(encoding="utf-8"), source)
        links = ["[Wiki Home](Home)", f"[Repository source]({SOURCE}/{source})"]
        links.extend(f"[简体中文概览]({target})" for target in TRANSLATIONS.get(page, ()))
        (destination / f"{page}.md").write_text(with_navigation(body, links), encoding="utf-8")

    for name in ("Home", "_Sidebar", "User-Guide-zh-CN", "Deployment-zh-CN",
                 "Maintenance-zh-CN", "Integrations-zh-CN"):
        filename = f"{name}.md"
        body = (ROOT / "docs/wiki" / filename).read_text(encoding="utf-8")
        counterparts = [page for page, translations in TRANSLATIONS.items() if name in translations]
        if counterparts:
            links = ["[Wiki 首页](Home)"]
            links.extend(f"[English: {page.replace('-', ' ')}]({page})" for page in counterparts)
            body = with_navigation(body, links)
        (destination / filename).write_text(body, encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wiki_checkout", type=Path)
    args = parser.parse_args()
    if not (args.wiki_checkout / ".git").exists():
        parser.error("wiki_checkout must be an existing Git checkout")
    render(args.wiki_checkout)
