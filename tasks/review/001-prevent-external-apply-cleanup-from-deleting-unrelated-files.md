# Task: Prevent external apply cleanup from deleting unrelated files
- **Task Identifier:** 2026-10-11-apply-cleanup
- **Scope:** Prevent request-controlled paths and identifiers from
  redirecting the outside applier's proposal access, cleanup, or backup
  placement to unrelated files. Restrict request/proposal cleanup to the
  applier's queue directories and filenames derived from validated
  request identities. Reject inconsistent request identifiers or proposal
  paths instead of following them.

  Cover malformed requests, conflicting requests, orphan proposals,
  rejection, successful application, and failure cleanup. Include path
  traversal, symlink redirection, and directory replacement between
  validation and filesystem operations. Preserve normal processing and
  cleanup of legitimate requests. Include automated regression tests and
  the corresponding `README.md` and `design.md` updates.

  This is one independently releasable security fix, without subtasks.
  It is the current priority and a prerequisite to Reliable configuration
  handoff in Run approved commands outside Fence
  (`2026-10-08-outside-commands`). It does not depend on the planned
  outside-command broker or permission system.
- **Motivation:** `inferLinkedProposalPaths()` in
  `apply/pi-fenced-apply.ts` reads `proposalPath` from unvalidated request
  JSON. Cleanup then passes that path to `unlinkSync()`, including when
  rejecting an invalid request or dropping conflicting requests before
  human approval. A process able to write the request queue can thereby
  cause the outside applier to delete another file when its operating
  system permissions allow it, even if Fence denies that deletion to Pi.

  The conflict test in `tests/pi-fenced-apply-subtask2.test.ts` explicitly
  expects deletion of `custom-a.json` outside the proposal directory.
  Correct that expectation rather than preserving the unsafe behavior.
  These findings come from source and test inspection; an end-to-end
  reproduction under Fence has not been performed.
- **Scenario:**
  - Pi queues a proposed configuration change. After Pi exits, the outside
    applier examines the request before offering human approval.
  - A malformed or conflicting request names an unrelated file. The
    applier rejects the request without reading or deleting that named
    file. It removes only the associated temporary request and proposal
    when that cleanup is safe. No configuration change is approved by
    submitting a request.
  - A legitimate request still shows the proposed change and asks for
    approval. Rejection leaves the configuration unchanged. Approval uses
    the existing validation, backup, and replacement flow. Normal cleanup
    removes the processed request and proposal, not the backup.
  - If the applier cannot safely access its request/proposal artifacts,
    place a backup, or finish associated cleanup, it reports the problem,
    leaves uncertain files alone, and ends the launcher run with an error
    instead of restarting Pi. This is an `artifact-failed` outcome. A
    cleanup failure after an approved change must not be described as
    proof that the configuration stayed unchanged.
- **Glossary:**
  - **artifact-failed:** An apply outcome for unsafe access to request,
    proposal, or backup artifacts, or failure to finish those operations
    and associated request/proposal cleanup safely.
    - Ends the launcher run with exit code 1 instead of restarting Pi.
    - Identifies the failed operation and any known configuration result.
      It does not itself mean that configuration application failed or
      that rollback succeeded.
  - **ChildProcess:** A shared term from Node's `node:child_process` API
    for a spawned process and its communication/lifecycle handle.
    - Filesystem helper handles carry private IPC and exit notifications.
    - The outside applier owns their lifetime for one apply attempt;
      they do not establish that Pi or other descendants have exited.
  - **/dev/stdin:** A shared term from macOS/Linux process device files
    for the current process's standard input.
    - The proposal validator supplies captured starting configuration
      through Fence's stdin instead of naming the queued proposal file.
    - This does not capture or confine files read through `extends`.

  ```mermaid
  flowchart LR
    subgraph apply[External apply]
      owner[Outside applier]
      helper[Isolated filesystem helper process]
      owner -->|owns the lifecycle of| helper
      access[Unsafe file access or failed cleanup]
      helper -->|reports| access
      outcome[Temporary file failure outcome]
      access -->|reports| outcome
    end
    subgraph recovery[Launcher recovery]
      exit[End run with error]
      remaining[Remaining files and uncertain results]
      exit -->|leaves manual inspection of| remaining
    end
    outcome -->|prevents restart and selects| exit
  ```

  ```mermaid
  flowchart LR
    subgraph proposal[Proposal validation]
      captured[Captured starting configuration]
      stdin[Standard input]
      fence[Fence configuration validation]
      captured -->|is supplied through| stdin
      stdin -->|provides starting settings to| fence
    end
    subgraph inheritance[Configuration inheritance]
      files[Inherited configuration files]
    end
    fence -->|may separately read| files
  ```
