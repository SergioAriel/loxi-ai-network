import { MockAdapter, OllamaAdapter, chatRequirement } from './index.mjs';
const mock = process.argv.includes('--mock');
const model = mock ? 'mock-local' : process.argv[2];
if (!model) {
  console.error('Usage: npm run demo -- --mock OR npm run demo -- <installed-model-name>');
  process.exitCode = 1;
} else {
  const adapter = mock ? new MockAdapter() : new OllamaAdapter();
  console.log('Capabilities:', await adapter.capabilities());
  console.log('Requirement:', chatRequirement('demo', model));
  for await (const event of adapter.chat({ model, messages: [{ role: 'user', content: 'Saludá brevemente en español.' }], max_output_tokens: 64 })) {
    if (event.type === 'delta') process.stdout.write(event.text);
    else console.log('\nUsage:', event.usage);
  }
}
