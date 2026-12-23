"""Send a small, committed release to the dedicated host. No GitHub credentials on EC2."""
import base64
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path

root = Path(__file__).resolve().parents[1]
stack = "silicon-mcp-server-production"


def run(*args):
    return subprocess.check_output(args, cwd=root).decode().strip()


def aws(*args):
    return json.loads(run("aws", "--region", "us-east-2", "--output", "json", *args))


revision = run("git", "rev-parse", "HEAD")
if run("git", "status", "--porcelain"):
    sys.exit("Commit the changes to deploy first.")
if run("git", "ls-remote", "origin", "refs/heads/main").split()[0] != revision:
    sys.exit("Push the tested revision to main first.")
instance = aws("cloudformation", "describe-stacks", "--stack-name", stack,
               "--query", "Stacks[0].Outputs[?OutputKey=='InstanceId'].OutputValue | [0]")
archive = subprocess.check_output([
    "git", "archive", "--format=tar.gz", revision, "server.js", "src", "GUIDE.md",
    "login.py", "package.json", "package-lock.json", "plugin", "deploy",
], cwd=root)
digest = hashlib.sha256(archive).hexdigest()
# shortcut: SSM carries this small source archive, switch to private S3 if it outgrows a command.
script = f"""set -eu
umask 022
install -d -m 0755 /opt/silicon-core-mcp/releases
cd "$(mktemp -d /opt/silicon-core-mcp/releases/{revision}.XXXXXX)"
base64 -d > release.tar.gz <<'ARCHIVE'
{base64.encodebytes(archive).decode()}ARCHIVE
echo '{digest}  release.tar.gz' | sha256sum -c -
tar -xzf release.tar.gz --no-same-owner
rm release.tar.gz
bash deploy/install.sh
"""
command = aws("ssm", "send-command", "--document-name", "AWS-RunShellScript",
              "--instance-ids", instance, "--comment", f"Deploy Silicon Core MCP {revision}",
              "--parameters", json.dumps({"commands": [script]}))["Command"]["CommandId"]
print("SSM", command, "SHA256", digest, flush=True)
for _ in range(120):
    time.sleep(3)
    results = aws("ssm", "list-command-invocations", "--command-id", command, "--details")
    if not results["CommandInvocations"]:
        continue
    invocation = results["CommandInvocations"][0]
    if invocation["Status"] in ("Pending", "InProgress", "Delayed", "Cancelling"):
        continue
    for plugin in invocation["CommandPlugins"]:
        print(plugin["Output"])
    sys.exit(0 if invocation["Status"] == "Success" else invocation["Status"])
sys.exit("Check the SSM invocation before retrying.")
