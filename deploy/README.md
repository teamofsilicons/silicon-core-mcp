# Deploy

Last updated: 2026-12-26

These are the files that put Silicon Core MCP on its server. The service runs on a server it shares with other Team of Silicons apps, so only its own part is here.

## Which files are in use

| File | In use | What it does |
| --- | --- | --- |
| `Caddyfile` | Yes | This app's block in the server's shared Caddy configuration. It handles HTTPS, serves `/silicon-plugin.zip` from disk and passes everything else to `127.0.0.1:8787`. |
| `silicon-core-mcp.service` | Yes | The systemd unit. It runs `server.js` as a temporary user with a read-only system and restarts it if it fails. |
| `release.py` | No | Sent a release to the earlier dedicated server. |
| `install.sh` | No | Installed that release on the earlier server. |
| `stack.yaml` | No | The AWS template for the earlier server. |
| `silicon-core-caddy.service` | No | Ran a separate Caddy on the earlier server. |

**Do not run the four files marked "No".** The server they were written for no longer exists. The installer would also start a second Caddy on a server that already has one. There is no working release command until the next deployment setup.

## How it runs on the server

1. Caddy receives the request for the public name and passes it to the local port.
2. systemd keeps the Node.js process running from `/opt/silicon-core-mcp/current`, a link to one folder in `/opt/silicon-core-mcp/releases`.
3. The process reads its settings from `/etc/silicon-core-mcp.env` and keeps its data in `/var/lib/silicon-core-mcp/data`.

## Check a change

Nothing here runs in tests. Check the Caddy file with Caddy installed:

```sh
caddy validate --adapter caddyfile --config deploy/Caddyfile
```

After a release, `/healthz` should answer `ok` and an MCP call without credentials should answer 401.

## Settings and addresses

- `/etc/silicon-core-mcp.env` holds `MCP_STORAGE_KEY`. It is readable by root only and never belongs in this repo.
- The public name is the first line of `Caddyfile`. It must match this service's own address in `src/endpoints.js`.

## Things that surprise people

- Keep the key file when you replace a release. Without it, the saved subscriptions cannot be read.
- The unit blocks the cloud metadata address on purpose, so the process cannot read the server's AWS credentials.
- The shared Caddy configuration also contains other apps. Change only this app's block.
