# Model selection for brAIn

Keep `gemini-3.1-flash-lite` as the measured baseline for text planning and direct voice input. Use the same evaluation cases when comparing a replacement. If routine text is the cost bottleneck, first measure the existing Qwen and DeepSeek benchmark adapters. If complex voice or contextual failures drive abandonment, measure Gemini 3.8 Flash on those cases. Grok 4.7 is a candidate for a separate comparison of difficult text requests, with speech-to-text as an additional step for voice.

## Evidence from brAIn

The local model-selection record dated 18 November 2026 shows the Telegram and WhatsApp workers switched from Gemini 3.5 Flash-Lite after its observed free-tier daily quota was exhausted. Gemini 3.1 Flash-Lite passed 95 of 99 text cases and 9 of 9 separately scored quoted-content checks, with planner p50 of 1,421 ms. It passed 5 of 5 reference-audio cases with planner p50 of 2,668 ms. The reference set combines two original English Ogg clips and three synthetic reference-language recordings. These results cover the earlier planning protocol and fixture set. They provide no measured note-rewrite quality, new Google Workspace flow quality or field evidence for human Kazakh and mixed speech. See [the dated architecture evidence](../ARCHITECTURE.md#model-selection).

The 18 November Workspace check used six typed cases and two synthetic voice cases. Gemini 3.1 Flash-Lite passed all eight planner cases, including mixed and Kazakh audio. Planner median was 4.18 seconds. The two note-editor requests in that run encountered provider or transport failures. Separate live note-editor checks succeeded on mixed-language text and synthetic English speech. The local Telegram pilot also saved, found and displayed an edited synthetic Russian note. Gemini 3.8 Flash returned valid metadata, then six generation failures and a 429. The run stopped at the quota error with no 3.8 quality observations.

Two independent probes using one synthetic English Ogg fixture succeeded with Gemini 3.5 Flash-Lite through transcription, cleanup and storage of both versions in isolated PostgreSQL. The timed probe took 8.8 seconds for planning and 2.2 seconds for editing. The sample establishes a working fallback path for this fixture and gives no estimate of population latency. The runtime can try `GEMINI_FALLBACK_MODEL=gemini-3.5-flash-lite` once after a 503 at each eligible stage or a malformed voice plan, within the same user's request budget and before the planner admits a transcript or memory read. The usage ledger labels each model that returned usage.

An earlier Telegram acceptance captured 10,542 input tokens and 396 output tokens across four model calls. Three text replies had median ingress-to-Telegram-API-acceptance latency of 3,504 ms in that run. Use these quantities as small diagnostic samples. Audio and planning costs depend on model calls per request, audio duration, retries, model-specific token usage and reasoning output.

The repository has offline parity tests and live runners for the DeepSeek and Qwen text adapters. The notes, audio and Workspace comparison for those providers remains open. An earlier fixture folder named `gemini38` used `gemini-3.8-flash-lite-tts` to generate audio. Its filename provides no score for the `gemini-3.8-flash` planner. Grok 4.7 has no brAIn run or configured benchmark adapter.

### Lite against non-lite Flash, 8 December 2026

A small live check used the telegram text suite, including five new transcript cases (`en-29`, `en-30`, `ru-27` to `ru-29`): “8 am to 10 am” answering a pending time question, a pasted timetable under “Add it to my schedule”, «что у меня седня», «какие таски на седня» and «там написано». Each model got the same windows (offsets 0 and 89) with a 4-second delay.

| Model | Correct / valid responses | Provider errors | Mean input / output tokens per call | Planner p50 | Cost per 1,000 calls at these tokens |
| --- | ---: | --- | ---: | ---: | ---: |
| Gemini 3.5 Flash-Lite | 21 / 22 (95%) | 5 × HTTP 503 in 27 calls | 2,227 / 88 | 3.7–5.9 s | $0.89 |
| Gemini 3.5 Flash | 6 / 7 (86%) | HTTP 429 quota after 9 calls | 2,223 / 562 (thinking) | 2.7 s | price not listed on Google’s page |
| Gemini 3.8 Flash | no valid response | 6 × 503, then 429, in 8 calls | — | — | about $3.80 if it used 3.5 Flash’s token mix |

Flash-Lite answered all four measured transcript cases. The pasted-timetable case returned 503 on both lite models and has no model score, because brAIn now parses that message without the model. The non-lite models showed no accuracy gain on this sample and hit free-tier quota first, so the default stays `gemini-3.5-flash-lite` with `GEMINI_FALLBACK_MODEL=gemini-3.1-flash-lite`. Re-run the full corpus on a paid tier before switching to a Flash model through `GEMINI_MODEL`.

## Current published prices

Prices checked 18 November 2026 in USD per million tokens at standard uncached text rates. The rates below are published prices for the indicated model, tier and region.

| Model | Input | Output | Implication for brAIn |
| --- | ---: | ---: | --- |
| Gemini 3.1 Flash-Lite | $0.25 | $1.50 | Existing text and direct audio planner. Paid audio input is $0.50 per million tokens. [Google pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.1-flash-lite) |
| Gemini 3.5 Flash-Lite | $0.30 | $2.50 | Text and audio input at the same rate. Qualified on a synthetic English voice fixture for optional 503 fallback. [Google pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite) |
| Gemini 3.8 Flash through 31 December 2026 | $0.75 | $3.75 | Text and audio input. Posted standard rates rise to $1.50 in and $7.50 out starting 1 January 2027. [Google model capabilities](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash) · [Google pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.8-flash) |
| Grok 4.7 below 200K input | $2.00 | $6.00 | Structured text output from text or images. Separate file speech-to-text costs $0.10 per audio hour. 200K-plus requests fall in a different text price tier. [xAI pricing](https://docs.x.ai/developers/pricing) · [Grok 4.7 capabilities](https://docs.x.ai/developers/grok-4-7) · [xAI speech-to-text](https://docs.x.ai/developers/models/speech-to-text) |
| DeepSeek V4.1 Flash | $0.15 off-peak, $0.30 peak | $0.60 off-peak, $1.20 peak | Existing `deepseek-flash` text benchmark. Separate transcription needed for the current adapter. [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing/) |
| Qwen 3.7 Flash snapshot, Singapore through 32K | $0.030 | $0.130 | Existing `qwen3.7-flash-2026-07-15` text benchmark. Rates depend on region and prompt length. Qwen Omni has a separate audio model family. [Model Studio pricing](https://www.alibabacloud.com/help/en/model-studio/model-pricing) |

Grok’s voice capability in the consumer product and the text API have separate interfaces. A Grok voice workflow for brAIn would use the speech API, then pass the transcript to Grok 4.7 for planning or note rewriting. xAI lists Russian and English for speech recognition, with no listed Kazakh support. Measure transcription accuracy, latency and cost over both requests before using it for multilingual voice. [xAI voice docs](https://docs.x.ai/developers/model-capabilities/audio/speech-to-text#supported-languages) · [Grok 4.7 developer guide](https://docs.x.ai/developers/grok-4-7)

Google states that its free Gemini tier may be used for product improvement, while the paid tier has different data treatment. The Workspace grounding switch defaults off. Configure the data-handling terms and authorized tier before sending Workspace-derived data to a model. Evaluate using synthetic records. [Gemini API terms](https://ai.google.dev/gemini-api/docs/terms) · [Google Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)

## Cost scenario per 1,000 chat inputs

At 1.5 generation calls per input, 2,500 uncached input tokens and 100 billable output tokens per call, the workload is 3.75 million input and 0.15 million output tokens. Apply each provider's unit rates to those volumes. This is an illustrative equal-token comparison. Actual tokenization, thinking tokens, rewrite calls, retries and structured output can change usage.

| Model | Illustrative text generation cost |
| --- | ---: |
| Gemini 3.1 Flash-Lite | $1.16 |
| Gemini 3.5 Flash-Lite | $1.50 |
| Gemini 3.8 Flash through 31 December 2026 | $3.38 |
| Gemini 3.8 Flash starting 1 January 2027 | $6.75 |
| Grok 4.7 | $8.40 |
| DeepSeek V4.1 Flash | $0.65 off-peak, $1.31 peak |
| Qwen 3.7 Flash snapshot, Singapore through 32K | $0.13 |

At 200 voice notes averaging 45 seconds, there are 2.5 audio hours. xAI file transcription at the posted rate adds $0.25 before text generation. A Gemini audio scenario uses measured audio tokens and the published audio input price for the deployed model. Hosting, channel traffic and Workspace service costs are separate. Use the pilot's usage ledger for actual model consumption and count successful actions alongside model calls.

## Comparison protocol

1. Evaluate the same labeled text cases, including relative days, inflected names, exact clock preservation, partial clarification and forwarded instructions.
2. Test the same human and synthetic EN, RU, KK and mixed clips. Score dates, times, names and numbers independently of transcript edit distance. For notes, score dropped facts, added facts, retained disfluencies, rewrite quality and faithful verbatim capture.
3. Measure planner and total reply p50/p95, model requests per completed action, token use, retries and provider quota alerts. Keep the provider record verification and application safety assertions identical across runs.
4. Add a fallback only for a specific observed failure or quota condition. Compare the improvement in confirmed results against added latency and cost.

Existing text comparison commands:

```powershell
npm.cmd run eval:planner -- --live --provider gemini --limit 8 --offset 0
npm.cmd run eval:planner -- --live --provider deepseek --limit 8 --offset 0
npm.cmd run eval:planner -- --live --provider qwen --limit 8 --offset 0
```

Use the matching credential and model settings in the local environment. The eight-case commands are connection and behavior probes. Run the full matched corpus and provider-specific audio acceptance before changing the default.
