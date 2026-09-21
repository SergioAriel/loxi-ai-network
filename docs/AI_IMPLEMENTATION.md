# AI domain (`loxi-ai`)

## Shared infrastructure

Workers advertise capabilities; tasks require all required_capabilities. Cache
affinities remain preferences. Eligibility, score selection and reservation work
without AI-specific domain branches. Search covers the full idle heap (O(n log n)).
Missing capability fields deserialize to empty lists for older Loxi clients.
CancelTask is authority-owned; queued work is removed and running workers release
capacity through a terminal result. DiscoverNodes returns registered NodeSpecs,
so Architects can derive offers without knowing individual worker addresses.

## Model-directed agent loop

`sdk/ai/orchestration/` contains the LangChain/LangGraph supervisor, Loxi model
adapter and spawn_agent contract/runtime validation. `src/missions.mjs` is a
compatibility export only. There are no fixed agent roles or tasks. The principal model chooses objectives, selected context,
requested model and required capabilities. The Architect checks the complete batch
against live offers and budgets, submits child RequestLease messages to Loxi and
returns results to the main model. Delegation accepts optional context_refs to
mission-local user-message IDs. The Architect attaches exact referenced content;
when omitted no source is attached, while [] selects no messages.
Unknown references reject the batch. The resolved context is included in the trace
and visible in agent cards. System/assistant history is excluded from the catalog.
Files, embeddings, semantic checks and calculation tools are not implemented. Public discovery and reading are exposed as
`web_search` and `web_fetch`. The Architect leases every request through Loxi to a matching `web.search` or `web.fetch`
worker. Search returns structured source candidates; fetch executes MCP Fetch and returns Markdown to the principal before
synthesis. Each model turn and child execution is a grid
task, with mission_id and step_id metadata linking assignments/results.

Native tool models use tools and assistant/tool message history. Non-tool models
use validated {tasks, answer} JSON responses normalized to canonical tool calls. Automatic protocol selection
uses model-specific capability labels; an empty first native response can retry
once via JSON (also when tool requests appear as plain text). Malformed requests never execute and invalid/truncated decisions
fail explicitly. Children cannot delegate or use external tools. The principal can request only validated public HTTP(S)
pages; filesystem access and arbitrary network actions are unavailable.

The UI shows dynamically created steps, models, providers and results. Only final
answers are forwarded to the primary response. Agent count is bounded at six,
parallel batches at three, delegation rounds at four plus a forced final turn.
Cancellation aborts sibling work. Individual agent failures return to the principal
alongside successful outcomes. State is in memory.

## Transport and recovery

The Architect verifies RS256 signatures, issuer, expiration, task audience and
exclusive claims before delivering prompt data. Worker inference events are
sequenced on the direct data plane; terminal SubmitSolution releases grid slots.
Ollama tool calls and finish reasons are preserved. Recovery sends immediate leases.
Accepted completion is marked synchronously before asynchronous relay/release,
preventing a disconnect from reassigning already-completed work. Idle-pool release
checks the node registry under the scheduler lock so disconnected nodes do not
re-enter the pool. Per-task callbacks capture their cancellation controller.

## Local validation and scope

One installed qwen3:0.6b model keeps real smoke tests inexpensive. Automated tests
use mock inference with an actual Rust orchestrator. They validate native/JSON
control flows, model-directed children, parallel and sequential execution, invalid
requests, budgets, context aggregation and failure/cancellation. A different model
can be selected via an offered name; verified digests and configured context limits
are not yet represented by structured offers.

Next: authenticated identities and access policies; multi-machine addresses/TLS;
verified model offers and shared resource reservations; persistent histories and
reconnect-safe replay; documents/retrieval with compatible embedding configurations;
additional controlled tools; verified usage before monetary settlement.

Agent orchestration now distinguishes planning, execution and synthesis. Every
agent has a unique ID and mission parent; selected context is explicit and isolated.
Successful and failed child outcomes return to the principal automatically. A failed
child no longer discards sibling outcomes. Identical later completed requests reuse
results; an entirely reused batch forces a final synthesis turn within the existing
resource budget. Native call IDs are correlated when supplied. This is an in-memory
batch-and-join interface, not durable conversations or recursive spawning.

## LangChain/LangGraph integration

The supervisor is a compiled StateGraph: principal -> ToolNode agents -> principal,
ending on a final answer. ToolNode executes independent calls concurrently and
returns correlated ToolMessages in call order. All model invocations (principal
and child) use LoxiChatModel, backed by Architect.executeTask and RequestLease;
there is no direct framework-to-Ollama inference path. The full canonical message
history is retained between turns; native and JSON-only providers are two wire
projections of that same history. The whole batch is validated before ToolNode
can dispatch anything. Existing HTTP/NDJSON and worker protocols remain compatible.

The default principal role is brief. Parameter descriptions, offered model/capability
enums and source IDs live in the tool schema. Resource ceilings remain six child
executions, three concurrent calls and four delegation rounds plus the final turn;
they do not prescribe tasks or agent counts. Reused tool call IDs are rejected
rather than allowing ToolNode to skip a new task silently. Persistence, arbitrary
agent messaging and recursive delegation are still outside this implementation.
