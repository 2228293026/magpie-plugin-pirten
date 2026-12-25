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

Pirten counts API calls across the lifetime of a session, including calls made before a local compaction. When Pirten reports the 100-call limit, Turn Guard requests a new upstream session and retries once. It starts with a bounded summary of completed work, the current user request and any active tool calls and results. With lossless mode selected, the handoff uses an archive instead. `emergencyKeepTurns` controls the separate history turn-limit retry.

Codex may replay dozens of older user messages alongside its last summary. Turn Guard uses that summary once and adds subsequent work. It keeps the upstream session ID, window and handoff boundary in memory so that later requests append to the same handoff. A new compaction or an edit to the earlier history causes the plugin to rebuild the handoff.

## Continuing in a new Codex session

If Pirten returns the cumulative call limit again on the retry, the plugin ends the stream with a local handoff notice. The task is paused. Other upstream errors pass through to the client.

1. In the affected session, send `Pirten 交接` as a message by itself. This creates a local summary. Skip this step if you already received the handoff notice.
2. Copy the entire `Pirten 续接 …` line, then run `/new` in the same project with the Pirten plugin selected.
3. Paste that line as the first message. The plugin supplies the saved summary and asks the model to resume the work.

Each command is specific to one handoff. Use it within one hour on the same running plugin and account. The plugin holds up to 64 summaries in memory. A successful claim binds the summary to that new session for history replay. If the plugin reloads or the command expires, send `Pirten 交接` again in the original session. The manual handoff uses the same bounded text summary as Codex compaction. [Pirten's handoff guide](https://free.pirten.com/handoff)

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
