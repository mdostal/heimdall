"""MkDocs hook: publish the curated design/process story from .pHive/, and the installer.

The planning and design artifacts live in .pHive/ next to the code and are edited there. This hook reads
them at build time, so the site never holds a stale copy: whatever is on the built branch is what's
published. Only the curated set below is published; stories, grill records and per-epic plans stay in the
repo as working notes.

Each published page gets a note saying where it came from and that it records the design at the time it was
written. Relative links that point outside the published set go to the file on GitHub instead of 404ing.
"""

from __future__ import annotations

import posixpath
import re
from pathlib import Path

from mkdocs.structure.files import File

REPO_BLOB = "https://github.com/mdostal/heimdall/blob/dev/"

# Site path (under docs/) -> repo path. Order here is not the nav order; mkdocs.yml owns the nav.
PLANNING = ["product-discovery-brief", "product-brief", "prd", "architecture"]
EPICS = [
    "lane-health-status",
    "hdl-actuation",
    "hdl-error-taxonomy",
    "hdl-scheduler",
    "hdl-backoff-policies",
    "hdl-reason-aware-recovery",
    "hdl-routing-strategies",
    "hdl-routing-reconciliation",
    "hdl-model-catalog",
    "hdl-claude-subscription-lanes",
    "hdl-multica-status-handoff",
    "hdl-own-telemetry",
    "hdl-agent-onboarding",
    "hdl-unified-dashboard",
    "hdl-desktop-app",
]
PAGES = {
    **{f"process/planning/{n}.md": f".pHive/planning/{n}.md" for n in PLANNING},
    **{f"process/epics/{n}.md": f".pHive/epics/{n}/docs/design-discussion.md" for n in EPICS},
}
# Copied as they are: the HTML sidecars of the brand work, and the curl-to-bash installer.
STATIC = {
    "process/brand/brand-guide.html": ".pHive/brand/brand-guide.html",
    "process/brand/tokens-preview.html": ".pHive/brand/tokens-preview.html",
    "install.sh": "scripts/install.sh",
}

LINK = re.compile(r"(\]\()([^)\s]+)(\))")


def _root(config) -> Path:
    return Path(config.config_file_path).resolve().parent


def on_files(files, config):
    root = _root(config)
    for site_path, repo_path in {**PAGES, **STATIC}.items():
        src = root / repo_path
        if not src.is_file():
            raise FileNotFoundError(f"docs hook: {repo_path} is listed for the site but does not exist")
        files.append(File.generated(config, site_path, abs_src_path=str(src)))
    return files


def _rewrite_link(target: str, repo_path: str) -> str:
    if re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I) or target.startswith(("#", "/")):
        return target
    path, _, anchor = target.partition("#")
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(repo_path), path))
    if resolved.startswith("docs/"):
        site = resolved[len("docs/"):]
        return posixpath.relpath(site, "process/x") + (f"#{anchor}" if anchor else "")
    reverse = {v: k for k, v in PAGES.items()}
    if resolved in reverse:
        return posixpath.relpath(reverse[resolved], "process/x") + (f"#{anchor}" if anchor else "")
    return REPO_BLOB + resolved + (f"#{anchor}" if anchor else "")


def on_page_markdown(markdown, page, config, files):
    repo_path = PAGES.get(page.file.src_uri)
    if not repo_path:
        return markdown
    # Pages live one or two levels below process/; relpath above assumes process/<dir>/page.md.
    markdown = LINK.sub(lambda m: m.group(1) + _rewrite_link(m.group(2), repo_path) + m.group(3), markdown)
    note = (
        '!!! note "Design record"\n'
        f"    Published from [`{repo_path}`]({REPO_BLOB}{repo_path}). It records the thinking at the time it "
        "was written; the [usage docs](../../overview.md) describe Heimdall as it is now.\n\n"
    )
    # Keep the page's own H1 first so it stays the page title.
    lines = markdown.lstrip().split("\n", 1)
    if lines[0].startswith("# "):
        return lines[0] + "\n\n" + note + (lines[1] if len(lines) > 1 else "")
    return note + markdown
