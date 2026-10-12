# pi-fenced Design

## Status

Implemented (v1, global scope only).

Finished tasks reflected here:

- Global-scope pi-fenced runtime with external configuration apply
  (`2026-04-21-fence-workflow`).
- Fence configuration schema and prompt hardening
  (`2026-04-23-fence-schema-prompt`).
- Persistent macOS pasteboard access option for pi-fenced
  (`2026-05-03-pasteboard-option`).

Persistent macOS temp Unix socket access was implemented in commit
`6f15ca6`; no corresponding task file is recorded.

Deferred work:

- Multi-scope configuration chain and policy reconciliation
  (`2026-04-22-multi-scope-chain`).

## Context

`pi-fenced` enforces a launcher-first runtime model for PI and keeps
Fence policy mutation outside the in-session PI process.

Current implemented scope is **global config only**. Session/workspace
selection and chain reconciliation are explicitly deferred.

## Goals (v1)

- Require launcher-managed runtime for extension functionality.
- Run PI fenced by default.
- Keep active policy mutation outside the PI session.
- Provide explicit human apply/reject decisions.
- Protect control-plane artifacts and active config files from direct
  in-session writes by default.
- Ground `/configure-fence` mutation generation in a canonical Fence
  domain reference.

## Non-goals (v1)

- Session/workspace scope selection and chain reconciliation.
- In-process mutation of active config files.
- Silent auto-apply of proposed changes.
- New Fence syntax beyond existing Fence schema/semantics.

## Runtime guard and operating modes

The extension is functional only in launcher-managed runtime:

1. **Launcher-managed fenced mode**
   - `PI_FENCED_LAUNCHER=1`
   - `FENCE_SANDBOX=1`
   - Registers `/configure-fence` and `/show-fence-config`
   - Sets status key `pi-fenced` to `🔒 fence` for the default
     preset or `🔒 fence <presetName>` for a non-default preset

2. **Launcher-managed unfenced mode (diagnostics/maintenance)**
   - `PI_FENCED_LAUNCHER=1`
   - `FENCE_SANDBOX != 1`
   - Registers the same commands
   - Sets status key `pi-fenced` to `yolo`
   - Launcher requires explicit unlock (`--allow-self-modify`) for
     `--without-fence`

3. **Unmanaged mode**
   - Missing or invalid `PI_FENCED_LAUNCHER`
   - Extension warns and shuts PI down gracefully
   - Functional command behavior is not available

## Architecture

### 1) `pi-fenced` launcher

Responsibilities:

- Parse launcher options:
  - `--fence-monitor`
  - `--without-fence`
  - `--allow-self-modify`
  - PI args pass-through after `--`
- Resolve paths:
  - `agentDir` from `PI_CODING_AGENT_DIR` or `~/.pi/agent`
  - Fence root directory `<agentDir>/fence/`
  - preset directory `<agentDir>/fence/presets/`
  - default preset `<agentDir>/fence/presets/default-configuration.json`
  - preset selection metadata `<agentDir>/fence/selection.json`
  - Fence base `~/.config/fence/fence.json`
- Bootstrap preset inventory:
  - `~/.config/fence/fence.json` with `{"extends":"code"}`
  - `<agentDir>/fence/presets/default-configuration.json` with
    `{"extends":"@base"}`
  - `<agentDir>/fence/selection.json` selecting
    `default-configuration`
- Enforce mode policy:
  - refuse `--without-fence` unless `--allow-self-modify` is set
  - warn loudly when unlock mode is active
- Resolve one active global preset per launcher run from
  `selection.json`
- Resolve one Fence executable per fenced launcher run through
  `launcher/fence-executable.ts`:
  - `PI_FENCED_FENCE_BIN` accepts an absolute executable file path;
    unset means PATH lookup, invalid overrides fail without fallback
  - resolve symlinks to a canonical absolute path before the first
    Fence invocation
  - keep that path in a private environment snapshot under the same
    variable, without mutating the caller's environment or saving a
    preference
  - pass the snapshot to configuration validation, PI launch, and
    external apply; child PI inherits it for `/show-fence-config`
  - reuse it across automatic restarts, without repeating PATH or
    original-symlink selection
  - help, preset commands, and direct unfenced PI launches do not
    resolve Fence
- In fenced + locked mode, generate a per-run settings overlay under
  the per-user runtime root:
  - `/tmp/pi-fenced-<uid>/runtime/launcher-locked-settings.<run-id>.json`
  - overlay extends the selected preset and injects
    `filesystem.denyWrite`
  - when enabled by launcher preference on macOS, the same overlay also
    injects pasteboard `mach.lookup` access and/or
    `network.allowUnixSockets` for the host temp directory captured
    before entering Fence
- On macOS fenced launches, perform a best-effort pre-launch check of
  Fence's hardcoded `/tmp/fence` temp directory:
  - create it when missing
  - if current user owns it and mode is not `1777`, adjust it to
    `1777`
  - if another user owns it, do not attempt ownership changes; warn
    only when the existing mode is not already usable as a shared
    sticky tmp directory
