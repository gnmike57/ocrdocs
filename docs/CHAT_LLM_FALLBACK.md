# Chat LLM fallback — all models, plus Hinoki

`POST /api/chat` no longer depends on one provider. It walks a provider chain
and, inside each provider, every model it advertises, until one answers.

## Order

1. **Local hub** — `OCRDOCS_CHAT_HUB_URL` (default `http://127.0.0.1:5555/v1`).
   Models are discovered live from `/v1/models` (2.5 s timeout) and merged with
   `OCRDOCS_CHAT_MODELS` if set. The live list is authoritative (it switched to
   `nemo-chonk-solo` when the hub stack changed); a model that fails (502, timeout, empty
   reply) is skipped and the next one is tried.
2. **Hinoki** — enabled only when `HINOKI_API_KEY` is present.
   `HINOKI_BASE_URL` default `https://inference.hinoki.security/v1`,
   `HINOKI_MODELS`/`HINOKI_MODEL` default `hinoki-offensive` (comma-separated
   list accepted). Live probe from GX10:
   `model=hinoki/hinoki-offensive-one`, reply `PONG`, HTTP 200.
3. **Gemini** — only when `GEMINI_API_KEY` is present; `GEMINI_MODEL` default
   `gemini-2.5-flash`.

No provider is mandatory: with no keys the endpoint still serves from the
local hub, and a total failure returns `502` with the attempt count and the
provider names (never keys or upstream bodies).

## Response

```json
{ "reply": "...", "provider": "hub", "model": "muse-glimmer", "attempts": 2 }
```

`attempts` is the number of (provider, model) tries that failed before the
winning one — measured live on GX10, where `qwen4-unbound` failed first and
`muse-glimmer` answered.

## Host configuration (not committed)

`/home/flak3dd/ocrdocs/.env` (0600, symlinked into the current release dir):
`HINOKI_API_KEY`, `HINOKI_BASE_URL`, `HINOKI_MODEL`. The key is never printed
or committed. Jingwei's LLM pool has the matching `hinoki-offensive` profile;
its stored key was replaced with a working one and the autonomy supervisor now
reports `state=healthy`, active `hinoki-offensive`.

## Timeouts and limits

`OCRDOCS_CHAT_TIMEOUT_MS` (cloud, default 45000) and
`OCRDOCS_CHAT_HUB_TIMEOUT_MS` (local hub, default 20000) bound each model call;
fast failures retry once. Hub model discovery is best-effort; if `/v1/models`
is unreachable only the configured list is tried.
