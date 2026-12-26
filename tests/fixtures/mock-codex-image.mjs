import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, ...args] = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
assert.equal(args[0], 'exec');
assert.deepEqual(args.slice(-2), ['--', '-']);
assert(args.includes('--ephemeral'));
assert(args.includes('--ignore-user-config'));
assert(args.includes('--strict-config'));
assert(args.includes('approval_policy="never"'));
assert(args.includes('model_reasoning_effort="low"'));
assert(args.includes('forced_login_method="chatgpt"'));
assert(args.includes('default_permissions="qq-image"'));
assert.equal(args[args.indexOf('--cd') + 1], process.cwd());
assert(args.some((arg, i) => arg === '--disable' && args[i + 1] === 'shell_tool'));
assert(!args.some((arg, i) => arg === '--disable' && args[i + 1] === 'multi_agent'));
assert.match(prompt, /^\$imagegen Use built-in image_gen/u);
assert(!Object.hasOwn(process.env, 'OPENAI_API_KEY'));
const png = 'iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAIAAACb22+3AAAAXklEQVR4nO3NMQGAMADEwBL/nmF+A+lAzsA977mDS+8p1uBVq1iDV61iDV61ijV41SrW4FWrWINXrWINXrWKNXjVKtbgVatYg1etYg1etYo1eNUq1uBVq1iDV52fxx8CngF3dwtkDQAAAABJRU5ErkJggg==';
if (mode === 'path') writeFileSync(join(process.cwd(), 'final.png'), Buffer.from(png, 'base64'));
else if (mode === 'event') console.log(JSON.stringify({ type: 'item.completed', item: { type: 'image_generation', result: png } }));
else if (mode === 'saved-path') {
  const saved_path = join(process.cwd(), 'artifact.png');
  writeFileSync(saved_path, Buffer.from(png, 'base64'));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'image_generation', saved_path } }));
}
else if (mode === 'quota') console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'Usage limit exceeded. Try again in 25 seconds.' } }));
else if (mode === 'timeout') await new Promise((resolve) => setTimeout(resolve, 60000));