- Launch PI:
  - fenced default: `<selected-fence> [-m] --settings <active> -- pi <args>`
  - unfenced unlock: `pi <args>`
  - always inject `PI_FENCED_LAUNCHER=1`
- Restart loop:
  - run PI
  - on PI exit run external apply workflow
  - restart unless apply outcome is `no-request`
  - preserve the original selected preset across restarts even if the
    default preset changes later
- Cleanup:
  - remove this run's lock file on launcher exit
  - best-effort stale lock-file pruning on startup

### 2) PI extension (`index.ts`)

Responsibilities:

- Apply launcher-managed runtime guard.
- Publish runtime status (`🔒 fence`, `🔒 fence <presetName>`, or
  `yolo`).
- Implement `/configure-fence` against the active launcher-selected
  global preset.
- Implement `/show-fence-config` for read-only effective config
  inspection of that active preset.

`/configure-fence` flow:

- Require non-empty request text and selected model.
- Resolve the active launcher-selected preset path and read existing
  content.
- Build prompts:
  - deterministic system prompt from versioned template files
  - dynamic user prompt with request + existing content context
- Call structured mutation tool with retry/validation loop.
- If request is non-actionable, return explicit guidance and do not
  write artifacts.
- For valid mutation:
  - accept `write` (full content) or `edit` (exact, unique,
    non-overlapping edits)
  - enforce resulting content is a JSON object
- Ask user confirmation.
- Write proposal and request artifacts under the same per-user runtime
  root.
- Optionally shutdown PI for launcher handoff.

`/show-fence-config` flow:

- Run the selected executable with `config show --settings <active-global-preset>`.
- Use `getFenceExecutableCommand(env)` from `launcher/fence-executable.ts`
  so all callers share override parsing without shell interpretation.
- Combine stderr+stdout verbatim.
- Render output in a read-only scrollable viewer.

### 3) `pi-fenced-apply` (external applier)

Responsibilities:

- Reject direct invocation; allow only launcher handoff via
  `PI_FENCED_APPLY_CALLER=pi-fenced`.
- Acquire artifact directories safely using `ApplyArtifacts` and isolated
  `ArtifactDirectory` workers, including non-recursive directory creation.
- Enforce pending-request policy:
  - zero requests -> `no-request`
  - multiple requests -> cleanup all requests + linked proposals
- Parse and validate the version-1 request envelope. Filename-derived IDs
  start with an ASCII letter/digit and contain only ASCII letters/digits,
  `.`, `_`, or `-`, with no trimming. JSON ID and proposal path must agree
  exactly with `control/request-<id>.json` and `proposals/<id>.json`.
  Unvalidated JSON paths never authorize reads or deletions.
- Enforce global-only target policy:
  - `scope` must be `global`
  - `targetPath` must be a preset `.json` file inside
    `<agentDir>/fence/presets/`
- Validate captured starting proposal content through the selected Fence
  executable's `/dev/stdin`, using the supplied environment rather than
  the applier's ambient environment. Rewrite only the effective relative
  file-valued `extends` string token in a validation copy; preserve Go
  decoder key/order/null semantics, other tokens, and numeric precision.
  The diff and replacement use original captured content.
- Check `baseSha256` against current target content.
- Show full-replace unified diff and prompt apply/reject.
- Apply path:
  - backup original state
  - atomic replace via temp file + rename
  - post-apply validation using the same selected Fence executable
  - rollback on failure
- Cleanup only processed filename-derived request/proposal artifacts and
  recognized direct orphan proposals; leave unrelated names/nested files
  alone. Keep confirmed partial cleanup results on failure.
- End the launcher run with `artifact-failed` for unsafe artifact access,
  unsuccessful cleanup, or worker shutdown failure; never restart/retry.

### Artifact policy and filesystem ownership

`apply/apply-artifacts.ts` owns queue pairing, orphan selection, backup
placement, and directory lifetimes for one apply attempt.
`apply/artifact-directory.ts` owns each private IPC child and request
correlation. `apply/artifact-directory-worker.js` walks physical absolute
ancestors with no-follow directory opens, compares opened/entered cwd
identities, and retains descriptors until shutdown. Device/inode values
use bigint stats and string serialization, never Number conversion.
The launcher cwd is unchanged; each worker pins its own cwd.

Before operations, workers check retained physical ancestor identities
with metadata-only `lstat`. Relative entry operations remain pinned even
if paths are replaced after that check. Only expected system-owned macOS
`/tmp` and `/var` aliases are mapped; arbitrary symlink ancestors fail.
Reads require no-follow/nonblocking opens and singly linked regular files.
Leaf symlink cleanup unlinks the entry, not its target. Missing entries are
known absence, not unsafe access; cleanup absence is a no-op.

