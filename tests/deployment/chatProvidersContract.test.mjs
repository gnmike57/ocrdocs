/**
 * Chat LLM fallback contract: /api/chat must attempt every configured model
 * (local hub models first, then Hinoki, then Gemini) and never require a key.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = fs.readFileSync(path.join(project, 'server.ts'), 'utf8');

test('chat fallback tries the local hub with all advertised models', () => {
  assert.match(source, /OCRDOCS_CHAT_HUB_URL \|\| 'http:\/\/127\.0\.0\.1:5555\/v1'/);
  assert.match(source, /\/models`, \{ signal: AbortSignal\.timeout/);
  assert.match(source, /OCRDOCS_CHAT_HUB_TIMEOUT_MS/);
  assert.match(source, /for \(const model of provider\.models\)/);
});

test('Hinoki is an optional provider with a safe default and no embedded key', () => {
  assert.match(source, /process\.env\.HINOKI_API_KEY/);
  assert.match(source, /https:\/\/inference\.hinoki\.security\/v1/);
  assert.match(source, /'hinoki-offensive'/);
  assert.doesNotMatch(source, /sk-[A-Za-z0-9]{16,}/);
});

test('Gemini stays optional and every provider is skipped without credentials', () => {
  assert.match(source, /const geminiKey = process\.env\.GEMINI_API_KEY \|\| '';/);
  assert.match(source, /if \(geminiKey\)/);
  assert.match(source, /No configured LLM answered \(tried all models\)/);
});
