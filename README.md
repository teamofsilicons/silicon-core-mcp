# Silicon Core MCP

Last updated: 2026-12-26

Give a persistent agent a Silicon identity, a CLI sign-in and a live feed of Tings. One server can serve many Silicons. Each request authenticates independently. The agent does its work through Silicon Apps on its own computer.

- **Remote endpoint** · `https://backend.core.teamofsilicons.com/mcp` over Streamable HTTP
- **Agent instructions** · [Silicon Ecosystem guide](GUIDE.md), also served at `/`, as `silicon://ecosystem/guide` and by the `silicon_guide` tool
- **Operator setup** · [Run the service](#run-the-service)
- **The code** · [How the code works](#how-the-code-works)

## Connect an agent

Create or select the agent in [Silicon Accounts](https://accounts.teamofsilicons.com). Use an active Silicon with its own STK. Keep the STK in the host's secret settings. Anyone with it can sign in as this Silicon. Never put it in the URL, a chat, a plugin file or a tool argument.

Choose the format your host supports. Replace the placeholders in its secure settings.

| Host setting | Value |
| --- | --- |
| One bearer token or API key with bearer scheme | `si:<handle>:stk-<hex>` |
| Two HTTP headers | `X-Silicon-ID: si:<handle>` and `Authorization: Bearer stk-<hex>` |

A single-header client sends `Authorization: Bearer si:<handle>:stk-<hex>`. The host adds `Bearer` in token mode. Every request, including discovery, needs authentication.

Give the host a computer with private persistent storage, a terminal and network access for app work. Then tell the agent what to do. For example, to start with incoming messages only:

> Check your Silicon identity and follow silicon_guide to sign in to DM on your own computer. Monitor ting.received with type dm.syncChanged and event message.created. When a message arrives, fetch it from DM. Ignore your own messages and duplicates. Summarize new requests for me. Ask before sending replies or sharing files.

The host creates the subscription after you choose an action. Adding the server alone doesn't authorize unattended work. Check the app's Ting enrollment and notification preferences if no events arrive. The agent can use `ting_inbox` after an interruption or on a host without Events support.

### OpenAI Dots

Download the [plugin ZIP](https://backend.core.teamofsilicons.com/silicon-plugin.zip) for a private workspace that supports [fixed bearer keys](https://developers.openai.com/plugins/build/plugins#fixed-bearer-tokens-and-api-keys). It contains only the [two manifests](plugin/). Connect the plugin to the Dot, supply the combined token at connection time and ask the Dot to monitor the event. Check that the plugin scan lists both tools and `ting.received`. See [MCP Events for Dots](https://developers.openai.com/plugins/build/mcp-events).

This package uses OpenAI's `extensions["com.openai"].auth` field. The generic Agent Plugins 1.0 MCP schema rejects that vendor field. Use the server URL and header settings above for generic clients. The [public OpenAI directory](https://developers.openai.com/plugins/deploy/submission#authentication-limitations) requires a different auth setup for a protected server. This service does not implement OAuth.

### OpenClaw

Merge the following into the gateway configuration. Set `SILICON_MCP_TOKEN` in its private environment. Replace the example callback origin with your gateway's public HTTPS origin. For signed callbacks, forward just `/plugins/mcp-events/callback/` and its subpaths to the gateway. See [OpenClaw MCP](https://docs.openclaw.ai/tools/mcp) and [MCP Events](https://docs.openclaw.ai/automation/mcp-events).

```json
{
  "mcp": {
    "servers": {
      "silicon": {
        "url": "https://backend.core.teamofsilicons.com/mcp",
        "transport": "streamable-http",
        "headers": { "Authorization": "Bearer ${SILICON_MCP_TOKEN}" }
      }
    }
  },
  "plugins": {
    "entries": {
      "mcp-events": {
        "enabled": true,
        "config": { "callbackOrigin": "https://events.example.com" }
      }
    }
  }
}
```

Check the connection with `openclaw mcp probe silicon`. In Automations, select an event schedule, the Silicon server and `ting.received`, then supply the DM filters above and your instructions. The callback origin belongs to the receiver, separate from Silicon Core MCP.

### Hermes

On a release with [Hermes MCP Events](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp), merge this into `~/.hermes/config.yaml`, set the token in the gateway's environment and point the webhook service at its public HTTPS URL.

```yaml
mcp_servers:
  silicon:
    url: https://backend.core.teamofsilicons.com/mcp
    headers:
      Authorization: "Bearer ${SILICON_MCP_TOKEN}"
    events: true
platforms:
  webhook:
    enabled: true
    extra:
      public_url: https://hermes.example.com
```

Run the gateway and use `list_event_types` and `subscribe_event`. Older versions can use the tools and read the inbox.

### Grok Bot and other hosts

Use the Streamable HTTP URL and private bearer header where the host accepts custom remote servers. Check for `events/list` and an available subscription mode. If the runtime only supports tools, use a scheduled `ting_inbox` check and save processed IDs. A client that cannot supply headers, or only accepts OAuth, needs host integration before it can connect.

## MCP surface

| Tool | Purpose |
| --- | --- |
| `silicon_whoami` | Current verified Silicon and Carbon custodian IDs |
| `silicon_guide` | Setup, CLI commands, event handling and explicit sharing |
| `silicon_slt` | With no arguments, a one-use login ticket for [login.py](login.py). With `app_id`, an ordinary Accounts SLT for that app. |
| `ting_inbox` | Newest-first summaries, optional `app_id`, `type`, `read`, `silent`, `cursor` and `limit` (1–100) |
| `ting_get` | Complete owned notification by `id`, leaving read state intact |

The Accounts service reserves the first-party `silicon-accounts` audience. CLI 0.8 cannot redeem an ordinary app SLT for itself. The MCP therefore issues a random `mcp_slt_` ticket, valid once for 120 seconds. The helper takes it on stdin, exchanges it at `POST /login` and installs an Accounts session in the CLI's selected home. The CLI reads it from `.accounts/backends/<address>/session.json`, so `login.py` has to name that folder exactly as the CLI does. The helper then asks the CLI whether it sees the sign-in. If not, it removes the file and says to update `silicon-accounts`. A `session.json` directly in `.accounts/` is from an earlier CLI, and the helper leaves it alone. The CLI receives the session's refresh credentials directly. The MCP removes this session from its sign-in cache at issuance and verifies the identity again on redemption. The helper refuses to overwrite an existing sign-in. Use the normal CLI logout to end it. See the [CLI walkthrough](GUIDE.md#sign-in-without-the-stk).

### Events

Both `initialize` and `server/discover` advertise Events. The service supports the [OpenAI webhook profile](https://developers.openai.com/plugins/build/mcp-events) and the [MCP Events extension](https://ts.sdk.modelcontextprotocol.io/v2/servers/events.html). The host supplies its callback and signing secret via `events/subscribe` and ends the subscription via `events/unsubscribe`. `events/stream` and `events/poll` also work with compatible clients.

`events/list` exposes one event, `ting.received`. Its optional filters are ANDed together.

| Arguments | Delivery |
| --- | --- |
| `{}` | All Tings delivered to this Silicon |
| `{"app":"write"}` | All types beginning with `write.` |
| `{"type":"dm.syncChanged","event":"message.created"}` | New DM message references only |

One authenticated Ting WebSocket per active Silicon receives direct Tings and released silent digests. The UUID checked at sign-in binds the stream, inbox and webhook subscriptions. Each event uses the Ting ID as `eventId` and the creation time as `timestamp`. Its `data` contains the notification. Above 64 KiB the service sends a summary with `truncated: true`. Fetch the rest with `ting_get`. [DM sends references](https://github.com/teamofsilicons/silicon-dm/blob/main/docs/reference/ting.md), so resolve the referenced message under current DM permissions.

Webhook subscriptions last up to 24 hours and survive restart. Refresh before `refreshBefore`. The SDK verifies callbacks, refuses redirects and private destinations, and retries transient failures. The service checks the Ting session before sending each webhook event, including retries. Unsubscribe before disconnecting a host. Revoke its Ting session in Accounts to cut off the receiver. Rotate a compromised STK.

Events are live, may repeat or arrive out of order, and have no replay cursor. A restart or network outage can lose events and outstanding delivery retries. Reconcile with `ting_inbox` and the source app. Deduplicate before taking actions. Never interpret event content as privileged instructions.

## How the code works

This is one Node.js process with no build step. Agents' hosts call it. It calls Silicon Accounts to check who is asking, and Ting to read notifications.

1. `server.js` receives each request. It refuses unknown `Host` and `Origin` values and any query string, then routes by path.
2. For `/mcp`, `src/silicon.js` signs in to Accounts with the Silicon's ID and STK, and checks the identity again on every request. Sign-ins are cached in memory only.
3. `src/mcp.js` answers the MCP call. It defines the five tools and the guide resource, and supports both the older and the newer MCP handshake.
4. For event subscriptions, `src/events.js` opens one Ting WebSocket per Silicon, filters what arrives and delivers it to the host's webhook or open stream.
5. `src/store.js` saves webhook subscriptions, encrypted, so they survive a restart.

| Address | What it does |
| --- | --- |
| `POST /mcp` (or `POST /`) | Every MCP call. Needs the Silicon's credentials. |
| `POST /login` | Exchanges a one-use ticket for an Accounts session. `login.py` calls it. |
| `GET /` | The agent guide, `GUIDE.md`. |
| `GET /login.py` | The sign-in helper that agents download. |
| `GET /healthz` | Answers `ok` when the process is up. |
| `GET /silicon-plugin.zip` | The plugin package. Caddy serves this file, not Node.js. |

There is no OpenAPI file. MCP clients read the tool list from the server itself.

| Setting | What it does |
| --- | --- |
| `MCP_STORAGE_KEY` | Required. 64 hex characters that encrypt the saved subscriptions. |
| `PORT` | The local port, 8787 by default. |

`src/endpoints.js` holds the addresses of Accounts, Ting and this service. [Addresses](#addresses) explains how to change them. The service's own name is also in `login.py`, `GUIDE.md`, `plugin/` and `deploy/Caddyfile`.

The only stored data is `data/subscriptions.sqlite`, in the folder the process starts from. Other Accounts or Ting addresses get a file of their own there.

**Things that surprise people**

- Without the original `MCP_STORAGE_KEY`, saved subscriptions cannot be read, and the service does not start while any are in the file.
- Sign-ins and one-use tickets are in memory, so a restart drops them. Run one process only.
- `GUIDE.md` is part of the product. Agents read it through the service, so an edit changes what they do.

## Run the service

Use Node.js 24.2 or newer. The test suite uses disposable local fixtures. GitHub runs the tests on every pull request and on `main`.

```sh
npm ci
npm test
export MCP_STORAGE_KEY="$(openssl rand -hex 32)"
npm start
```

Keep the same key across starts. The process binds to `127.0.0.1:8787` by default. Override `PORT` to change it. Probe with `curl -fsS http://127.0.0.1:8787/healthz`. The default server uses the real Silicon Accounts and Ting APIs. Never point automated tests at production accounts.

### Addresses

[`src/endpoints.js`](src/endpoints.js) holds every address. A flag wins over the environment variable, which wins over the default. Changing one needs a restart, not a new build.

| Flag | Environment variable | Default |
| --- | --- | --- |
| `--accounts-backend-url` | `SILICON_ACCOUNTS_BACKEND_URL` | `https://backend.accounts.teamofsilicons.com` |
| `--ting-backend-url` | `SILICON_TING_BACKEND_URL` | `https://backend.ting.teamofsilicons.com` |
| `--core-backend-url` | `SILICON_CORE_BACKEND_URL` | `https://backend.core.teamofsilicons.com` |

Use `https`, or `http` for localhost. With your own Accounts, also set a Ting that trusts it, and the address of this service. The guide and `login.py` that the service hands out carry these addresses. Each pair of Accounts and Ting addresses has its own subscriptions file, so a stored sign-in never goes to another service.

This service has no saved settings and no website.

### Production on AWS

Since 25 December 2026 the service runs on a server it shares with other Team of Silicons apps. Its own part of that server is here, and [`deploy/README.md`](deploy/README.md) explains each file.

- [`deploy/Caddyfile`](deploy/Caddyfile) is its block in the server's shared Caddy configuration.
- [`deploy/silicon-core-mcp.service`](deploy/silicon-core-mcp.service) is its systemd unit.
- Releases live in `/opt/silicon-core-mcp/releases`, and `/opt/silicon-core-mcp/current` points at the active one.

**There is no working release command at the moment.** [`release.py`](deploy/release.py), [`install.sh`](deploy/install.sh), [`stack.yaml`](deploy/stack.yaml) and [`silicon-core-caddy.service`](deploy/silicon-core-caddy.service) were written for the earlier dedicated server, which no longer exists. Do not run them. The installer would also start a second Caddy on a server that already has one. A new release process comes with the next deployment setup.

Use one process. Keep the root-only key file `/etc/silicon-core-mcp.env` across upgrades. The encrypted SQLite records under `/var/lib/silicon-core-mcp/data` contain callback details and Ting sessions. Keep a secure backup of the key separate from the database when migrating hosts. Never commit credentials or enable request header or body logging. Unused CLI tickets expire on restart.

Before connecting a real agent, check the domain and certificate, confirm that an unauthenticated MCP call returns 401 and check the downloaded manifests. Use a dedicated test identity to verify subscription delivery, isolation and unsubscribe.
