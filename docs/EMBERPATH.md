# Emberpath as the model gateway

[Emberpath](https://github.com/HiveMagnus/Emberpath) is the suite's
OpenAI-compatible model gateway. Pointing Proser at Emberpath instead of at a
model server gives Proser one client key with quotas and budgets, routing and
failover across providers, and per-request traces, without changing Proser.

Proser talks to any OpenAI-compatible endpoint, so no Proser code or setting is
specific to Emberpath. Factory calls these paths on the configured host:

| Path                        | Used for                                                            |
| --------------------------- | ------------------------------------------------------------------- |
| `POST /v1/chat/completions` | Prose generation, revision, review and planning (streamed and not). |
| `GET /v1/models`            | Model status in Author and the readiness of model choices.          |
| `POST /v1/embeddings`       | Codex retrieval embeddings, when retrieval is enabled.              |

## 1. Create a client key in Emberpath

Add the model server as a provider in Emberpath (for example a `LLAMACPP`,
`VLLM` or `OLLAMA` provider), then create a client key for Proser:

```bash
hive-router create-key --name proser \
  --metadata '{"scopes":["models:read","inference:write"],"allowedModels":["Qwen4-35B-A3B","nomic-embed-text"],"quota":{"maxInFlight":4}}'
```

The key is printed once. `models:read` allows `GET /v1/models` and
`inference:write` the generation and embedding calls. `allowedModels` limits the
key to the models Proser uses (`GET /v1/models` then lists only those), and the
`quota` fields cap Proser's load and spend. See Emberpath's README,
"API keys from the command line", for every key setting.

## 2. Point Factory at Emberpath

Set these in `.env.compose` (or the Factory environment of a native install):

```bash
INFERENCE_HOST=https://emberpath.internal.example:4020
INFERENCE_API_KEY=<the sk-... key from step 1>
INFERENCE_REQUIRE_API_KEY=true
INFERENCE_MODEL=Qwen4-35B-A3B
# The kind of model server behind Emberpath: llamacpp, vllm or ollama.
INFERENCE_BACKEND=llamacpp
```

- `INFERENCE_HOST` is Emberpath's API listener (`API_PORT`, 4020 by default), not
  its admin listener, and without `/v1`. The Factory container must be able to
  reach it; for an Emberpath on the Docker host use `host.docker.internal`.
- `INFERENCE_API_KEY` is sent as `Authorization: Bearer <key>` on every model
  call. Emberpath keys are 51 characters, so `INFERENCE_REQUIRE_API_KEY=true`
  can make a missing key a startup error.
- `INFERENCE_MODEL` is the model name, or an Emberpath model alias, that the key
  may use. Emberpath resolves aliases and routes; Proser only sends the name.
- `INFERENCE_BACKEND` names the model server behind the gateway. Emberpath
  forwards the request body unchanged, so with `llamacpp` Proser's thinking
  switch (`chat_template_kwargs.enable_thinking`) still reaches llama.cpp.
- `RAG_EMBEDDING_MODEL` (default `nomic-embed-text`) must also be allowed for
  the key when codex retrieval is used.

Restart Factory and the worker, then check the model status in Author's
settings (it reads `GET /v1/models` through Emberpath).
Emberpath's traces now show each Proser call, attributed to the `proser` key.

## What changes and what does not

- **Retries.** Proser retries a failed generation itself. Emberpath does not
  repeat a generation request without an idempotency key, but it fails over to
  the next provider before the first token. An answer marked
  `x-hive-retry: exhausted` has already been retried or failed over.
- **Quotas.** A key over its quota or budget answers `429`. Proser treats it as
  a failed model call: nothing is applied to the manuscript, and the writer can
  try again later.
- **Per-book AI switch.** A book with AI switched off is refused inside Factory
  before any request is made, so nothing about that book reaches Emberpath or
  its traces. The switch works the same with or without a gateway.
- **Content.** Emberpath may keep request bodies in its traces, depending on its
  capture settings. Manuscript context Proser sends then also lives in
  Emberpath's storage. Choose Emberpath's capture setting accordingly.
- **LoRA adapters.** Factory's adapter administration sends
  `/v1/load_lora_adapter` and `/v1/unload_lora_adapter` to `INFERENCE_HOST`.
  Emberpath does not offer those paths, so adapter loading is unavailable
  through the gateway; manage adapters on the model server itself.
- **Images.** Image generation (`WEBUI_FORGE_URL`) does not go through Emberpath.

To go back to a direct model server, set `INFERENCE_HOST` and
`INFERENCE_API_KEY` to the server's own address and key and restart Factory and
the worker.
