# Orquestación de agentes sobre Loxi

Este módulo pertenece a `sdk/ai` y se instala con su `npm ci`. Usa las bibliotecas
LangChain y LangGraph como dependencias; no contiene una copia modificada del
framework. Ambas tienen licencia MIT, conservada en sus paquetes instalados.

## Responsabilidades

- `supervisor.mjs`: grafo LangGraph, ciclo principal/agentes, validación previa,
  presupuestos, eventos y cancelación. Usa la herramienta LangChain `spawn_agent`
  y el `ToolNode` de LangGraph para ejecutar y reunir llamadas independientes.
- `loxi-chat-model.mjs`: proveedor LangChain `LoxiChatModel`. Todas las invocaciones
  pasan por `Architect.executeTask`, que solicita un lease en Loxi. Convierte
  mensajes y respuestas entre el contrato LangChain y el protocolo del worker.
- `contracts.mjs`: esquema de delegación con descripciones de parámetros y
  validación de datos, modelos, capacidades y referencias.

```mermaid
sequenceDiagram
    participant Usuario
    participant Grafo as Supervisor LangGraph
    participant Principal as Modelo principal vía Loxi
    participant Grid as Architect + grid Loxi
    participant Workers
    Usuario->>Grafo: Prompt
    Grafo->>Principal: Conversación + herramienta spawn_agent
    Principal-->>Grafo: Llamadas elegidas por el modelo
    Grafo->>Grafo: Validar el grupo completo
    Grafo->>Grid: Una tarea por llamada
    Grid->>Workers: Leases y datos seleccionados
    Workers-->>Grid: Resultados o errores
    Grid-->>Grafo: Resultados correlacionados
    Grafo->>Principal: Historial completo + respuestas de herramienta
    Principal-->>Grafo: Respuesta final o nuevas llamadas
    Grafo-->>Usuario: Respuesta final
```

No se extrae una cantidad de agentes del texto con reglas ni se generan tareas
por plantillas. El principal determina las llamadas y su contenido. Los límites
de recursos restringen la ejecución, sin definir roles ni el número de agentes
que debe crear para un pedido particular.

## Tools y JSON

Con tools nativas se conservan los mensajes assistant/tool y sus IDs. Con JSON
estructurado se solicita `{tasks, answer}`; el adaptador lo convierte a
`AIMessage.tool_calls` y el mismo grafo ejecuta `spawn_agent`. Para enviar historia
a un proveedor JSON, convierte las llamadas a decisiones JSON y los resultados
a mensajes de datos. El esquema JSON también se adjunta como un mensaje de
contrato: `format` restringe la generación, pero sus descripciones deben ser
visibles para orientar al modelo. La conversación canónica nunca se reconstruye ni se filtra
entre rondas de delegación.

Los hijos reciben una conversación aislada con su objetivo y el contexto elegido
por el principal. No heredan el pedido global. Cada resultado vuelve automáticamente;
el modelo hijo no necesita invocar una herramienta de envío. Un fallo individual
se devuelve como resultado fallido, preservando los resultados de otros agentes.

LangGraph despacha llamadas concurrentemente; Loxi decide los workers y encola
las tareas si falta capacidad. Dos workers que usan el mismo Ollama pueden seguir
compartiendo una sola capacidad de inferencia. Un agente lógico no equivale a una
computadora ni a un modelo cargado adicional.

Esta versión conserva estado en memoria por misión. No implementa todavía
persistencia, mensajes de seguimiento a un agente ni delegación recursiva. El
framework no garantiza que el modelo cumpla semánticamente cada tarea.

## Verificación

Desde `sdk/ai`, `npm test` verifica el proveedor, el historial completo en ambos
protocolos, el retorno de errores, la unión de llamadas, la validación atómica y
la cancelación. También ejecuta el grid Rust real con workers de inferencia mock.
Desde la raíz, `bash scripts/ai-local.sh --ollama` inicia el flujo con modelos
locales y admite el worker de la extensión existente. `/health` y los eventos
de misión identifican `orchestrator: "langgraph"`.

Prueba local del 17/09/2026 con `qwen3:0.6b`, `ai-local` y `ai-chrome`:
tools nativas crearon dos tareas independientes, distribuyeron una a cada worker
y retornaron al principal, que combinó las listas. La lista de plantas incluyó
nombres incorrectos. Con el contrato JSON visible, también se crearon dos tareas;
los hijos devolvieron listas correctas, pero el principal omitió su contenido al
finalizar. Estos resultados verifican la comunicación, no el cumplimiento
semántico de todas las respuestas. Las 45 pruebas automatizadas verifican el
contrato y el recorrido por el grid, sin evaluar la calidad de inferencia.

Referencias de implementación:
[subagentes](https://docs.langchain.com/oss/javascript/langchain/multi-agent/subagents),
[grafo de agentes](https://docs.langchain.com/oss/javascript/langgraph/workflows-agents),
[salidas estructuradas de Ollama](https://docs.ollama.com/capabilities/structured-outputs),
[licencia LangChain](https://github.com/langchain-ai/langchain/blob/master/LICENSE),
[licencia LangGraph](https://github.com/langchain-ai/langgraph/blob/main/LICENSE).
