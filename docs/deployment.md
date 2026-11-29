# Chatwork AI: Ubuntu + Cloudflare R2

Production releases come from **dev** via `.github/workflows/deploy-production.yml`.
The workflow reuses the full CI gate, builds seven application images on GitHub,
then bootstraps Ubuntu, synchronizes the exact source revision and the production
dotenv from GitHub Secrets, and pulls images. The server never compiles source.
Local validation does not push code or deploy to a real server.

## Design and reference

Reviewed the reference checkout `/Users/jacky/Documents/GitHub/ChatbotX`:
`deploy-production.yml`, `ci.yml`, `docker-compose.production.yml`,
`production-full.sh`, and the backup/migration/activation/rollback paths in
`scripts/deployment/production.sh`. Retained quality gates, immutable revision
labels, bounded logs, host locks, verified backups and health-checked rollback.
Its Zalo Personal bridge, RustFS bootstrapping, separate deployment baselines and
hard-coded `/root/apps/ChatbotX` path are not applicable here. This repository
uses `apps/zalo-account-gateway` and external R2 instead.

All seven application images are built for each dev push. This deliberately uses
a single coherent revision across builder/worker/realtime/MCP/executor/gateway/AgentOS;
selective deployment requires a reliable last-successful dependency baseline
and is not necessary for the initial deployment. The existing release workflow
continues to publish upstream-style images on main; production uses a distinct
repository-scoped namespace: `ghcr.io/<owner>/<repo>/chatworkai-<service>:sha-<sha>`.

## Configure GitHub once; server bootstrap is automatic

The Ubuntu server needs **Docker Engine + Compose, Nginx, and SSH access**.
Use x86_64 Ubuntu (images target `linux/amd64`). The SSH account must be able to
run Docker and write the deploy directory. Root works; a dedicated user can use
passwordless `sudo -n` for first-run package installation and creating `/opt/chatworkai`.
The bootstrap installs Git, Python 3, util-linux and CA certificates when missing.
No host Node.js, pnpm, repository clone, dotenv copy or permanent GHCR login is required.
Plan at least 8 GB RAM and enough disk for database, backups and current/previous
images. Only Nginx should be internet-facing; app ports bind to loopback and
Postgres/Redis have no published ports.

Configure the GitHub **production** environment (Settings → Environments →
production). Use **Secrets** for all credentials and the full dotenv:

| Setting | Kind | Value |
| --- | --- | --- |
| `PROD_HOST` | Secret | Ubuntu IP/DNS name |
| `PROD_USER` | Secret | SSH user with the permissions above |
| `PROD_SSH_KEY` | Secret | Dedicated private key; install its public half for the SSH user |
| `PROD_SSH_KNOWN_HOSTS` | Secret | Independently verified SSH host-key entry |
| `PROD_ENV_FILE` | Secret | Entire production `.env`, including R2 and application secrets |
| `PROD_PORT` | Optional secret | SSH port; defaults to `22` |
| `PROD_DEPLOY_ROOT` | Optional variable | Absolute deploy folder; defaults to `/opt/chatworkai` |

The deploy root must have at least two path segments and contain only letters,
digits, `_`, `-` and `/`, for example `/opt/chatworkai` or `/home/deploy/chatworkai`.
Root/system directories and trailing slashes are rejected. Pin the actual server
host key via a trusted route; do not blindly trust an unverified ssh-keyscan.
Do not require environment reviewers if unattended releases are desired.

Copy `scripts/deployment/production.env.example` into a **private local file**, fill
it with production values, then paste its entire content into `PROD_ENV_FILE`.
Alternatively, upload it without echoing values:

```bash
gh secret set PROD_ENV_FILE --env production < /private/path/production.env
```

This secret is the source of truth; stale application env exported by the SSH
account is excluded when Compose runs. To change mail/provider settings or another
ordinary env value, edit the GitHub secret and rerun the workflow on `dev`; no SSH
session or new code commit is needed. GitHub's per-secret size limit is 48 KB.
Use dotenv quoting: values containing literal `$` must be single-quoted so Compose
does not interpolate them. Do not put this dotenv in GitHub Variables, the Git
repository, Docker build arguments, logs, artifacts or caches. See
[GitHub Secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets).

