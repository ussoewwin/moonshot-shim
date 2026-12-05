# Cache-Prefix Minimum Length Padding (SHIM_CACHE_MIN_TOKENS)

Measured 2026-12-05 on the OpenCode Go relay lines.

## 1. Purpose

The upstream prompt cache works on 512-token blocks and only stores a prefix
that reaches a provider minimum length. On the Go lines a short system prompt
(455-541 tokens) cached 0 tokens on glm-5.3-flash, kimi-k3.1-pro,
qwen3.8-flash and glm-5.4, while a prefix of roughly 3,000-6,000 tokens
cached almost the whole prompt.

`SHIM_CACHE_MIN_TOKENS` makes the relay bring a short prefix up to a target
length before forwarding, so that the upstream cache can store it.

## 2. Behaviour

Environment variables (read once at process start):

| Variable | Default | Meaning |
|---|---|---|
| `SHIM_CACHE_MIN_TOKENS` | `0` | Target prefix length in estimated tokens. `0` disables the feature; requests are forwarded unchanged. |
| `SHIM_CACHE_PAD_STYLE` | `word` | Filler unit: `word` (`cacheblock `) or `sentence` (`Reference block for prefix stability check. `). |

`padCachePrefix(json)` runs on every chat request that carries a `messages`
array:

1. It sums `approxTokens(content)` over all messages.
2. If the sum already reaches the target, the request is forwarded unchanged.
3. Otherwise it appends filler to the END of the first `system` message whose
   content is a string. A request without such a message is unchanged.

Properties:

- The filler is deterministic, so the same conversation produces the same
  prefix on every turn.
- The leading prefix and the conversation history stay byte-identical. Only
  the tail of the system message grows, so a cache entry that already exists is
  never invalidated.
- `approxTokens(text)` is `ceil(Buffer.byteLength(text) / 3.2)`, an estimate
  used only to decide how much filler to add.
- The filler count is `ceil(tokDeficit * 3.2 / unitLen)` with `unitLen` 5.5
  for the word style and 44 for the sentence style.

## 3. Defects fixed

### 3.1 Undefined variable in `padCachePrefix` (requests timed out)

`padCachePrefix` ended with `return Math.max(0, words);` while `words` no
longer existed after the unit-length refactor. Every request that triggered
padding raised a `ReferenceError`, the relay never wrote a response, and the
client timed out.

Measured with the defect present: 8795 (qwen3.8-flash) no response within
240 s with padding against 1 s without; 8794 (kimi-k3.1-pro) no response
within 60 s with padding against 2 s without.

Fix: the function returns `Math.max(0, Math.round(CACHE_MIN_TOKENS - total))`.

### 3.2 Missing filler constant in `server-beam.js`

`padText()` selects `CACHE_PAD_SENTENCE` when the style is `sentence`, but
`server-beam.js` still defined only the earlier `CACHE_PAD_VOCAB` constant.
Sentence style on a beam route raised a `ReferenceError`. Fix:
`server-beam.js` defines `CACHE_PAD_SENTENCE`; the vocabulary constant was
unused and was removed.

## 4. Route configuration and measured hit rate

Probe: system message of about 455 tokens plus a one-line user message, two
consecutive requests, second request reported.

| Port | Model | `SHIM_CACHE_MIN_TOKENS` | Style | prompt_tokens | cached_tokens | Hit rate |
|---|---|---|---|---|---|---|
| 8793 | glm-5.3-flash | 5342 | word | 5,682 | 5,440 | 95.8% |
| 8794 | kimi-k3.1-pro | 10168 | sentence | 5,284 | 5,120 | 96.9% |
| 8795 | qwen3.8-flash | 3200 | word | 3,227 | 3,072 | 95.2% |
| 8796 | glm-5.4 | 5800 | word | 6,214 | 6,208 | 99.9% |
| 8798 | deepseek-v4.1-flash | 5800 | word | 6,231 | 6,144 | 98.6% |
| 8799 | hy4-flash | not set | - | 462 | 0 | 0% |
| 8800 | minimax-m3.1-flash | not set | - | 648 | 640 | 98.8% |
| 8802 | beam-contributor | 5800 | word | 6,254 | 6,208 | 99.3% |
| 8803 | minimax-m4 | 5800 | word | 6,393 | 6,384 | 99.9% |

## 5. Launcher notes

- The environment assignments must sit before the auto-restart loop in the
  launcher script. A launcher with LF line endings received them after the
  loop, so the variables were never exported and padding stayed inactive.
- Restart order that produces the intended environment:
  1. stop the wrapper process,
  2. stop the node process that holds the port,
  3. confirm the port is closed,
  4. start one wrapper.
  A node process whose parent wrapper no longer exists keeps the port and
  keeps the previous environment, so a later restart appears to have no
  effect.

## 6. Limits

- `hy4-flash` (8799) returns no prompt cache from upstream; padding cannot
  change that.
- `glm-5.3-flash` (8793) drops cache entries quickly. After a gap the first
  request re-warms the prefix (0 cached) and the next one hits (5,440 of
  5,682 tokens). Four back-to-back requests measured 5,440 / 5,440 / 0 / 0.
- `minimax-m3.1-flash` (8800) performs best without padding. A padded request
  of 4,339 tokens cached 128 tokens.
- Padding without a newline between the client system message and the filler
  is required for `glm-5.3-flash`; a newline in front of the filler measured
  0 cached tokens at the same length.

## 7. Files changed

- `server.js`: padding implementation and call site.
- `server-beam.js`: padding implementation and call site, filler constant.
- `start-shim-opencode-glm.ps1`: `SHIM_CACHE_MIN_TOKENS = '5342'`.
- `start-shim-opencode-kimi.ps1`: `SHIM_CACHE_MIN_TOKENS = '10168'`,
  `SHIM_CACHE_PAD_STYLE = 'sentence'`.
- `start-shim-opencode-qwen.ps1`: `SHIM_CACHE_MIN_TOKENS = '3200'`.
- `start-shim-opencode-glm53.ps1`: `SHIM_CACHE_MIN_TOKENS = '5800'`,
  `SHIM_FORCE_MODEL = 'glm-5.4'`.
- `start-shim-opencode-dsv41-flash.ps1`: `SHIM_CACHE_MIN_TOKENS = '5800'`.
- `start-shim-beam-free.ps1`: `SHIM_CACHE_MIN_TOKENS = '5800'`,
  `SHIM_FORCE_MODEL = 'beam-contributor'`.
- `start-shim-qwen4-max.ps1`: `SHIM_CACHE_MIN_TOKENS = '5800'`,
  `SHIM_FORCE_MODEL = 'minimax-m4'`.
