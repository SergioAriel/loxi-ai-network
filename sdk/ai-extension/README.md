# Loxi AI (extensión Chrome)

La extensión ofrece dos funciones independientes:

1. **Uso privado local**: la página se comunica con la extensión y esta ejecuta
   directamente contra tu Ollama o un modelo WebLLM descargado en el navegador.
   El prompt no pasa por Architect, Orchestrator, Oracle ni el pool público.
2. **Aporte voluntario a la red**: al pulsar **Aportar a la red**, un offscreen
   document mantiene el WebSocket con el grid y permite que los modelos Ollama
   o WebLLM que elegiste reciban tareas públicas aunque no haya una pestaña de
   Loxi abierta. Los demás modelos nunca se anuncian.

Sólo la segunda función habla el protocolo JSON del worker Node
(`Authenticate` / `RegisterNode` / `LeaseAssignment` / `ClaimTask` / `PostTask` / `AiEvent` /
`SubmitSolution` / `CancelTask`).

## Instalar (modo desarrollador, sin publicar)

1. Desde la raíz del repositorio, ejecutar `npm run build:extension`.
2. Chrome/Edge → `chrome://extensions` → activar **Developer mode** → **Load unpacked** → elegir esta carpeta (`sdk/ai-extension`).
3. Dejar el navegador abierto (no hace falta ninguna pestaña).

## Usar tu Ollama de forma privada

1. Tu Ollama corriendo con al menos un modelo de chat: `ollama pull qwen3:0.6b`.
   La extensión limita sus permisos a los endpoints de Ollama y presenta un
   origen loopback aceptado por el servidor; no hace falta configurar
   `OLLAMA_ORIGINS=*` ni desactivar esa protección.
2. Abrí la página Loxi y elegí **Mi Ollama local** como ejecutor principal. No
   hace falta conectar la extensión a la red.
3. La extensión prueba automáticamente `http://127.0.0.1:11434` y
   `http://localhost:11434`. Si Ollama usa otro puerto, abrí la extensión,
   ingresá el origen local completo y pulsá **Detectar Ollama**. Esa URL queda
   guardada en el perfil del navegador.

La extensión no escanea puertos arbitrarios: no existe una API de descubrimiento
de Ollama y recorrer puertos locales sería invasivo. El puerto estándar se detecta
solo; un puerto personalizado se configura una vez.

## Usar WebLLM de forma privada

1. En la página elegí **Modelo en el navegador (WebLLM)**.
2. Elegí un modelo y pulsá **Descargar modelo local**. La descarga es explícita;
   seleccionar un modelo no consume ancho de banda por sí solo.
3. Cuando aparezca **Modelo listo**, el chat se ejecuta con WebGPU dentro del
   documento oculto de la extensión. Los pesos quedan en la caché del navegador.

Descargar un modelo no lo comparte. Solamente se anuncia como capacidad de la
red cuando el usuario lo elige explícitamente y pulsa **Aportar a la red**.

## Aportar tus modelos a la red

1. En la página elegí uno o varios modelos bajo **Aportar a Loxi**. Esa selección
   no afecta el principal, los agentes locales ni qué modelos están en memoria.
2. Click en el icono → elegir un nombre (`ai-nombre`) → **Aportar a la red**. El servidor
   público viene configurado con la extensión; esta obtiene un token temporal y
   la URL `wss://` del grid automáticamente.
3. El punto verde = registrado y esperando tareas. Al llegar un lease muestra
   "Ejecutando tarea…"; al terminar vuelve a verde.
4. **Dejar de compartir** corta el socket y frena la inferencia de red activa.
   El uso privado local continúa disponible.

La extensión se reconecta sola (backoff 2s→30s) y retoma si el navegador se
reinicia (auto-conexión persistida). Si el navegador la reclama por memoria, la
alarma de keepalive la recrea al minuto.

## Privacidad

En modo privado, el contenido no sale de la computadora. En modo red, los prompts
asignados se procesan en tu Ollama o WebLLM local: por definición, este equipo
puede leer las tareas que acepta. El transporte público usa HTTPS/WSS y cada worker
presenta un token temporal firmado antes de registrarse. El token identifica la
conexión, pero no convierte una tarea pública en confidencial.

## Límites de este POV

- WebLLM requiere Chrome/Edge con WebGPU; algunos modelos requieren `shader-f16`.
- Los modelos WebLLM seleccionados para el POV ofrecen chat y JSON, sin tools.
- Un slot: una tarea por vez, como el worker Node.
- Un worker puede anunciar varios modelos. Ollama los carga bajo demanda y los
  conserva hasta que el usuario los libere (sujeto a la administración de recursos
  de Ollama); WebLLM mantiene un único motor en memoria y reemplaza el anterior.
- La página elige los modelos aportados. El popup solo configura Ollama y conecta
  o desconecta el worker.
- El POV usa un único turno de inferencia local a la vez por computadora, incluso
  cuando hay varios modelos Ollama cargados.
- Chrome/Edge MV3. Sin Firefox/Safari.
- v1 no implementa `DiscoverNodes` (no lo necesita: solo ejecuta, no delega).

## Desinstalar

Quitar la extensión + `ollama` sigue intacto. Del lado del anfitrión no queda
nada: el worker simplemente deja de anunciarse.

## Prueba local con dos workers

1. Ejecutá `bash scripts/ai-local.sh --ollama` en la raíz del repositorio.
   Esto registra el worker Node `ai-local`.
2. Recargá esta extensión desde Chrome → Extensiones. Para la prueba pública,
   conectala a la URL HTTPS configurada en `LOXI_AI_PUBLIC_BASE_URL` con el nombre
   `ai-chrome`.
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