Retain existing application/integration settings from `.env.example` as needed.
Generate separate strong secrets. `ENCRYPTION_KEY` is 32 random bytes encoded as
64 hex characters. Preserve the existing encryption key and database credentials
when adopting an installation; URI-encode passwords in `DATABASE_URL`.

PRs into `dev` that touch the paths listed in the [AgentOS integration workflow](../.github/workflows/agentos-test.yml) run the same PostgreSQL, MCP and runtime-image tests used by the deployment gate.

### What each workflow run does

1. Runs CI, exercises the locked AgentOS runtime against a disposable PostgreSQL
   database, and builds revision-addressed images on GitHub, keeping existing SHA tags.
2. Streams dotenv, the job-scoped GitHub token, bootstrap script and migration
   fingerprint directly through verified SSH stdin into a mode-0700 temp directory.
3. Creates the deploy root; installs missing bootstrap tools; takes host locks.
4. Clones this repository into `repo/` if missing. Otherwise it fetches and checks
   out the **exact CI-tested SHA**, rather than pulling a moving branch. Dirty or
   wrong-repository checkouts fail instead of being reset or deleted.
5. Exports the verified revision's Compose/deployment scripts to
   `releases/<sha>-<run-id>-<attempt>/` and installs that
   release's dotenv with mode `0600`. The full source lives in `repo/`, avoiding
   a copy of the large source/snapshot tree per release. `.env` is never sourced as shell code.
6. Authenticates to GHCR with the job token using a temporary Docker config,
   validates env, pulls/verifies images, backs up the DB, runs pending migrations
   and any explicitly approved first-install seed, and starts/checks the services.
7. On success, switches `current` and the root `.env` link. On an activation failure,
   restores the previous image **and env**. An env change on a rerun of the same
   commit remains a separate deployment and preserves the previous dotenv.
8. Deletes temporary token, askpass and registry config files on exit, including
   error exits. No permanent Git or GHCR credentials are left on the host.

