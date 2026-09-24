# Implementation

This document describes the current implementation of Loxi AI Network.

For the conceptual model and system boundaries, see [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. Repository layout

```text
protocol/crates/loxi-core
protocol/crates/loxi-orchestrator
protocol/crates/loxi-architect-sdk

sdk/ai
sdk/ai-ui
sdk/ai-extension

scripts
```

### `loxi-core`

Shared protocol messages, task requirements, node specifications, and selection primitives.

### `loxi-orchestrator`

Node registry, scheduler, task lifecycle, leases, tickets, capacity management, cancellation, and WebSocket relay.

### `loxi-architect-sdk`

Generic server infrastructure used by an Architect to connect higher-level workflows to the Grid.

### `sdk/ai`

AI-specific runtime including the Architect integration, Ollama workers, distributed tools, LangChain/LangGraph orchestration, mission handling, and HTTP/NDJSON interfaces.

### `sdk/ai-ui`

React/TypeScript interface for running and inspecting missions.

### `sdk/ai-extension`

Chrome/Edge MV3 worker that exposes another machine's local Ollama runtime through the Grid.

## 2. Worker discovery and scheduling

Workers register `NodeSpec` data with the Grid and advertise capabilities.

Tasks provide `required_capabilities`. Eligibility requires the worker to satisfy every required capability. Cache affinities remain preferences rather than hard requirements.

`DiscoverNodes` exposes registered node specifications so the Architect can derive live offers without embedding individual worker addresses in the agent layer.

Selection and reservation remain generic infrastructure behavior rather than AI-specific branches.

Queued work can be cancelled by the authority that owns the task. Running workers release capacity through terminal results.

## 3. AI orchestration

The current supervisor is a compiled LangGraph `StateGraph` with the primary loop:

```text
principal → ToolNode agents → principal
```

The principal can answer directly or emit `spawn_agent` calls.

There are no fixed agent roles or task templates. The principal model chooses delegation objectives and optional execution requirements.

`ToolNode` executes independent calls concurrently and returns correlated `ToolMessage` objects to the graph.

Resource ceilings currently bound execution rather than prescribing how many agents must exist:

- maximum 6 child delegations;
- maximum 3 concurrent child calls per batch;
- maximum 4 delegation rounds;
- one forced final turn after the delegation budget.

## 4. LoxiChatModel

`LoxiChatModel` is the LangChain model adapter used by both principal and child invocations.

It translates canonical LangChain messages and tool calls into the Loxi execution path:

```text
LangChain messages
      │
      ▼
 LoxiChatModel
      │
      ▼
Architect.executeTask
      │
      ▼
 RequestLease
      │
      ▼
   Loxi Grid
```

There is no separate direct LangGraph-to-Ollama inference path.

This keeps the agent graph independent from the physical provider selected by the Grid.

## 5. Delegation contract

The principal's `spawn_agent` arguments require an objective and can additionally specify context, model, required capabilities, expected result, and source references supported by the current contract.

The complete batch is validated before dispatch.

Invalid model names, capabilities, source references, malformed calls, or truncated decisions do not execute.

A rejected delegation is returned to the principal as correction data. One correction is allowed within the existing mission round budget; repeated invalid decisions terminate rather than silently modifying requirements.

## 6. Native tools and structured JSON

The runtime supports two model control protocols.

### Native tools

Models advertising native tool support receive the `spawn_agent` tool schema and use assistant/tool message history.

Native tool call IDs are preserved when available.

### Structured JSON

Models without native tools receive a constrained response shape:

```json
{
  "tasks": [],
  "answer": ""
}
```

Non-empty `tasks` represent delegation. An empty task list requires a non-empty final answer.

The adapter normalizes structured decisions into the same canonical tool-call path used by native models.

For providers using the JSON protocol, canonical tool history is projected into provider-compatible messages without changing the underlying graph history.

### Automatic protocol mode

Automatic mode chooses a protocol based on live model capabilities.

If the first native turn is empty or represents a tool request as plain text, the runtime can retry once through the JSON protocol. The retry consumes an existing delegation round.

Explicit tool mode does not silently change protocol.

## 7. Context selection

The mission exposes selectable user-message references such as `user-1`, `user-2`, and so on.

`context_refs` selects exact user-message content for a child task.

Behavior:

- omitted `context_refs`: no source messages are attached;
- `[]`: explicitly select no source messages;
- unknown reference: reject the full delegation batch;
- system and assistant messages: excluded from the source catalog.

The resolved context is included in the execution trace and visible in agent step information.

The separate `context` field remains additional model-written data.

The current contract supports text messages, not files or embeddings.

## 8. Agent lifecycle and result joining

Each spawned agent receives a unique mission-local `agent_id` and `parent_id`.

Independent child calls execute as Grid tasks. Successful and failed outcomes both return to the principal.

A failed child does not discard successful sibling results.

After a child batch completes, results are inserted into principal history and the principal runs again. Child models do not need a separate "send result back" action.

Identical later requests for an already-completed child can reuse the stored result during the current in-memory mission. A completely reused batch forces the following principal turn to finalize rather than opening another equivalent delegation cycle.

Children currently cannot recursively spawn additional agents or receive follow-up messages.

## 9. Distributed tools

The current runtime exposes two non-model capabilities.

### `web.search`

A search worker uses DuckDuckGo to discover public sources and returns structured title, URL, and snippet candidates.

### `web.fetch`

A fetch worker uses the official MCP Fetch server to retrieve selected public HTTP(S) pages and return Markdown.

Loopback and private-network destinations are rejected before MCP execution.

Search and fetch are independent Grid tasks and can execute on different machines.

The principal sees these tools only while a compatible worker is registered.

## 10. Ollama workers

Inference workers call an Ollama instance local to the worker machine.

A remote Loxi worker therefore does not require its Ollama server to be exposed to the Grid host.

Workers advertise model/protocol capability labels and can provide the same model from multiple nodes.

Current offers are self-reported. Verified model digests and configured context limits are not yet represented as structured, trusted offers.

## 11. Browser-extension worker

The MV3 extension provides another worker path without requiring the full SDK to run manually on that machine.

It uses an offscreen document, connects to the configured Grid address, and calls the local Ollama runtime.

The current extension is intended for trusted-network usage.

## 12. Transport and task authorization

Before delivering prompt data, the Architect validates signed task information including:

- RS256 signature;
- issuer;
- expiration;
- task audience;
- exclusive claims.

Worker inference events are sequenced on the direct data plane.

A terminal `SubmitSolution` releases Grid capacity.

Accepted completion is recorded synchronously before asynchronous relay/release work, which prevents a disconnect after completion from causing already-completed work to be assigned again.

The idle-pool release path checks the node registry under the scheduler lock so disconnected nodes are not reinserted into the available pool.

Current network transport is not designed for an untrusted public Internet deployment. Worker identity, access policy, and TLS/WSS remain future work.

## 13. Mission state and recovery

Each model turn and child execution carries `mission_id` and `step_id` metadata linking workflow activity to Grid tasks.

The scheduler has task-level recovery behavior, but the higher-level mission and LangGraph state are primarily in memory.

Therefore a running Architect process cannot yet provide full reconnect-safe mission recovery after restart.

The intended future durable relationship is:

```text
mission_id → step_id → task_id
```

so restart reconciliation can distinguish completed, running, failed, and missing work before deciding whether a retry is necessary.

## 14. Budgets and limits

The current AI runtime uses bounded resource limits.

Relevant limits documented by the implementation include:

- 6 child delegations per mission;
- 3 parallel child calls per batch;
- 4 delegation rounds plus a final turn;
- objective length limit of 2,000 characters;
- context length limit of 16,384 characters;
- up to 8 capability labels;
- 256 KiB HTTP request limit;
- 32 active/queued Grid tasks;
- 8 active missions;
- 180 second overall mission deadline;
- 95 second task deadline;
- 90 second local Ollama inference timeout.

Web fetch responses are bounded to preserve model context space.

These limits are safeguards and prototype constraints, not a statement about an ideal production configuration.

## 15. Events and observability

The NDJSON trace exposes mission and execution events including mission lifecycle, dynamically created steps, child status, protocol changes, rejected delegations, returned results, and terminal mission state.

The UI renders dynamic steps, selected models/providers, context, results, failures, and execution receipts.

Every terminal task produces a receipt with operational metadata including:

- execution ID;
- mission ID;
- model;
- worker;
- queue time;
- time to first token;
- total duration;
- token usage;
- output size;
- finish reason;
- error status.

Prompts and generated text are deliberately not duplicated into execution receipts.

Recent records are persisted locally under `sdk/ai/.local/` and exposed through the local AI service.

## 16. Local development

### Requirements

- Node.js 20.3+
- Rust stable + Cargo
- Ollama for real inference
- `uvx` when the MCP fetch worker is enabled

### Install

From the repository root:

```bash
npm ci
cargo build --manifest-path protocol/Cargo.toml -p loxi-orchestrator
```

### Mock stack

```bash
bash scripts/ai-local.sh --mock
```

or:

```bash
npm run start:mock
```

### Ollama stack

```bash
bash scripts/ai-local.sh --ollama
```

or:

```bash
npm start
```

The local launcher binds loopback by default.

### Remote worker

For trusted LAN/Tailscale testing, start the host with a reachable address:

```bash
LOXI_AI_HOST=<reachable-host-address> bash scripts/ai-local.sh --ollama
```

Then run an inference worker on another machine:

```bash
cd sdk/ai
npm ci
LOXI_GRID_URL=ws://<host>:3007 LOXI_WORKER_ID=ai-<name> npm run worker
```

Run a fetch worker:

```bash
LOXI_GRID_URL=ws://<host>:3007 npm run worker -- --web
```

Run a search worker:

```bash
LOXI_GRID_URL=ws://<host>:3007 npm run worker -- --search
```

## 17. Testing

From the repository root:

```bash
npm test
npm run build
```

The root test command runs the Rust tests, builds the Grid, runs the AI worker tests, and runs extension tests.

Automated AI tests use mock inference with the real Rust orchestrator, allowing the runtime to test scheduling and protocol behavior without loading model weights.

Coverage includes:

- native and structured control flows;
- model-directed child creation;
- parallel and sequential execution;
- one-provider capacity behavior;
- invalid requests;
- context selection;
- budgets;
- failed children;
- cancellation;
- ticket checks;
- model selection;
- automatic protocol fallback;
- Ollama tool/schema handling.

Model-answer quality is intentionally outside these infrastructure tests and should be evaluated separately.

## 18. Current implementation boundaries

Not currently implemented:

- durable LangGraph mission persistence;
- reconnect-safe full mission replay;
- public-network worker authentication;
- TLS/WSS trust boundaries;
- verified model identities/digests;
- persistent conversation history;
- files and embeddings;
- RAG;
- arbitrary external tools beyond the current controlled web capabilities;
- recursive child delegation;
- monetary settlement or verified billing.

These are explicit prototype boundaries rather than implied production features.
