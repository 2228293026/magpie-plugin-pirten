# Pirten provider for Magpie

This plugin adapts <https://free.pirten.com/v1> as a Magpie/OpenAI Responses provider. It handles Codex compaction locally and offers optional history folding.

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

The default `turnGuard.onLimit` setting is `preserve`. Ordinary requests keep the user and assistant messages, tool calls, tool results and session identifiers supplied by the client. The client controls when to start a new session. The plugin returns Pirten's cumulative call limit directly to the client.

When Pirten explicitly suspends an account for a low pass rate, the plugin returns the original HTTP 403. For two minutes it answers further conversation requests on the same login with that error locally. The next user request after the cooldown goes upstream. Only Pirten can lift an account suspension.

Existing explicit history settings still apply. To keep the original messages on an older installation, select **保留原始轮次** on the settings page. Pirten evaluates conversation length and actual tool use. Folding and compaction can replace older structured calls and results with text, which may affect grading.

- `fold` folds older history after `maxTurns` model turns. The default threshold is 85 and the default checkpoint retains at least 30 recent turns. A history-length rejection can trigger one emergency fold and retry.
- `compact` asks the host to compact when the gateway rejects the number of turns in the replayed history.

## Codex compaction

Select the model listed under **Pirten Free API** in Magpie. When a separate provider already owns `pirten`, the plugin model typically appears as `pirten-plugin/gpt-6.3-astra`. Check the exact name with `magpie models codex`.

With Turn Guard enabled, the plugin answers Codex `/compact` and automatic summary requests locally through Magpie's Responses adapter. Codex receives a text summary and uses it for subsequent turns. This works independently of the turn threshold and the choice of checkpoint or lossless archive for ordinary requests.

The summary extracts user requests, progress, paths, and recent tool results from the conversation. Long entries and sections can lose detail. The summary uses the `turnGuard.maxDigestChars` budget (18,000 characters by default). Disabling Turn Guard forwards summary requests to the configured provider.

## API

- Base URL: `https://free.pirten.com/v1`
- Models are discovered from `GET /models`. The account checked during adaptation returned `gpt-6.3-astra`.
- Requests use OpenAI Responses and `store: false`, replaying the history supplied by the client.
- The adapter does not make panel-login or check-in requests.

## Local tests

Use the offline test suite for integration checks. It uses synthetic histories and mocked responses. Live test conversations on a regular Pirten account can count towards the account's pass rate.

```sh
npm test
```