The automatic job token has `contents: read` and `packages: read`. No PAT or
server Git deploy key is needed for this repository. Repository-created GHCR
packages must grant this repository's Actions access (normally inherited from
the image source association). See [GHCR authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

Changing an existing database's password/name/user, connection URL, data-volume
identity or application encryption key is not an ordinary dotenv update. The
transition validator rejects those changes before pulling/replacing services;
perform a separately planned credential/data migration instead. This prevents a
new secret value from disconnecting the old database or making saved tokens unreadable.

### Adopting an existing installation

Inventory existing volumes first. Set `POSTGRES_VOLUME_NAME` and
`REDIS_VOLUME_NAME` in the GitHub dotenv to the actual names. Never run two
Postgres processes against the same live volume: stop the old datastore
containers in a planned one-time cutover, preserving data/backups. Match existing
Postgres/Timescale versions; this Compose follows the repository's PG18 image.
Normal releases use `--no-recreate` for datastores and never pull/upgrade them.
An installation with real data should keep `INITIAL_SEED_APPROVED=false`.

## R2 setup and private/public separation

Create an R2 bucket and a bucket-scoped Object Read & Write S3 token. Set:

- `S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`
- `S3_REGION=auto`
- `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
- `NEXT_PUBLIC_STORAGE_URL=https://media.<your-domain>/`
- `NEXT_PUBLIC_INTERNAL_STORAGE_URL` to that same reader URL

R2 does not implement S3 object ACLs. `Uploader.putObject` omits ACL headers
only for R2 API hosts; S3/RustFS behavior remains unchanged. Existing object
keys and the public/private path conventions remain unchanged.

**Leave r2.dev and bucket public custom domains disabled.** The bucket also
contains private `workspace/` keys that must remain accessible only through
presigned URLs. Bind a custom media domain to the prefix-restricted Worker in
`deploy/r2/public-reader.mjs`, not directly to the bucket. It serves GET/HEAD
only under `public/`, including video ranges. To provision it once, copy
`wrangler.example.toml` to a private config, set the actual bucket/domain, then
run the authenticated Wrangler CLI with that explicit config. Keep local
Wrangler account configuration out of Git. Future Ubuntu deployments do not
change Cloudflare resources.

Apply `deploy/r2/cors.example.json` to R2 after replacing AllowedOrigins with
the exact production app origins (and localhost if using this bucket locally):

```bash
aws s3api put-bucket-cors --bucket "$S3_BUCKET" \
  --endpoint-url "$S3_ENDPOINT" \
  --cors-configuration file://deploy/r2/cors.example.json
```

Supply AWS-compatible credential environment variables through your private
credential manager; never put keys in command-line arguments. R2 API uploads
and signed downloads use the S3 endpoint; public files use the Worker domain.
Official contracts: [R2 S3 compatibility](https://developers.cloudflare.com/r2/api/s3/api/),
[browser CORS](https://developers.cloudflare.com/r2/buckets/cors/),
[Worker R2 bindings](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).

### Existing RustFS/S3 data

Changing endpoints does **not** copy bytes. Before switching an existing
installation, use rclone with separately configured old/new remotes:

```bash
rclone copy old:OLD_BUCKET r2:NEW_BUCKET --checksum --progress
rclone check old:OLD_BUCKET r2:NEW_BUCKET --download
```

Retain all key prefixes, including `public/`, `workspace/`, and private AI files.
Do an initial copy, pause writes for the final delta copy/check, then switch
storage env and restart the local/production app processes. Keep the old bucket
for rollback. Update any tenant `storageUrl` overrides through the existing
platform settings and audit already persisted absolute external URLs. Verify
avatar, old image, video seeking, file upload/download, private attachments,
and AI file access before resuming writes. Do not set real local `.env` to
placeholder R2 credentials. Local RustFS Compose remains available for offline
development; use the same real R2 settings in local `.env` when credentials and
migration are ready.

## Deployment, automatic migrations and recovery

After setup, a dev push automatically runs CI, builds/pushes SHA images and
activates the release. The source checkout and temporary Git authentication are managed automatically. The workflow serializes the entire pipeline, and the host has separate
activation/data-operation locks. Failed pull, revision mismatch, invalid env
or failed migration stops before application replacement. Backups use
`pg_dump -Fc` and `pg_restore --list`; archive validation is not a restore drill.

Production deployment runs the migration runner after a verified backup on every
release. The runner records applied migrations in the database and executes only
pending SQL; no migration approval environment variable is needed. The migration
fingerprint is retained as diagnostic metadata, not as an approval gate. This is
the explicitly selected production automation policy; local/manual database
operations still follow the repository's approval rules. Image rollback does not
undo database schema changes, so migrations should remain backward-compatible.
For a new empty installation, set `INITIAL_SEED_APPROVED=true` in the
GitHub dotenv to explicitly approve the one-time `seed` command after migrations.
The seed completion marker prevents reseeding after a failed first activation;
normal upgrades with an existing current release never seed again. Leave it
false when adopting an existing database.

A deploy starts/reuses datastores, creates and verifies a DB backup, runs
pending migrations, then starts executor, builder, realtime, MCP, worker and
Zalo gateway with readiness waits. The new worker image starts before the
new gateway can publish events. Explicit rollback, and automatic rollback after
new gateway activation was attempted, stop the active gateway before restoring
older applications. They wait up to 30 seconds for `zalo-account:events` to empty while the current worker
continues consuming. Each Redis length probe is limited to five seconds. A
shutdown/probe error, invalid result or drain deadline stops rollback before any
older reader is restored, retaining the current worker for investigation. After
a successful gateway stop, a drain failure leaves the gateway stopped.
Automatic rollback after an earlier activation failure restores previous apps
without stopping or draining the unchanged gateway. Successful rollback restores
all previous apps in the same worker-before-gateway order. On first-release
failure it stops the partial app set. Running worker checks establish process liveness, not successful queue throughput; verify a
real inbound/outbound message and queue progression as the initial smoke test.

State is in `/opt/chatworkai/current`, `/opt/chatworkai/previous`, and
`state/migrations.sha256`. Failed activations return nonzero to Actions;
detailed logs are retained in `logs/bootstrap-<sha>-<run-id>-<attempt>.log` with private permissions.

```bash
# Use the latest synchronized management code, also after rolling back to an older release.
cd /opt/chatworkai
./repo/scripts/deployment/production.sh check
./repo/scripts/deployment/production.sh backup
./repo/scripts/deployment/production.sh rollback
```

For a custom root, export `CHATWORK_DEPLOY_ROOT` before management commands.
Keep current/previous release directories (including their private dotenv files)
and image tags. The root `.env` is a link to the successful active release. The script never runs
`compose down`, deletes volumes, globally prunes images, or restores the DB.
Schedule daily backups through the host's existing backup manager, copy dumps
to encrypted off-host storage, set retention for dumps/logs/images, and test a
restore before relying on recovery. R2 also needs an independent object backup
policy; a database dump does not contain attachments.

Nginx terminates TLS and proxies `/` to `127.0.0.1:3123` and `/ws/` to
`127.0.0.1:1999/` with WebSocket upgrade. Forward `/mcp/messages` and
`/mcp/sse` to Builder with their paths intact and disable proxy buffering
for these streaming routes. Builder forwards both routes to the private
MCP container using its runtime `MCP_PROXY_URL`. OAuth discovery under
`/.well-known/` stays on Builder. Compose sets the public MCP origin
and OAuth issuer from `APP_URL`. Do not proxy `/storage` to RustFS in
this R2 configuration.

The public Nginx virtual hosts are managed on the Ubuntu host. For each public
server block that proxies to Builder, including a catch-all host if present,
install the release's callback denial snippet and include it inside that block.
The snippet returns HTTP 404 for the model credential, MCP credential and
workspace-tools callbacks before proxying. If the include was installed for the Inbox pilot,
refresh the snippet from the release and keep the existing include.
Internal Compose calls go directly to `builder:3000`.

```sh
sudo install -m 0644 /opt/chatworkai/repo/scripts/deployment/nginx-agentos-callback.conf /etc/nginx/snippets/chatworkai-agentos-callback.conf
```

```nginx
include /etc/nginx/snippets/chatworkai-agentos-callback.conf;
```

After adding the include, validate and reload the host configuration.

```sh
sudo nginx -t && sudo systemctl reload nginx
```

Builder also checks the direct internal Host and forwarded-host headers before
checking service authentication. Public requests get an empty HTTP 404 when
the proxy preserves the public host. For a canary, send an empty POST through
each public origin and verify HTTP 404. The request uses no credentials.

```sh
for route in model-credential mcp-credential workspace-tools; do
  curl --silent --show-error --output /dev/null --write-out "$route %{http_code}\n" \
    --header 'Content-Type: application/json' --data '{}' \
    "https://<public-host>/api/internal/agentos/$route"
done
```

After activating a release, deployment runs the public MCP smoke from the
Builder container. It checks both transport routes for the OAuth challenge
and follows their advertised discovery URLs without workspace credentials.
A failure marks the workflow failed and leaves the active release in place.
To run the same check manually, use
`node scripts/deployment/mcp-smoke.mjs <public-app-origin>`.

## Optional AgentOS workspace pilot

The workflow publishes the AgentOS image at the same commit SHA as Builder. A
release enables the private `agentos` Compose profile when its production dotenv
contains a nonempty `AGENTOS_WORKSPACE_IDS`. Enter the internal workspace IDs as
a comma-separated list. This is the only pilot setting in the production dotenv.

Configure the workspace OpenAI connection in Builder. Under **AI → Agents**,
workspace administrators can assign a default for all inboxes, override it for
a connected Page or account, and set a separate Javis default. The inbox
assignment applies when ChatWork chooses an automatic reply agent. Published
flows and Global Router retain their own routing.

On the Javis page, choose a compatible agent for the next turn. The menu shows
the effective default, and new history entries include the agent and model
that ran each turn. The server uses the Javis assignment, then a compatible
workspace default, then the oldest compatible agent. The selected agent
supplies its prompt and introduction. AgentOS
requests credentials for the selected model from Builder through the private
`POST /api/internal/agentos/model-credential` callback at `http://builder:3000`.
The ChatWork application migration adds nullable `AIAgent.introduction` and
`AIAgent.javisCanSend` with a database default of false. Existing agents start
with Javis sending disabled. The agent assignment migration adds nullable
`Workspace.javisAgentId` and `Inbox.autoReplyAgentId`. The deployment workflow
applies these through its regular Builder database migration step. Deploy
the additive `configure_javis_mcp_groups` ChatWork migration before starting
Builder with per-agent tools. Under **AI → Agents → Tools**, an administrator
can enable the existing read, CRM, settings and send groups. The additive
`expand_javis_api_scopes` migration exposes the public API resource areas as
additional opt-in choices. An agent can search any enabled area's delegated MCP
operations. Existing agents keep their saved selection through the upgrade. An agent with only the send group can look up recipients by
name or contact ID. The `contacts.list` recipient view returns up to 20
matches with their names, conversation IDs and named inbox routes. Reading
profiles and conversation previews requires the read group. New agents start with all groups off. A pre-existing agent
with a null selection retains the previous read, CRM and settings groups.
Customer sends require an explicit selection. Clearing every group leaves
ordinary chat available. Permissions are checked again on each delegated call.

The release script derives a dedicated runtime database password from the raw
Compose `POSTGRES_PASSWORD` and a service authentication secret from
`BETTER_AUTH_SECRET`, using HMAC-SHA256 with independent purpose labels. It
writes them to a temporary private Compose interpolation file for the command.
AgentOS receives its scoped credentials. The original database password and
Builder signing secret stay outside the runtime. The target release's settings
determine the credentials on activation and rollback, including upgrades from
a managed pilot role using an earlier password. An administrator password
rotation still follows the existing separate database credential migration.

Builder calls `http://agentos:7777` on the Compose network. AgentOS has no
published port. The deploy provisions the `chatwork_agentos` role and database
on the existing PostgreSQL cluster, checks the runtime login, and checks for
grants to ChatWork business tables. The role has a ten-connection limit. An
unrelated role or database using the reserved name aborts provisioning. The
runtime's readiness check must pass before the candidate Builder starts.

AgentOS connects directly to the existing ChatWork MCP service at
`http://mcp:3333/mcp/messages`. Builder issues a short-lived credential for
the workspace member's read operations. Before each API call, Builder
checks the member, workspace, agent and operation again. Only Builder can
sign these credentials. For recent customer messages, `analytics.latestInboundMessages`
orders inbound messages across the workspace, including conversations staff
have since answered. It requires workspace-wide conversation visibility.
`messages.listEvidence` reads one authorized conversation, including staff
replies. Both return a bounded excerpt, attachment types, recall state, the
workspace timezone and distinct conversation, message, contact and inbox IDs.
Pass the same dates and conversation with `nextCursor` to continue. Dates
include the start and exclude the end. Use the original `createdAt`,
`conversationId` and `messageId` with `messages.get` to reopen a source.

The MCP service sends delegated Javis calls to its configured
`CHATBOTX_API_URL`, `http://builder:3000/api` in production Compose. Public
OpenAPI origin settings such as `FORCE_PUBLIC_HTTPS` do not change this target.

After all candidate services pass readiness, the deploy runs a callback probe
from inside AgentOS before updating the active release pointer. The private
Builder routes must return HTTP 401 for an unauthenticated empty JSON request
and HTTP 400 for the same request with the service bearer. Both responses occur
before any provider lookup or model call. A bad response or connection failure
enters the existing activation rollback. Builder also sends the empty POSTs to
the public `APP_URL` and requires HTTP 404 on both routes. The release log records the status
checks. To repeat the probe on an enabled release, run the host command below.

```sh
cd /opt/chatworkai
./repo/scripts/deployment/production.sh smoke-agentos
```

Each deployment and `production.sh backup` discovers an existing pilot database
and creates a verified `agentos-<timestamp>-<pid>.dump` beside the corresponding
`postgres-<timestamp>-<pid>.dump`, including after the pilot is disabled. Copy
both to the existing encrypted backup destination. They are independent database
snapshots. For a recovery drill on a separate cluster, use the release's private Compose configuration with the
`scripts/deployment/derive-agentos-env.py` helper and provision its dedicated role
using `scripts/deployment/provision-agentos.sql`. Supply the derived pilot password
as `AGENTOS_DB_PASSWORD` in the provisioning process environment, then restore
the pilot archive into that database. Check session history and reconcile
cross-database records before resuming work.

To retire the pilot, close or hand off outstanding work, clear the workspace
allowlist and release the configuration. The release stops the runtime and
preserves the database. Rolling back uses the previous release's allowlist and
image. Before rolling back to an enabled release, confirm its image can read
the current runtime schema. Use the latest synchronized management script for
backups after returning to a release that predates AgentOS.

### Pilot acceptance

After installing the repository's pnpm dependencies, run the same cross-service
check as the deployment gate from the repository root:

```sh
bash apps/agentos/tests/local-flow.sh
```

The check builds the runtime image, provisions an ephemeral PostgreSQL 18
database and exercises the Builder chat, approval, result and rejection paths.
A local model and a counted channel sender supply deterministic responses.

For a live canary, sign in as a workspace owner or administrator and open
**Javis** from the workspace sidebar. Ask for the number of contacts who sent
messages today by channel. Check the date range and channel counts against
known inbound data. Ask who is still waiting for a human reply, then reload
the page and verify the thread, work status and tool results are still present.
Sending a question starts work immediately. Safe mode is the default.
The member reviews the proposed write in chat. A displayed create-tag-and-assign
plan covers both steps for that named contact. Other actions whose arguments
become known later are presented separately. Turning on Full access in the chat
header applies to subsequently submitted turns, within that agent's tool groups
and the current member's permissions. Opening another chat or switching agents
selects Safe mode. A turn retains its submitted mode during recovery. Builder claims the proposal once, rechecks the saved state
for updates and uses a grant scoped to the approved operation. If the outcome
is uncertain, check the resource in ChatWork before submitting another change.
The current working-hours update endpoint replaces interval arrays. Javis
checks the saved schedule before calling it. A concurrent change in the
interval between the check and the write can still be overwritten.
For a send in workspace chat, select an identified direct Zalo Account
conversation. Review the recipient, inbox and exact text on the in-chat
confirmation. An accepted MCP request is queued. A matching channel command
and provider receipt allow the UI to show **Sent**. That receipt confirms
channel acceptance. Recipient delivery and read receipts are separate events.
When the outcome is unknown, leave the existing command for reconciliation.
To suspend new sends, remove the send group from the agent. Review pending
commands before any release rollback.

For a local end-to-end run through the actual MCP server, from the repository
root run `bash apps/agentos/tests/workspace-flow.sh`. It uses a disposable
PostgreSQL cluster and controlled model, upstream API and channel responses.
The AgentOS release test runs the same Vitest scenario against its disposable
PostgreSQL service before deployment. It checks the separation between command
acceptance and channel confirmation.

The Inbox launcher and its actions for starting legacy runs and
approving a customer send are retired. For earlier dispatches with uncertain
outcomes, use the existing work ID, Agno run ID and channel command ID to
reconcile against channel records.

The link and copy button under the agent selector identify the current Javis chat.
Each new turn can use up to four prior turns from the same chat. The chat
shows the recorded model request count and tool steps on new turns. Each turn
admits up to eight tool steps across the request. Dependent writes resume from
the recorded result of the previous action. A repeated identical
tool request is rejected. Model request counts vary with the work performed.
The AgentOS bootstrap also installs an index for reconciling unresolved sends
in its private database. Restarting the runtime resumes receipt checks.
Members can express a lasting preference naturally, for example “Lần sau gọi là
sếp nha”. Javis can propose the exact member statement for storage. A tool-free
model check verifies attribution against the current message. An explicit
`/remember use short replies` also saves a preference. For other free-text
answers, semantic review uses the same configured model and compares the draft
with the recorded results. Receipt cards remain authoritative for actions.
These checks can add model requests; opening the history only reads the saved result. **Memory** shows the saved
preferences, source messages and last update times. Changes apply to subsequent
requests across that member’s Javis chats and agents in the workspace. Each member
can save 16 preferences of up to 320 characters each. Saving or correcting a
preference happens in the same transaction as the chat receipt. Editing and
deleting invalidate earlier conversational text for future model context. The
original messages remain visible in chat history under its retention policy.

For a browser regression check, run `apps/agentos/tests/workspace-browser.sh`
from the repository. It needs the Builder dependencies, Node, uv, PostgreSQL
client and server binaries, and agent-browser with Chromium installed. Set
`AGENT_BROWSER_EXECUTABLE_PATH` to use a local Chrome executable. The test
mounts the Builder chat UI, starts a disposable PostgreSQL cluster and uses
controlled member identity, MCP, model and channel peers. It exercises chat
links, inbound text and source IDs, memory changes and the send receipt. The
database and browser session close when the test ends.

The AgentOS database and its backups store member preferences, Javis threads,
tool results, and earlier Inbox pilot records. Apply the workspace's retention policy to these
records and their backups.
