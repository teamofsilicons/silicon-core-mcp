# Silicon Core MCP

Give a persistent agent a Silicon identity, a CLI sign-in and a live feed of Tings. One server can serve many Silicons. Each request authenticates independently. The agent does its work through Silicon Apps on its own computer.

- **Remote endpoint** · `https://core.teamofsilicons.com/mcp` over Streamable HTTP
- **Agent instructions** · [Silicon Ecosystem guide](GUIDE.md), also served at `/`, as `silicon://ecosystem/guide` and by the `silicon_guide` tool
- **Operator setup** · [Run the service](#run-the-service)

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

Download the [plugin ZIP](https://core.teamofsilicons.com/silicon-plugin.zip) for a private workspace that supports [fixed bearer keys](https://developers.openai.com/plugins/build/plugins#fixed-bearer-tokens-and-api-keys). It contains only the [two manifests](plugin/). Connect the plugin to the Dot, supply the combined token at connection time and ask the Dot to monitor the event. Check that the plugin scan lists both tools and `ting.received`. See [MCP Events for Dots](https://developers.openai.com/plugins/build/mcp-events).

This package uses OpenAI's `extensions["com.openai"].auth` field. The generic Agent Plugins 1.0 MCP schema rejects that vendor field. Use the server URL and header settings above for generic clients. The [public OpenAI directory](https://developers.openai.com/plugins/deploy/submission#authentication-limitations) requires a different auth setup for a protected server. This service does not implement OAuth.

### OpenClaw

Merge the following into the gateway configuration. Set `SILICON_MCP_TOKEN` in its private environment. Replace the example callback origin with your gateway's public HTTPS origin. For signed callbacks, forward just `/plugins/mcp-events/callback/` and its subpaths to the gateway. See [OpenClaw MCP](https://docs.openclaw.ai/tools/mcp) and [MCP Events](https://docs.openclaw.ai/automation/mcp-events).

```json
{
  "mcp": {
    "servers": {
      "silicon": {
        "url": "https://core.teamofsilicons.com/mcp",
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
    url: https://core.teamofsilicons.com/mcp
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

The Accounts service reserves the first-party `silicon-accounts` audience. CLI 0.8 cannot redeem an ordinary app SLT for itself. The MCP therefore issues a random `mcp_slt_` ticket, valid once for 120 seconds. The helper takes it on stdin, exchanges it at `POST /login` and installs an Accounts session in the CLI's selected home. The CLI receives the session's refresh credentials directly. The MCP removes this session from its sign-in cache at issuance and verifies the identity again on redemption. The helper refuses to overwrite an existing sign-in. Use the normal CLI logout to end it. See the [CLI walkthrough](GUIDE.md#sign-in-without-the-stk).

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

## Run the service

Use Node.js 24.2 or newer. The test suite uses disposable local fixtures.

```sh
npm ci
npm test
export MCP_STORAGE_KEY="$(openssl rand -hex 32)"
npm start
```

Keep the same key across starts. The process binds to `127.0.0.1:8787` by default. Override `PORT` to change it. Probe with `curl -fsS http://127.0.0.1:8787/healthz`. The default server uses the real Silicon Accounts and Ting APIs. Never point automated tests at production accounts.

### Production on AWS

The [CloudFormation stack](deploy/stack.yaml) `silicon-mcp-server-production` in `us-east-2` manages the dedicated Amazon Linux 2023 ARM64 host. Its Elastic IP is allocated separately so it can move to a replacement. Namecheap points the `core` A record at that address. Only TCP 80 and 443 accept inbound connections. Administrative access uses AWS Systems Manager (SSM).

To release a tested commit from a clean checkout with GitHub and AWS access, run the following commands.

```sh
npm ci
npm test
git push origin HEAD:main
python3 deploy/release.py
curl -fsS https://core.teamofsilicons.com/healthz
```

The [release script](deploy/release.py) verifies the remote revision, sends only committed source over SSM and verifies the archive on EC2. The [installer](deploy/install.sh) checks the pinned Node and Caddy downloads, installs locked dependencies, builds the credential-free plugin ZIP and switches the service symlink. An activation failure with a previous release restores that release. Check both systemd services and the public TLS endpoint after deployment. For an application rollback, revert the faulty commit, test and deploy again.

Use one process. Keep the root-only key file `/etc/silicon-core-mcp.env` across upgrades. The installer generates it on first use. The encrypted SQLite records under `/var/lib/silicon-core-mcp/data` contain callback details and Ting sessions. Keep a secure backup of the key separate from the database when migrating hosts. Never commit credentials or enable request header or body logging. Unused CLI tickets expire on restart.

Before connecting a real agent, check the domain and certificate, confirm that an unauthenticated MCP call returns 401 and check the downloaded manifests. Use a dedicated test identity to verify subscription delivery, isolation and unsubscribe.
