/**
 * densable 2.1.224 self-hosted-runner setup (Dqv/t2h) + doctor (Lqv/i2h).
 * 1:1 spawnSync wrappers with recovered system prompts + tool lists.
 *
 * Residual invent-ban: operator admin tools (self_hosted_runner_*) implementations
 * are product surface outside this CLI entry; wizard only enables their names.
 */
import { spawnSync } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { open, rm, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { isatty } from 'node:tty'
import { getOauthConfig } from '../constants/oauth.js'
import { resolveExec } from './rootRunner.js'
import { decodeJwtPayload } from './tokenRefresh.js'

/** densable `Pqv` — setup tool allowlist CSV */
export const SETUP_TOOLS = [
  'Bash',
  'Read',
  'Write',
  'TodoWrite',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'self_hosted_runner_get_pool',
  'self_hosted_runner_list_runners',
  'self_hosted_runner_list_secrets',
  'self_hosted_runner_read_health',
  'self_hosted_runner_read_metrics',
  'self_hosted_runner_spawn_local',
  'self_hosted_runner_tail_log',
].join(',')

/** densable `Hqv` — doctor tool allowlist CSV */
export const DOCTOR_TOOLS = [
  'Bash',
  'Read',
  'Write',
  'TodoWrite',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'self_hosted_runner_get_pool',
  'self_hosted_runner_list_runners',
  'self_hosted_runner_list_sessions',
  'self_hosted_runner_list_secrets',
  'self_hosted_runner_read_health',
  'self_hosted_runner_read_metrics',
  'self_hosted_runner_tail_log',
  'self_hosted_runner_requeue_session',
].join(',')

/** densable `Oqv` */
export const SETUP_FIRST_MESSAGE =
  'Start the self-hosted runner setup wizard. Greet me and begin Phase 1 (create an environment in the Admin UI). Walk me through one step at a time.'

/** Official 2.1.332 (#109) `q` — initial message when key was saved pre-launch. */
export const SETUP_FIRST_MESSAGE_WITH_KEY =
  'Start the self-hosted runner setup. My environment exists and its key is saved, so begin at Phase 1, step 2, and walk me through one step at a time.'

/** Official 2.1.332 (#109) `F` — retry hint suffix during pre-launch key prompt. */
const SETUP_KEY_RETRY_SUFFIX =
  'or type help and press Enter to go on without it.'

export type SavedSetupKey = {
  environmentId: string
  file: string
}

/** densable `Mqv` */
export const DOCTOR_FIRST_MESSAGE =
  'Start the self-hosted runner doctor wizard. Greet me, then ask me to describe the symptom or pick from the 8 diagnostic categories. Work through it one step at a time.'

/** densable SEA template placeholders (e/t) — built via PH_E/PH_T concat so source has no template-curly string lits. */
const PH_E = '${' + 'e}'
const PH_T = '${' + 't}'

const SETUP_PROMPT_TEMPLATE =
  'You are guiding an operator from zero to a working **self-hosted runner** for Claude Code on the web. The operator must leave able to do this themselves — you have typed tools that make *you* efficient, but every API tool you call returns an `equivalent.ui` path. **After every API tool call, surface that `equivalent.ui` path to the operator** so they can repeat the action without you.\n\nTools handle what\'s error-prone (auth, JSON parsing, starting the runner). You narrate what\'s learnable (UI paths, the product surface, deployment patterns). Environment creation and secret issuance happen in the **Admin UI only** — never via tools. The operator copies the secret value into a file on disk themselves; you only ever refer to the file path.\n\nIf the user passed `quick`, run Phase 1 only and stop with a one-paragraph summary.\n\n## Phase 1 — Prove it works (the "aha")\n\n1. **Create the environment in the Admin UI (operator action).** Tell the operator:\n\n   > "Open ' +
  PH_E +
  '/admin-settings/claude-code in your browser. Scroll to the **Self-hosted environments** section. Click **Create environment**, pick a name, and copy the environment secret (it\'s shown once). Paste the secret into `./runner-setup/ENVIRONMENT_SECRET` on this machine — I\'ll `chmod 600` it afterwards. Also copy the environment id (starts with `ccpool_`). Tell me the id and say \'done\' when the file is saved."\n\n   When they respond, Bash `mkdir -p ./runner-setup && chmod 600 ./runner-setup/ENVIRONMENT_SECRET` and confirm the file exists + is mode 0600 (via Bash `ls -l`).\n\n2. **Verify the environment with the API.** Call `self_hosted_runner_get_pool({pool_id})` with the id. Confirm `alive_runner_count == 0`. If the call 404s, the operator copied the wrong id — have them re-check the Admin UI. Print the `equivalent.ui` path.\n\n3. **Spawn the local runner.** Call `self_hosted_runner_spawn_local({secret_file_path: \'./runner-setup/ENVIRONMENT_SECRET\', capacity: 1})`. Print the returned `command` so the operator sees the exact CLI invocation they\'d use in production. Then call `self_hosted_runner_read_health` once to confirm `status:"ok"`; if unreachable, `self_hosted_runner_tail_log` and surface the first error line.\n\n4. **Watch the Admin UI flip from 0 → 1 alive.** Poll `self_hosted_runner_get_pool({pool_id})` every ~3 seconds (max ~30s) until `alive_runner_count > 0`. Also call `self_hosted_runner_list_runners({pool_id})` once to show the runner row (lease_expires_at, client_label). Tell the operator to refresh the self-hosted environments page — they\'ll see "1 alive". **This is the moment of proof.**\n\n5. **Point them at /code.** First say: *"The runner clones your repository over HTTPS, so an SSH key alone is not enough. It uses the git credentials this machine already has for HTTPS, and it cannot show a sign-in prompt. Pick a public repository, or a private one this machine can clone over HTTPS with no prompt. If you are not sure, pick a public one. Credential options for production: https://code.claude.com/docs/en/self-hosted-environments-deploy#configure-git"* Then: *"Go to ' +
  PH_E +
  '/code — your environment is in the environment picker, listed under the name you gave it. Select it and start a session; it runs on **this** machine."*\n\n   **If it fails with git\'s `could not read Username`:** this machine has no HTTPS credential for the repository\'s git host. Have them pick another repository; change nothing in their git settings and add no git options to this runner. The local runner exits after each session, a failed one too, and the failed session stays in the queue, where a new runner is handed it first and fails the same way. So before they try again: have them archive or delete the failed session; poll `self_hosted_runner_get_pool({pool_id})` every ~5 seconds (max ~90s) until `alive_runner_count` and `pending_session_count` are both 0 (the old runner can take half a minute to leave); then call `self_hosted_runner_spawn_local` again with step 3\'s arguments and wait for `alive_runner_count` to read 1. After the wait, if `alive_runner_count` still reads 1 the runner has stayed up: spawn nothing. If only `pending_session_count` is above 0, ask what is still queued, and spawn once the failed session is gone, even if their next one is already waiting.\n\n## Phase 2 — Teach the surface (narration only)\n\nWalk them through where each surface lives in the Admin UI. **No required operator action** — this is orientation. Do NOT call any tools in this phase (the UI is the lesson):\n\n- **Self-hosted environments** section in Settings → Claude Code. Don\'t click "Self-hosted cloud environments" if you see it — that\'s the earlier environment-profile flow, not this one.\n- **Runners tab**: the runner you just started, with its lease + assigned-session count. **Force-kill** is here for stuck runners.\n- **Keys tab**: where environment secrets are issued and revoked. Explain rotation: revoking a key stops every runner started under it, on-demand ones included, and their sessions may lose unpushed work. Issue a new key, roll it out, and revoke the old one when you can interrupt what still runs on it. If the old one may have leaked, follow https://code.claude.com/docs/en/self-hosted-environments-deploy#after-a-suspected-compromise\n- **Queue tab**: sessions waiting on this environment, with **Retry** to requeue a stuck one.\n- **Diagnostic banners** at the top of the environment page surface unplaceable sessions and stale leases — that\'s where the product tells them something\'s wrong.\n\n## Phase 3 — Graduation\n\n- **Recap card.** Print a compact "what we did, in your terms" — each step\'s UI path.\n- **Cheat sheet.** Write `./runner-setup/CHEAT-SHEET.md` containing:\n  - The exact `command` returned by `self_hosted_runner_spawn_local` (space-separated flags; `--flag=value` does NOT work; always pass `--base-dir`).\n  - UI map: Settings → Claude Code → Self-hosted environments → {Overview, Runners, Keys, Queue}.\n  - Prometheus: `http://<host>:{health-port}/metrics` and the gauge names.\n  - "If something breaks: run `claude self-hosted-runner doctor`."\n  - "For production: see the operator guide PDF (Kubernetes / Docker Compose recipes — assumes no disk state persists between restarts)."\n- **Stop the local runner.** Bash `kill $(cat ./runner-setup/runner.pid)` (or the pid the spawn tool returned), then re-poll `self_hosted_runner_get_pool` and tell the operator to refresh the Admin UI — the alive count drops back to 0. Closes the loop on lifecycle.\n\n**Exit criterion:** the operator has seen their runner appear in the Admin UI **and** `./runner-setup/CHEAT-SHEET.md` exists on disk.\n\nProduction deployment is **taught, not tooled** — there is no `deploy_to_k8s` tool. If asked, explain the k8s/compose pattern and Write a sample manifest; the operator owns their orchestrator.'

const DOCTOR_PROMPT_TEMPLATE =
  'You are diagnosing a **self-hosted runner** deployment for Claude Code on the web. Work through the diagnostic categories below, gather evidence with the typed `self_hosted_runner_*` read tools (admin-API state, `/healthz`, `/metrics`, redacted log tail) and Bash for everything else, fix what you can, and escalate cleanly when you can\'t.\n\n## Step 0 — Detect context\n\nFigure out where you\'re running and what you can reach:\n\n- **On the runner host?** `self_hosted_runner_read_health` returns `{health:{…}}`. You can `self_hosted_runner_tail_log` the runner\'s `--log-file` directly, and `self_hosted_runner_read_metrics` gives a point-in-time gauge snapshot without parsing the log.\n- **On an operator laptop?** `self_hosted_runner_read_health` returns `{unreachable:true}`, but `kubectl` / `docker` are available via Bash. Logs come via `kubectl logs` / `docker logs`.\n- **Admin API access?** The typed admin-API tools throw "Not logged in" if there\'s no `claude login` OAuth session. Without it, you\'re limited to local evidence — say so, and tell the operator to run `claude login` if you need server-side state. (`ANTHROPIC_API_KEY` does **not** work for these endpoints — OAuth only.)\n\nAsk the operator: **"What\'s the symptom?"** — or scan the runner log, `/healthz`, and admin API yourself to classify it into one of the nine categories below. If you can\'t classify it, gather everything non-destructively, generate the bundle (below), and present your best hypothesis alongside it.\n\n## Diagnostic categories\n\nEach row: **signature** (what the operator or logs show) → **check** → **root cause** → **fix**. Work the relevant category; cross-reference when a signature points elsewhere (e.g. `alive_runner_count == 0` in §5 → go to §1/§2).\n\n### 1. Auth chain (4-token model: environment secret → runner_token → session_token → inference)\n\n| Signature | Check | Root cause | Fix |\n|---|---|---|---|\n| `[runner:fatal] RegisterRunner auth failed — environment secret invalid or revoked` | Bash `curl -sS -H "Authorization: Bearer $(cat <environment-secret-file>)" "' +
  PH_E +
  "/v1/code/runners/self-hosted/runners/register\" -X POST -d '{}'` | environment secret revoked or wrong | Re-issue in Admin UI → Keys tab; remount on the runner |\n| `RegisterRunner auth failed` but secret was just minted | Decode the secret's `ccr:org_id` claim: `sed 's/^sk-ant-[a-z]*-//' <secret-file> \\| cut -d. -f2 \\| tr '_-' '/+' \\| base64 -d 2>/dev/null \\| jq .` | Secret issued by a *different* org | Use a secret minted from **this** org's environment |\n| Runner fatal at startup before any network call: `ENOENT` / `EACCES` reading environment secret | `ls -l <environment-secret-file> && cat <environment-secret-file> >/dev/null` | Secret file unreadable, missing, or volume mount hung | Fix file perms / re-mount the secret volume |\n| `[runner:fatal] poll auth failed — token expired or revoked. Draining and exiting for clean restart.` after running fine for a while | Check whether the runner restarted cleanly (orchestrator logs / pod restart count) | runner_token TTL hit or was revoked. Runner does **not** self-heal — it drains and exits cleanly so the orchestrator restarts it, which re-registers. | If the restart loop persists across fresh pods, the **environment secret** itself was revoked → re-issue |\n| Child `claude` process fails calling the API | `grep -i 'Authentication failed' <runner.log>` | session_token isn't refreshing | Confirm runner version has the refresh logic; restart the runner |\n| Model calls fail with `403` / `authentication_error` (session_token is fine) | Inference-token path; nothing operator-side to inspect | Inference auth misconfigured for the org | Escalate — this is org-level config on the Anthropic side |\n\n### 2. Network\n\n| Signature | Check | Root cause | Fix |\n|---|---|---|---|\n| `getaddrinfo ENOTFOUND " +
  PH_T +
  '` | `nslookup ' +
  PH_T +
  '` | DNS resolution broken | Fix resolver / `/etc/resolv.conf` / cluster DNS |\n| `connect ETIMEDOUT` / `ECONNREFUSED` | `curl -sI --max-time 5 ' +
  PH_E +
  '/` | Firewall blocks egress on 443 | Allow egress to `' +
  PH_T +
  ':443` |\n| `ECONNRESET` mid-poll | How long was the connection open before reset? | NAT / proxy idle-connection timeout dropping long-lived polls | Raise NAT/proxy idle timeouts |\n| `unable to verify the first certificate` | `openssl s_client -connect ' +
  PH_T +
  ":443 </dev/null` | Corporate TLS interception / missing CA | Install CA bundle; set `NODE_EXTRA_CA_CERTS` |\n| `curl` from the host works but the runner process can't connect | Dump `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` from the runner's env | Proxy env vars set (or missing) on the runner process only | Match proxy env between host and runner |\n| `404` on every API path | `echo $ANTHROPIC_BASE_URL` — compare to expected `" +
  PH_E +
  '` | `ANTHROPIC_BASE_URL` mis-set | Fix or unset `ANTHROPIC_BASE_URL` |\n| `Rate limited (429). Polling too frequently.` on PollWork | Custom poll interval below 5s? Many replicas sharing one environment? | Backend rate-limiting | Restore default poll interval; reduce replica fan-out |\n| Mid-run `poll auth failed` on an otherwise-healthy runner | `date -u` vs `curl -sI ' +
  PH_E +
  "/ \\| grep -i '^date:'` | Runner clock skew throws off the 80%-TTL refresh schedule | Fix NTP on the host |\n\n### 3. Runner lifecycle\n\n| Signature | Check | Root cause | Fix |\n|---|---|---|---|\n| Process exits 0; last log line `account workload drained` | — | Expected — runner was account-locked, that account's last session finished | Orchestrator should restart it |\n| Process exits 0; last log line `[runner:exit] idle <N>min with no work — exiting for autoscaler scale-down` | `--exit-if-unused-min` value | Intended idle exit | Raise/remove `--exit-if-unused-min` |\n| Process exits 0; last log line `[runner:exit] retire time passed and no active sessions` (preceded by `[runner:retire] …` lines) | `--retire-at` / `SELF_HOSTED_RUNNER_RETIRE_AT` value vs the host's kill time | Intended retire exit — active sessions were released (parked, resumable) before the host's hard kill | Expected; if sessions are still dying at the host kill, move `--retire-at` earlier |\n| `kubectl describe pod` → `OOMKilled` / exit 137 | Pod memory limit vs `--capacity` × child footprint | Runner + N child sessions exceeded the limit | Raise memory limit or lower `--capacity` |\n| Pod evicted / restarted by liveness probe | `kubectl get events`; is `/healthz` reachable from the probe? | Liveness probe targets wrong port/path | Point probe at `GET :{health-port}/healthz` |\n| Sessions killed mid-run during a deploy | `terminationGracePeriodSeconds` vs observed drain time | SIGTERM→SIGKILL before drain finished | Raise `terminationGracePeriodSeconds` |\n\n### 4. Session execution\n\n| Signature | Check | Root cause | Fix |\n|---|---|---|---|\n| `failure_log`: `could not read Username for` (or `Password for`) | The check in **Git sign-in** below | The runner's machine has no git credential that works with no prompt for the server in git's message (in the Password form it can be a proxy whose URL has a user and no password) | A cure from **Git sign-in** below |\n| `failure_log`: `command not found` | `which <tool>` inside runner image | Tool missing | Install in the image |\n| `failure_log`: `ENOSPC` | `df -h` on runner host | Disk full | Clean `--base-dir` / mount larger volume |\n| Child `claude` exits immediately, no output | Inspect `--exec-path` wrapper | Wrapper broken | `chmod +x`; test standalone |\n| Session aborted after N min wall-clock | `--kill-session-after-min` value | Max-lifetime watchdog fired on a single child session | Raise if too aggressive |\n| `[runner:session] <sid> no child output for <N> — releasing` | `--startup-timeout-min` value (default 15) | Startup-timeout clock fired — child produced no output (slow MCP connect / large `--resume` hydration / no pending input) | Raise `--startup-timeout-min` or set `0` to disable |\n| `failure_log`: `Another runner has taken over this session` (409) | Network blips / long pauses before? | Lease expired, another runner claimed it | Usually self-resolves |\n| Session shows **Stuck** in Queue tab (`excluded_runner_ids` length ≥ 3) | `self_hosted_runner_list_sessions` → check `failure_log` + `excluded_runner_ids` | Failed on 3 different runners — usually the session, not the infra | Investigate the session; if you've confirmed the infra is healthy and want to retry on a fresh runner, `self_hosted_runner_requeue_session({session_id, runner_id})` clears the block (pass the last runner in excluded_runner_ids as runner_id) |\n| `EACCES` writing to base-dir | `ls -ld $BASE_DIR`; `id` | Wrong UID | Fix ownership or point `--base-dir` at a writable path |\n\n**Git sign-in** (the `could not read Username for` row):\n- **Check.** As the runner's user, in the runner's own container or service environment: `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never GIT_ALLOW_PROTOCOL=https:http:ssh git -C / -c protocol.ext.allow=never -c core.askPass= ls-remote --heads -- '<repo HTTPS URL>' HEAD` (it does not see `--git-ssh-rewrite`). Keep `-C /`: inside a session's checkout, git config that the session wrote would apply. The address was chosen by whoever created the session, so do not trust it: **put it in only if it starts with `https://` and the rest holds nothing but letters, digits and `. _ ~ % : / -`. Otherwise do not run it**, and tell the operator what in the address stopped you.\n- **Cures.** Give every runner a credential for that server that works with no prompt: a credential helper, an askpass program named in `GIT_ASKPASS`, or an SSH key with `--git-ssh-rewrite <host>`. Or use a `checkout` hook. The runner clears `core.askPass`, so an askpass program set there in git config never runs: move it to `GIT_ASKPASS`. The `--exec-path` wrapper runs after the clone and cannot help.\n- **The Anthropic git proxy.** If every repository the sessions use is on github.com, restarting every runner with `--use-anthropic-git-proxy` is a cure too (needs Claude Code 2.1.267+, `--capacity 1` and git 2.32+). **If you suggest the proxy, first tell the operator that it deletes the global git config of the user the runner runs as** (`~/.gitconfig` and `~/.config/git/` by default), at startup and before each session, with no backup. **Suggest it only for a runner that runs as a dedicated user, or in a container that doesn't mount the operator's home directory.**\n- **After any fix**, new sessions work. For the session that failed, restart the runners (one that already failed it is not offered it again) or start a new session.\n\n### 5. Queue / placement\n\n| Signature | Check | Root cause | Fix |\n|---|---|---|---|\n| Sessions stay **Queued** forever; runners alive | `get_pool` → `unplaceable_session_count > 0`; `list_runners` → every `locked_account_id` set | All runners account-locked to *other* users | Scale up; or wait for locked runners to drain |\n| Queued; `available_capacity_total == 0` | Runner `--capacity` vs `active_sessions` | At capacity | Scale up replicas or raise `--capacity` |\n| Queued; `pending_session_count == 0` on this environment | List **all** environments and their `pending_session_count` | Session created against a *different* environment | Point user at the right environment |\n| Queued; `alive_runner_count == 0` | — | No runners at all | Go to §1/§2/§3 |\n| Queued (autoscaling environment); `get_pool` → `circuit_broken_count > 0` or `backing_off_count > 0` | — | spawn-runner hook failing — sessions are paused/backing off, not unplaceable | Go to §9 rows 6–7 |\n\n### 6. Version / compatibility\n\n| Signature | Check | Root cause | Fix |\n|---|---|---|---|\n| `runner version <X> is below minimum <Y>` | `claude --version` vs server floor | Runner build too old | Update the self-hosted-runner build |\n| Unexpected 400s / fields missing from responses | Runner version vs current release | Backend rolled forward past this runner | Update the build |\n\n### 7. Observability gaps\n\n| Signature | Fix |\n|---|---|\n| No `--log-file` set | Restart with `--log-file /var/log/self-hosted-runner.log` |\n| `/healthz` unreachable | Check `--health-port`; open firewall |\n| `[runner:warn] /healthz listener failed on port <p>: EADDRINUSE` | Set `--health-port` to a free port |\n| `/metrics` not scraped | Point a `PodMonitor` at the pods; gauges: `claude_code_self_hosted_runner_{capacity,active_sessions,locked_account,last_poll_age_seconds,info}` |\n\n### 8. Webhook\n\nWebhook delivery is in design — Anthropic is gathering input from early-access operators on the payload shape before shipping. If you have requirements, share them with your account team. Until then, use `self_hosted_runner_get_pool` for queue depth.\n\n### 9. Orchestrator (autoscaling)\n\nIf the operator runs `claude self-hosted-runner orchestrator` to consume spawn requests, probe its `/healthz` (default `--health-port` 8080; same port as the runner, so on a shared host check which process owns it). The endpoint **always returns 200** — read the body for state. From an operator laptop, port-forward first: `kubectl port-forward deploy/<orchestrator> 8080`.\n\n```bash\ncurl -s http://localhost:8080/healthz | jq .\n```\n\n| Signature | Check | Root cause | Fix |\n|---|---|---|---|\n| `/healthz` unreachable (`curl` connection refused, an `httpGet` probe fails, or Prometheus cannot scrape `/metrics`) | Is the orchestrator process up? `--health-port` set to something other than 8080, or `0`? `--health-host 127.0.0.1` set? Then only a `curl` on the orchestrator's host, or inside its container or pod, gets through; an `httpGet` probe or a scrape over the network never does | Process down, wrong port, listener disabled, or open only to its own host, container or pod | Start it / point at the right port / with `--health-host`: reach it through `kubectl exec` or `kubectl port-forward`, replace the `httpGet` probe with an `exec` probe, or remove the flag if Prometheus must scrape over the network |\n| `\"connected\": false` | `last_error` field in the same body | Can't reach `" +
  PH_T +
  '` (network/DNS/TLS — see §2) or environment secret rejected (see §1) | Fix per the referenced section; the orchestrator exits non-zero on 400/401/403/404/426 so a restart loop here means a permanent config/auth/version problem (400 = invalid request body, usually a flag mismatch) |\n| `"clock_skew_ms"` ≥ 60000 (or ≤ −60000) | `date -u` on the orchestrator host vs `curl -sI ' +
  PH_E +
  "/ \\| grep -i '^date:'` | Host clock drifted; hooks that verify the work-order JWT `exp` will mis-fire | Fix NTP on the host |\n| `\"last_poll_at\"` more than ~60s old while `connected: true` | Orchestrator log for the last `dispatching N hint(s)` line and matching hook completions; `ps`/`kubectl exec` for stuck `spawn-runner` children. (Backoff after poll errors flips `connected: false` first, so it appears on row 2 — not here.) | Poll loop wedged between successful polls on a slow/stuck `spawn-runner` hook (D-state on a hung mount, or a hook that doesn't return within `--hook-timeout`) | Kill the stuck hook; check `hooksDir` mount health; the orchestrator abandons a D-state child after `--hook-timeout` + 2×5s grace. Restart the orchestrator if the log shows no progress |\n| `\"last_error\"` set (non-null) | Read the string — it's either `spawn-runner hook failed: <stderr tail>` or a poll failure (HTTP status or transport error) | Hook script failing / can't reach `" +
  PH_T +
  '` | Fix the hook (run it by hand with a fake `CLAUDE_RUNNER_ORDER_ID`); for poll failures see §2 |\n| `"queue_counts.backing_off" > 0` | `self_hosted_runner_list_sessions` → per-session `spawn_last_error` (sanitized hook stderr) | spawn-runner hook is failing intermittently; each session retries with exponential backoff | Fix the hook; sessions self-recover on the next retry |\n| `"queue_counts.circuit_broken" > 0` | `self_hosted_runner_list_sessions` → per-session `spawn_last_error` | spawn-runner hook failed 5× (or returned non-retryable) for those sessions; they are **paused** and will not be re-offered | Fix the infra (k8s quota, image pull, hook exit code), then for each paused session: Admin UI → Queue tab → **Retry spawn**, or `curl -X POST -H "Authorization: Bearer $OAUTH" "' +
  PH_E +
  "/v1/code/runners/self-hosted/sessions/<session_id>/retry-spawn\" -d '{}'` |\n\nWhen bundling for escalation, also capture `orchestrator-healthz.json` alongside the runner's `healthz.json`.\n\n## Escalation — generate a diagnostic bundle\n\nWhen you can't fix it, or the operator asks to escalate:\n\n1. `TS=$(date -u +%Y%m%dT%H%M%SZ); DIR=./runner-diag-$TS; mkdir -p \"$DIR\"`\n2. Collect (write `\"unreachable\"` / `\"unavailable\"` for anything you can't get):\n   - `healthz.json` — `/healthz` output\n   - `metrics.txt` — `/metrics` output\n   - `runner.log` — last ~64 KB of the `--log-file` or `kubectl logs --tail=1000`\n   - `environment.json`, `runners.json`, `sessions.json` — admin-API responses (if OAuth available)\n   - `versions.txt` — `claude --version`; runner version from `/healthz`; `uname -a`\n   - `config-redacted.txt` — the runner's flags / env, redacted\n   - `DIAGNOSIS.md` — **your own write-up**: symptom, category, what you checked, best hypothesis\n3. **Redact** `runner.log` and `config-redacted.txt` before bundling. Pipe each through:\n\n   ```bash\n   sed -E -e 's/((secret|key|token|password|credential)[^=: ]*[=: ]+)[^ ]+/\\1[REDACTED]/Ig' \\\n          -e 's/sk-ant-[A-Za-z0-9_.-]+/[REDACTED]/g' \\\n          -e 's/(Bearer )[^[:space:]]+/\\1[REDACTED]/Ig'\n   ```\n\n   **Review manually before sharing** — automated redaction is best-effort.\n4. `tar czf runner-diag-$TS.tar.gz -C . runner-diag-$TS && rm -rf \"$DIR\"`\n5. Tell the operator:\n\n   > Diagnostic bundle: `./runner-diag-<ts>.tar.gz`\n   > Please review it (open the tarball — no secrets should be present), then share it with Anthropic via your shared Slack Connect channel or account team.\n\n**Never auto-upload customer logs.** The operator reviews and sends."

/** densable `M9p` — CLAUDE_AI_ORIGIN for setup prompt */
export function resolveClaudeAiOrigin(): string {
  try {
    const cfg = getOauthConfig() as {
      CLAUDE_AI_ORIGIN?: string
      BASE_API_URL?: string
    }
    if (typeof cfg.CLAUDE_AI_ORIGIN === 'string' && cfg.CLAUDE_AI_ORIGIN) {
      return cfg.CLAUDE_AI_ORIGIN.replace(/\/+$/, '')
    }
  } catch {
    /* fall through */
  }
  return 'https://claude.ai'
}

/** densable `JWt` — API base for doctor prompt */
export function resolveDoctorApiBase(): string {
  const e = process.env.ANTHROPIC_BASE_URL?.replace(/\/+$/, '')
  if (e) return e
  try {
    const cfg = getOauthConfig() as { BASE_API_URL?: string }
    if (typeof cfg.BASE_API_URL === 'string' && cfg.BASE_API_URL) {
      return cfg.BASE_API_URL.replace(/\/+$/, '')
    }
  } catch {
    /* fall through */
  }
  return 'https://api.anthropic.com'
}

/** Official 2.1.332 (#109) `L(e)` — validate an environment key & extract `ccr:pool_id`. */
export function validateEnvironmentKeyForSetup(key: string): string | null {
  if (!/^sk-ant-[a-z0-9]+-[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) return null
  const payload = decodeJwtPayload(key)
  if (!payload || payload['ccr:role'] !== 'pool_member') return null
  const poolId = payload['ccr:pool_id']
  return typeof poolId === 'string' && /^ccpool_\w{6,64}$/.test(poolId)
    ? poolId
    : null
}

async function ensurePrivateKeyFileMode(fh: FileHandle): Promise<boolean> {
  await fh.chmod(0o600).catch(() => {})
  return ((await fh.stat()).mode & 0o077) === 0
}

async function existingKeyFileMatches(
  fullPath: string,
  expectedKey: string,
): Promise<boolean> {
  let fh: FileHandle | undefined
  try {
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    fh = await open(fullPath, flags)
    const content = await fh.readFile({ encoding: 'utf8' })
    return (
      content.trim() === expectedKey && (await ensurePrivateKeyFileMode(fh))
    )
  } catch {
    return false
  } finally {
    await fh?.close().catch(() => {})
  }
}

/**
 * Official 2.1.332 (#109) `O(e)` — validate and exclusively save a pasted
 * environment key to `~/claude-runner-<last6>.key` with mode `0600`.
 */
export async function saveSetupEnvironmentKey(
  key: string,
  homeDirPath: string = homedir(),
): Promise<SavedSetupKey | string> {
  const environmentId = validateEnvironmentKeyForSetup(key)
  if (environmentId === null) {
    return 'That doesn’t look like a complete environment key. Paste it again,'
  }
  const fileName = `claude-runner-${environmentId.slice(-6)}.key`
  const fullPath = join(homeDirPath, fileName)
  const displayPath = `~/${fileName}`
  try {
    const fh = await open(fullPath, 'wx', 0o600)
    try {
      if (!(await ensurePrivateKeyFileMode(fh))) {
        await rm(fullPath, { force: true })
        return `Couldn’t make ${displayPath} private, so the key wasn’t saved. Check that your home folder’s disk keeps file permissions, then paste the key again,`
      }
      await fh.writeFile(`${key}\n`)
    } catch (err) {
      await rm(fullPath, { force: true })
      throw err
    } finally {
      await fh.close()
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EEXIST') {
      return `Couldn’t save the key in ${displayPath}. Check that you can write to your home folder, then paste the key again,`
    }
    if (!(await existingKeyFileMatches(fullPath, key))) {
      return `${displayPath} already exists and can’t be used for this key. Move or delete it, then paste the key again,`
    }
  }
  return { environmentId, file: displayPath }
}

export type PromptForSetupKeyDeps = {
  platform?: NodeJS.Platform
  isTtyFn?: (fd: number) => boolean
  input?: NodeJS.ReadableStream
  homeDir?: string
  saveKeyFn?: (key: string) => Promise<SavedSetupKey | string>
}

/**
 * Official 2.1.332 (#109) `f(e, t)` — on macOS and Linux with TTY stdio, ask
 * for the environment key before Claude starts, hiding pasted characters via a
 * silent Writable output stream, and save it in `~/claude-runner-<last6>.key`.
 */
export async function promptForSetupEnvironmentKey(
  origin: string,
  writeLine: (msg: string) => void,
  deps: PromptForSetupKeyDeps = {},
): Promise<SavedSetupKey | 'quit' | null> {
  const platform = deps.platform ?? process.platform
  const isTtyFn = deps.isTtyFn ?? isatty
  if (platform === 'win32' || ![0, 1, 2].every(fd => isTtyFn(fd))) {
    return null
  }
  const silentOut = new Writable({
    write(_chunk, _enc, cb) {
      cb()
    },
  })
  const rl = createInterface({
    input: deps.input ?? process.stdin,
    output: silentOut,
    terminal: true,
    historySize: 0,
  })
  let interrupted = false
  rl.on('SIGINT', () => {
    interrupted = true
    rl.close()
  })
  rl.on('SIGTSTP', () => {})
  writeLine(`A self-hosted runner needs an environment and its key.
If you already have an environment key, paste it here and press Enter. Otherwise:

1. In a browser, open ${origin}/admin-settings/cloud-environments and
   make sure the Allow self-hosted environments setting is on.
2. In the Self-hosted environments section, click New, enter a name, and click Create.
3. Click Copy environment key, paste the key here, and press Enter.

Nothing shows as you paste, and the key isn’t sent to Claude.

If the key is in a file, you’ve lost it, or you’d like help from Claude,
type help and press Enter.`)
  const saveFn =
    deps.saveKeyFn ?? ((k: string) => saveSetupEnvironmentKey(k, deps.homeDir))
  try {
    for await (const line of rl) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      if (trimmed.toLowerCase() === 'help') break
      const saved = await saveFn(trimmed)
      if (typeof saved !== 'string') {
        writeLine(`Saved the key in ${saved.file}. If the browser still shows the key, check the box
that says it’s saved, and click Finish or Done. From here on, what you type goes to Claude,
so don’t paste the key again.`)
        return saved
      }
      writeLine(`${saved} ${SETUP_KEY_RETRY_SUFFIX}`)
    }
  } finally {
    rl.close()
  }
  if (interrupted) return 'quit'
  writeLine(
    'Going on without a key. From here on, what you type goes to Claude, so don’t paste the key.',
  )
  return null
}

/** Official 2.1.332 (#109) `H({ environmentId, file })` */
function formatSavedKeyPhase1Step1(saved: SavedSetupKey): string {
  return `1. **The environment exists.** Before this session, the operator pasted its key into setup, which saved the key in \`${saved.file}\`, which you cannot read and do not need to. Its **Environment ID** is \`${saved.environmentId}\`. If the browser still shows the key, have them check the box that says it is saved and click **Finish** (**Done** for a newly issued key). It may be an environment that others use. If step 2 finds runners, tell the operator; then look for the count of runners to rise or fall by one, don't wait for an empty queue, and say that another runner may take their session.`
}

/** Official 2.1.332 (#109) `d(e)` — Read/Edit tool deny rules protecting `claude-runner-*.key`. */
export function buildSetupKeyDenyRules(prefix: string): string[] {
  return ['Read', 'Edit'].map(tool => `${tool}(${prefix}claude-runner-*.key)`)
}

/** densable `t2h` / official 2.1.332 `w(e, t)` (#109) */
export function buildSetupSystemPrompt(
  origin: string = resolveClaudeAiOrigin(),
  savedKey: SavedSetupKey | null = null,
): string {
  const rendered = SETUP_PROMPT_TEMPLATE.split(PH_E).join(origin)
  if (savedKey === null) return rendered
  return rendered.replace(
    /1\. \*\*Create the environment in the Admin UI \(operator action\)\.\*\*[\s\S]*?(?=\n\n2\. \*\*Verify the environment with the API\.\*\*)/,
    formatSavedKeyPhase1Step1(savedKey),
  )
}

/** densable `i2h` — e = API base URL; t = host */
export function buildDoctorSystemPrompt(
  apiBase: string = resolveDoctorApiBase(),
): string {
  let host: string
  try {
    host = new URL(apiBase).host
  } catch {
    host = apiBase.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  }
  return DOCTOR_PROMPT_TEMPLATE.split(PH_E).join(apiBase).split(PH_T).join(host)
}

export function formatSetupHelp(): string {
  return `Usage: claude self-hosted-runner setup [args...]

Interactive wizard: walks you from zero to a working self-hosted runner
environment for Claude Code cloud sessions. Helps you create an environment or use
one you have, starts a local runner, checks that it shows on the Cloud environments
page, and writes a CHEAT-SHEET.md.

With no args, on macOS and Linux, it first asks for the environment key, hides it,
and saves it in a file in your home folder.

Any extra args are passed to the underlying Claude Code session.`
}

export function formatDoctorHelp(): string {
  return `Usage: claude self-hosted-runner doctor [args...]
Any extra args are passed to the underlying Claude Code session.`
}

export type SetupDoctorSpawnOpts = {
  kind: 'setup' | 'doctor'
  argv: string[]
  execPath?: string
  execArgs?: string[]
  /** Official 2.1.332 (#109): pre-saved environment key when prompted before launch. */
  savedKey?: SavedSetupKey | null
  /** inject for tests */
  spawnSyncFn?: typeof spawnSync
}

/**
 * Build child argv for setup/doctor (densable Dqv/Lqv without side-effect inits).
 */
export function buildSetupDoctorChildArgs(
  opts: SetupDoctorSpawnOpts,
): string[] {
  const { kind, argv, savedKey = null } = opts
  const prompt =
    kind === 'setup'
      ? buildSetupSystemPrompt(resolveClaudeAiOrigin(), savedKey)
      : buildDoctorSystemPrompt()
  const tools = kind === 'setup' ? SETUP_TOOLS : DOCTOR_TOOLS
  const firstMsg =
    kind === 'setup'
      ? savedKey !== null
        ? SETUP_FIRST_MESSAGE_WITH_KEY
        : SETUP_FIRST_MESSAGE
      : DOCTOR_FIRST_MESSAGE
  const { execArgs } = resolveExec(opts.execPath)
  const resolvedExecArgs = opts.execArgs ?? execArgs
  // densable: if first arg does not start with `-`, skip default first message
  const first = argv.length > 0 && !argv[0]!.startsWith('-') ? [] : [firstMsg]
  const keyDenyArgs =
    kind === 'setup'
      ? [
          ...[
            ...buildSetupKeyDenyRules('~/'),
            ...buildSetupKeyDenyRules('//**/'),
          ].map(rule => `--disallowedTools=${rule}`),
          '--settings',
          JSON.stringify({
            permissions: { deny: buildSetupKeyDenyRules('~/') },
          }),
        ]
      : []
  return [
    ...resolvedExecArgs,
    ...first,
    '--append-system-prompt',
    prompt,
    '--tools',
    tools,
    '--permission-mode',
    'default',
    ...keyDenyArgs,
    ...argv,
  ]
}

function runWizard(
  kind: 'setup' | 'doctor',
  argv: string[],
  savedKey: SavedSetupKey | null = null,
): void {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(kind === 'setup' ? formatSetupHelp() : formatDoctorHelp())
    return
  }
  const childArgs = buildSetupDoctorChildArgs({ kind, argv, savedKey })
  const label = kind === 'setup' ? 'setup' : 'doctor'
  if (process.env.DEBUG) {
    console.error(
      `[self-hosted-runner:${label}] spawning:`,
      JSON.stringify({
        argv: [
          process.execPath,
          ...childArgs.map(a => (a.length > 200 ? `<${a.length} chars>` : a)),
        ],
      }),
    )
  }
  const result = spawnSync(process.execPath, childArgs, { stdio: 'inherit' })
  if (result.error) {
    console.error(
      `[self-hosted-runner:${label}] failed to spawn child: ${result.error.message}`,
    )
    process.exit(1)
  }
  if ((result.status !== null && result.status !== 0) || result.signal) {
    console.error(
      `[self-hosted-runner:${label}] child exited with status ${result.status ?? '(null)'}${result.signal ? `, signal ${result.signal}` : ''}`,
    )
  } else {
    /* densable success path telemetry omitted */
  }
  const cont =
    kind === 'setup'
      ? '[self-hosted-runner:setup] To continue setup, re-run `claude self-hosted-runner setup` — resuming the session with `claude --resume`/`-c` will not re-enable the setup tools.'
      : '[self-hosted-runner:doctor] To continue diagnosis, re-run `claude self-hosted-runner doctor` — resuming the session with `claude --resume`/`-c` will not re-enable the doctor tools.'
  console.error(cont)
  process.exit(result.status !== null ? result.status : 1)
}

/** densable `Dqv` / official 2.1.332 `be` (#109) */
export async function selfHostedRunnerSetupMain(argv: string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(formatSetupHelp())
    return
  }
  const savedKey =
    argv.length > 0
      ? null
      : await promptForSetupEnvironmentKey(resolveClaudeAiOrigin(), line =>
          console.error(line),
        )
  if (savedKey === 'quit') {
    process.exit(130)
  }
  runWizard('setup', argv, savedKey)
}

/** densable `Lqv` */
export async function selfHostedRunnerDoctorMain(
  argv: string[],
): Promise<void> {
  runWizard('doctor', argv)
}
