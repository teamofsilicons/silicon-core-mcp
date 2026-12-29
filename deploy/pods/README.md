# Core MCP in a pod

Last updated: 2026-12-29

A pod is one running copy of a program in its own small box. Kubernetes starts and stops it as needed, so it keeps nothing for itself. [`../pod.yaml`](../pod.yaml) says what the service needs, and `docker build .` in the root makes the image: Node, the service and nothing else.

| Command | What it does |
| --- | --- |
| `serve` | The service, on port 8080 |
| `migrate` | Prepares the database. Runs before each update, and again does no harm |

A subscription ends 24 hours after its host last renewed it. Those that ran out while the service was away are deleted at the start, and their hosts subscribe again.

## Test a finished image

`test.sh IMAGE` needs `docker`, `bash` and `openssl`. It uses its own closed network with Postgres 18 and stand-ins for Accounts, Ting and an AI host's webhook, and removes everything at the end.

| Step | What must be true |
| --- | --- |
| `migrate` | It works twice, and refuses a database with an unknown certificate |
| `outside` | Health checks work under any name, the rest only under the new and the old address. Without a sign-in the answer is 401 |
| `subscribe` | A Ting arrives once at the webhook, with the right signature |
| `crowd` | 300 calls, 30 at a time |
| stop, `missed`, start, `restored` | A Ting from the time without the service arrives. The subscription delivers without a new sign-in. A login ticket from before the stop works once |
| kill, `missed`, start, `again`, `caught-up` | The same after a crash |
| `running` | A request that runs while the copy is told to stop still gets its answer |
| `no-database` | `/readyz` says 503 and `/healthz` stays 200 until the database is back. Then everything works again |

## What is missing for two copies

Each copy opens its own connection to Ting for every saved subscription, so two copies would deliver every Ting twice. Event streams and `events/poll` also know only what their own copy received. For two copies, one of them has to hold the Ting connection of a Silicon (for example with a Postgres lock), and pass what arrives to the others (`LISTEN/NOTIFY`). Each copy also reads subscriptions from its own memory, so it would have to hear of changes by the other. Login tickets are already shared.

Until then `pod.yaml` has `update: stop_first`: the old copy stops, then the new one starts.

## What surprises people

- **Tings during an update.** A Ting from the seconds between two copies reaches the webhook when the new copy has started: it reads the inbox back to the moment the old one saved when it stopped. After a crash that moment is up to a minute old, so some Tings arrive twice. Silent digests, and retries that were waiting for a webhook that was down, are lost.
- **Host names.** `/healthz`, `/health` and `/readyz` answer under every name, because Kubernetes asks with the address of the pod. Everything else answers 403 under a name that is not ours.
- **Webhooks go to the internet.** The service refuses private addresses, so the pod needs the normal way out.