- **Constraints:**
  1. **Do not trust a request's file paths.** Writing a filename into a
     request must not give Pi permission to have the outside applier read
     or delete that file. Check the request before using its contents;
     never use a rejected request's paths as cleanup instructions.
  2. **Use a predictable request/proposal pairing.** For example,
     `control/request-42.json` may refer only to `proposals/42.json`.
     Derive this pairing from the queue filename after validating its ID.
     Reject a different ID or proposal path. Prevent IDs containing
     directory traversal, such as `../other`, from placing backups
     elsewhere. This pairing is the planned implementation rule, not the
     only possible solution to the security problem.
  3. **Keep legitimate requests working.** Keep the existing version-1
     JSON format and the extension's generated request/proposal pairing.
     Tighten validation rather than requiring a new format. Requests
     pointing at arbitrary external proposal files need not remain
     supported.
  4. **A path can be misleading, or change during checking.** A directory
     could be a symbolic link to somewhere else. Another process could
     replace it between our check and deletion. Checking that path text
     starts with the expected directory, simplifying `..`, or resolving
     symbolic links once is insufficient. Actual file operations must
     remain confined despite those changes.
  5. **When uncertain, leave the file alone.** Report an access or cleanup
     failure rather than risk touching something unrelated. Leftover
     temporary files are preferable to unintended deletion. End the
     launcher run with an error; do not restart Pi or retry automatically.
     Do not use an unchecked path or delete a whole directory tree instead.
  6. **Do not break existing configuration safeguards.** Keep human
     approval, allowed-preset target checks, the check for configuration
     changes since proposal creation, the selected Fence executable, and
     backup/rollback behavior except where safe file handling requires a
     change. Applying an approved configuration and deleting temporary
     files are different operations with different permitted targets.
  7. **Keep platform support and test safely.** Support macOS and Linux.
     Test with disposable files, never real user presets or other data.
  8. **Keep this repair separate from the larger feature.** Do not add
     outside-command execution, reusable permissions, conversation-restart
     redesign, or broader Fence policy changes. Fixing this flaw does not
     establish that every other security boundary is sound.

  The unsafe `proposalPath` cleanup is established by source and test
  inspection. Backup-path and directory-race protections are additional
  preventive requirements, not separately reproduced exploits.
- **Briefing:** `index.ts` writes the proposal before the request under
  the per-user runtime root. `apply/pi-fenced-apply.ts` owns queue
  inspection, cleanup, validation, approval, and orchestration.
  `apply/request-contract.ts` parses the request;
  `apply/global-path-policy.ts` limits configuration targets.
  `apply/atomic-apply.ts` owns backup, replacement, and rollback.
  `launcher/pi-fenced.ts` calls the applier after Pi exits and decides
  whether to restart.

  `tests/pi-fenced-apply-subtask2.test.ts` exercises the applier with real
  disposable files and injected approval/validation callbacks. One case
  uses a recording Fence executable to check executable and environment
  propagation. These tests do not establish native Fence enforcement or
  resistance to concurrent directory replacement.
- **Research:**

  ```plantuml
  @startuml
  title Current malformed/conflicting-request cleanup
  participant "launcher/pi-fenced.ts" as Launcher
  participant "apply/pi-fenced-apply.ts" as Applier
  database "Host filesystem" as Files
  Launcher -> Applier : runPiFencedApply() after Pi exits
  Applier -> Files : create directories; list requests; prune orphans
  Applier -> Applier : detect malformed or conflicting requests
  Applier -> Files : derive proposal names; inspect raw proposalPath
  Applier -> Files : unlink requests and inferred/supplied proposal paths
  alt cleanup succeeds
    Applier --> Launcher : invalid-request or conflict-cleanup
    Launcher -> Launcher : log and restart Pi
  else cleanup throws
    Applier --> Launcher : exception
    Launcher -> Launcher : warn and restart Pi
  end
  @enduml
  ```

  ```plantuml
  @startuml
  title Current backup responsibility
  set separator none
  package "External apply" {
    interface "AtomicApplyInput" as Input {
      + targetPath: string
      + proposalContent: string
      + requestId: string
      + backupsDir: string
      + validateFenceConfig(configPath: string): void
    }
    class "atomic-apply.ts" as Atomic <<module>> {
      {static} + applyReplaceWithRollback(input: AtomicApplyInput): AtomicApplyResult
    }
    class "pi-fenced-apply.ts" as Applier <<module>> {
      {static} + runPiFencedApply(input?: RunPiFencedApplyInput): Promise<ApplyOutcome>
    }
    Applier --> Atomic : invokes replacement
    Atomic --> Input : builds backup path from request ID
  }
  @enduml
  ```

  - `REQUEST_FILE_PATTERN` accepts any nonempty ID text in a request
    filename. `parseFenceConfigApplyRequest()` trims the JSON request ID
    but does not check that it matches the filename. Its absolute-path
    check does not limit `proposalPath` to the proposal directory.
  - `inferLinkedProposalPaths()` reads request JSON without schema
    validation. It accepts even relative, nonempty `proposalPath` values
    as additional cleanup paths. Invalid JSON does not prevent deriving
    the proposal path from the queue filename.
  - The applier reads proposal content into memory, then passes the
    original pathname to Fence validation. The validator therefore
    reopens the path independently of the first read. Protecting only
    the first read would leave that second access unchecked.
  - `applyReplaceWithRollback()` constructs the backup directory from the
    JSON request ID. It creates directories recursively and writes backup
    files using normal pathname-based writes. No path-component or
    symlink guard exists at that boundary.
  - Cleanup can also throw after a configuration replacement succeeds.
    The resulting exception does not prove that the configuration is
    unchanged. A request left in place will be considered again after a
    subsequent Pi exit. Only `no-request` currently ends the launcher
    loop; other outcomes and unexpected exceptions both cause a restart.
  - Existing tests cover invalid schema, disallowed global targets,
    stale base hashes, successful replacement/backup, rollback,
    conflicting requests, orphan pruning, decision parsing, and the
    direct-invocation guard. The conflict test currently asserts that
    the externally named proposal file disappears. No inspected case
    verifies directory replacement between checking and file access.
  - The root `README.md` contains the Living Project Documents list and
    identifies `design.md`. Both were checked: they describe artifact
    locations, apply outcomes, cleanup, and restart/recovery behavior.
    Both are affected. No project `AGENTS.md`, `glossary.adoc`, or
    `glossary.md` was found outside excluded dependency/Git directories.
  - A disposable macOS Node probe opened a directory without following
    symlinks and compared its opened identity with the child's entered
    cwd. Replacement before entry caused a mismatch without file access.
    Replacement after entry could not redirect relative unlink to the
    external sentinel. The parent cwd stayed unchanged. This checks the
    primitive, not the complete planned worker or Linux behavior.
  - The currently selected native Fence accepted
    `config show --settings /dev/stdin` with `{"extends":"code"}` supplied
    through Node subprocess stdin. It exited 0 and produced effective
    configuration output. No proposal or preset file was changed. Native
    stdin validation on Linux and relative inheritance remain planned
    tests, not verified results.
  - Fence's `internal/config/resolve.go` treats a value containing `/` or
    backslash, or starting with `.`, as a file-valued `extends`. Relative
    file inheritance uses the source configuration's parent directory;
    `@base` and template names take distinct resolution paths.
    `index.ts` uses `ensureValidFenceConfigContent()` before queueing,
    requiring proposal content to be a JSON object. The recording Fence
    test fixture currently logs arguments/environment, but not stdin.
    The applier CLI `main()` currently hardcodes the default workflow, so
    testing its outcome handling directly would touch the shared queue
    unless that workflow boundary is injectable. The applier and atomic
    helper format exception messages through `instanceof Error` checks.
    Existing applier dependencies expose approval/validation callbacks,
    but no filesystem-construction boundary for controlled interleavings.
  - A Node JSON round-trip probe changed `9007199254740993` to
    `9007199254740992` and removed a duplicate `extends` member, changing
    its order relative to `Extends`. Whole-object reserialization does
    not preserve the original configuration input.
  - Four bounded stdin probes with the selected native Homebrew Fence
    0.1.67 confirmed case-insensitive `extends` keys, ordered duplicate
    handling, null leaving an earlier string value intact, and exact
    output of a large integer `network.httpProxyPort`. These used builtin
    `code` inheritance, not real user presets. `Config.Load()` in
    `internal/config/config.go` uses Go's JSON struct decoder, not
    JavaScript object replacement semantics.
