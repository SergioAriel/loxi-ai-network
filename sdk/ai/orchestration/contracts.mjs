export const DELEGATION_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['objective'],
  properties: {
    objective: { type: 'string', description: 'Instrucción concreta para un solo agente: qué trabajo debe realizar, no lanzar otro agente. No recibe el pedido global.' },
    context: { type: 'string', description: 'Datos necesarios para esta tarea, seleccionados por el principal. No incluir instrucciones para otros agentes.' },
    expected_result: { type: 'string', description: 'Tipo o formato del entregable que necesita el principal. No inventar ni anticipar el contenido de la respuesta.' },
    context_refs: { type: 'array', items: { type: 'string' }, description: 'IDs de mensajes del usuario que deben adjuntarse completos. Si se omite, no se adjunta historia.' },
    model: { type: 'string', description: 'Modelo ofrecido por la red. Si se omite, se usa el modelo del principal.' },
    required_capabilities: { type: 'array', items: { type: 'string' }, description: 'Capacidades opcionales del worker; usar solo capacidades ofrecidas. Omitir si no hacen falta.' },
  },
};
export const WEB_FETCH_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['url'],
  properties: {
    url: { type: 'string', description: 'URL pública HTTP(S) que debe leerse.' },
    max_length: { type: 'integer', minimum: 1, maximum: 6000, description: 'Máximo de caracteres devueltos. Predeterminado: 4000.' },
    start_index: { type: 'integer', minimum: 0, maximum: 1000000, description: 'Posición desde la que continuar leyendo una página extensa.' },
    raw: { type: 'boolean', description: 'Devuelve contenido sin convertir a Markdown. Usar solo si es imprescindible.' },
  },
};
export const WEB_SEARCH_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['query'],
  properties: {
    query: { type: 'string', description: 'Consulta concreta para descubrir fuentes y URLs en la web.' },
    max_results: { type: 'integer', minimum: 1, maximum: 10, description: 'Cantidad máxima de resultados. Predeterminado: 5.' },
  },
};
export const DECISION_SCHEMA = {
  description: 'Contrato del principal. tasks solicita agentes, web_searches descubre fuentes y web_fetches lee páginas públicas. Los resultados vuelven antes del siguiente turno. Para finalizar, todas las listas están vacías y answer contiene la respuesta.',
  type: 'object', additionalProperties: false, required: ['tasks', 'answer'],
  properties: {
    tasks: { type: 'array', items: DELEGATION_SCHEMA, description: 'Una solicitud de spawn_agent por cada agente que decidas ejecutar. Vacío para finalizar.' },
    web_fetches: { type: 'array', items: WEB_FETCH_SCHEMA, description: 'Páginas públicas que deben consultarse. Omitir o dejar vacío si no hace falta navegar.' },
    web_searches: { type: 'array', items: WEB_SEARCH_SCHEMA, description: 'Consultas para descubrir URLs o información actual. Omitir o dejar vacío si no hace falta buscar.' },
    answer: { type: 'string', description: 'Respuesta concreta al usuario cuando tasks está vacío, usando los resultados recibidos.' },
  },
};
function exactKeys(value, keys, optional = []) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key) || optional.includes(key)) && keys.every(key => Object.hasOwn(value, key));
}
export function validateDelegation(task, offers, defaultModel = offers[0]?.model) {
  if (!exactKeys(task, ['objective'], ['context', 'model', 'required_capabilities', 'context_refs', 'expected_result'])) throw new Error('Invalid delegation arguments');
  task = { context: '', model: defaultModel, required_capabilities: [], ...task };
  if (!exactKeys(task, ['objective', 'context', 'model', 'required_capabilities'], ['context_refs', 'expected_result'])
      || typeof task.objective !== 'string' || !task.objective.trim() || task.objective.length > 2000
      || typeof task.context !== 'string' || task.context.length > 16384
      || (task.context_refs !== undefined && (!Array.isArray(task.context_refs) || task.context_refs.length > 8 || task.context_refs.some(ref => typeof ref !== 'string')))
      || (task.expected_result !== undefined && (typeof task.expected_result !== 'string' || task.expected_result.length > 2000))
      || typeof task.model !== 'string' || !Array.isArray(task.required_capabilities)
      || task.required_capabilities.length > 8 || task.required_capabilities.some(c => typeof c !== 'string')) {
    throw new Error('Invalid delegation arguments');
  }
  if (!offers.some(o => o.model === task.model && task.required_capabilities.every(c => o.capabilities.includes(c)))) {
    throw new Error('No offered model meets the delegation requirements');
  }
  return task;
}
export function validateWebFetch(input) {
  if (!exactKeys(input, ['url'], ['max_length', 'start_index', 'raw']) || typeof input.url !== 'string' || input.url.length > 4096
      || (input.max_length !== undefined && (!Number.isInteger(input.max_length) || input.max_length < 1 || input.max_length > 6000))
      || (input.start_index !== undefined && (!Number.isInteger(input.start_index) || input.start_index < 0 || input.start_index > 1000000))
      || (input.raw !== undefined && typeof input.raw !== 'boolean')) throw new Error('Invalid web_fetch arguments');
  let url;
  try { url = new URL(input.url); } catch { throw new Error('Invalid web URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only public HTTP(S) URLs are allowed');
  return { ...input, url: url.href };
}
export function validateWebSearch(input) {
  if (!exactKeys(input, ['query'], ['max_results']) || typeof input.query !== 'string'
      || !input.query.trim() || input.query.length > 500
      || (input.max_results !== undefined && (!Number.isInteger(input.max_results) || input.max_results < 1 || input.max_results > 10))) {
    throw new Error('Invalid web_search arguments');
  }
  return { query: input.query.trim(), ...(input.max_results === undefined ? {} : { max_results: input.max_results }) };
}
export function parseDecision(text, offers, defaultModel) {
  let decision;
  try { decision = JSON.parse(text); } catch { throw new Error('Model returned invalid decision JSON'); }
  if (!exactKeys(decision, ['answer', 'tasks'], ['action', 'web_fetches', 'web_searches']) || (decision.action !== undefined && !['final', 'delegate'].includes(decision.action))
      || typeof decision.answer !== 'string' || decision.answer.length > 16384 || !Array.isArray(decision.tasks)
      || decision.tasks.length > 3 || (decision.web_fetches !== undefined && (!Array.isArray(decision.web_fetches) || decision.web_fetches.length > 3))
      || (decision.web_searches !== undefined && (!Array.isArray(decision.web_searches) || decision.web_searches.length > 3))) throw new Error('Invalid decision structure');
  decision.web_fetches ??= [];
  decision.web_searches ??= [];
  decision.action ??= decision.tasks.length || decision.web_fetches.length || decision.web_searches.length ? 'delegate' : 'final';
  if (decision.action === 'final' && (!decision.answer.trim() || decision.tasks.length || decision.web_fetches.length || decision.web_searches.length)) throw new Error('Invalid final decision');
  if (decision.action === 'delegate' && !decision.tasks.length && !decision.web_fetches.length && !decision.web_searches.length) throw new Error('Invalid delegation decision');
  if (decision.tasks.length + decision.web_fetches.length + decision.web_searches.length > 3) throw new Error('At most three parallel actions are allowed');
  decision.tasks = decision.tasks.map(task => validateDelegation(task, offers, defaultModel));
  decision.web_fetches = decision.web_fetches.map(validateWebFetch);
  decision.web_searches = decision.web_searches.map(validateWebSearch);
  return decision;
}
