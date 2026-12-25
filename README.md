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

The `emergencyKeepTurns` setting controls how many recent turns the emergency fold keeps. Pirten also counts API calls over the lifetime of a session. Compaction reduces replayed history while the call count carries on.

## Automatic handoff in the same Codex window

After 80 successful upstream requests in a Codex thread, Turn Guard sends the next request to a new Pirten session. The original Codex window receives the model's response and can continue using tools. The plugin tracks each thread separately for each signed-in account. Local compaction requests do not consume upstream calls. [Pirten's handoff guide](https://free.pirten.com/handoff)

If Pirten reports the 100-call limit first, for example after a plugin restart, Turn Guard immediately retries with a new session and the current task, progress and active tool calls. If that retry hits the same limit, Codex gets one more attempt using a single opening message. It combines the latest summary, recent progress and tool results, the workspace context and the latest user request with its attachments. Subsequent requests append new messages and tool results to that opening. A further failure or an unrelated error goes back to the client.

The default proactive handoff uses the same bounded text summary. Lossless mode uses an archive for proactive handoffs and the first retry. The final retry always uses a summary. The plugin keeps counters, session IDs and the history boundary in memory. When Codex compacts or edits earlier history, the plugin rebuilds the opening from that history.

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
