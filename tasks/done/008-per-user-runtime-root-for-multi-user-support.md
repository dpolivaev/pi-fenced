# Task: per-user runtime root for multi-user support
- **Task Identifier:** 2026-05-21-runtime-root
- **Scope:**
  Replace the shared default temp root with a per-user default runtime
  root for launcher, extension, and apply artifacts so different local
  users can run `pi-fenced` on the same machine without manual
  configuration.
- **Motivation:**
  The current default writes all temporary control and runtime files
  under one shared `/tmp/pi-fenced` tree. On a multi-user machine, the
  first user who creates that tree can leave it owned and non-writable
  for other users, which causes launcher startup to fail with `EACCES`.
- **Scenario:**
  User A has already run `pi-fenced` on a shared machine. Later, User B
  runs `pi-fenced` with no extra configuration. User B gets a separate
  default temp root, PI starts normally, and any runtime overlays,
  active-launch state files, proposals, requests, and backups are
  written under User B's own temp root instead of User A's.
- **Constraints:**
  - Default multi-user support must require no extra configuration.
  - One user's default root must not depend on creating or reusing a
    parent directory that another non-privileged user can own and make
    non-writable.
  - The directory layout beneath the resolved root stays the same:
    `runtime/`, `control/`, `proposals/`, and `backups/`.
  - Existing internal override points stay supported:
    `runtimeRoot` in launcher helpers and explicit `paths` in the apply
    workflow.
  - Historical task files under `tasks/done/` remain historical records;
    only coupled product docs and current behavior change.
- **Briefing:**
  The current shared-root assumption is spread across four production
  modules plus user-facing copy:
  - `index.ts` exports `PI_FENCED_ROOT`, builds proposal/request paths,
    and tells the user that `/configure-fence` writes under
    `/tmp/pi-fenced`.
  - `launcher/self-protection.ts` defaults locked-settings cleanup and
    writes to `/tmp/pi-fenced/runtime`.
  - `launcher/active-launch-state.ts` defaults active-launch state files
    to `/tmp/pi-fenced/runtime`.
  - `apply/pi-fenced-apply.ts` defaults request, proposal, and backup
    directories to `/tmp/pi-fenced`.

  `pi-fenced` itself does not set `TMPDIR`, but parallel Fence source
  shows that Fence deliberately injects a sandbox temp directory.
  That distinction matters because `pi-fenced` must choose a host-side
  multi-user-safe artifact root instead of inheriting the sandbox temp
  directory as if it were a stable host temp parent. On macOS the
  launcher also needs a best-effort pre-launch step for Fence's own
  hardcoded `/tmp/fence` temp directory.
- **Research:**
  Verified current behavior and code facts:
  - `index.ts` exports `PI_FENCED_ROOT = "/tmp/pi-fenced"` and uses it
    for proposal and request paths.
  - `index.ts` also shows `/configure-fence` confirmation text that says
    artifacts will be written under `/tmp/pi-fenced`.
  - `launcher/self-protection.ts`,
    `launcher/active-launch-state.ts`, and
    `apply/pi-fenced-apply.ts` each hardcode the same shared default
    root string: `"/tmp/pi-fenced"`.
  - On this machine, `/tmp/pi-fenced` and `/tmp/pi-fenced/runtime` are
    owned by user `dimitry` and have mode `755`, so another user cannot
    create files there.
  - In this running environment, `TMPDIR=/tmp/fence`,
    `os.tmpdir()` resolves to `/tmp/fence`, and `/tmp/fence` is owned by
    `dimitry` with mode `700`.
  - `pi-fenced` does not set `TMPDIR`; `launcher/run-under-fence.ts`
    forwards the base environment and adds `PI_FENCED_LAUNCHER=1` and,
    optionally, `NODE_USE_ENV_PROXY=1`.
  - Fence source in `../fence/internal/sandbox/utils.go` defines
    `sandboxTMPDIR = "/tmp/fence"` and `GenerateProxyEnvVars()` always
    emits `TMPDIR=<sandboxTMPDIR-or-/tmp>`.
  - On macOS, `../fence/internal/sandbox/macos.go` calls
    `GenerateProxyEnvVars()` inside `WrapCommandMacOS()` and prepends the
    resulting `TMPDIR` assignment via `env ... sandbox-exec ...`.
  - Therefore the observed `TMPDIR=/tmp/fence` in this session is set by
    Fence, not by `pi-fenced` or PI itself.
  - The observed failure is:
    `EACCES: permission denied, open '/tmp/pi-fenced/runtime/launcher-locked-settings.<run-id>.json'`.
  - `README.md` and `design.md` both document `/tmp/pi-fenced` as the
    universal artifact root.
  - Existing code already supports explicit non-default locations in
    tests and internals through `runtimeRoot` parameters and apply-path
    injection, so the multi-user gap is specifically the default-root
    resolution.

  ```plantuml
  @startuml
  participant "User A" as UserA
  participant "pi-fenced launcher" as LauncherA
  database "/tmp/pi-fenced" as SharedRoot
  participant "User B" as UserB
  participant "pi-fenced launcher" as LauncherB

  UserA -> LauncherA : run pi-fenced
  LauncherA -> SharedRoot : create runtime/control artifacts
  UserB -> LauncherB : run pi-fenced later
  LauncherB -> SharedRoot : write launcher-locked-settings.<run-id>.json
  SharedRoot --> LauncherB : EACCES when directory is not writable
  @enduml
  ```
