# pi-fenced

PI coding agent extension and launcher for running PI in a
Fence sandbox with a safe, out-of-process Fence policy update
flow.

## Living Project Documents

- [design.md](design.md) — runtime architecture, configuration ownership,
  and apply/recovery contracts.

## Why pi-fenced exists

Running `pi` under Fence is only half of the problem. A practical
setup also needs a safe way to change sandbox policy when a
session discovers it needs more or less access.

If the in-session agent can edit the active Fence config directly,
it can weaken or bypass the sandbox that is supposed to constrain
it. If it cannot, users still need a usable handoff to propose,
review, apply, and recover from policy changes.

`pi-fenced` adds that missing operational layer for PI.

## Problems it solves

- **One safe entrypoint.** `pi-fenced` launches PI under Fence by
  default, bootstraps base config and presets, and keeps the
  runtime launcher-managed.
- **No in-session self-bypass.** `/configure-fence` creates a
  proposal and request, but the actual apply step happens outside
  PI with an explicit human yes/no decision.
- **Safer config updates.** Proposed changes are validated,
  checked against a base hash, applied atomically, and rolled
  back on failure.
- **Default control-plane protection.** Active Fence files and
  `pi-fenced` control-plane files are write-locked during normal
  runs unless the user explicitly unlocks maintenance mode.
- **Clipboard-backed pasteboard access on macOS.** Optional
  launcher-managed pasteboard opt-in enables fenced programmatic
  macOS pasteboard access, including pasted-image workflows,
  without hand-editing Fence JSON.
- **Usable day-to-day flow.** After the assisted sandbox
  configuration change, the launcher can restart PI into the same
  session and preserve normal PI launch arguments.
- **Node proxy-env friction reduction.** Launcher-managed PI
  sessions default `NODE_USE_ENV_PROXY=1`, so Node-based tools
  using `fetch` or built-in HTTP(S) can reach allowed hosts
  without a manual shell export.
- **Better policy authoring.** `/configure-fence` is grounded in
  a canonical Fence configuration reference, which improves
  proposal quality for non-trivial Fence JSON.

## Implemented scope (v1)

Current implementation is **global scope only**.

Deferred scope (not implemented yet):

- session/workspace chain selection and reconciliation rules

Included components:

- launcher: `launcher/pi-fenced.ts`
- external applier: `apply/pi-fenced-apply.ts`
- PI extension commands: `/configure-fence`, `/show-fence-config`

The launcher runs PI, detects pending config requests, runs the external
apply flow, and restarts PI when needed.

## Prerequisites

- Operating system: macOS or Linux
- A trusted Fence executable on your PATH or selected through
  `PI_FENCED_FENCE_BIN`
  - Fence project: https://fencesandbox.com/

## Installation

We need `pi-fenced` on your PATH so it can be launched from the shell.
With `pi install`, that requires calling `npm link`, which creates a
global symlink for this package's `pi-fenced` executable. `pi install`
registers the package in PI, but does not create that shell command.

### Install from npm

Not available yet. No npm package is published yet.
When it is published, the package name will be
`npm:@dpolivaev/pi-fenced@<version>`.

### Install from GitHub

Global install + `pi-fenced` on PATH:

```bash
pi install git:github.com/dpolivaev/pi-fenced
cd ~/.pi/agent/git/github.com/dpolivaev/pi-fenced
npm link
```

Project-local registration + `pi-fenced` on PATH:

```bash
pi install -l git:github.com/dpolivaev/pi-fenced
cd <project>/.pi/git/github.com/dpolivaev/pi-fenced
npm link
```

Optional: pin to a tag or commit by appending `@<ref>`.

### Install from local checkout (development)

From the repository root:

```bash
npm install
pi install .
npm link
```

Project-local registration from the same checkout:

```bash
npm install
pi install -l .
npm link
```

### Verify installation

```bash
pi list
```

Then verify the launcher in one of these ways:

