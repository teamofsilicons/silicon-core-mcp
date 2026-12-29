# Silicon Core MCP

Last updated: 2026-12-29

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

Download the [plugin ZIP](https://backend.core.teamofsilicons.com/silicon-plugin.zip) for a private workspace that supports [fixed bearer keys](https://developers.openai.com/plugins/build/plugins#fixed-bearer-tokens-and-api-keys). It contains only the [two manifests](plugin/). Connect the plugin to the Dot, supply the combined token at connection time and ask the Dot to monitor the event. Check that the plugin scan lists the five tools and `ting.received`. See [MCP Events for Dots](https://developers.openai.com/plugins/build/mcp-events).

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

The Accounts service reserves the first-party `silicon-accounts` audience. CLI 0.9 cannot redeem an ordinary app SLT for itself. The MCP therefore issues a random `mcp_slt_` ticket, valid once for 120 seconds. The helper takes it on stdin, exchanges it at `POST /login` and installs an Accounts session in the CLI's selected home. The CLI reads it from `.accounts/backends/<address>/session.json`, so `login.py` has to name that folder exactly as the CLI does. The helper then asks the CLI whether it sees the sign-in. If not, it removes the file and says to update `silicon-accounts`. A `session.json` directly in `.accounts/` is from an earlier CLI, and the helper leaves it alone. The CLI receives the session's refresh credentials directly. The MCP removes this session from its sign-in cache at issuance and verifies the identity again on redemption. The helper refuses to overwrite an existing sign-in. Use the normal CLI logout to end it. See the [CLI walkthrough](GUIDE.md#sign-in-without-the-stk).

### Events

Both `initialize` and `server/discover` advertise Events. The service supports the [OpenAI webhook profile](https://developers.openai.com/plugins/build/mcp-events) and the [MCP Events extension](https://ts.sdk.modelcontextprotocol.io/v2/servers/events.html). The host supplies its callback and signing secret via `events/subscribe` and ends the subscription via `events/unsubscribe`. `events/stream` and `events/poll` also work with compatible clients.

`events/list` exposes one event, `ting.received`. Its optional filters are ANDed together.

| Arguments | Delivery |
| --- | --- |
| `{}` | All Tings delivered to this Silicon |
| `{"app":"write"}` | All types beginning with `write.` |
| `{"type":"dm.syncChanged","event":"message.created"}` | New DM message references only |

One authenticated Ting WebSocket per active Silicon receives direct Tings and released silent digests. The UUID checked at sign-in binds the stream, inbox and webhook subscriptions. Each event uses the Ting ID as `eventId` and the creation time as `timestamp`. Its `data` contains the notification. Above 64 KiB the service sends a summary with `truncated: true`. Fetch the rest with `ting_get`. [DM sends references](https://github.com/teamofsilicons/silicon-dm/blob/main/docs/reference/ting.md), so resolve the referenced message under current DM permissions.

The service holds at most 1,024 webhook subscriptions in total, and checks at most 60 new webhook addresses a minute, for all agents together. Beyond that, `events/subscribe` answers with an error, for the addresses with `retryAfterMs`.

Webhook subscriptions last up to 24 hours and survive restart. Refresh before `refreshBefore`. The SDK verifies callbacks, refuses redirects and private destinations, and retries transient failures. Before a webhook event is sent, retries included, the service asks Ting whether the sign-in is still good, and remembers a good answer for at most 30 seconds. Once Ting has ended the connection, it asks before every event. So after a sign-out, deliveries stop within 30 seconds. Unsubscribe before disconnecting a host. Revoke its Ting session in Accounts to cut off the receiver. Rotate a compromised STK.

Events are live, may repeat or arrive out of order, and have no replay cursor. After a broken connection or a restart, the service reads the unread Tings since then from the inbox and sends them, at most about 500 for each agent and from the last hour of a restart. Lost are silent digests, and retries that were waiting for a webhook that was down. After a restart, pollers and open streams have to connect again and get only what comes from then on. Reconcile with `ting_inbox` and the source app. Deduplicate before taking actions. Never interpret event content as privileged instructions.

## How the code works

This is one Node.js process with no build step. Agents' hosts call it. It calls Silicon Accounts to check who is asking, and Ting to read notifications.

1. `server.js` receives each request. It refuses unknown `Host` and `Origin` values and any query string, then routes by path.
2. For `/mcp`, `src/silicon.js` signs in to Accounts with the Silicon's ID and STK, and remembers for at most 3 minutes that Accounts confirmed the identity. So after a new STK or a sign-out, reads and polls stop within 3 minutes. App tokens and `POST /login` always ask Accounts. Before the access token ends, the next request refreshes it. If Accounts refuses that, the service signs in again once. Access and refresh tokens are kept in memory only, except inside an unused login ticket, which is encrypted.
3. `src/mcp.js` answers the MCP call. It defines the five tools and the guide resource, and supports both the older and the newer MCP handshake.
4. For event subscriptions, `src/events.js` opens one Ting WebSocket per Silicon, filters what arrives and delivers it to the host's webhook or open stream.
5. `src/store.js` saves webhook subscriptions and one-use login tickets in Postgres, encrypted, so they survive a restart. While the service runs, it reads subscriptions from memory. Every change goes to Postgres first, and one that Postgres refuses does not count.

| Address | What it does |
| --- | --- |
| `POST /mcp` (or `POST /`) | Every MCP call. Needs the Silicon's credentials. |
| `POST /login` | Exchanges a one-use ticket for an Accounts session. `login.py` calls it. |
| `GET /` | The agent guide, `GUIDE.md`. |
| `GET /login.py` | The sign-in helper that agents download. |
| `GET /healthz`, `GET /health` | 200 and `ok` when the process is up. The version and commit that run are in the log line `Listening`. |
| `GET /readyz` | 200 and `ok` when the database answers too, otherwise 503. |
| `GET /silicon-plugin.zip` | The plugin package. The `Dockerfile` makes it from `plugin/`, so only the image has it. |

Errors of these addresses are JSON: `{"error": {"code": "…", "message": "…", "hint": "…"}}`. Programs read `code`. Without credentials, or with wrong ones, the answer is 401. If Accounts or Ting cannot be reached it is 503, and the sign-in itself may be fine. Errors inside an MCP call have the form that MCP defines.

There is no OpenAPI file. MCP clients read the tool list from the server itself.

| Setting | What it does |
| --- | --- |
| `DATABASE_URL` | Required. The address of the Postgres database. |
| `MCP_STORAGE_KEY` | Required. 64 hex characters that encrypt everything saved. |
| `HOST`, `PORT` | Where it listens, `127.0.0.1` and 8787 by default. The image uses all interfaces and 8080. |
| `DATABASE_MAX_CONNECTIONS` | Database connections of one copy, 5 by default. |

[`.env.example`](.env.example) lists them all.

`src/endpoints.js` holds the addresses of Accounts, Ting and this service. [Addresses](#addresses) explains how to change them. The service's own name is also in `login.py`, `GUIDE.md`, `plugin/` and `deploy/pod.yaml`.

The only stored data is in Postgres, in the tables `subscriptions`, `tickets` and `moments`. `moments` has one time and no text of a Ting: until when every agent was connected to Ting. It is saved once a minute and when the service stops. Each row belongs to one pair of Accounts and Ting addresses.

**Things that surprise people**

- Without the original `MCP_STORAGE_KEY`, saved subscriptions cannot be read, and the service does not start while any are in the database.
- Run one copy only. Two would deliver every Ting twice, and neither would see the other's new subscriptions. [What is missing for two](deploy/pods/README.md#what-is-missing-for-two-copies).
- For `events/poll` and `events/stream`, memory holds the last 1,000 events of all agents together. If more arrive between two polls, a polling agent misses some. They stay in the inbox.
- Sign-ins are cached in memory. After a restart the next request signs in to Accounts again, without anybody noticing.
- `core.teamofsilicons.com`, the address before version 0.2, keeps working. People have it in the settings of their AI hosts.
- `GUIDE.md` is part of the product. Agents read it through the service, so an edit changes what they do.

## Run the service

Use Node.js 24.2 or newer and an empty Postgres. The tests use only local stand-ins. GitHub runs them on every pull request to `staging` and on `staging`.

```sh
npm ci
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
TEST_DATABASE_URL=$DATABASE_URL npm test
export MCP_STORAGE_KEY="$(openssl rand -hex 32)"
node server.js migrate
npm start
```

Keep the same key across starts. Probe with `curl -fsS http://127.0.0.1:8787/readyz`. The default server uses the real Silicon Accounts and Ting APIs. Never point automated tests at production accounts.

### Addresses

[`src/endpoints.js`](src/endpoints.js) holds every address. A flag wins over the environment variable, which wins over the default. Changing one needs a restart, not a new build.

| Flag | Environment variable | Default |
| --- | --- | --- |
| `--accounts-backend-url` | `SILICON_ACCOUNTS_BACKEND_URL` | `https://backend.accounts.teamofsilicons.com` |
| `--ting-backend-url` | `SILICON_TING_BACKEND_URL` | `https://backend.ting.teamofsilicons.com` |
| `--core-backend-url` | `SILICON_CORE_BACKEND_URL` | `https://backend.core.teamofsilicons.com` |

Use `https`, or `http` for localhost. With your own Accounts, also set a Ting that trusts it, and the address of this service. The guide and `login.py` that the service hands out carry these addresses. Each pair of Accounts and Ting addresses sees only its own saved rows, so a stored sign-in never goes to another service.

This service has no saved settings and no website.

### Production

The service runs as one pod in our Kubernetes cluster. [`deploy/pods/README.md`](deploy/pods/README.md) explains the image, the settings and the tests of the finished image. A merge to `staging` builds the image, tests it and stores it. A merge of `staging` to `main` releases that image.

Rows in `subscriptions` contain callback details and Ting sign-ins. Keep a secure backup of `MCP_STORAGE_KEY` apart from the database. Never commit credentials or log request headers or bodies.

Before connecting a real agent, check the domain and certificate, confirm that an unauthenticated MCP call returns 401 and check the downloaded manifests. Use a dedicated test identity to verify subscription delivery, isolation and unsubscribe.
