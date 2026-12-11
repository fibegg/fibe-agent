# Mobile agent client contract

All REST paths include `/api`. Guarded REST routes accept `Authorization: Bearer <agentPassword>` (or the existing `token` query parameter); `/ws?token=…&conversation_id=…` uses the same password. Without configured `agentPassword`, guards are open. Use an explicit conversation ID. `AgentAuthGuard` applies to `/api/conversations`, including the prompt-answer and request-state routes. Native clients should send the bearer credential on all requests.

## Contract mapping

The scoped send retains its existing 201 status; the unscoped send retains 202. Existing `requestId` (UUID), `storeGeneration`, `executionState`, `resolvedPolicy`, upload `filename`, history `imageUrls` / `attachmentFilenames`, and prompt `questionId` remain supported. Obtain `{ deliveryScope: { accepted: true, conversationId, storeGeneration } }` from `GET /api/agent/status?deliveryScope=true&conversationId=<id>` before an identified send. Persist that scope and the exact payload for retries. `questionId` is the existing prompt identity; `promptId` exposes the same UUID additively.

## Sends and Stop response

`POST /api/agent/send-message` (202) or `POST /api/conversations/:id/agent/send-message` (201, existing Nest default):

```json
{"text":"","conversationId":"…","images":["stored.png"],"attachmentFilenames":["stored.pdf"],"busyPolicy":"steer","requestId":"<UUID>","storeGeneration":"<UUID>"}
```

All body fields are optional; scoped routes use the path ID. `text` may be absent/blank with existing uploaded images/documents in this conversation or image `data:` URLs. Entirely empty requests return 400 with the existing text-required message. For attachment-only sends, missing/unsafe upload identities return 400. Text-bearing requests retain their existing upload validation/acceptance behavior. REST image-only sends and existing WebSocket sends accept image data URLs. Policy is `reject` (default), `queue`, or `steer`.

Success: `{ accepted: true, messageId, conversationId?, resolvedPolicy?, executionState?, resolution: "started" | "steered" | "queued", fallbackReason? }`. Only handled immediate steering reports `steered`. When a provider retains the complete steer prompt for its next turn, the queued execution carries no duplicate image/document/audio context; persisted message attachments remain unchanged. A queued steer fallback reports `queued`, with `steer_unsupported_content` for unsupported attachments, `steer_unsupported` when no steer method exists, or `steer_queued` when the provider queues/restarts rather than immediately handling it.

Same request UUID and semantic body replay the original admission identity and resolution without executing again; the existing `executionState` continues to report current execution progress. Identity includes text, conversation, ordered images/documents, busy policy, and any `responseFormat`. The send handler maps a changed body to 409 `REQUEST_ID_CONFLICT`, a stale scope to 409 `STORE_GENERATION_CHANGED`, and an uncertain execution outcome to 409 `REQUEST_OUTCOME_UNKNOWN`. Its exception carries `{ error, messageId? }`. The runtime's global HTTP filter serializes these exceptions as `{ statusCode: 409, message: "Unknown error", error: "ConflictException" }`. Never automatically create a replacement request after a conflict.

Other send errors retain their existing statuses and messages: 400 `text is required and must be non-empty` or `Uploaded file not found`, 403 `NEED_AUTH`, 404 `Conversation not found`, and 409 with the busy reason. A guard rejection is 401 `Unauthorized`. DTO validation is 400. The global filter uses `{ statusCode, message, error }` with the exception class name in `error` and the first validation message when the exception contains a message array.

Successful receipts are persisted on existing user messages for as long as that conversation's current history remains; reset/deletion or caller-message cancellation rotates the store generation. In-flight admissions are memory-only and removed on settlement. Only permanent validation rejections (invalid body or unknown uploaded file) are cached in process memory, bounded to the latest 1000 receipts; transient rejections such as busy/auth/conversation availability are re-evaluated on retry; entirely empty HTTP bodies retain their existing immediate 400 validation before admission; eviction or process restart ends their replay retention. Legacy receipts lacking a saved outcome retain existing execution-state recovery behavior.

`POST /api/agent/interrupt` or `/api/conversations/:id/agent/interrupt` interrupts the response only; unchanged response. `DELETE /api/conversations/:id/queue/:turnId` cancels queued work; existing response unchanged.

## Uploads and history