- if `pi-fenced` is on your PATH:

```bash
pi-fenced --help
```

- otherwise, from the package root:

```bash
node ./launcher/pi-fenced.ts --help
```

`pi-fenced --help` prints pi-fenced launcher help first, then the
current `pi --help` output.

`pi-fenced-apply` is internal-only and invoked by `pi-fenced`.
Direct invocation is rejected.

## Runtime model

### Managed runtime guard

The extension requires launcher-managed runtime:

- `PI_FENCED_LAUNCHER=1` -> commands are available
- otherwise -> warn + graceful shutdown

### Runtime status label

The footer status label for key `pi-fenced` indicates launcher mode:

- `🔒 fence` when fenced runtime is active on the default preset
- `🔒 fence <presetName>` when fenced runtime is active on a
  non-default preset
- `yolo` when launcher runs with `--without-fence`

### Managed child environment defaults

Launcher-managed PI child processes also use these defaults:

- `NODE_USE_ENV_PROXY=1` when the caller did not already set it
- This lets Node-based tools using `fetch` or built-in HTTP(S)
  pick up proxy environment variables automatically.
- This does **not** fix raw `node:dns` lookups or other
  direct-socket clients.

### Fence executable selection

To use a local Fence build without replacing the installed version:

```bash
PI_FENCED_FENCE_BIN='/absolute/path/to/fence' pi-fenced
```

- When unset, the launcher finds the first executable `fence` on PATH.
- When set, the value must be an absolute path to an executable regular
  file. Spaces are preserved; shell commands, arguments, and quoted `~`
  expansion are not supported. Empty, relative, missing, or
  non-executable overrides fail without falling back to PATH.
- On fenced launches, the launcher resolves symlinks once at startup and
  passes that resolved path through configuration validation, PI launch,
  external apply, `/show-fence-config`, and automatic restarts. Retargeting the original
  symlink does not switch the running launcher to another build.
- Selection is per launcher run, not a saved preference. Start a new
  launcher to select a different path. This does not change PATH or the
  Fence used by unrelated shell commands.
- Locked mode protects the resolved executable through Fence's existing
  `filesystem.denyWrite` mechanism. Resolved paths containing `*?[]` are
  rejected in locked mode because Fence interprets them as glob patterns.
  `--allow-self-modify` removes this added protection.
- Only the selected file is added to protection, not its entire checkout
  or its libraries/helpers. Selection does not verify code authenticity
  or freeze file contents against changes made outside the sandbox.
- Help, preset commands, and direct `--without-fence` PI launches do not
  require Fence. Fence-dependent operations still reject invalid overrides.

### Global preset ownership

Global presets live under:

- `<agentDir>/fence/presets/`

Launcher-managed metadata outside that preset directory:

- `<agentDir>/fence/selection.json` storing the default preset for
  future fresh launches

Preset files inside `fence/presets`:

- `default-configuration.json`
- any additional named preset files such as `travel.json`

`agentDir` resolution:

- `PI_CODING_AGENT_DIR` when set (supports `~` and `~/...`)
- otherwise `~/.pi/agent`

Bootstrap on launcher startup:

1. ensure `~/.config/fence/fence.json` exists,
   create `{"extends":"code"}` when missing
2. ensure `<agentDir>/fence/presets/default-configuration.json`
   exists, create `{"extends":"@base"}` when missing
3. ensure `<agentDir>/fence/selection.json` exists, selecting
   `default-configuration` when missing

OpenAI setup hint (required when using OpenAI models/providers and OpenAI account OAuth/subscription flows):

If OpenAI authentication or token retrieval is blocked in fenced mode, add one of the following `network.allowedDomains` configurations:

- Generic allowlist (one-liner JSON):

```json
{"network":{"allowedDomains":["openai.com","*.openai.com"]}}
```

- Specific allowlist (one-liner JSON, includes API host):

