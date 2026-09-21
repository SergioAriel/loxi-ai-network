import { randomUUID } from 'node:crypto';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { parseDecision } from './contracts.mjs';

/** Project the canonical LangChain conversation into the worker's protocol.
 * JSON-only providers still participate in the same tool/result graph.
 */
export function toWorkerMessages(messages, protocol = 'tools') {
  return messages.map(message => {
    const type = message.getType();
    const role = { human: 'user', ai: 'assistant', system: 'system', tool: 'tool' }[type];
    if (!role || typeof message.content !== 'string') throw new Error('Loxi currently supports text messages only');
    if (type === 'tool') return protocol === 'json'
      ? { role: 'user', content: `Tool results:${message.content}` }
      : { role, content: message.content, tool_name: message.name, tool_call_id: message.tool_call_id };
    if (type === 'ai' && message.tool_calls?.length) return protocol === 'json'
      ? { role, content: JSON.stringify({
        tasks: message.tool_calls.filter(call => call.name === 'spawn_agent').map(call => call.args),
        ...(message.tool_calls.some(call => call.name === 'web_fetch') ? { web_fetches: message.tool_calls.filter(call => call.name === 'web_fetch').map(call => call.args) } : {}),
        ...(message.tool_calls.some(call => call.name === 'web_search') ? { web_searches: message.tool_calls.filter(call => call.name === 'web_search').map(call => call.args) } : {}),
        answer: message.content,
      }) }
      : { role, content: message.content, tool_calls: message.tool_calls.map(call => ({
        id: call.id, function: { name: call.name, arguments: call.args },
      })) };
    return { role, content: message.content };
  });
}

/** LangChain model provider backed exclusively by Architect.executeTask / Loxi. */
export class LoxiChatModel extends BaseChatModel {
  constructor({ execute, model, offers = [] }) {
    super({ maxRetries: 0 });
    Object.assign(this, { execute, model, offers });
  }
  _llmType() { return 'loxi'; }
  bindTools(tools, kwargs = {}) {
    return this.withConfig({ ...kwargs, tools: tools.map(tool => convertToOpenAITool(tool)) });
  }
  async _generate(messages, options) {
    const protocol = options.protocol ?? 'tools';
    const workerMessages = toWorkerMessages(messages, protocol);
    if (options.decisionSchema) {
      // Ollama format constrains generation; schema descriptions must also be
      // visible in the conversation to teach the JSON-only tool contract.
      workerMessages.splice(1, 0, { role: 'system', content: `Contrato de salida JSON:\n${JSON.stringify(options.decisionSchema)}` });
    }
    const result = await this.execute(options.stepId, options.stepName, {
      model: this.model, messages: workerMessages,
      max_output_tokens: options.max_output_tokens ?? 512,
      ...(options.required_capabilities ? { required_capabilities: options.required_capabilities } : {}),
      ...(options.context_trace ? { context_trace: options.context_trace } : {}),
      ...(options.decisionSchema ? { format: options.decisionSchema }
        : options.tools?.length ? { tools: options.tools } : {}),
    }, options.signal);
    try {
      let content = result.text ?? '';
      let calls = [];
      if (options.decisionSchema) {
        if (result.finish_reason === 'length') throw new Error('Model exhausted its output budget; decision may be incomplete');
        const decision = parseDecision(content, this.offers, this.model);
        content = decision.answer;
        calls = [
          ...decision.tasks.map(args => ({ name: 'spawn_agent', args, id: randomUUID(), type: 'tool_call' })),
          ...decision.web_fetches.map(args => ({ name: 'web_fetch', args, id: randomUUID(), type: 'tool_call' })),
          ...decision.web_searches.map(args => ({ name: 'web_search', args, id: randomUUID(), type: 'tool_call' })),
        ];
      } else {
        calls = (result.tool_calls ?? []).map(call => {
          let args = call.function?.arguments;
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { throw new Error('Invalid tool arguments JSON'); }
          }
          return { name: call.function?.name === 'delegate_task' ? 'spawn_agent' : call.function?.name,
            args, id: call.id ?? randomUUID(), type: 'tool_call' };
        });
        if (result.finish_reason === 'length' && calls.length) throw new Error('Model exhausted its output budget; tool request may be incomplete');
        if (result.finish_reason === 'length') {
          if (!content.trim()) throw new Error('Model exhausted its output budget without a usable response');
          result.truncated = true;
        }
      }
      const message = new AIMessage({ content, tool_calls: calls, response_metadata: { loxi: result } });
      return { generations: [{ text: content, message }] };
    } catch (error) {
      error.loxiResult = result;
      throw error;
    }
  }
}