- **Analysis:**
  - End the launcher run on unsafe artifact access or failed cleanup
    because an unprocessed request can otherwise cause repeated apply
    attempts after subsequent Pi exits.
- **Design:**

  ```plantuml
  @startuml
  title Request and outcome contracts
  set separator none
  package "External apply contracts" {
    interface "<plain>**±**</plain> FenceConfigApplyRequest" as Request {
      + <plain>**=**</plain> version: 1
      + <plain>**±**</plain> requestId: string
      + <plain>**=**</plain> createdAt: string
      + <plain>**=**</plain> scope: RequestScope
      + <plain>**=**</plain> targetPath: string
      + <plain>**±**</plain> proposalPath: string
      + <plain>**=**</plain> mutationType: "replace"
      + <plain>**=**</plain> baseSha256: string
      + <plain>**=**</plain> requestedBy: "pi-fenced-extension"
      + <plain>**=**</plain> summary: string
    }
    class "<plain>**=**</plain> RequestScope" as Scope <<type alias>> {
      <plain>**=**</plain> session
      <plain>**=**</plain> workspace
      <plain>**=**</plain> global
    }
    interface "<plain>**±**</plain> ApplyOutcome" as Outcome {
      + <plain>**±**</plain> type: ApplyOutcomeType
      + <plain>**±**</plain> message: string
      + <plain>**=**</plain> requestId?: string
      + <plain>**±**</plain> removedRequestPaths?: string[]
      + <plain>**±**</plain> removedProposalPaths?: string[]
    }
    class "<plain>**±**</plain> ApplyOutcomeType" as OutcomeType <<type alias>> {
      <plain>**=**</plain> no-request
      <plain>**=**</plain> conflict-cleanup
      <plain>**=**</plain> invalid-request
      <plain>**=**</plain> base-hash-mismatch
      <plain>**=**</plain> rejected
      <plain>**=**</plain> applied
      <plain>**=**</plain> apply-failed
      <plain>**+**</plain> artifact-failed
    }
    Request --> Scope : scope
    Outcome --> OutcomeType : result
  }
  @enduml
  ```

  - Keep the version-1 fields and existing validation rules. A request ID
    is nonempty ASCII text: its first character is a letter or digit;
    subsequent characters are letters, digits, `.`, `_`, or `-`. Check
    the entire string without trimming or rewriting, including a trailing
    newline. This accepts current UUIDs and existing short test IDs,
    but not empty IDs, separators, whitespace, NUL, `.` or `..`.
  - Inspect direct queue entries matching `request-<text>.json`. A valid
    filename ID identifies exactly one proposal: `<id>.json` in the
    configured proposal directory. Require exact JSON `requestId` equality
    and exact `proposalPath` equality with the derived absolute path.
    Reject aliases and traversal spellings rather than normalizing them
    into acceptance. Never obtain a cleanup path from request JSON.
  - A malformed filename is an invalid request. Its direct queue entry
    can be removed safely, but it supplies no proposal ID. Orphan pruning
    manages only `<valid-id>.json` direct entries. Other names and nested
    directories are left alone. Preserve missing-file cleanup as a no-op.
  - `artifact-failed` is unsuccessful in `isSuccessfulOutcome()`. Its
    message names the operation and reason, says which files remain when
    known, and distinguishes failure before application from failure after
    application or rollback. Removal arrays contain only completed
    deletions; they never include raw supplied paths or failed attempts.
    Do not state that nothing changed after an uncertain apply exception.

  ```plantuml
  @startuml
  title File access ownership
  set separator none
  package "Apply file access" {
    class "<plain>**+**</plain> ApplyArtifacts" as Artifacts {
      {static} + <plain>**+**</plain> open(paths: ApplyWorkflowPaths, directoryDependencies?: Partial<ArtifactDirectoryDependencies>): Promise<ApplyArtifacts>
      + <plain>**+**</plain> listRequests(): Promise<string[]>
      + <plain>**+**</plain> readRequest(name: string): Promise<string | undefined>
      + <plain>**+**</plain> readProposal(id: string): Promise<string | undefined>
      + <plain>**+**</plain> pruneOrphans(requestNames: string[]): Promise<ArtifactCleanupResult>
      + <plain>**+**</plain> cleanup(requestNames: string[]): Promise<ArtifactCleanupResult>
      + <plain>**+**</plain> createBackup(id: string, original?: string): Promise<AtomicApplyResult>
      + <plain>**+**</plain> close(): Promise<void>
    }
    class "<plain>**+**</plain> ArtifactDirectory" as Directory {
      {static} + <plain>**+**</plain> open(path: string, expected?: readonly DirectorySnapshot[], dependencies?: Partial<ArtifactDirectoryDependencies>): Promise<ArtifactDirectory>
      + <plain>**+**</plain> snapshots: readonly DirectorySnapshot[]
      + <plain>**+**</plain> listNames(): Promise<string[]>
      + <plain>**+**</plain> readText(name: string): Promise<string | undefined>
      + <plain>**+**</plain> remove(name: string): Promise<boolean>
      + <plain>**+**</plain> createChild(name: string): Promise<ArtifactDirectory>
      + <plain>**+**</plain> writeNewText(name: string, content: string): Promise<void>
      + <plain>**+**</plain> close(): Promise<void>
    }
    interface "<plain>**+**</plain> ArtifactDirectoryDependencies" as DirectoryDependencies {
      + <plain>**+**</plain> spawnWorker(workerPath: string): ChildProcess
    }
    interface "<plain>**+**</plain> DirectorySnapshot" as Snapshot {
      + <plain>**+**</plain> path: string
      + <plain>**+**</plain> device: string
      + <plain>**+**</plain> inode: string
    }
    class "<plain>**+**</plain> ArtifactAccessError" as AccessError {
      + <plain>**+**</plain> constructor(message: string)
    }
    class "<plain>**=**</plain> Error" as BaseError {
    }
    interface "<plain>**+**</plain> ArtifactCleanupResult" as CleanupResult {
      + <plain>**+**</plain> removedRequestPaths: string[]
      + <plain>**+**</plain> removedProposalPaths: string[]
      + <plain>**+**</plain> error?: string
    }
    interface "<plain>**=**</plain> ApplyWorkflowPaths" as Paths {
      + <plain>**=**</plain> controlDir: string
      + <plain>**=**</plain> proposalsDir: string
      + <plain>**=**</plain> backupsDir: string
    }
    interface "<plain>**±**</plain> AtomicApplyInput" as AtomicInput {
      + <plain>**=**</plain> targetPath: string
      + <plain>**=**</plain> proposalContent: string
      + <plain>**+**</plain> createBackup(original?: string): Promise<AtomicApplyResult>
      + <plain>**=**</plain> validateFenceConfig(configPath: string): void
    }
    interface "<plain>**=**</plain> AtomicApplyResult" as AtomicResult {
      + <plain>**=**</plain> backupPath?: string
      + <plain>**=**</plain> backupMissingMarkerPath?: string
    }
    class "<plain>**±**</plain> request-contract.ts" as Contract <<module>> {
      {static} + <plain>**±**</plain> parseFenceConfigApplyRequest(rawContent: string): FenceConfigApplyRequest
      {static} + <plain>**+**</plain> isValidRequestId(value: string): boolean
    }
    class "<plain>**+**</plain> artifact-directory-worker.js" as Worker <<module>> {
      {static} + <plain>**+**</plain> runArtifactDirectoryWorker(fileOps?, processOps?): void
    }
    class "<plain>**±**</plain> atomic-apply.ts" as Atomic <<module>> {
      {static} + <plain>**±**</plain> applyReplaceWithRollback(input: AtomicApplyInput): Promise<AtomicApplyResult>
    }
    Artifacts *--> Directory : owns directory lifetimes
    Directory --> DirectoryDependencies : constructs owned workers
    Directory --> Snapshot : checks acquired identities
    Directory --> Worker : private child process
    Directory --> AccessError : reports unsafe access
    AccessError --|> BaseError : compatible exception messages
    Artifacts --> Paths : directory identities as data
    Artifacts --> CleanupResult : completed removals
    Artifacts --> Contract : request identity policy
    Atomic --> AtomicInput : replacement input
    AtomicInput --> AtomicResult : backup result
  }
  @enduml
  ```

  `ApplyArtifacts` belongs in `apply/apply-artifacts.ts` and owns request,
  proposal, and backup policy for one applier invocation. The three
  directories are data identities, not separate implementations.
  `ArtifactDirectory` in `apply/artifact-directory.ts` owns the common
  filesystem mechanism and its isolated Node child. It does not parse
  request JSON, choose configuration targets, or approve changes.
  `ArtifactAccessError` belongs in that module and carries no application
  or rollback guarantee. Remove `requestId` and `backupsDir` from
  `AtomicApplyInput`; the applier supplies the backup callback bound to
  the validated ID. There is no unchecked backup-path alternative.
  `cleanup()` and `pruneOrphans()` stop on the first access failure and
  return confirmed removals plus `error`; the applier chooses the terminal
  outcome. Preserve partial orphan-removal results too. Other access
  operations throw `ArtifactAccessError`. The worker entrypoint
  defaults to Node's filesystem/process operations; injected operation
  objects permit controlled interleavings without adding test commands
  to the production IPC protocol. `ArtifactDirectoryDependencies` defaults
  to spawning the packaged worker through the current Node executable.
  Directory children inherit the same dependency. The applier's
  `openArtifacts()` dependency defaults to `ApplyArtifacts.open()`; tests
  may supply real directory workers with controlled filesystem-operation
  interleavings. These dependencies are host-code inputs, not queued
  fields, environment selectors, or new CLI options.

  ```plantuml
  @startuml
  title Directory acquisition and confined file operations
  participant "ArtifactDirectory" as Directory
  participant "artifact-directory-worker.js" as Worker
  database "Host filesystem" as Files
  Directory -> Worker : start using current Node executable and packaged worker
  Worker -> Files : start at /; open next component without following symlinks
  loop each directory component
    Worker -> Files : retain opened directory descriptor
    Worker -> Files : enter component; compare current directory with opened identity
    alt mismatch or unsafe component
      Worker --> Directory : ArtifactAccessError; no file operation
    else matching directory
      Worker -> Worker : continue from acquired directory
    end
  end
  Worker --> Directory : ready with retained ancestor identities
  Directory -> Worker : operation with a single entry name
  Worker -> Files : check attachment; use relative entry name in pinned cwd
  alt read
    Worker -> Files : no-follow/nonblocking open; require regular file with one link
    Worker -> Files : read through opened descriptor; close it
  else remove
    Worker -> Files : unlink direct entry; never follow leaf symlink or recurse
  else create
    Worker -> Files : exclusive child-directory or file creation
  end
  Worker --> Directory : value or ArtifactAccessError
  Directory -> Worker : close
  Worker -> Worker : close retained descriptors and exit
  @enduml
  ```

  - The launcher process never calls `process.chdir()`. Each worker has
    its own cwd, retained directory descriptors, and a private IPC channel
    owned by `ArtifactDirectory`. Use the current Node executable and a
    packaged JavaScript worker, without a shell, Python, a native addon,
    or a TypeScript loader requirement in the worker.
  - Acquire absolute directory paths component by component from `/`.
    Open each component with `O_DIRECTORY | O_NOFOLLOW`, enter it, and
    compare device/inode identities before any file operation. Use bigint
    stat results and serialize those identities as strings, without Number
    conversion. Keep descriptors open until the worker closes; this
    prevents inode reuse from making an old identity check appear valid.
    Missing directories are created one component at a time from the
    acquired parent; never
    use recursive pathname-based creation over unchecked ancestors.
  - On macOS, support the operating-system aliases `/tmp` and `/var` via
    their system-owned `/private/tmp` and `/private/var` locations. Keep
    original logical paths for request-field comparison and diagnostics.
    Snapshots record the walked physical absolute prefixes after this
    system-alias mapping. Verify the alias's system ownership and expected
    destination before accepting it. Do not resolve arbitrary
    user-controlled symlinks. Other symlinked components fail closed.
    Linux uses its ordinary absolute paths.
  - Compare shared ancestor identities across the three directory
    workers. Before later operations, use `lstat` to check every retained
    absolute ancestor prefix, including the acquired directory: it must
    still be a directory with the recorded device/inode identity, not a
    symlink. These checks inspect metadata only; file access stays relative
    to the pinned cwd. Replacement detected before an operation produces
    `artifact-failed`. Replacement after that check cannot redirect the
    operation because its relative name is resolved from the child's
    pinned cwd, not from the configured absolute path.
  - Reads use `O_NOFOLLOW | O_NONBLOCK`, followed by descriptor-based file
    checks. Reject symlinks, directories, device files, FIFOs, sockets,
    and multiply linked files before reading bytes. Cleanup may unlink a
    direct symlink entry safely; it does not inspect or delete its target.
    A failed read does not initiate speculative cleanup of uncertain files.
    ENOENT is a known absence, not an unsafe access failure: a missing
    request or proposal becomes `invalid-request` with safe cleanup of
    its remaining pair; a missing entry during cleanup is a no-op.
  - All entry operations reject separators, NUL, `.` and `..`. Backup
    creation additionally uses the validated ID, creates a fresh child
    directory exclusively, and verifies that child's identity during
    acquisition. Keep the created child's descriptor open while its
    worker starts and checks that identity. Write either
    `target.before.json` or `target.missing` using
    `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`, mode `0600`, through the
    acquired directory. An existing backup directory is an error, not
    permission to overwrite it. Complete the backup before changing the
    configuration target.
  - Parent-side IPC promises are correlated by numeric operation IDs.
    Commands use `{id, command, name?, content?}`. The `command` values
    are `list`, `read`, `remove`, `mkdir`, `write-new`, and `close`.
    `read`, `remove`, and `mkdir` carry `name`;
    `write-new` carries `name` and UTF-8 `content`; other commands carry no
    entry payload. Replies are `{id, value}` or `{id, error}`. Values are
    string arrays for `list`, text or null for absent `read`, a boolean
    for `remove`, a child `DirectorySnapshot` for `mkdir`, and null for
    `write-new`/`close`. Initialization sends `{path, expected?}` with an
    absolute directory path and optional expected snapshots. Readiness
    returns `{ready: DirectorySnapshot[]}` or `{error: string}` on failure.
    A created child's descriptor remains held while its own worker
    acquires the expected identity.
    Unknown/malformed commands or replies, child errors, and unexpected
    disconnection reject pending operations as `ArtifactAccessError`.
    A lost reply may hide a completed operation: report that uncertainty
    without replaying it; removal arrays list confirmed completions only.
    The channel is not exposed to Pi or driven by queued request fields.
  - `close()` is idempotent, closes IPC, awaits child exit, and rejects
    pending calls. Workers close descriptors and exit on parent
    disconnection. The applier closes all acquired directories in
    `finally`, including partial initialization failures. Closing failures
    also become `artifact-failed`, retaining the known application result;
    they must not escape into the launcher's unexpected-error restart path.
    No process or directory cache survives into a later apply attempt.

  ```plantuml
  @startuml
  title Validation and orchestration interfaces
  set separator none
  package "Apply orchestration" {
    interface "<plain>**±**</plain> ApplyWorkflowDependencies" as Dependencies {
      + <plain>**+**</plain> openArtifacts(paths: ApplyWorkflowPaths): Promise<ApplyArtifacts>
      + <plain>**=**</plain> validateFenceConfig(configPath: string): void
      + <plain>**+**</plain> validateProposalContent(content: string, sourcePath: string): void
      + <plain>**=**</plain> promptDecision(input: {request: FenceConfigApplyRequest, diff: string}): Promise<ApplyDecision>
      + <plain>**=**</plain> print(message: string): void
      + <plain>**=**</plain> warn(message: string): void
    }
    class "<plain>**=**</plain> ApplyDecision" as Decision <<type alias>> {
      <plain>**=**</plain> apply
      <plain>**=**</plain> reject
    }
    class "<plain>**±**</plain> config-guard.ts" as Guard <<module>> {
      {static} + <plain>**=**</plain> validateFenceConfig(configPath: string, env?: NodeJS.ProcessEnv, validator?: FenceValidator): void
      {static} + <plain>**+**</plain> validateFenceConfigContent(content: string, sourcePath: string, env?: NodeJS.ProcessEnv): void
    }
    interface "<plain>**+**</plain> ApplyMainDependencies" as MainDependencies {
      + <plain>**+**</plain> env: NodeJS.ProcessEnv
      + <plain>**+**</plain> runApply(): Promise<ApplyOutcome>
      + <plain>**+**</plain> writeOutput(text: string): void
    }
    class "<plain>**±**</plain> pi-fenced-apply.ts" as Applier <<module>> {
      {static} + <plain>**±**</plain> runPiFencedApply(input?: RunPiFencedApplyInput): Promise<ApplyOutcome>
      {static} + <plain>**±**</plain> main(argv?: string[], dependencies?: Partial<ApplyMainDependencies>): Promise<number>
    }
    class "<plain>**±**</plain> pi-fenced.ts" as Launcher <<module>> {
      {static} + <plain>**±**</plain> runPiFencedWithRestartLoop(input: RunPiFencedLoopInput): Promise<number>
    }
    class "<plain>**±**</plain> outcome.ts" as Outcomes <<module>> {
      {static} + <plain>**=**</plain> isSuccessfulOutcome(type: ApplyOutcomeType): boolean
    }
    Dependencies --> Decision : human decision
    Applier --> Dependencies : supplied boundaries
    Applier --> MainDependencies : CLI boundary
    Applier --> Guard : default validation
    Applier --> Outcomes : CLI result
    Launcher --> Applier : external apply
  }
  @enduml
  ```

  ```plantuml
  @startuml
  title Apply flow with safe cleanup and terminal failure
  participant "launcher/pi-fenced.ts" as Launcher
  participant "apply/pi-fenced-apply.ts" as Applier
  participant "ApplyArtifacts" as Artifacts
  participant "launcher/config-guard.ts" as Validation
  participant "apply/atomic-apply.ts" as Atomic
  actor User
  Launcher -> Applier : runPiFencedApply() after Pi exits
  Applier -> Artifacts : open; list requests; prune only managed orphan names
  alt invalid or conflicting requests
    Applier -> Artifacts : cleanup by queue names and validated filename IDs
  else valid single request
    Applier -> Artifacts : readRequest(queueName)
    Artifacts --> Applier : captured request text
    Applier -> Applier : parse schema; check pairing and global target policy
    Applier -> Artifacts : readProposal(validated ID)
    Artifacts --> Applier : captured proposal text
    Applier -> Validation : validateFenceConfigContent(content, sourcePath, env)
    Validation -> Validation : feed validation copy to selected Fence through stdin
    Applier -> Applier : check base hash
    Applier -> User : display original diff; request approval
    alt rejected
      User --> Applier : reject
    else approved
      User --> Applier : apply
      Applier -> Atomic : applyReplaceWithRollback()
      Atomic -> Artifacts : createBackup(validated ID, original content)
      alt backup completed
        Artifacts --> Atomic : completed backup
        Atomic -> Atomic : replace and validate; attempt rollback on failure
        Atomic --> Applier : result or exception
      else unsafe backup access
        Artifacts --> Atomic : ArtifactAccessError
        Atomic --> Applier : ArtifactAccessError; target replacement not attempted
      end
    end
    Applier -> Artifacts : cleanup associated entries only if artifact access remains safe
  end
  Applier -> Artifacts : close all directory workers
  alt unsafe artifact access or failed cleanup
    Applier --> Launcher : artifact-failed with known apply result and completed removals
    Launcher -> Launcher : log outcome; return 1; no Pi restart
  else safe completion
    Applier --> Launcher : existing outcome
    Launcher -> Launcher : preserve existing exit/restart behavior
  end
  @enduml
  ```

  - Keep the existing pending-request policy and external Yes/No prompt.
    Conflicting requests need no request-content read or approval prompt.
    A single request's ID and proposal association are checked before any
    proposal read or validator invocation. Schema/pairing errors remain
    `invalid-request` when their associated cleanup succeeds safely.
  - Add `validateFenceConfigContent(content, sourcePath, env)` to
    `launcher/config-guard.ts`. It invokes the selected Fence as
    `config show --settings /dev/stdin` with configuration input supplied
    through the subprocess stdin, not by reopening the queued pathname.
    The extension already generates a JSON object. Validate its syntax
    and object shape, then scan the original text for top-level members
    without reserializing the whole object. Match Fence's decoded key,
    case-insensitive `extends` matching, member order, and null semantics:
    the last matching string controls inheritance; a later null does not
    overwrite it. Other value types remain subject to Fence validation.
    For a relative file-valued reference, replace only that string token
    in a validation-only text copy with its absolute path relative to
    `dirname(sourcePath)`. Preserve all other tokens, duplicate members,
    and numeric precision. Without a required rewrite, pass original text.
    Match Fence's path classification: a value with `/` or backslash, or
    starting with `.`, names a file; `@base`, ordinary template names, and
    already absolute file paths retain their meaning. The displayed diff
    and applied bytes remain the original proposal. Invalid/non-object
    proposal JSON is `invalid-request`.
  - Add a separate injectable `validateProposalContent(content,
    sourcePath)` callback to `ApplyWorkflowDependencies`, defaulting to
    that content validator with the private environment copy. Keep
    `validateFenceConfig(configPath)` for post-apply validation. Both use
    the launcher-selected Fence executable and environment. Unsupported
    stdin validation fails clearly before approval; no unsafe pathname
    fallback is allowed. Only the starting configuration is captured.
    Fence may still read files through `extends`, including paths inside
    the queue; those inheritance reads are not confined by this layer.
    Fence's inheritance semantics and inherited-file access remain outside
    this repair. The guarantee is not a snapshot of the inheritance chain.
  - Await `applyReplaceWithRollback()` and its backup callback. Preserve
    native target replacement and rollback behavior after backup succeeds.
    Convert artifact exceptions and unsuccessful cleanup into
    `artifact-failed`. If cleanup fails after a successful application,
    say that application succeeded but cleanup did not; after a rollback,
    preserve the atomic helper's rollback diagnostic without treating an
    exception as independent confirmation of the final target bytes.
    Report uncertainty when the application did not return successfully;
    do not infer rollback success from exception wording alone. A backup
    failure occurs before replacement and ends the run without speculative
    cleanup.
  - In `launcher/pi-fenced.ts`, log `artifact-failed` and return 1 before
    the normal restart path. `apply/pi-fenced-apply.ts` CLI also returns 1
    for it. Retain the existing behavior for all other outcomes and
    unrelated unexpected exceptions; restart-argument redesign is not
    included. No automatic retry is introduced. `ApplyMainDependencies`
    makes the CLI's existing workflow/output boundaries injectable for
    disposable-file tests; defaults remain the current environment,
    `runPiFencedApply()`, and stdout. No new CLI argument, environment
    selector, or user-facing queue path is introduced.
  - **Living project documents:**
    - `README.md` — operation and recovery guide; update: strict pairing,
      supported temporary directories, terminal `artifact-failed`, and
      inspection of leftover files/backups outside Fence before a fresh
      launch. Do not recommend broad recursive deletion or imply rollback
      from a cleanup error.
    - `design.md` — runtime architecture and apply contracts; update:
      directory-worker ownership, confined file operations, content-based
      proposal validation, backup-before-replacement ordering, and the
      new terminal outcome. Record the limit that configuration targets
      and Fence inheritance are not hardened by this repair.