```json
{"network":{"allowedDomains":["api.openai.com","auth.openai.com","login.openai.com","platform.openai.com"]}}
```

### Launcher modes

Examples below assume `pi-fenced` is available on your PATH.
If it is not, `cd` to the package root and run
`node ./launcher/pi-fenced.ts` with the same arguments instead.

Default (fenced, self-protected):

```bash
pi-fenced
```

Fenced with monitor:

```bash
pi-fenced --fence-monitor
```

Unfenced diagnostics mode (**requires explicit unlock**):

```bash
pi-fenced --without-fence --allow-self-modify
```

Unlock mode (fenced, maintenance/development):

```bash
pi-fenced --allow-self-modify
```

Preset management:

```bash
pi-fenced preset list
pi-fenced preset current
pi-fenced preset use <name>
```

Persistent macOS pasteboard access opt-in (applies to future fenced
runs until explicitly disabled):

```bash
pi-fenced --allow-macos-pasteboard-permanently
```

Disable the persistent macOS pasteboard opt-in:

```bash
pi-fenced --disallow-macos-pasteboard-permanently
```

Persistent macOS temp Unix socket access opt-in (applies to future
fenced runs until explicitly disabled):

```bash
pi-fenced --allow-macos-temp-unix-sockets-permanently
```

Disable the persistent macOS temp Unix socket opt-in:

```bash
pi-fenced --disallow-macos-temp-unix-sockets-permanently
```

Passing normal Pi arguments through the launcher (for example, explicit
model selection):

```bash
pi-fenced -- --model <provider/model>
```

Notes:

- launcher always forwards remaining args to `pi`
- `--` separator is optional; use it to force all following arguments
  to be forwarded to `pi`
- `--fence-monitor` is ignored in `--without-fence` mode with warning
- `--without-fence` is refused unless `--allow-self-modify` is set
- `--allow-self-modify` emits a loud warning and temporarily disables
  default self-protection writes lock
- `--allow-macos-pasteboard-permanently` stores a launcher-owned
  preference under `<agentDir>/pi-fenced/preferences.json`
- `--disallow-macos-pasteboard-permanently` clears that launcher-owned
  preference for later fenced runs
- `--allow-macos-temp-unix-sockets-permanently` stores a launcher-owned
  preference under `<agentDir>/pi-fenced/preferences.json`
- `--disallow-macos-temp-unix-sockets-permanently` clears that
  launcher-owned preference for later fenced runs
- macOS pasteboard access is an explicit opt-in for programmatic system
  pasteboard reads by the fenced Pi process; it is broader than ordinary
  terminal text paste and is what clipboard-backed pasted-image flows
  need under Fence
- macOS temp Unix socket access is an explicit opt-in for host temp-dir
  Unix socket use by the fenced Pi process; the launcher captures the
  host `os.tmpdir()` path before entering Fence and injects it into the
  per-run runtime overlay as `network.allowUnixSockets`
- the persistent macOS pasteboard and temp Unix socket preferences have
  no effect in `--without-fence` mode

### Runtime settings overlay and self-protection

`pi-fenced` uses a per-user default runtime root under `/tmp`:

- `/tmp/pi-fenced-<uid>`

In fenced mode, launcher may generate a per-run runtime settings overlay
under that root's `runtime/` directory with a unique filename:

- `/tmp/pi-fenced-<uid>/runtime/launcher-locked-settings.<run-id>.json`

When default self-protection is active (that is, `--allow-self-modify`
is not used), the overlay adds `filesystem.denyWrite` protections for:

- full `pi-fenced` package root (the launcher installation path)
- the full `<agentDir>/fence` directory
- `~/.config/fence/fence.json` and its parent directory
- `<agentDir>/pi-fenced/preferences.json` and its parent directory
- the resolved Fence executable selected for this launcher run

When persistent macOS pasteboard access is enabled, the same runtime
settings overlay also adds the known macOS pasteboard `mach.lookup`
services needed for fenced clipboard-backed pasteboard access.