`POST /api/uploads?conversationId=<id>` multipart file: existing `{ filename }` plus `{ storedFilename, originalFilename, mediaType, size, kind }`, where `kind` is `image` or `document` and `size` is bytes. Existing type policy and 20 MiB limit remain: blocked types are 400 `Unsupported or blocked file type`; oversized multipart files are 413 `FST_REQ_FILE_TOO_LARGE`. Download via authenticated `GET /api/uploads/:filename?conversationId=<id>`.

`GET /api/conversations/:id/messages` and `/api/messages` retain array responses and gain per-message `attachments: [{ storedFilename, originalFilename, mediaType?, size?, kind }]`. Metadata is persisted beside uploaded files and in message history. Old records without metadata are returned unchanged: clients use the stored filename from `imageUrls` / `attachmentFilenames` when attachment metadata or originalFilename is absent. No metadata is synthesized into legacy messages. Existing filename arrays remain authoritative upload identities.

`GET /api/conversations/:id/messages` accepts optional paging. `?limit=N` (integer 1-500) returns the newest N messages; `?before=<messageId>&limit=N` returns the N messages immediately before that message; `before` alone returns every earlier message. Pages are oldest first with the same element shape (activity usage enrichment included) and carry `X-Has-More: true|false` (older messages exist before the first returned one). An unknown `before` id is 404 `Message not found`; an invalid `limit` (non-integer, below 1, above 500, repeated) or empty `before` is 400. Without either parameter the full array is returned exactly as before, with no `X-Has-More` header.

`/ws?...&activity=none` skips the connect-time `activity_snapshot` for that connection; live `activity_appended` / `activity_updated` events during a turn are unchanged. Clients that omit the parameter keep receiving the snapshot.

## Request replies

Saved assistant messages add optional `requestId: string`, the canonical lowercase UUID of the identified send that owns the turn. The runtime omits the field when the turn had no identified send, for synthetic notices such as restart recovery, and on legacy messages without attribution. A present field is never `null`. User rows are unchanged. All representations of the saved assistant row use this field, including `/api/conversations/:id/messages` with or without paging, `/api/messages` with or without `conversationId`, and saved messages in `/api/data-privacy/export`. The current `message` WebSocket event carries a user row. `stream_start`, `stream_chunk`, `stream_end`, `structured_output`, `/api/conversations/:id/live`, and `activity_snapshot` carry transient data or activity entries and gain no reply fields. There is no new event or snapshot.

A turn's reply is its saved final user-visible assistant message, including a structured answer, the existing no-visible-output response, or a partial response saved when Stop interrupts a turn. If a turn saves multiple assistant messages, its finalization selects the last user-visible assistant answer saved by that turn, excluding tool/activity records and recovery notices. Other assistant rows produced by the same identified turn also carry its `requestId`. Callers use the `replyMessageId` from the state read to select the reply by exact message `id`.

Each handled steer shares the reply of the turn that absorbed it. Several request IDs can therefore resolve to the same `replyMessageId`. The assistant row's `requestId` remains the turn owner's ID, or is omitted if that turn began without an identified send. A steered request can resolve to that row even when the row has no `requestId`. The state read is authoritative for handled steers and for deciding whether a reply is ready.

### Read request state

`GET /api/conversations/:id/requests/:requestId?storeGeneration=<UUID>` uses `AgentAuthGuard`. Pass the explicit conversation ID, the original request UUID (versions 1–8, case-insensitive, normalized to lowercase), and exactly one `storeGeneration` query value, the lowercase v4 UUID from the saved delivery scope. There is no request body. The read uses the active conversation store and does not create a conversation, a generation, or an admission.

200 returns `{ requestId: string, executionState: "pending" | "running" | "completed" | "failed" | "outcome_unknown", replyMessageId: string | null }`. All three keys are required. `replyMessageId` is the reply's saved message ID in this conversation. It is `null` until the reply and the request's association have committed to history, or if the request has no associated reply. `pending`, `running`, and `outcome_unknown` return `null`. `completed` may return `null` for receipts from before reply linking. `failed` returns a reply ID only if the runtime saved a response for that failed turn, such as a partial answer on Stop. A stream event or a history read can become visible before settlement. Readiness requires `completed` and a non-null `replyMessageId` from this read. Fetch or page history and match the exact ID when the caller needs the message body.

400 uses the runtime error envelope with `message: "Invalid requestId"` for a malformed request UUID, or `message: "storeGeneration must be a UUID"` for a missing, repeated, or invalid generation. The guard returns the existing 401 Unauthorized response. 404 `{ "statusCode": 404, "message": "Request not found", "error": "NotFoundException" }` covers a missing conversation, unknown or expired request, a different conversation or generation, and a request without a persisted admission. Both the active store and the receipt must match the supplied generation. 429 and server errors use the existing runtime error handling and carry no request state. A 404 is an unavailable receipt and does not authorize an automatic resend.