Backups create a fresh ID directory exclusively, retain its descriptor
while acquiring a child worker, and write `target.before.json` or
`target.missing` with exclusive no-follow mode-`0600` creation. The atomic
helper awaits this callback before any target replacement. Existing backup
directories/files are never overwritten. Workers and descriptors are
closed even on partial initialization; no worker cache survives an attempt.
Host-code construction/syscall injection supports deterministic tests and
is not exposed through queued JSON, CLI flags, or environment selectors.

Unknown/malformed replies, disconnection, and lost replies fail pending
operations. A lost reply can hide an operation that already completed;
there is no replay, and only confirmed removals enter outcome arrays.
Shutdown failure retains known application results and becomes terminal
rather than escaping to the unexpected-exception restart path.

These guards cover request/proposal access and artifact cleanup/backup
placement, not configuration-target hardening. Fence's independent
`extends` reads, even inside the queue, are not captured or confined; the
starting-content guarantee is not an inheritance-chain snapshot.

## Prompting and schema hardening (implemented)

`/configure-fence` mutation planning now uses versioned, file-based
prompt assets:

- `prompts/configure-fence/mutation-system.prompt.txt`
- `prompts/configure-fence/fence-configuration-reference.prompt.txt`
- `prompts/configure-fence/mutation-proposal.prompt.txt`

Design properties:

- Canonical Fence domain model is injected into the mutation system
  prompt (field names, merge semantics, precedence rules).
- System prompt is deterministic and cache-friendly.
- Dynamic request context stays in the user prompt.
- Output contract remains strict structured tool arguments.

## Runtime files and directories

All operational control artifacts live under the per-user runtime root
`/tmp/pi-fenced-<uid>`:

- requests: `/tmp/pi-fenced-<uid>/control/request-<id>.json`
- proposals: `/tmp/pi-fenced-<uid>/proposals/<id>.json`
- backups: `/tmp/pi-fenced-<uid>/backups/<id>/...`
- lock overlays:
  `/tmp/pi-fenced-<uid>/runtime/launcher-locked-settings.<run-id>.json`

Fence's own macOS temp directory remains separate and launcher-managed
only as a best-effort preflight:

- Fence temp dir: `/tmp/fence`

Global preset paths:

- Fence base: `~/.config/fence/fence.json`
- Fence root directory: `<agentDir>/fence/`
- Preset directory: `<agentDir>/fence/presets/`
- Default preset: `<agentDir>/fence/presets/default-configuration.json`
- Selection metadata: `<agentDir>/fence/selection.json`

## Request envelope (v1, active)

```json
{
  "version": 1,
  "requestId": "uuid",
  "createdAt": "ISO-8601",
  "scope": "global",
  "targetPath": "absolute-path",
  "proposalPath": "absolute-path",
  "mutationType": "replace",
  "baseSha256": "hex",
  "requestedBy": "pi-fenced-extension",
  "summary": "human readable summary"
}
```

## Self-protection model (default locked mode)

When fenced and not explicitly unlocked, deny-write protection covers:

- full `pi-fenced` package root
- full `<agentDir>/fence` directory
- `~/.config/fence/fence.json` and parent directory
- the resolved Fence executable file selected for this run

`SelfProtectionInput.fenceExecutablePath` carries the resolved path into
`filesystem.denyWrite`. The executable's parent directory is not added
as a write-denied subtree. Paths containing `*?[]` fail in locked mode
rather than being silently treated as globs. Unlocked overlays omit
this protection along with other launcher-added write denies.

This protects the selected pathname through Fence's existing enforcement;
selection is not an authenticity check or a content snapshot. Libraries
and helpers used by the executable are not added to protection. Changes
made outside the sandbox to the resolved file can affect later calls.

Unlock mode (`--allow-self-modify`) intentionally disables this lock for
that launcher run and is required for `--without-fence` mode.

## Failure and recovery semantics

- Multiple pending requests: conflict cleanup of all pending requests
  and linked proposals.
- Invalid request/proposal: request/proposal cleanup with explicit
  outcome.
- Base hash mismatch: reject and clean request/proposal.
- Apply failure: rollback attempted from backup.
- Artifact access, cleanup, or shutdown failure: `artifact-failed`, launcher
  exits 1 without restart or retry; uncertain artifacts remain for manual
  inspection outside Fence. Known successful application remains reported
  as successful even if subsequent cleanup/shutdown fails.
- Apply/rollback diagnostics do not independently establish final target
  bytes or successful rollback. Cleanup failure never implies no change.
- Unrelated unexpected apply workflow exception: launcher warns and
  continues loop, preserving existing behavior.

## Deferred design (not implemented yet)

The following remains intentionally deferred to backlog:

- session/workspace/global chain model
- contradiction reconciliation policy across scopes
- scope-selection UX/tooling strategy for multi-scope behavior
- transactional semantics for multi-file apply
