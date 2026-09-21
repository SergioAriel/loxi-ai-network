# Loxi AI: model-directed delegation

The model decides whether to answer directly or delegate work. There are no fixed
specialists. The Architect validates calls, dispatches independent child tasks
through the real Loxi grid, and returns their results to the main model.
LangChain/LangGraph orchestration lives in its own `orchestration/` folder; see
[the module documentation](orchestration/README.md).

## Start

From the repository root:

```sh
bash scripts/ai-local.sh --ollama
# Development without model weights:
bash scripts/ai-local.sh --mock
```

The stack also starts a distributed `web.fetch` worker backed by the official
MCP Fetch server (`uvx mcp-server-fetch`). Install `uv`, or set
`LOXI_WEB_FETCH=0` to disable it. The principal sees `web_fetch` only while a
matching worker is registered. Public HTTP(S) URLs are accepted; loopback and
private network destinations are rejected before MCP execution.

A separate `web.search` worker uses DuckDuckGo to discover sources without an
API key. Set `LOXI_WEB_SEARCH=0` to disable it. Search returns structured titles,
URLs and snippets; the principal can then call `web_fetch` to inspect a selected
source. Search and fetch are separate Loxi leases and therefore may run on
different computers.

Open http://127.0.0.1:8090. The UI offers direct chat or model-directed delegation,
with Automatic, Tools or Structured JSON protocols. The launcher uses the Codex
Node runtime when available, or LOXI_NODE_BIN / system Node. The isolated grid
uses port 3007. Ctrl+C stops the stack. RSA keys and grid
persistence are in ignored sdk/ai/.local/. Ollama is already installed on the
development machine with one small qwen3:0.6b model; the launcher never pulls weights.
The launcher binds loopback by default. To accept a worker on another computer
(Tailscale/LAN, trusted network only), run it with your reachable address:

```sh
LOXI_AI_HOST=<tu-IP-tailnet-o-LAN> bash scripts/ai-local.sh --ollama
```

That binds the grid and the Architect data plane to all interfaces and advertises
`LOXI_AI_HOST` in lease assignments, so the remote worker can claim tasks.
Traffic is plain `ws://` with no worker authentication yet: only expose these
ports to someone you trust, and regenerate `sdk/ai/.local/*.pem` after the test.

## Two delegation protocols

**Tools:** models advertising native tools receive spawn_agent with a JSON
argument schema. The model may request zero, one or several independent agents.
The Architect validates the entire batch and dispatches it. Completed results are
returned as tool messages to the main model, which can answer or delegate again.

**Structured JSON:** models without tools receive a response schema and instructions
to emit { tasks, answer }. Nonempty tasks request agents; empty tasks require a
nonempty final answer. The adapter normalizes these decisions into the same
LangChain tool calls used by native tools, and projects tool results into user
messages for JSON-only providers. The canonical graph history is preserved.
Generation schemas use a conservative subset supported by Ollama; runtime
validation separately enforces sizes, allowed fields, models and limits.

Automatic uses native tools if the selected model offers them, otherwise JSON.
If the first native turn is empty or writes a tool request as text, Automatic retries once
with JSON and emits protocol_changed. Explicit Tools does not silently change
protocol. Malformed calls, unavailable models or unmet requirements fail clearly
without dispatching invalid work. Native tool quality depends on the model.

The generic DiscoverNodes / NodesFound protocol supplies live registered worker
capabilities. Model-specific ai.tools:<name> and ai.json:<name> labels ensure that
the scheduler selects a provider supporting the requested protocol. Offers are
self-reported and remain provisional model names, not verified weight identities.

## Request / delegation shape

POST /ai/missions accepts model, messages, max_output_tokens, delegation_mode
(auto, tools or json), allowed_models and share_context. `allowed_models`
restricts the models that the principal may assign to child agents; omitting it
allows every live model. `share_context: false` removes user-message references
from the delegation contract. Caller messages are text only. The model's spawn_agent
arguments require only objective. The Architect defaults model to the principal model, context to an empty string and required_capabilities to []. Optional fields remain available:

```json
{
  "objective": "Review the cost estimate",
  "context": "Only the facts needed for this task",
  "model": "an-offered-model-name",
  "required_capabilities": ["ai.chat"]
}
```

context_refs selects exact user-message content by mission-local IDs (user-1,
user-2, etc.). The Architect resolves only user messages from the current request;
unknown IDs reject the entire batch before dispatch. If omitted, no source messages are attached. An explicit [] attaches no source messages.
context remains additional model-written information. System and assistant messages
are never included in the source catalog. Source content is delivered as data.
This prototype supports messages only, not files or embeddings. When extending it
across providers, source selection must respect the user's sharing permissions.

Agent step cards display the resolved context alongside the generated response.
The UI exposes Automatic or manual model policy and an explicit context-sharing
control; the principal model is selected independently from the child model policy.
Delivering complete source data does not guarantee reasoning or numerical accuracy;
completed means execution ended, not that the task's answer was verified.
They have no tools and cannot recursively delegate. Another offered model can be
selected by name; one local model can execute all tasks sequentially.

The NDJSON trace emits mission_started, dynamic step_created, subtask status/text,
optional protocol_changed (empty or text-only native tool output retries JSON once in auto mode), and mission_completed / mission_failed / mission_cancelled.
Only a validated final answer appears in the main response; intermediate model
text and JSON are visible in expandable step cards. Main turns are buffered until
the Architect knows whether they contain tool requests or a final answer.

## Budgets and cancellation

