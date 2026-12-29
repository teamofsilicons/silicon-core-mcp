"""Install a one-use Silicon Core MCP sign-in into the Accounts CLI's current home."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request

# Silicon Core MCP writes its own addresses here when it serves this file.
CORE = "https://backend.core.teamofsilicons.com"
ACCOUNTS = "https://backend.accounts.teamofsilicons.com"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def backend(flag, name, default):
    url = flag or os.environ.get(name) or default
    parts = urllib.parse.urlsplit(url)
    if (not parts.hostname or parts.username or parts.password or parts.query or parts.fragment or
            parts.path not in ("", "/") or
            (parts.scheme != "https" and (parts.scheme, parts.hostname) not in (
                ("http", "localhost"), ("http", "127.0.0.1"), ("http", "::1")))):
        sys.exit("Use an https address. http works for localhost only.")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, "", "", ""))


def visible(accounts, account):
    """Whether the CLI itself finds this sign-in. --offline only reads its files: Core has just
    checked the token, and an online check could refresh it or fail for another reason."""
    try:
        status = json.loads(subprocess.check_output(
            ["silicon-accounts", "--accounts-backend-url", accounts, "login", "status", "--offline", "--json"]
        ))
        return status["authenticated"] is True and (status["url"], status["id"], status["uuid"]) == (
            accounts, account["id"], account["uuid"])
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError):
        return False


def login():
    parser = argparse.ArgumentParser(usage="python3 login.py si:your-id < private-ticket")
    parser.add_argument("id")
    parser.add_argument("--core-backend-url")
    parser.add_argument("--accounts-backend-url")
    args = parser.parse_args()
    if not args.id.startswith("si:"):
        parser.error("give your Silicon ID, such as si:scout")
    core = backend(args.core_backend_url, "SILICON_CORE_BACKEND_URL", CORE)
    accounts = backend(args.accounts_backend_url, "SILICON_ACCOUNTS_BACKEND_URL", ACCOUNTS)
    state = json.loads(subprocess.check_output(
        ["silicon-accounts", "config", "home", "--json"]
    ))["state_dir"]
    # The CLI reads each Accounts' sign-in from a folder named after its address: folder_name in its ctx.rs.
    folder = urllib.parse.quote(accounts.replace("https://", "", 1), safe="")
    backends = Path(state) / "backends"
    for directory in (backends.parent, backends, backends / folder):
        directory.mkdir(mode=0o700, exist_ok=True)
        if directory.is_symlink() or (os.name == "posix" and directory.stat().st_mode & 0o077):
            sys.exit("Use a private Accounts home (mode 0700).")
    target = directory / "session.json"
    if target.exists():
        sys.exit("Session exists. Check silicon-accounts login status or use a separate home.")
    ticket = sys.stdin.buffer.readline(128).strip()
    if not ticket.startswith(b"mcp_slt_"):
        sys.exit("Expected a single-use Accounts login ticket on stdin.")
    request = urllib.request.Request(core + "/login", data=ticket,
                                     headers={"Content-Type": "text/plain"})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
        session = json.load(response)
    if (session["url"] != accounts or session["kind"] != "silicon"
            or session["account"]["id"] != args.id or not session["access_token"]):
        sys.exit("Unexpected Silicon account. No session installed.")
    # Publish only a complete private file, without replacing a concurrent sign-in.
    with tempfile.NamedTemporaryFile(dir=directory, mode="w") as temp:
        json.dump(session, temp)
        temp.flush()
        os.fsync(temp.fileno())
        os.link(temp.name, target)
        if not visible(accounts, session["account"]):
            if target.exists() and target.samefile(temp.name):  # Never remove another sign-in.
                target.unlink()
            sys.exit("silicon-accounts does not see this sign-in. No session installed. "
                     "Update silicon-accounts, then request a new ticket.")
    print("Installed Accounts session for", args.id)


if __name__ == "__main__":
    try:
        login()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError):
        sys.exit("Sign-in failed. Check the CLI home and request a new ticket.")
