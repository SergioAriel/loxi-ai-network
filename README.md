# Loxi AI Network

Red distribuida de agentes de IA construida sobre el protocolo y el scheduler de Loxi. Un Architect recibe una misión, distribuye subtareas entre modelos ofrecidos por workers conectados y reúne los resultados en el agente principal.

Este repositorio contiene únicamente la infraestructura general de Loxi necesaria para IA. No incluye rutas, mapas, matrices, particionadores ni otros componentes del dominio logístico.

## Componentes

- `protocol/crates/loxi-core`: mensajes, requisitos y selección básica de nodos.
- `protocol/crates/loxi-orchestrator`: registro, scheduler, leases, tickets y relay WebSocket.
- `protocol/crates/loxi-architect-sdk`: servidor genérico para Architects.
- `sdk/ai`: Architect, workers, Ollama, LangGraph y herramientas web.
- `sdk/ai-ui`: interfaz React/TypeScript.
- `sdk/ai-extension`: extensión MV3 que ofrece el Ollama de otra computadora.

## Requisitos

- Rust estable y Cargo.
- Node.js 20.3 o superior.
- Ollama para ejecutar modelos reales.

## Instalación

```bash
npm install
cargo build --manifest-path protocol/Cargo.toml -p loxi-orchestrator
```

## Desarrollo local

Con dos workers simulados:

```bash
npm run start:mock
```

Con los modelos instalados en Ollama:

```bash
npm start
```

La interfaz queda disponible en `http://127.0.0.1:8090` y el Grid escucha en `ws://127.0.0.1:3007`.

Para exponerlo por Tailscale:

```bash
bash scripts/ai-host.sh
```

## Verificación

```bash
cargo test --manifest-path protocol/Cargo.toml
npm test
npm run build
```

## Extensión

Abrí `chrome://extensions`, activá el modo desarrollador y cargá `sdk/ai-extension` como extensión descomprimida. El Grid configurado en la extensión debe apuntar al anfitrión, por ejemplo `ws://100.x.y.z:3007`. Ollama se consulta en la computadora donde está instalada la extensión.

La arquitectura y el protocolo específico de agentes están documentados en [`docs/AI_IMPLEMENTATION.md`](docs/AI_IMPLEMENTATION.md).