At most 6 child delegations, 3 parallel calls per batch, 4 delegation rounds and
one final turn. The native-to-JSON retry counts toward the round limit. The UI
requests 1024 tokens per model turn; child output and main decisions use at least
512 tokens to fit
valid calls/JSON. Plain text truncated by the model remains visible as a partial
result, while truncated JSON and tool calls are rejected. Web reads return at most
6000 characters (4000 by default) to leave synthesis space in small context windows.
Objective limit 2000 characters, context 16384,
8 capability labels, 256 KiB HTTP request limit, 32 active/queued grid tasks and
8 missions. Overall mission deadline: 180 seconds; each task: 95 seconds; local
Ollama inference: 90 seconds. Cancelling or failing a mission aborts active/queued
children. A length-truncated main decision fails rather than executing partial data.

## Install / test

Requires Node 20.3+ and Rust/Cargo:

```sh
cd sdk/ai
npm ci
cargo build --manifest-path ../../protocol/Cargo.toml -p loxi-orchestrator
npm test
```

Automated tests load no weights: isolated real Rust grid + mock workers cover both
protocols, parallel/one-provider execution, ticket checks and cancellation. Unit
tests cover cross-model selection, context return, malformed input, failed agents,
budgets and automatic fallback. HTTP tests verify Ollama tool/schema handling.

Independent worker: LOXI_GRID_URL=ws://127.0.0.1:3007 npm run worker (or -- --mock).
On a second computer pointing at a shared host (its own Ollama stays on its own
loopback, never exposed; needs Node 20.3+):

```sh
cd sdk/ai          # or the 4-file bundle: package.json + src/worker.mjs + src/grid.mjs + src/index.mjs
npm ci
ollama pull qwen3:0.6b   # same model name, or the Architect must request theirs
LOXI_GRID_URL=ws://<HOST-del-anfitrion>:3007 LOXI_WORKER_ID=ai-<nombre> npm run worker
```

To offer web inspection instead of Ollama, run
`LOXI_GRID_URL=ws://<HOST>:3007 npm run worker -- --web`. This mode needs `uvx`
in `PATH` and does not need Ollama.

To offer search instead, run
`LOXI_GRID_URL=ws://<HOST>:3007 npm run worker -- --search`.

The remote worker announces its `ai.model:<name>` capabilities, receives a signed
lease with the Architect address, connects back, runs inference against its local
Ollama and streams the result. Validate connectivity first with `-- --mock`
before spending inference. No WebGPU or browser needed on this path.

Browser-extension worker (no tabs, no SDK install): see `../ai-extension/`.
Same protocol over an offscreen document against the local Ollama; only needs
the host grid URL. Chrome/Edge MV3.
The local launcher binds loopback. Network addressing, TLS and provider/user
identity are still required for deployment across computers or a public marketplace.
Files, RAG, vision, arbitrary tools beyond public web search/fetch, recursive delegation, conversation persistence,
reconnect-safe replay and verified billing remain future work.

## Execution records

Every terminal task produces a receipt with execution and mission IDs, model,
worker, queue time, time to first token, total duration, token usage, output size,
finish reason and error status. Prompts and generated text are deliberately not
copied into the receipt. The local host appends receipts to
`sdk/ai/.local/executions.ndjson`; `GET /ai/executions?limit=50` returns recent
records and the current mission renders each receipt inside its expandable step.
`GET /ai/models` returns an aggregate model catalogue with provider count,
currently free slots and structured/tool support without exposing the node list.

## Invalid delegation recovery

Before dispatch the Architect validates the entire request. Invalid arguments,
unknown source references or unavailable capabilities emit delegation_rejected.
The principal receives the rejection reason and rejected request as correction
data; the tool schema exposes allowed models, capabilities and source IDs. One correction is allowed per mission and consumes
an existing round; repeated failure terminates without dispatching invalid tasks.
The UI marks the request rejected separately from inference completion.
After a successful child batch, the Architect inserts results into principal
history, emits results_returned and runs the next principal turn. Child agents
need no separate send-back tool. This loop is in memory; durable return/retry
across an Architect restart is not yet supported.

Structured decisions now request {tasks, answer}, without the redundant action
field. Nonempty tasks are a delegation even if answer contains a planning note;
that note is not emitted as the final answer. Empty tasks require a nonempty final
answer. Legacy explicit action is accepted only when consistent with tasks.
Model names and capability values in the generation schema are restricted to live
offers. Runtime validation still rejects unknown requirements rather than dropping
them. Returned model context contains agent/step IDs, objective, status and result/error;
full provider/usage metadata stays in the event trace.

## Agent coordination

Each spawned agent has a mission-local lifecycle with a unique agent_id, parent_id,
objective, optional expected_result, status and result/error. Agents receive only
explicit context and have isolated message histories. No global prompt is inherited.
The Architect joins each independent batch automatically, returns successful and
failed outcomes to the principal, and enters a synthesis turn with the original
request and real outcomes. Native tool call IDs are retained when provided. The
legacy delegate_task name remains accepted for older workers/tests.

Identical later requests for an already completed task reuse that agent's result;
new context, requirements or expected results constitute a different request.
If an entire batch was already completed, the next principal turn must finalize;
JSON generation constrains tasks to []. Resource limits remain safeguards rather
than fixed agent counts. New objectives still come exclusively from the principal.
Events expose mission_phase, agent_started, agent_finished and agent_reused.
Provider allocation remains Loxi's responsibility. Agent identity is independent
of worker identity. Histories/state remain in memory and agents cannot recursively
spawn or receive follow-up messages in this version.
