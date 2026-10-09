# Task: Run approved commands outside Fence
- **Task Identifier:** 2026-10-08-outside-commands
- **Scope:** Add an end-to-end path for configured, approved Pi `bash`
  requests to run outside Fence while Pi and its extensions remain
  fenced. Deliver command execution and reusable approvals together in
  one independently usable release. Include a launcher-managed outside
  broker, communication from fenced Pi, external configuration approval,
  protected permission storage, matching, lifetimes, revocation, output
  delivery, exit status, cancellation, timeouts, and lifecycle cleanup.
  Include automated tests, Fence integration checks, configuration, and
  operating documentation. Built-in file-tool routing, local and remote
  MCP integration, and broker-managed OAuth are outside this task.
- **Motivation:** Some commands need access that Fence denies. Users need
  to authorize repeated outside execution without running all of Pi
  unfenced, broadening the whole sandbox's permissions, or confirming
  every matching invocation. The existing external configuration flow
  provides a place for human approval outside Pi.
- **Scenario:**
  The user requests an outside-command permission through
  `/configure-fence`, chooses forever or session lifetime, and confirms
  the proposed configuration outside Pi during the restart handoff.
  Later, a matching `bash` request runs through the outside broker without
  another confirmation. Its complete shell text, including any pipeline
  or command chain, is passed unchanged to the existing shell. Pi receives
  the command's output and exit status while remaining fenced.

  The session permission configuration survives automatic restarts and
  conversation switches inside Pi. After leaving the launcher, the user
  can restore it with `-c` or `--continue` in the same startup directory
  and selected Fence preset. A fresh non-continue launch starts without
  restored session permissions; continuing that fresh run must not revive
  older grants, even when its session permission configuration is empty.
- **Glossary:**
  - **Outside-command permission:** An externally approved rule allowing
    matching complete shell requests to run outside Fence.
    - A match authorizes the whole request, not only one executable or
      pipeline stage within it.
    - Its lifetime is either forever or session.
  - **Session permission configuration:** The session-lifetime
    outside-command permissions retained for launcher continuation.
    - It is independent of Pi conversation files and identifiers.
    - An empty configuration is a valid continuation state.

  ```mermaid
  flowchart LR
    subgraph permissions[Outside-command permissions]
      forever[Forever permissions]
      session[Session permission configuration]
      request[Complete shell request]
      forever -->|can authorize| request
      session -->|can authorize| request
    end
    subgraph execution[Outside execution]
      shell[Existing shell]
    end
    request -->|passed unchanged when approved| shell
  ```

- **Constraints:**
  - Ordinary Pi and extension execution remains sandboxed. Do not move
    arbitrary extension callbacks outside Fence.
  - The broker enforces authorization from protected, externally
    approved configuration. Sandboxed clients cannot grant themselves
    permission by creating or changing rules or by asserting approval.
  - Routing and authorization remain distinct responsibilities. Selecting
    the outside route is not itself proof of permission.
  - Preserve the existing external configuration-apply flow and normal
    self-protection. An approved outside command is not constrained by
    Fence's protections for Pi, its configuration, or its control plane.
  - Do not implement a shell interpreter, rewrite pipelines for selective
    outside execution, or add command-specific process-target checks.
  - Permission lifetime and continuation-directory selection do not
    restrict an outside command's filesystem, network, or process access.
    Mutable scripts and dependencies can change what matching text does.
  - Do not automatically replay outside an operation that already
    started and failed. A saved approval does not make repetition safe.
  - Failure, timeout, or cancellation does not imply rollback of side
    effects or prove that all descendant processes have stopped.
  - Coordinated parallel `-c` continuation in multiple terminals is not
    a target use case; do not claim Pi prevents it.
- **Analysis:**
  - Deliver execution and reusable approvals in one task because the
    initial usable flow depends on externally configured permissions.
  - Reuse `/configure-fence` proposal generation, external approval,
    configuration updating, and restart rather than adding a separate
    approval channel or patching mechanism.
  - Keep Fence configuration validation and broker permission validation
    separate because the shared update mechanism serves different policies.
  - Configure forever and session permissions through that same flow so
    that matching invocations need no further confirmation.
  - Keep forever permissions saved until revoked; clearing session
    permissions on a fresh launch must not clear forever permissions.
  - Match complete `bash` request text, with optional wildcards, because
    the existing shell owns pipelines, redirections, and command chains.
  - Route matching approved requests automatically from the existing
    `bash` tool to the broker, without introducing a separate command tool.
  - Treat wildcard matches as approval for all matched shell text,
    including shell operators and additional commands.
  - Preserve session permissions across automatic launcher restarts and
    in-Pi `/fork` and `/resume` so that conversation navigation does not
    change the active permission configuration.
  - Restore the most recent launcher permission configuration on `-c` or
    `--continue` for the same startup directory and selected Fence preset,
    independently of the conversation that Pi resumes.
  - Start a fresh non-continue launch without restored session permissions
    and retain that state for later continuation, including an empty
    configuration, so that older grants are not resurrected.
