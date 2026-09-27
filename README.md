# Loxi AI Network

**Distributed execution infrastructure for AI agents.**

Loxi AI Network is an experimental runtime for executing AI workloads across independent machines, models, and capabilities.

Its core separation is:

```text
Agent ≠ Model ≠ Worker ≠ Machine
```

Agent orchestration decides **what work should happen**. Loxi provides the execution layer that discovers eligible workers, reserves capacity, dispatches work, and returns results to the originating workflow.

The project is currently a working proof of concept focused on local-first, multi-machine AI execution.

## Why

Agent frameworks can express planning, delegation, tool use, parallel steps, and synthesis, but logical parallelism does not necessarily mean physical parallelism. Multiple agents may still compete for the same model process, GPU, machine, or provider.

Loxi separates workflow logic from physical execution:

```text
                 Agent workflow
                       │
                work + requirements
                       │
                       ▼
                ┌─────────────┐
                │  Loxi Grid  │
                │             │
                │ discovery   │
                │ scheduling  │
                │ leases      │
                └──────┬──────┘
                       │
          ┌────────────┼────────────┐
          ▼            ▼            ▼
      Worker A      Worker B     Worker C
      local LLM     local LLM    tool / MCP
      Machine A     Machine B    Machine C
```

This allows the same agent workflow to use heterogeneous compute and capabilities without hard-coding physical machines into the graph.

Distribution is not assumed to be better for every workload. One of the project's goals is to measure when multiple workers provide a practical advantage over a simpler single-resource execution path.

## What works today

The current implementation includes:

- a Rust scheduler and orchestration protocol;
- worker registration and capability discovery;
- task eligibility, capacity reservation, leases, and signed task tickets;
- local and remote Ollama- and WebLLM-backed workers;
- a LangChain `LoxiChatModel` adapter;
- a LangGraph principal → agents → principal workflow;
- model-directed child delegation with no predefined specialist roles;
- native tool-calling and structured-JSON execution paths;
- bounded parallel child execution;
- explicit child-context selection and isolation;
- distributed `web.search` and MCP-backed `web.fetch` workers;
- cancellation and partial-failure handling;
- execution receipts with queue time, TTFT, duration, token usage, model, worker, finish reason, and status;
- an NDJSON mission trace;
- a Next.js/React/TypeScript UI deployable to Vercel;
- a Chrome/Edge MV3 extension for private Ollama/WebLLM inference and optional network participation;
- automated Node.js and Rust tests using the real Rust grid with mock inference workers.

For the design and execution model, see [Architecture](docs/ARCHITECTURE.md).  
For protocols, limits, workers, testing, and operational details, see [Implementation](docs/IMPLEMENTATION.md).

## Quick start

### Requirements

- Node.js 20.3+
- Rust stable + Cargo
- Ollama for real model execution

Install dependencies and build the grid:

```bash
npm ci
cargo build --manifest-path protocol/Cargo.toml -p loxi-orchestrator
```

Run with mock workers:

```bash
npm run start:mock
```

Run only the public Architect and wait for authenticated extension workers:

```bash
npm run start:architect
```

Run the normal local UI and Architect without publishing this computer's Ollama:

```bash
npm start
```

For an explicit development-only standalone Ollama worker, run:

```bash
npm run start:standalone-worker
```

The UI is available at `http://127.0.0.1:8090`.  
The local Grid listens on `ws://127.0.0.1:3007`.

The UI separates execution mode from principal origin:

- **Local private + local principal**: the page uses Ollama or WebLLM through the
  extension without contacting Architect, Orchestrator, Oracle, or the public pool.
- **Loxi network + local principal**: Ollama or WebLLM decides locally whether to
  delegate bounded independent subtasks to network agents, then synthesizes their
  results locally. The local model is not contributed to the public pool.
- **Loxi network + network principal**: a selected external model acts as the
  principal and may delegate through the public Architect/Orchestrator.

Contributing local Ollama or cached WebLLM capacity is a separate, independent,
opt-in choice controlled from the web UI. The extension popup only connects or
disconnects the worker.

The frontend is organized into Chat, Local models, External agents, and Settings.
The External agents screen uses the aggregate public model catalogue; it does not
expose private worker identities or topology.

Run the project checks:

```bash
npm test
npm run build
```

## Frontend deployment

