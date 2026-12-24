# Pirten provider for Magpie

This plugin adapts <https://free.pirten.com/v1> as a Magpie/OpenAI Responses provider. It folds older turns from the request before the service's 100-turn session limit is reached; it does not modify the client’s local conversation history. The default threshold is 85 turns.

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

The plugin folds old history at 85 turns by default, keeping the latest 30 turns verbatim. If the gateway still returns a turn-limit error, it tries an emergency fold and one retry. The setting page exposes threshold, mode, and logging options; `turnGuard.maxTurns` may be 20–98.

## API

- Base URL: `https://free.pirten.com/v1`
- Models are discovered from `GET /models`. The account checked during adaptation returned `gpt-6.3-astra`.
- Requests use OpenAI Responses and `store: false`, replaying the folded history.
- The adapter does not make panel-login or check-in requests.
- The 100-turn rule is service-side. This plugin manages the history it sends; it does not change the gateway's counter or claim to bypass other service or policy limits.

## Local tests

```sh
npm test
```
