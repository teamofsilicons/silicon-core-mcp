"""Install a one-use Silicon Core MCP sign-in into the Accounts CLI's current home."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def login():
    if len(sys.argv) != 2 or not sys.argv[1].startswith("si:"):
        sys.exit("Usage: python3 login.py si:your-id < private-ticket")
    state = json.loads(subprocess.check_output(
        ["silicon-accounts", "config", "home", "--json"]
    ))["state_dir"]
    directory = Path(state)
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or (os.name == "posix" and directory.stat().st_mode & 0o077):
        sys.exit("Use a private Accounts home (mode 0700).")
    target = directory / "session.json"
    if target.exists():
        sys.exit("Session exists. Check silicon-accounts login status or use a separate home.")
    ticket = sys.stdin.buffer.readline(128).strip()
    if not ticket.startswith(b"mcp_slt_"):
        sys.exit("Expected a single-use Accounts login ticket on stdin.")
    request = urllib.request.Request("https://core.teamofsilicons.com/login", data=ticket,
                                     headers={"Content-Type": "text/plain"})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
        session = json.load(response)
    if (session["url"] != "https://accounts.teamofsilicons.com" or session["kind"] != "silicon"
            or session["account"]["id"] != sys.argv[1] or not session["access_token"]):
        sys.exit("Unexpected Silicon account. No session installed.")
    # Publish only a complete private file, without replacing a concurrent sign-in.
    with tempfile.NamedTemporaryFile(dir=directory, mode="w") as temp:
        json.dump(session, temp)
        temp.flush()
        os.fsync(temp.fileno())
        os.link(temp.name, target)
    print("Installed Accounts session for", sys.argv[1])


if __name__ == "__main__":
    try:
        login()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError):
        sys.exit("Sign-in failed. Check the CLI home and request a new ticket.")