- **Test specification:**
  - **Automated tests:**
    - **±** `tests/pi-fenced-apply-subtask2.test.ts`
      - **±** `runPiFencedApply drops all pending requests and linked proposals on conflict`:
        keep the externally named file and its bytes; remove only the
        queued requests and derived proposals; prompt and validation are
        not invoked; removal arrays contain only actual managed deletions.
      - **+** `keeps an unrelated file named by an invalid request`:
        regression with an absolute and a relative supplied path; preserve
        the external file, remove legitimate associated temporary entries,
        and perform no approval or proposal validation.
      - **+** `rejects a proposal path outside its request pairing`:
        otherwise valid requests with external paths, another request's
        proposal, traversal spelling, or an ID mismatch cannot read or
        validate the supplied file; the legitimate target is unchanged.
      - **+** `rejects unsafe request identifiers without creating backups`:
        cover whitespace including final LF/CR, separators, NUL, `.` and
        `..`, plus malformed queue filenames; accept UUID/short-ID cases;
        no external write or derived traversal path.
      - **+** `cleans a request whose proposal is missing`:
        known absence remains `invalid-request`; remove the remaining
        request safely, do not prompt, and do not change the target.
      - **+** `keeps unrecognized files during orphan cleanup`:
        managed orphan files disappear; other names, nested directories,
        and external files survive. A managed leaf symlink can be unlinked
        without touching its target.
      - **+** `reports an orphan cleanup failure with completed removals`:
        complete one managed orphan removal, then force an access failure;
        assert `artifact-failed`, the confirmed removal array, untouched
        remaining files, no approval, and no target replacement.
      - **+** `fails before approval when a queued file cannot be read safely`:
        request/proposal symlinks, FIFOs, directories and hardlinks produce
        `artifact-failed`, with no unsafe read, prompt, or configuration
        change; uncertain entries remain.
      - **+** `fails without touching a redirected artifact directory`:
        symlinked roots/ancestors/control/proposal/backup directories cause
        `artifact-failed`; same-named external sentinels survive unchanged.
      - **+** `does not redirect cleanup after a directory is replaced`:
        replace a directory or ancestor after acquisition; preserve files
        at the replacement destination and report the terminal failure.
      - **+** `does not overwrite an existing backup directory`:
        preexisting directory, child symlink, and backup-file symlink
        fixtures cause terminal failure before target replacement;
        existing backup and external sentinel bytes remain unchanged.
      - **+** `reports cleanup failure after successful application`:
        force a deletion failure after replacement; assert `artifact-failed`,
        updated target, retained backup, actual completed-removal arrays,
        and a message that does not claim the target stayed unchanged.
      - **+** `reports cleanup failure after rollback`:
        fail post-apply validation and then cleanup; assert the restored
        original target, retained backup, terminal outcome, and distinct
        apply/rollback diagnostics and cleanup failure. Do not claim the
        target stayed unchanged merely because cleanup failed.
      - **+** `reports cleanup failure when rollback also fails`:
        force post-apply validation, rollback, and cleanup failures with
        disposable filesystem state; assert the retained backup, terminal
        outcome, both error diagnostics, and no claim of successful
        rollback or unchanged configuration.
      - **+** `cleans a rejected request without changing its target`:
        rejection retains original target bytes, removes only the paired
        temporary files, and does not create a backup.
      - **+** `records a missing target before applying its first configuration`:
        write the missing marker before replacement; retain it afterward;
        post-apply failure removes the newly created target as before.
      - **±** `uses the selected Fence for proposal and post-apply validation`:
        recording executable sees `/dev/stdin` and its proposal input, then
        the target pathname; retain executable/environment-copy assertions.
        Extend `writeRecordingFence()` in
        `tests/fence-executable-fixture.ts` to record stdin for `/dev/stdin`
        calls only, preserving other call records and their assertions.
      - **±** `runPiFencedApply applies request, validates, and writes backup`:
        use the content-validation callback; assert proposal content and
        source path, unchanged diff/applied bytes, backup and cleanup.
      - **±** `runPiFencedApply rolls back target when apply validation fails`:
        use the separate content callback; retain original target, backup,
        post-apply validation failure, and paired-cleanup assertions.
      - **=** `runPiFencedApply rejects invalid request schema and cleans linked files`:
        malformed envelope still removes its filename-derived pair.
      - **=** `runPiFencedApply rejects selection metadata target for global scope`:
        selection metadata remains a forbidden application target.
      - **±** `runPiFencedApply rejects stale base hash before prompting`:
        inject the content-validation callback; retain stale-hash
        rejection, unchanged target, and no approval.
      - **=** `runPiFencedApply prunes orphan proposals when no requests are pending`:
        ordinary managed orphan cleanup and no-request behavior remain.
      - **+** `returns a CLI error for unsafe access or failed cleanup`:
        call exported `main()` with a launcher marker and a real applier
        bound to disposable paths; assert exit 1 and the actual failure
        message without touching the default shared queue.
      - **=** `pi-fenced-apply main rejects direct invocation without launcher marker`:
        retain the existing direct-invocation guard.
    - **+** `tests/artifact-directory.test.ts`
      - **+** `keeps file operations in the acquired directory`:
        exercise real workers and filesystem operations; force replacement
        after the final attachment check but before unlink; only the owned
        original entry can disappear, never the external sentinel.
      - **+** `rejects a different directory during acquisition`:
        force replacement between no-follow open and cwd entry; no read,
        creation, or deletion occurs after the identity mismatch. Compare
        full integer identities, including values above the safe Number
        range, without losing differing device/inode bits.
      - **+** `rejects unsafe entry names before file operations`:
        reject separators, NUL, `.` and `..` at the IPC boundary.
      - **+** `keeps the launcher working directory unchanged`:
        exercise multiple directory workers and verify parent cwd before,
        during, and after operations.
      - **+** `closes workers after failed initialization and processing`:
        partial initialization, operation failure, child death, malformed
        reply, and normal shutdown settle pending calls and close resources.
      - **+** `does not replay a file operation after its reply is lost`:
        perform the operation once, lose the reply, and assert terminal
        uncertainty without a second operation or false removal report.
      - **+** `supports native temporary directory aliases`:
        macOS system aliases work without accepting user-controlled
        symlinks; Linux uses ordinary absolute directory acquisition.
    - **+** `tests/fence-content-validation.test.ts`
      - **+** `passes captured proposal content to Fence through stdin`:
        replace the original file with an external symlink after capture;
        the initial settings argument is `/dev/stdin`, and a recording
        validator receives the captured content, not the replacement.
      - **+** `preserves configuration inheritance in the validation copy`:
        verify `@base`, template names, absolute paths, relative paths,
        dot-prefixed paths, and Unix backslash-containing filenames. Cover
        escaped/case-varied keys, duplicate matching keys, and a later null;
        match Fence's effective reference without rewriting applied bytes.
      - **+** `changes only the relative inheritance value in validation input`:
        preserve large numeric tokens, unrelated duplicate members, nested
        keys, and string contents; only the effective top-level reference
        is changed. Inputs needing no rewrite reach Fence byte-for-byte.
      - **+** `rejects invalid content and unsupported stdin validation`:
        non-object/invalid JSON and validator errors do not fall back to
        queued paths or allow approval.
      - **+** `validates stdin configuration with the selected native Fence`:
        disposable native acceptance on macOS/Linux checks plain content,
        `@base`, template inheritance and a relative file inheritance case;
        compare native effective results for case-varied/duplicate/null
        inheritance keys and exact large-integer output. Assert actual
        effective values, not only executable invocation.
    - **±** `tests/launcher-restart-loop-subtask4.test.ts`
      - **+** `ends the run after unsafe artifact access or failed cleanup`:
        real applier plus disposable unsafe-directory and post-apply
        cleanup-failure cases; return 1, log the actual outcome, start Pi
        only once, and keep uncertain files for recovery.
      - **+** `does not retry an artifact failure outcome`:
        injected `artifact-failed` must not take the restart or session
        refresh path, even if Pi exited successfully.
      - **=** `runPiFencedWithRestartLoop returns PI exit code when no request is pending`:
        retain normal no-request exit behavior.
      - **=** `runPiFencedWithRestartLoop restarts after applied request`:
        ordinary safe application still restarts.
      - **=** `runPiFencedWithRestartLoop continues after malformed request outcome`:
        an invalid request that was cleaned safely still restarts normally.
- **Implementation notes:**
  - **Interpretations:**
    - Accept both absolute and root-relative spellings of the expected
      root-owned macOS system-alias destinations. Both identify the same
      `/private/tmp` or `/private/var` destination; arbitrary symlink
      resolution remains forbidden.
  - **Tradeoffs:**
    - Retain a newly created backup directory's descriptor in its parent
      worker until shutdown, beyond child-worker readiness. This keeps
      inode-reuse protection without adding a descriptor-release command
      or another lifetime handoff to the private protocol.