Request state and reply associations live in the current conversation history and have no time-based expiry. Reset or deletion makes prior receipts unavailable. Cancelling an identified queued turn removes its user receipt and rotates the store generation. That also invalidates reads pinned to the prior generation for other requests in that store, even when their history rows remain. Validation rejections and in-memory admissions without a stored user row are outside this read. A normal restart with the same history and generation preserves settled states and saved links. An admission still `running` at recovery becomes `outcome_unknown` with a null reply ID and is never automatically executed again. An eligible `pending` request can resume in persisted queue order. Recovery of an old-generation pending receipt does not make it readable with a new generation. A restart notice cannot satisfy a reply lookup.

### State transitions

| Case | Request state and reply |
| --- | --- |
| Starts at once | Admission persists `pending`, then checkpoints `running` before the provider call. Successful settlement is `completed` with the saved reply ID. The first read may already see `running` or a terminal state. |
| Queued | Normally `pending` while waiting, then `running` when execution begins. It gets its own reply on success. A steer fallback with `resolution: "queued"` also gets its own reply. If it already crossed the provider-effect checkpoint while attempting to steer, it can read `running` while visibly queued. |
| Steered | `running` before the provider is asked to steer. Only handled steering uses the absorbing turn's result. It settles with that turn and shares its reply ID, if any. This also applies when an existing queued request is promoted and the provider handles the steer immediately. |
| Queued request cancelled | A successful queue removal deletes the receipt. The read returns 404. There is no `cancelled` state. If execution won the race and removal reports `removed: false`, read the request normally. |
| Stop during a run | The interrupt receipt acknowledges the attempt. The request keeps its current state until the turn settles. If the run is interrupted, it settles `failed`, with the partial reply ID if one was saved or `null` otherwise. If the run finishes normally before Stop takes effect, normal completion applies. Stop does not remove other queued requests. |
| Run fails | Settles `failed`. A run that saves no assistant reply has a null reply ID. Execution state describes runtime settlement. For example, a direct CLI turn can complete with command error text as its saved answer. |
| Runtime restarts during a run | A still-`running` receipt becomes `outcome_unknown` with a null reply ID. An already committed settlement with its reply survives. A pre-effect queued admission that is still `pending` in the current generation can run after restart. |
| Retry with the same request ID | With the original generation and semantic body, replay the existing send admission and its current `executionState`. An eligible persisted `pending` admission may resume after restart. A settled request is never executed again by this retry and keeps its reply ID. A changed body for a retained receipt yields `REQUEST_ID_CONFLICT`. An old generation yields `STORE_GENERATION_CHANGED`. An unknown execution outcome yields `REQUEST_OUTCOME_UNKNOWN`. The existing send statuses and bodies apply. |

### Compatibility and examples

Check `GET /api/runtime-config` first. Only `requestReplyLink: true` advertises this contract. A missing field or `false` means there is no advertised link. For those runtimes, the reply observation surfaces show only “Conversation updated” when they observe a conversation update. Never infer a reply from ordering, timestamps, queue position, stream completion, or the absence of a link on another message. On a supporting runtime, a missing message `requestId` means that row has no primary attribution. A null state-read `replyMessageId` or 404 supplies no reply for that delivery.

Only the two history routes (including scoped pages) and the message array in the data export gain optional `requestId` on attributed assistant rows. `/api/runtime-config` gains `requestReplyLink`. Existing fields and responses, including send and retry receipts, Stop and queue responses, history status codes, order and headers, stream events, and snapshots, otherwise remain unchanged. The request-state read is a new response.

Examples use conversation `inbox` and store generation `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`. For example, read `GET https://fibe.example.com/api/conversations/inbox/requests/11111111-1111-4111-8111-111111111111?storeGeneration=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa` for the first request.

Started request, state read while running and after completion, followed by its history response. The same array element shape is used for a page such as `?limit=1`.

```json
{"requestId":"11111111-1111-4111-8111-111111111111","executionState":"running","replyMessageId":null}
```

```json
{"requestId":"11111111-1111-4111-8111-111111111111","executionState":"completed","replyMessageId":"a1111111-1111-4111-8111-111111111111"}
```

