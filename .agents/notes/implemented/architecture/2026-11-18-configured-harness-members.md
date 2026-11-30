# Agent Note: Configured Harness members use official child lifecycles

Status: implemented

English | [中文](2026-11-18-configured-harness-members.zh.md)

## Problem

Reusable roles need an explicit Harness, model, selection description, and task requirements. Independent background processes would hide their identity, completion, and cancellation from DSH's child catalog and Agent Teams. The root router's pre-step rejection ends a native leg without a normal completed model step; official subagents interpret that outcome as a refusal.

## Decision

Templates are shared across sessions, so a delegation request does not grant permission to edit the catalog. Template writes require a root caller and DSH approval; version checks reject stale edits, including those queued by an open settings page. The management tools are discoverable without any configured roles so adding the first template does not require a dummy member.

`ConfiguredMembers` registers one continuable backend through the official activation service. Team leads create roster members through `spawnTeammate`; other callers create direct official children. Official services own admission, persistence, completion notification, interruption, teardown, and cold continuation. The existing [root router](2026-09-10-federated-harness-runtime.md) and official delegation tools remain separate.

The child records its role and delegation policy in its first ordinary task message. Resume reconstructs that snapshot after the child's own descriptor, not from later template edits or inherited history. A per-parent launch lock binds preparation to the exact snapshot. DSH members select a normal provider; native members register a child-scoped LLM adapter. Both use `agent.model.select()` before step preparation. Request-time route replacement violates the released official loop's fixed-selection check. The DSH selection carries effort only for DSH members; an external member’s native Harness receives the captured effort. The original next-turn enqueue is the recovery record if step preparation fails before the task reaches the transcript.

The launch limit applies per template and live team root. In-flight reservations cover preparation before an Agent is visible; published members count while their turn runs or their next-turn inbox has queued work. Overlapping reservation and publication count once. This admission check governs new instances, not follow-up messages. The shared `interrupt_team_member` registration is independent of scoped native tools that can share a name but differ in arguments. It checks the direct configured parent and delegates interruption to the official service with ancestor authority.

The client projection also derives the member's Harness from that first-task snapshot after its official descriptor. Sidecar selection alone cannot label a replayed child. Member-adapter answers retain that route rather than treating their synthetic provider id as DSH; projection cache version 5 replays existing logs without rewriting them.

One native turn becomes one ordinary official model step. The adapter preserves assistant text, usage, native execution metadata, the actual prompt additions, and the tool manifest in replay state. Request additions are captured before native work and retained on failure or cancellation. Native tools never become executable DSH tool-call blocks, so the official loop cannot repeat their side effects. Automatic model retries are disabled for this adapter. Native intermediate tools are not separate live cards.

Delegation is off by default. Configured-member tools enforce the captured policy and depth limit; local child creation checks the same parent policy before the initial task executes. Native Codex multi-agent and Claude Agent/Task tools are disabled even when DSH-controlled recursion is allowed. This policy is not filesystem isolation: native tools use the child's effective DSH permissions. ZCode members pass their model through the per-turn `modelSelection` and are created and resumed without ZCode's `Agent` and `Task` tools (`toolDenylist`); a remaining ZCode ask for them is denied. ACP members receive their model through the session configuration; ACP has no way to remove a product's own subagent tool, so a member refuses a launch when the product asks permission for it, and a product that starts one without asking is not stopped. That weaker guarantee was accepted for ACP members.

Role ids remain authoritative; a unique exact display name is only a convenience lookup, and duplicate names fail rather than selecting arbitrarily. DSH ownership does not determine the native execution identity. The child prompt and spawn result expose the configured Harness/model separately from execution evidence. The read-only skill loader is excluded from blanket effectful review, not from downstream permission checks. Only user settings pin a member's permission mode before its first turn. Automatic approval switches that member to the existing workspace-confined reviewer; absent a saved mode, official delegation remains unchanged. Model-callable template edits cannot set a permission mode. Workflow skills are published through the same DSH registry and managed native files. The lead owns project-note curation so concurrent members do not turn shared knowledge into per-task logs.

`task-only` captures a stricter policy in the instance’s own launch task instead of editing the template. Fresh official context only controls inheritance; workspace instruction producers and prompt sections run independently. The plugin therefore rebuilds requests at the LLM dispatch boundary from a versioned minimal instruction and the child’s own logged explicit text. It never forwards the assembled prompt, tool list, or provider replay state. The filtered request is retained in assistant stream replay data. Resume uses the child’s own descriptor and launch task; the ordinary model route and all auxiliary calls cannot bypass this policy. An external Harness CLI can read its own global and project settings, so its `task-only` launches are rejected rather than approximated with another working directory.

## Alternatives considered

**Use the root pre-step router for members.** Its rejected turn prevents duplicate DSH generation but does not provide the normal completed turn the official continuation owner requires.

**Own child processes and synthesize roster or completion events.** That creates a second lifecycle authority and bypasses official continuation, cancellation, and persistence rules.

**Execute native tool calls again through the ordinary loop.** Native Harnesses already perform those calls. Emitting executable tool-call blocks duplicates effects rather than merely displaying activity.

**Apply the current role template on every resume.** A settings edit would silently change an existing member's model, requirements, or delegation policy. The logged launch snapshot preserves its original assignment.

## Consequences

The plugin requires the official activation and Agent model-selection APIs verified against DSH 0.2.2-rc.1. Its structural service adapter follows those public methods without patching runtime internals. Team descriptors can retain inherited option fields; the durable model selection and request header identify the executed model. Nested configured children do not claim a second Team lead identity.

The offline official-runtime scenario uses scripted models for DSH, Codex, and Claude. It checks roster membership, completed outcomes, parent notifications, cold resume with unchanged requirements, output pagination, foreign-output rejection, and default recursion rejection. Provider protocol tests check native delegation disablement; bridge tests check automatic tool publication and owning cancellation signals. Live native model behavior and the running desktop UI are not accepted by these offline checks.
