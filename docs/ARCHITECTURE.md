# Architecture

This document describes the architectural model behind Loxi AI Network.

The implementation is intentionally split between **agent orchestration** and **distributed execution**. The distinction is the central design property of the system.

```text
Agent ≠ Model ≠ Worker ≠ Machine
```

## 1. Separation of concerns

### Agent

An agent is a logical participant in a mission.

It has an objective, lifecycle, selected context, and result or failure state. An agent does not represent a physical computer and does not own a model process.

### Model

A model is an inference capability requested by the workflow.

A model name may be offered by one or more workers. Model identity and worker identity are deliberately separate.

### Worker

A worker is a process that exposes one or more capabilities to the Grid.

Current workers can provide model inference, web search, or web fetch. The protocol is capability-oriented rather than tied exclusively to language models.

### Machine

A machine is the physical host on which a worker executes.

One machine may run multiple workers, and the same capability may be available on multiple machines.

Keeping these concepts separate makes it possible for a workflow to request work without encoding a physical destination into the agent graph.

## 2. System layers

The current system has two primary layers.

### Agent orchestration

The AI runtime currently uses LangChain and LangGraph.

A principal model receives the mission and can answer directly or request one or more child tasks. There are no fixed specialist roles or hard-coded decomposition templates.

```text
User
 │
 ▼
Principal
 │
 ├──────────────► final answer
 │
 └── spawn_agent(...)
          │
          ▼
       ToolNode
          │
     ┌────┼────┐
     ▼    ▼    ▼
   child child child
     │    │    │
     └────┼────┘
          ▼
        results
          │
          ▼
      Principal
          │
          ▼
       synthesis
```

The principal can choose the objective, optional additional context, requested model, and required capabilities for each child execution.

LangGraph controls the logical workflow. It does not bind a child agent to a specific machine.

### Distributed execution

All principal and child model invocations use `LoxiChatModel`, which delegates execution through the Architect and Loxi Grid.

```text
LangGraph
    │
    ▼
LoxiChatModel
    │
    ▼
Architect
    │
    ▼
Loxi Grid
    │
    ├── inference worker
    ├── inference worker
    ├── web.search worker
    └── web.fetch worker
```

The Grid is responsible for matching requested capabilities to available worker capacity.

## 3. Mission flow

A typical delegated mission follows this sequence:

1. The user request enters the principal LangGraph node.
2. The principal decides whether to answer or request child work.
3. Delegation arguments are validated before execution.
4. Independent tool calls are passed to the LangGraph `ToolNode`.
5. Each child execution is submitted through `LoxiChatModel` and the Architect.
6. The Architect discovers live offers and requests a Loxi lease for each task.
7. The scheduler selects an eligible worker and reserves capacity.
8. The worker claims the task and executes the requested capability.
9. Results or failures return to the Architect.
10. The graph receives correlated `ToolMessage` results.
11. The principal runs again with the actual child outcomes.
12. The principal can answer or initiate another bounded delegation round.

The orchestration loop and the Grid scheduler solve different problems:

```text
orchestration → what work exists and how results affect the workflow
execution     → which eligible resource performs that work
```

## 4. Capability-based placement

Workers advertise capabilities, and tasks state requirements.

Eligibility is based on satisfying all required capabilities. The scheduler then selects among eligible resources and reserves available capacity.

Examples of capabilities currently used by the AI runtime include model and protocol labels as well as:

```text
web.search
web.fetch
```

This means tools and inference can participate in the same execution model while remaining distinct worker types.

The principal may constrain the requested model or capabilities. Loxi chooses physical placement among workers that satisfy those constraints; it does not override the logical requirements chosen by the workflow.

## 5. Context boundaries

Child tasks use explicit context selection rather than inheriting the entire principal conversation automatically.

Mission-local user messages receive references such as:

```text
user-1
user-2
user-3
```

A delegation can select exact source messages through `context_refs`.

```text
Principal history
  user-1
  user-2
  user-3

context_refs: ["user-1", "user-3"]

Child input
  objective
  user-1
  user-3
```

Unknown references reject the delegation before dispatch. System and assistant messages are not part of the selectable source catalog.

Additional model-written `context` is separate from referenced source content.

## 6. Agent identity vs worker identity

Every child has a mission-local agent identity and parent relationship.

That logical identity is not the worker that happens to execute it.

```text
agent-7
   │
   ├─ objective
   ├─ selected context
   └─ lifecycle
        │
        ▼
    task-42
        │
        ▼
   scheduler
        │
        ▼
    worker-B
```

Another compatible worker could execute a later task without changing the logical agent model.

This separation is necessary for recovery, re-placement, heterogeneous compute, and future resource-aware scheduling.

## 7. Failure model

Distributed execution assumes that failures are normal.

Current behavior includes:

- invalid delegations are rejected before dispatch;
- a failed child result is returned alongside successful siblings;
- cancellation propagates to active and queued child work;
- running workers release capacity through terminal results;
- disconnected nodes are prevented from re-entering the idle pool incorrectly;
- accepted task completion is recorded before asynchronous relay/release work.

Mission-level state is still primarily in memory, so full restart recovery remains a future step.

The intended durable relationship is:

```text
mission_id
    │
    ▼
 step_id
    │
    ▼
 task_id
```

After a restart, the Architect should eventually be able to reconcile whether a task is completed, running, failed, or missing before deciding whether any work must be repeated.

## 8. Trust boundary

The current data plane validates signed task information before delivering prompt data. Existing checks include RS256 signatures, issuer, expiration, task audience, and exclusive claims.

This protects task delivery within the current prototype but is not equivalent to a secure public worker network.

Current multi-machine operation assumes a trusted LAN or Tailscale environment.

A public deployment would additionally require authenticated participant identity, authorization policy, encrypted transport, and stronger verification of advertised capabilities and model identity.

## 9. Runtime correctness vs inference quality

The infrastructure and the selected model have different responsibilities.

Loxi can correctly schedule and return a task whose model output is semantically wrong.

Conversely, a capable model cannot compensate for a broken execution protocol.

For that reason:

```text
runtime evaluation
  routing
  scheduling
  transport
  correlation
  failure behavior

model/task evaluation
  factual accuracy
  reasoning quality
  task success
  synthesis quality
```

The two should be measured independently.

## 10. Architectural boundaries

The current architecture deliberately does not include:

- recursive child delegation;
- arbitrary agent-to-agent messaging;
- durable conversation history;
- document ingestion or RAG;
- a permissionless worker marketplace;
- payment settlement;
- cryptographically verified model weights.

These may become separate capabilities, but they are not required to test the core hypothesis: whether agent workflows can benefit from a replaceable distributed execution layer.

## 11. Design principles

1. **Separate logical work from physical execution.**
2. **Route by capabilities rather than hard-coded machine identity.**
3. **Keep orchestration frameworks replaceable.**
4. **Make execution observable and testable.**
5. **Treat partial failure as a normal system state.**
6. **Do not assume distribution is beneficial; measure it.**
7. **Keep infrastructure behavior distinct from model quality.**