```json
[{"id":"a1111111-1111-4111-8111-111111111111","role":"assistant","body":"Here is the result.","created_at":"2026-12-11T12:00:00.000Z","requestId":"11111111-1111-4111-8111-111111111111"}]
```

Queued request before it starts and after its own turn completes. A provider-effect steer fallback can return `running` with the same null reply ID while queued.

```json
{"requestId":"22222222-2222-4222-8222-222222222222","executionState":"pending","replyMessageId":null}
```

```json
{"requestId":"22222222-2222-4222-8222-222222222222","executionState":"completed","replyMessageId":"a2222222-2222-4222-8222-222222222222"}
```

Example send receipt for a request queued after the provider was asked to steer. The later state read resolves this request to its own turn.

```json
{"accepted":true,"resolution":"queued","fallbackReason":"steer_queued","messageId":"99999999-9999-4999-8999-999999999999","resolvedPolicy":"steer","executionState":"running"}
```

Handled steer after the absorbing turn completes. The first request above and the steer select the same assistant row.

```json
{"requestId":"33333333-3333-4333-8333-333333333333","executionState":"completed","replyMessageId":"a1111111-1111-4111-8111-111111111111"}
```

Successful queue removal (200), followed by the request-state read (404). The same 404 body applies to unknown and expired IDs.

```json
{"accepted":true,"removed":true,"conversationId":"inbox","queueCount":0,"messageId":"44444444-4444-4444-8444-444444444444"}
```

```json
{"statusCode":404,"message":"Request not found","error":"NotFoundException"}
```

Stop acknowledgement (202), followed by the state read (200) after interruption saved a partial message. Without a saved partial the same read has `replyMessageId: null`.

```json
{"accepted":true,"action":"interrupt","interrupted":true,"conversationId":"inbox"}
```

```json
{"requestId":"55555555-5555-4555-8555-555555555555","executionState":"failed","replyMessageId":"a5555555-5555-4555-8555-555555555555"}
```

Failed run without a saved reply (200).

```json
{"requestId":"66666666-6666-4666-8666-666666666666","executionState":"failed","replyMessageId":null}
```

State after restart interrupted a run (200), followed by the existing same-ID send retry error (409).

```json
{"requestId":"77777777-7777-4777-8777-777777777777","executionState":"outcome_unknown","replyMessageId":null}
```

```json
{"statusCode":409,"message":"Unknown error","error":"ConflictException"}
```

Identical retry after completion returns the original scoped send resolution (201) with the current state. The state read still returns the first request's completed result above.

```json
{"accepted":true,"resolution":"started","messageId":"11111111-1111-4111-8111-111111111111","conversationId":"inbox","executionState":"completed"}
```

Example input and auth errors from the request-state read.

```json
{"statusCode":400,"message":"storeGeneration must be a UUID","error":"BadRequestException"}
```

```json
{"statusCode":401,"message":"Unauthorized","error":"UnauthorizedException"}
```

An unchanged `stream_end` event followed by an unchanged live snapshot of retained stream text. Neither response supplies the persisted reply identity.

```json
{"type":"stream_end","conversationId":"inbox","model":"codex","streamId":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","revision":4,"structuredOutput":false}
```

```json
{"conversationId":"inbox","streamId":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","revision":4,"isProcessing":false,"streamText":"Here is the result.","structuredOutput":false,"currentActivityId":null,"queuedTurns":0,"queue":[],"startedAt":"2026-12-11T11:59:58.000Z","finishedAt":"2026-12-11T12:00:00.000Z","pendingPrompts":[]}
```

`runtime-config` from a supporting runtime and from an older runtime. The older runtime's history is also shown.

```json
{"userAvatarUrl":null,"userAvatarBase64":null,"assistantAvatarUrl":null,"assistantAvatarBase64":null,"agentProvider":"codex","agentProviderLabel":"Codex","simplicate":false,"lockChatModel":false,"structuredOutput":false,"requestReplyLink":true}
```

```json
{"userAvatarUrl":null,"userAvatarBase64":null,"assistantAvatarUrl":null,"assistantAvatarBase64":null,"agentProvider":"codex","agentProviderLabel":"Codex","simplicate":false,"lockChatModel":false,"structuredOutput":false}
```

```json
[{"id":"a8888888-8888-4888-8888-888888888888","role":"assistant","body":"Here is the result.","created_at":"2026-12-11T12:00:00.000Z"}]
```

## Recoverable prompts

