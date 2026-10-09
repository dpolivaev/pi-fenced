# Task: Allow System V shared memory on macOS through explicit opt-in
- **Task Identifier:** 2026-09-30-shared-memory
- **Scope:** Add the default-off `macos.allowSysVSharedMemory` Fence
  setting and support it through pi-fenced's existing configuration flow.
  Track the Fence implementation and pi-fenced support as separate,
  independently verifiable subtasks in this task. Include each repository's
  tests and documentation with its change.
- **Motivation:** Embedded PostgreSQL initialization in a fenced session
  failed with `shmget(...): Operation not permitted`. Fence permits POSIX
  shared memory but not System V shared memory. Fence 0.1.67 does not
  implement the proposed setting and silently ignores the unknown JSON
  field, so adding it to a preset alone cannot grant the permission.
- **Constraints:**
  - Grant only System V shared-memory access when explicitly enabled; do
    not enable it by default or grant System V semaphore or message-queue
    access as part of this task.
  - This is host IPC access, not a filesystem or Mach-service permission.
    Document its scope and normal OS permission checks; do not describe it
    as isolated to PostgreSQL or one test process.
  - Keep configuration application outside the fenced PI process with
    explicit human approval. Preserve existing self-protection and other
    sandbox restrictions; do not disable sandboxing to make tests pass.
  - Enabling the setting requires a Fence binary that implements it and a
    new fenced session. Do not claim that editing a preset relaxes an
    already-running process's sandbox.

## Subtask: Permit opted-in System V shared-memory operations in Fence
- **Status:** backlog
- **Scope:** In `/Users/dimitry/git-repo/ai/fence`, implement
  `macos.allowSysVSharedMemory` through configuration loading, inheritance,
  serialization, schema, and macOS sandbox generation. Emit
  `(allow ipc-sysv-shm)` only when the effective setting is enabled.
  Include configuration and profile regression tests, a macOS execution
  check for System V shared-memory creation, use, and cleanup, and
  configuration/security documentation. The resulting Fence capability
  must be usable directly without pi-fenced changes.
- **Motivation:** A real Seatbelt permission is required for `shmget`;
  an unrecognized configuration key cannot change sandbox enforcement.
- **Constraints:**
  - Preserve the existing POSIX IPC permissions and non-macOS behavior.
  - Keep the permission opt-in; omitted or disabled configuration must not
    add the System V shared-memory grant.

## Subtask: Support the shared-memory setting in pi-fenced configuration
- **Status:** backlog
- **Scope:** After the Fence capability is available, update
  `prompts/configure-fence/fence-configuration-reference.prompt.txt` and
  user documentation to support `macos.allowSysVSharedMemory` through
  `/configure-fence` and the active global preset. Include regression
  coverage for the configuration reference and preset inheritance through
  the launcher settings overlay. Verify approved application followed by
  a new fenced launch with the updated Fence binary. Use the existing
  configuration flow rather than adding launcher flags or a second
  preference store.
- **Motivation:** Users need an accurate way to request the permission and
  understand why both a supporting Fence binary and a new session are
  required; proposal validation alone did not detect the ignored field in
  Fence 0.1.67.
- **Constraints:**
  - Keep the active-preset target, external apply approval, restart flow,
    and self-protection behavior unchanged.
  - Do not advertise the setting as supported by Fence 0.1.67.