- **Design:**
  Final decisions for this increment:
  1. Add a new shared module `runtime-root.ts` with exported function
     `resolvePiFencedRoot(input?: ResolvePiFencedRootInput): string`.
     `ResolvePiFencedRootInput` will contain these exact optional
     fields: `tmpParentDir`, `uid`, and `userName`.
  2. `resolvePiFencedRoot()` will not derive its default parent from
     `os.tmpdir()`. In this environment `os.tmpdir()` inherits
     `/tmp/fence`, which is user-private and therefore a poor base for
     cross-user launcher artifacts. The default parent will instead be
     the stable shared temp parent `/tmp`. When `uid` is available, the
     function returns the path formed by `join(tmpParentDir,
     "pi-fenced-" + uid)`. When `uid` is unavailable, it returns the
     path formed by `join(tmpParentDir, "pi-fenced-" +
     sanitizedUserName)`, where `sanitizedUserName` replaces characters
     outside `[A-Za-z0-9._-]` with `-`.
  3. `index.ts` will import `resolvePiFencedRoot()` and use the
     resolved value for the exported `PI_FENCED_ROOT`, for
     `buildProposalPath()`, for `buildRequestPath()`, and for the
     `/configure-fence` confirmation message.
  4. `launcher/self-protection.ts` and
     `launcher/active-launch-state.ts` will use
     `resolvePiFencedRoot()` whenever their `runtimeRoot` input is
     omitted. Their per-run filenames and cleanup rules remain
     unchanged beneath the new root.
  5. `apply/pi-fenced-apply.ts` will use `resolvePiFencedRoot()` when it
     builds default `controlDir`, `proposalsDir`, and `backupsDir`
     paths.
  6. On macOS fenced launches only, `launcher/pi-fenced.ts` will run a
     best-effort Fence temp-dir preparation step before launching
     Fence:
     - target path is hardcoded `/tmp/fence`;
     - if the directory is missing, create it;
     - if the current user owns the directory and mode is not `1777`,
       adjust it to `1777`;
     - if the directory exists but another user owns it, do not attempt
       `chown`; warn only when the existing mode is not already usable
       as a shared sticky tmp directory.
  7. The directory layout under the per-user `pi-fenced` root remains
     exactly:
     - `runtime/`
     - `control/`
     - `proposals/`
     - `backups/`
  8. No migration logic will read from or move files out of the legacy
     shared `/tmp/pi-fenced` tree. Those files are launcher-owned
     temporary artifacts and may remain as stale files outside the new
     default root.
  9. Coupled product documentation will be updated in `README.md` and
     `design.md` so they describe the default per-user root under `/tmp`
     instead of a universal shared `/tmp/pi-fenced` root, plus the
     macOS-only best-effort `/tmp/fence` preparation behavior.
     Historical task files remain unchanged.

  ```plantuml
  @startuml
  component "runtime-root.ts\nresolvePiFencedRoot()" as RootResolver
  component "index.ts" as Extension
  component "launcher/self-protection.ts" as SelfProtection
  component "launcher/active-launch-state.ts" as ActiveState
  component "apply/pi-fenced-apply.ts" as Apply
  database "per-user temp root\nunder /tmp" as UserRoot

  Extension --> RootResolver
  SelfProtection --> RootResolver
  ActiveState --> RootResolver
  Apply --> RootResolver

  Extension --> UserRoot : proposals/, control/
  SelfProtection --> UserRoot : runtime/
  ActiveState --> UserRoot : runtime/
  Apply --> UserRoot : control/, proposals/, backups/
  @enduml
  ```
- **Test specification:**
  - **Automated tests:**
    - add unit coverage for `resolvePiFencedRoot()`:
      - default parent is `/tmp`, not `os.tmpdir()`;
      - UID-based default root uses `/tmp/pi-fenced-<uid>`;
      - username fallback uses a sanitized username suffix.
    - add coverage that `createActiveLaunchStatePath({ runId: "test" })`
      uses the resolved per-user root by default.
    - add coverage that `index.ts` uses the resolved per-user root for
      proposal/request path generation and `/configure-fence`
      confirmation text.
    - add coverage that `apply/pi-fenced-apply.ts` default workflow
      directories resolve under the per-user root.
    - add coverage for macOS launcher Fence temp-dir preparation:
      - missing `/tmp/fence` is created and chmodded to `1777`;
      - current-user-owned `/tmp/fence` is chmodded to `1777` when
        needed;
      - another-user-owned restrictive `/tmp/fence` produces a warning
        but does not attempt ownership changes.
    - update any existing assertions that still encode a universal
      `/tmp/pi-fenced` default when they are exercising default-path
      resolution rather than explicit test overrides.
  - **Manual tests:**
    - on a machine where one user already owns the legacy
      `/tmp/pi-fenced` tree, run `pi-fenced` as a different user and
      confirm startup no longer fails with `EACCES`.
    - confirm the second user's run creates runtime artifacts under that
      user's per-user temp root and not inside the other user's root,
      even when the surrounding environment exposes a user-private
      `TMPDIR` such as `/tmp/fence`.
    - run an actionable `/configure-fence` request and confirm the
      generated proposal and request files land under the same user's
      per-user temp root.
    - on macOS, remove `/tmp/fence`, start `pi-fenced`, and confirm the
      launcher recreates `/tmp/fence` before Fence starts.
- **Implementation notes:**
  - **Interpretations:**
    - When `/tmp/fence` already exists on macOS but is owned by another
      user, launcher warns only if the mode is not already usable as a
      shared sticky tmp directory, and then continues instead of
      failing the launch.
  - **Tradeoffs:**
    - Kept the macOS `/tmp/fence` handling as a launcher-side
      best-effort workaround because `pi-fenced` does not own Fence and
      cannot change Fence's hardcoded tmp-dir selection directly.