The web UI lives in `sdk/ai-ui` and is built with Next.js. The repository
includes `vercel.json`, so Vercel can deploy the frontend from the repository
root with:

- install command: `npm ci`
- build command: `npm run build --workspace @loxi/ai-ui`
- output directory: `sdk/ai-ui/out`

For a hosted frontend, set:

```bash
NEXT_PUBLIC_LOXI_API_BASE=https://<loxi-architect-host>
```

On the Loxi Architect host, allow that frontend origin:

```bash
LOXI_AI_ALLOWED_ORIGINS=https://<your-project>.vercel.app \
LOXI_AI_PUBLIC_BASE_URL=https://<loxi-architect-host> \
bash scripts/ai-local.sh --architect-only
```

The TLS reverse proxy must send `/ai/grid` WebSocket traffic to the grid on
`127.0.0.1:3007` and all other traffic to the Architect on `127.0.0.1:8090`.
Ports 3007 and 8090 stay private; end users only connect over port 443.
Templates for Caddy and systemd are available in `deploy/`.

When `NEXT_PUBLIC_LOXI_API_BASE` is not set, the UI uses relative `/ai/*`
requests. That keeps the local `http://127.0.0.1:8090` flow working.

## Multi-machine execution

A worker can run on another computer while keeping its Ollama instance local to that machine.

On a trusted LAN or Tailscale network, start the host with a reachable address:

```bash
LOXI_AI_HOST=<reachable-host-address> bash scripts/ai-local.sh --ollama
```

Then run a worker from another machine:

```bash
cd sdk/ai
npm ci

LOXI_GRID_URL=wss://<host>/ai/grid \
LOXI_WORKER_TOKEN=<token-returned-by-POST-/ai/workers/enroll> \
LOXI_WORKER_ID=ai-<name> \
npm run worker
```

The browser extension performs that enrollment automatically. A standalone
Node worker must first call `POST https://<host>/ai/workers/enroll` with
`{"worker_id":"ai-<name>"}` and use the returned `worker_token`.

The remote worker advertises its capabilities, receives eligible leases, executes against its own local runtime, and streams results back to the Architect.

For the public proof of value, the extension enrolls over HTTPS, receives a
short-lived signed worker token, and authenticates before registration over WSS.
The public pool is intentionally limited and must only receive non-confidential
tasks. Accounts, private pools, revocation lists, durable rate limits, and billing
are not implemented yet.

## Runtime correctness and model quality

Loxi is responsible for routing, scheduling, authorization, execution, correlation, and returning results.

The selected model is responsible for the content of its inference output.

```text
correct distributed execution ≠ correct model answer
```

Infrastructure tests therefore validate execution behavior independently from factual accuracy or reasoning quality. Model/task quality belongs in explicit evaluation suites.

## Current limitations

This is an experimental runtime, not a production distributed-compute network.

Current boundaries include:

- mission and LangGraph state are primarily in memory;
- Architect restart recovery is not yet fully durable;
- public enrollment and limits are in-memory and reset when the Architect restarts;
- model offers are self-reported rather than cryptographically verified;
- model metadata such as verified digests and configured context limits is incomplete;
- persistent conversation history, files, and retrieval are not part of the current core;
- child agents cannot recursively delegate;
- workers do not form a permissionless marketplace;
- billing and monetary settlement are not implemented.

## Near-term direction

The next phase focuses on validating and hardening the execution layer:

1. **Distributed execution evaluation** — compare single-resource and multi-worker workloads with reproducible measurements.
2. **Durable missions** — persist and reconcile `mission_id → step_id → task_id` across restarts.
3. **Secure multi-machine execution** — authenticated workers, access policy, and encrypted transport.
4. **Structured worker offers** — richer model, protocol, capacity, and resource metadata.
5. **Reproducible demos and evals** — publish repeatable scenarios and both positive and negative results.

## Project structure

```text
.
├── protocol/
│   └── crates/
│       ├── loxi-core/
│       ├── loxi-orchestrator/
│       └── loxi-architect-sdk/
├── sdk/
│   ├── ai/
│   ├── ai-ui/
│   └── ai-extension/
├── docs/
│   ├── ARCHITECTURE.md
│   └── IMPLEMENTATION.md
└── scripts/
```

## License

MIT. See [LICENSE](LICENSE).
