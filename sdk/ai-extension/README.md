# Loxi AI Worker (extensión Chrome)

Aporta tu Ollama local como agente de la red Loxi AI **sin pestañas abiertas** y
**sin instalar el SDK**: un offscreen document mantiene el WebSocket con el grid
y ejecuta inferencia contra tu Ollama en `127.0.0.1:11434`.

No toca `protocol/` ni `sdk/web`: habla el mismo protocolo JSON del worker Node
(`RegisterNode` / `LeaseAssignment` / `ClaimTask` / `PostTask` / `AiEvent` /
`SubmitSolution` / `CancelTask`).

## Instalar (modo desarrollador, sin publicar)

1. Chrome/Edge → `chrome://extensions` → activar **Developer mode** → **Load unpacked** → esta carpeta.
2. Dejar el navegador abierto (no hace falta ninguna pestaña).

## Usar

1. Tu Ollama corriendo con al menos un modelo de chat: `ollama pull qwen3:0.6b`.
   Los permisos de Chrome no reemplazan la autorización de origen de Ollama.
   Si aparece HTTP 403, reiniciá Ollama autorizando el ID de tu extensión:
   `OLLAMA_ORIGINS='chrome-extension://<ID-de-la-extension>' ollama serve`.
   El ID aparece en Chrome → Extensiones. Evitá autorizar todos los orígenes.
   Si Ollama ya está corriendo, detenelo antes de iniciar el servidor configurado.
2. Click en el icono → pegar el grid del anfitrión (`ws://<IP-tailnet>:3007`) →
   elegir un Worker ID (`ai-nombre`) → **Conectar**.
3. El punto verde = registrado y esperando tareas. Al llegar un lease muestra
   "Ejecutando tarea…"; al terminar vuelve a verde.
4. **Desconectar** corta el socket y frena la inferencia activa.

La extensión se reconecta sola (backoff 2s→30s) y retoma si el navegador se
reinicia (auto-conexión persistida). Si el navegador la reclama por memoria, la
alarma de keepalive la recrea al minuto.

## Privacidad

Los prompts asignados se procesan en tu Ollama local y solo el texto resultado
viaja al grid del anfitrión. Conectala únicamente a un host de confianza
(tráfico `ws://` sin autenticación de workers en esta versión).

## Límites de esta v1

- Backend único: Ollama local (sin WebLLM/WebGPU todavía).
- Un slot: una tarea por vez, como el worker Node.
- Chrome/Edge MV3. Sin Firefox/Safari.
- v1 no implementa `DiscoverNodes` (no lo necesita: solo ejecuta, no delega).

## Desinstalar

Quitar la extensión + `ollama` sigue intacto. Del lado del anfitrión no queda
nada: el worker simplemente deja de anunciarse.

## Prueba local con dos workers

1. Ejecutá `bash scripts/ai-local.sh --ollama` en la raíz del repositorio.
   Esto registra el worker Node `ai-local`.
2. Recargá esta extensión desde Chrome → Extensiones. Conectala al grid
   `ws://127.0.0.1:3007` con el ID distinto `ai-chrome`.
3. Abrí `http://127.0.0.1:8090/`. El catálogo debe mostrar ambos IDs.
4. Enviá un pedido con dos objetivos independientes, por ejemplo una lista de
   animales y otra de plantas. Cada tarjeta muestra el proveedor y las horas
   de asignación y finalización. Dos asignaciones superpuestas a distintos IDs
   demuestran dos slots de workers en la red.

La extensión aporta un único worker por perfil de navegador, no uno por pestaña.
Dos workers pueden compartir el mismo Ollama para esta prueba. Eso prueba reparto
por Loxi, no dos computadoras físicas ni inferencia necesariamente simultánea:
Ollama administra su propia cola y los recursos de cómputo. Una segunda computadora
con su propio Ollama elimina ese motor compartido.

El offscreen usa solamente chrome.runtime; las operaciones persistentes se envían
al service worker, que ejecuta chrome.storage.local. Verificación de regresión:
`node --test sdk/ai-extension/test/storage.test.mjs`.
