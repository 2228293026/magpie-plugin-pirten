# Pirten provider for Magpie

This plugin adapts <https://free.pirten.com/v1> as a Magpie/OpenAI Responses provider. It folds older turns in outgoing requests and handles Codex compaction locally.

## Install and sign in

```sh
magpie plugin add ./magpie-plugin-pirten
magpie plugin login pirten
magpie provider refresh pirten
magpie provider pirten
```

Or install the hosted fork with `magpie plugin add github:2228293026/magpie-plugin-pirten`.

Enter your API key only in Magpie's interactive login prompt. Do not put it in source files, shell history, screenshots, or public issues.

## Turn guard

Once a request exceeds 85 model turns, the plugin folds the oldest 55 turns into a checkpoint. It keeps at least 30 recent turns verbatim and reuses that checkpoint until the next threshold. If the gateway still returns a turn-limit error, it tries an emergency fold and one retry. The setting page exposes threshold, mode, and logging options. Set `turnGuard.maxTurns` to a value from 20 to 98.

Pirten also counts API calls across the lifetime of a session, including calls made before a local compaction. When Pirten reports that the session has reached its 100-call limit, Turn Guard starts a new upstream session and retries the rejected request once. The handoff uses the configured summary or archive and keeps the latest `emergencyKeepTurns` turns intact (12 by default). Shorter conversations carry over in full.

The plugin keeps the session mapping in memory. Concurrent and subsequent calls with the same client session ID share the new upstream session. If the retry also fails, the client receives that error. For a manual handoff, follow [Pirten's session handoff guide](https://free.pirten.com/handoff).

## Codex compaction

Select the model listed under **Pirten Free API** in Magpie. When a separate provider already owns `pirten`, the plugin model typically appears as `pirten-plugin/gpt-6.3-astra`. Check the exact name with `magpie models codex`.

With Turn Guard enabled, the plugin answers Codex `/compact` and automatic summary requests locally through Magpie's Responses adapter. Codex receives a text summary and uses it for subsequent turns. This works independently of the turn threshold and the choice of checkpoint or lossless archive for ordinary requests.

The summary extracts user requests, progress, paths, and recent tool results from the conversation. Long entries and sections can lose detail. The summary uses the `turnGuard.maxDigestChars` budget (18,000 characters by default). Disabling Turn Guard forwards summary requests to the configured provider.

## API

- Base URL: `https://free.pirten.com/v1`
- Models are discovered from `GET /models`. The account checked during adaptation returned `gpt-6.3-astra`.
- Requests use OpenAI Responses and `store: false`, replaying the folded history.
- The adapter does not make panel-login or check-in requests.

## Local tests

```sh
npm test
```