When persistent macOS temp Unix socket access is enabled, the same
runtime settings overlay also adds `network.allowUnixSockets` for the
host temp directory path captured by the launcher before entering
Fence.

Lifecycle and cleanup behavior:

- each launcher run creates one unique lock settings file
- launcher removes its own generated file on exit
- startup best-effort stale cleanup prunes old lock files, but keeps
  files that appear to belong to currently running launcher PIDs

This prevents direct in-session tampering of package control-plane code
and active Fence config files, and adds the selected Fence executable to
that protection. Normal config mutation path remains:
`/configure-fence` -> external apply.

### macOS Fence temp directory preparation

On macOS fenced launches, before starting Fence, launcher performs a
best-effort check of Fence's hardcoded `/tmp/fence` temp directory:

- if `/tmp/fence` is missing, launcher creates it
- if the current user owns it and mode is not `1777`, launcher adjusts
  it to `1777`
- if another user owns it, launcher does not attempt ownership changes;
  it only warns when the existing mode is not already usable as a
  shared sticky tmp directory

## Request/apply artifacts

All control artifacts live under the same per-user root:

- requests: `/tmp/pi-fenced-<uid>/control/request-<id>.json`
- proposals: `/tmp/pi-fenced-<uid>/proposals/<id>.json`
- backups: `/tmp/pi-fenced-<uid>/backups/<id>/...`

A request filename supplies its identity: `control/request-<id>.json`
can refer only to `proposals/<id>.json`. The version-1 JSON `requestId`
and `proposalPath` must match that pairing exactly. IDs start with an
ASCII letter or digit and contain only ASCII letters, digits, `.`, `_`,
or `-`; they are not trimmed or normalized. Supplied JSON paths never
expand cleanup authority. Unrecognized proposal names and nested files
are not orphan-cleanup targets.

Artifact operations use pinned directory workers, not unchecked absolute
pathnames. Symlinked artifact directories or ancestors are rejected;
macOS system aliases `/tmp` and `/var` are supported through their
system-owned `/private` destinations. Proposal/request reads reject
symlinks, special files, and hardlinks. Cleanup can remove a direct leaf
symlink without touching its target. Backups use fresh, exclusive
identity directories and exclusive mode-`0600` files; an existing backup
directory is an error, not permission to overwrite it.

Request contract uses replace-only apply:

- `scope: "global"`
- `mutationType: "replace"`
- `baseSha256` stale-write protection

## Slash commands

### `/configure-fence`

- usage: `/configure-fence <change request>`
- does not open interactive input when arguments are missing
- shows usage/help text and exits when no change request is provided
- targets the active launcher-selected global preset file for the
  current PI run
- rejects vague/non-actionable requests with guidance
- creates proposal + request under the per-user runtime root for
  actionable changes
- asks for confirmation and optional shutdown handoff

Mutation planning model for `/configure-fence`:

- deterministic system prompt built from versioned files in
  `prompts/configure-fence/`
- canonical Fence domain reference injected into that system prompt
- dynamic request context kept in user prompt
- strict structured tool-call output contract (`valid`/`invalid`, then
  `write` or `edit` proposal)

### `/show-fence-config`

Runs:

```bash
<selected-fence> config show --settings <active-global-preset>
```

Displays Fence output **verbatim** (stderr chain + stdout effective
JSON) in a read-only viewer (starts at first line), without sending
that output through LLM context.

## Operations and recovery

### Launcher loop

After startup, launcher runs this loop:

1. launch PI (fenced by default)
2. when PI exits, run `pi-fenced-apply`
3. if no pending request exists, exit with PI exit code
4. if artifact access, cleanup, or helper shutdown fails, log
   `artifact-failed` and exit with code 1 without restarting or retrying
5. otherwise log outcome and restart PI

### `/configure-fence` request flow

From PI:

1. run `/configure-fence <change request>`
2. if request text is missing, command shows usage/help and exits
3. if request is non-actionable, command warns and writes no files
4. if request is actionable, command writes:
   - `/tmp/pi-fenced-<uid>/proposals/<id>.json`
   - `/tmp/pi-fenced-<uid>/control/request-<id>.json`
5. command asks whether to shutdown for external apply handoff

### External apply checks

`pi-fenced-apply` enforces:

- no pending request -> `no-request` outcome
- multiple pending requests -> `conflict-cleanup` outcome (drops all
  requests and linked proposals)
- for a single pending request:
  - request schema validity and exact filename/JSON identity agreement
  - proposal path equals the filename-derived paired path
  - `scope === "global"`
  - request target path is a preset `.json` file inside
    `<agentDir>/fence/presets/`
  - captured proposal JSON validates through the selected Fence's stdin
    without reopening the queued starting file; relative file-valued
    `extends` retains its source-directory meaning in a validation-only
    copy, leaving other JSON tokens and the applied content unchanged
  - `baseSha256` matches current target content

Only the starting configuration is captured. Fence can separately read
inherited files through `extends`; the inheritance chain and configuration
target paths are not hardened by these artifact guards.

Then it prompts **Yes/No**:

- Yes -> apply
- No -> reject

### Apply outcomes

- `no-request`: launcher exits (no action needed)
- `conflict-cleanup`: multiple requests found; all requests + linked
  proposals dropped; submit one fresh `/configure-fence` request
- `invalid-request`: malformed/invalid request or proposal; request and
  linked proposal dropped; submit a new request
- `base-hash-mismatch`: target changed since proposal creation; request
  dropped; regenerate from current config
- `rejected`: target unchanged; request/proposal cleaned
- `applied`: target updated; request/proposal cleaned
- `apply-failed`: apply or post-apply validation failed; rollback
  attempted; inspect backup under
  `/tmp/pi-fenced-<uid>/backups/<id>/`
- `artifact-failed`: unsafe artifact access or unsuccessful cleanup/
  shutdown; launcher exits 1 and does not retry or restart Pi. Confirmed
  removal lists exclude failed attempts and operations with lost replies.

For `artifact-failed`, inspect the reported operation, remaining queued
files, target configuration, and backups **outside Fence** before starting
fresh. Restore safe directory placement and remove only specifically
identified temporary artifacts after inspection. Do not recursively wipe
queue or backup directories. A cleanup/shutdown error may follow a
successful apply; it does not prove unchanged configuration or successful
rollback. A lost operation reply may conceal a completed deletion and is
never replayed automatically.

### Java loopback binding on macOS

A Java service can fail while binding loopback under Fence with
`java.net.SocketException: Operation not permitted`. This was reproduced
with the Firebase Firestore emulator under Fence 0.1.67 on macOS, despite
`network.allowLocalBinding` and `network.allowLocalOutbound` being
enabled.

For that failure, starting the emulator JVM with
`-Djava.net.preferIPv4Stack=true` allowed Auth and Firestore to start,
without changing Fence permissions. For example, from a Firebase project
directory:

```bash
JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:+${JAVA_TOOL_OPTIONS} }-Djava.net.preferIPv4Stack=true" \
  npx firebase emulators:start --project demo-example --only auth,firestore
```

Replace `demo-example` with the demo project ID used by your local app.
This preserves existing `JAVA_TOOL_OPTIONS` and adds the option only for
this invocation and the JVMs it starts.

- This disables IPv6 for those JVMs. Do not use it for workloads that
  require IPv6.
- `-Djava.net.preferIPv6Addresses=true` changes address preference; it is
  not equivalent to forcing the IPv4 stack and was not verified as a fix
  for this Firestore failure.
- This is a targeted workaround, not a requirement for every Java
  application or an explanation of every bind-permission error.
- pi-fenced does not set either Java property automatically.