`GET /api/conversations/:id/live` retains all existing live fields and adds `pendingPrompts: [{ promptId, questionId, kind: "question", question, placeholder } | { promptId, questionId, kind: "confirmation", message, confirmLabel, cancelLabel }]` (conversationId may also be included). Prompts with no conversationId are included in every conversation snapshot and can be answered from any conversation; only prompts with an explicit conversationId enforce that scope. Prompts survive socket reconnect, until answered, timeout, or runtime shutdown; they are not durable across runtime restart.

Prompt events `ask_user_prompt` / `confirm_action_prompt` include identical `promptId` and legacy `questionId`. Answer with WebSocket `answer_user_question` `{ promptId, answer }` or `confirm_action_response` `{ promptId, confirmed }`; legacy `questionId` is accepted as the same identity. REST: `POST /api/conversations/:id/prompts/:promptId/answer` with `{ answer: string }` or `{ confirmed: boolean }` returns 200 `{ accepted: true }`. Unknown, expired, wrong-conversation, wrong-kind, or already answered IDs return 409 `{ error: "stale_prompt" }`; WebSocket replies use `error` events with `error: "stale_prompt", statusCode: 409`. Web refreshes live state on stale errors.

## Sequencing and reconnect

Live snapshots include `streamId: string` and `revision: number`. `stream_start`, `stream_chunk`, `stream_end`, and `queue_updated` events carry the same fields. Revisions increase per conversation per emitted event; snapshots read the last emitted revision. The stream identity is stable for a runtime's conversation sequencing epoch, changing after runtime restart or conversation deletion/recreation (revisions restart at zero). Gemma-routed CLI streams use the same sequencing and conversation broadcasts. Subscribe and buffer, fetch history/live, then apply only events in that epoch newer than the snapshot. A changed stream identity requires a fresh snapshot. There is no replay cursor. At stream end, refresh history and deduplicate by persisted message ID.

Live snapshots and `stream_start`, `stream_chunk`, and `stream_end` events also include `structuredOutput: boolean`. It describes that stream, not the provider's capability: `true` for a turn requested with `responseFormat`, `false` for ordinary text and direct CLI turns. While a completed stream's text remains in the existing short-lived live snapshot, its flag is retained even after the active request settles. With no active or retained stream, the flag is `false`. Each following turn supplies its own value, so a conversation can mix structured and ordinary answers.

A client rendering structured responses should not display `streamText` or `stream_chunk.text` as prose when this flag is `true`; those strings contain the serialized final JSON. Use the existing `structured_output.output` event or fetch the persisted message's `structuredOutput` after `stream_end` and on reconnect. The event payload, JSON text, and message-history representation are unchanged. The `structured_output` event itself has no replay cursor or message identity; reconcile rendered messages using persisted history IDs. Older runtimes may omit the flag.

## Models, effort and model lock

`GET /api/runtime-config` is public and preserves its existing response fields, adding `lockChatModel: boolean`. It is `truthy(process.env.LOCK_CHAT_MODEL)`: trimmed, case-insensitive `1`, `true` or `yes` is true; absent/other values are false. A locked client disables model selection. Existing clients may ignore the field; clients talking to older runtimes decode it as optional.

The same response exposes `structuredOutput: boolean`, derived from the selected strategy's actual `supportsStructuredOutput()` predicate, including its configured transport. Reading this capability does not invoke a model. Clients should request structured responses only when it is `true`; a missing field from an older runtime does not advertise support. This capability does not guarantee that every model accepts every schema. A structured request failure does not automatically start an ordinary replacement turn.

`requestReplyLink: boolean` is a top-level sibling of `structuredOutput` and `lockChatModel`. It is `true` when the runtime implements the saved-message field and the request-state read defined above. The capability is independent of provider, model, and steer support. Supporting runtimes always emit a Boolean. Older runtimes can omit it.

Model choices remain the existing string array from authenticated `GET /api/model-options`; no new model-options shape. Existing WebSocket `get_model` / `set_model` `{ model: string }` and `model_updated` are unchanged. Effort uses the fixed shared `EFFORT_OPTIONS` list: `low`, `medium`, `high`, `xhigh`, `max`, exactly as web chat. Use existing WebSocket `get_effort` / `set_effort` `{ effort: string }` and `effort_updated`; there is no new effort-capability endpoint.

Sequencing fields are additive. Existing live fields (`isProcessing`, `currentActivityId`, `finishedAt`) retain their existing meaning and finalization timing, including the short persistence-settlement interval after stream_end. Existing download URLs and Content-Disposition headers are unchanged; clients select display/export names from attachment metadata.
