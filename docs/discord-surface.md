# Discord surface

Status: in progress on branch `claude/slack-qm-integration-o4y3ag`. This is the working plan; it becomes the operator doc as the surface lands.

## Decisions

- **One chat platform per instance.** An instance runs Slack or Discord, never both. Startup refuses configuration that sets both. `reach`, hand-offs, approvals and principal deliveries go to whichever platform is configured, so there is no per-person routing and no surface column in the directory.
- **QM is the source of truth for identity.** On Slack the workspace admits its members. On Discord nobody acts until their Discord account is linked to an active QM principal. Core classifies an unlinked `discord:<id>` as a guest everywhere (`classify()` in `src/identity/identity-service.ts`), so a bot bug cannot admit an unknown user. Deactivating the QM user blocks the Discord account.
- **Self-serve linking with Discord OAuth** (`identify` scope). The user signs in to QM, opens `/connect/discord` (optionally with a bot-issued ticket), and approves on Discord. The callback must finish in a browser whose portal session is the QM user who started it, the Discord user must match the ticket when one is present, and a QM user has at most one Discord account. The Discord token is discarded.
- **Channels trust the requester.** Only the requester must be linked. Replies post in the channel even when unlinked members can read it. Channel scopes still never load personal context, and the bot acts only in allowlisted servers.
- **Unlinked users** get a rate-limited DM with a link to connect, and nothing else.
- **`/qm` slash command** with `link`, `unlink`, `stop` and `model` subcommands; its replies are ephemeral.
- **Scope:** everything the Slack surface does that Discord supports.

## Configuration

| Variable                       | Purpose                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_BOT_TOKEN`            | Bot token (Bot tab)                                                                                                                                                                                                                                                                                                                      |
| `DISCORD_APPLICATION_ID`       | Application / OAuth client id                                                                                                                                                                                                                                                                                                            |
| `DISCORD_CLIENT_SECRET`        | OAuth client secret, used only for account linking                                                                                                                                                                                                                                                                                       |
| `DISCORD_GUILD_IDS`            | Comma-separated allowlist of servers the bot acts in                                                                                                                                                                                                                                                                                     |
| `DISCORD_TRUST_SERVER_MEMBERS` | Optional, default `false`. When `true`, every channel the bot has seen in an allowed server counts as an all-internal room: a linked person speaking there, and scheduled work owned by one, can use org credentials and org memory as in a direct message. Set it only when every member of the allowed servers may see the org's data. |

The OAuth redirect is `<portal URL>/v1/discord-link/callback`; core builds it from the configured portal URL and linking reports itself unconfigured without one.

### Discord Developer Portal setup

On **Bot → Privileged Gateway Intents**, enable **Message Content Intent**. Leave **Presence Intent** and **Server Members Intent** disabled; QM does not request them.

On **OAuth2 → URL Generator**, select the `bot` and `applications.commands` scopes, then grant these bot permissions:

- View Channels
- Send Messages
- Create Public Threads
- Send Messages in Threads
- Read Message History
- Attach Files
- Add Reactions
- Pin Messages

The resulting minimum permissions integer is `2252109051432000`. **Embed Links** is optional; enabling it changes the integer to `2252109051448384`. Apply the same permissions to the QM bot role in every channel where QM should work, because channel overrides can remove role permissions.

Do not grant Administrator, Manage Server, Manage Channels, Manage Roles, Manage Threads, Mention Everyone, or Manage Messages. QM deletes and edits only its own messages; Discord's dedicated Pin Messages permission is sufficient for its pin/unpin action.

## Done

1. `11b033b` Chat-surface table (`src/surfaces/chat-surface.ts`) replaces `surface === "slack"` checks that apply to any chat platform; prompts render identically for Slack.
2. `8cf5c45`, `0b36212`, `14806ac` Identity guard and self-serve linking: `src/identity/discord-link.ts`, `src/api/routes/discord-link.ts`, portal `/connect/discord` and callback handler, web UI link notices. Independent review accepted (86/100) after fixes.
3. PR 3, bot and core chat (`src/discord/`). Shared surface pieces moved to `src/surfaces/`: `surface-core-client.ts` (generic half of the Slack core client, plus a streaming `onSnapshot` hook), `turn-flow.ts`, `delivery-claims.ts`, `envelope-staging.ts` (caller supplies the key), `conversation.ts`, `safe-cut.ts`, `surface-runtime.ts` (`createSurfaceRuntimeReconciler`). Startup refuses Slack and Discord together. The gateway runs under the `discord:gateway` lease, deliveries under `discord:delivery-dispatch`, staged-message replay under `discord:envelope-replay`; staged messages share the existing `slack_staged_envelopes` table. Link prompts are limited to one per user per six hours through the rate-limit table. Intents: Guilds, GuildMessages, MessageContent, DirectMessages. A thread's `channelRef` is the raw parent channel id, as on Slack, so the `discord` tool can post to it. Gateway connect failures back off exponentially up to 30 minutes so a misconfigured app does not spend Discord's daily identify budget. `/qm` replies are deferred, then edited.

   Not yet in PR 3: the conversation audience is the requester only (linked members who can view the channel need the member roster, PR 5); the `discord` tool's read actions still go through the Slack context puller; no stop button on a status message; streaming shows only when the run executes on the gateway instance (other instances' deltas never reach its local turn stream), otherwise the reply arrives whole. A gateway stopped before READY during a Discord incident that accepts IDENTIFY but never answers READY keeps identifying about every 15 seconds until READY arrives; it processes nothing and is torn down then.

4. Web UI settings show a Discord account card (`plugins/web-ui/src/discord-account.ts`) next to the Slack one when linking is configured: the linked Discord username and link date with an Unlink button, or a link button to `/connect/discord`. The OAuth callback returns to `/settings?discord=<status>`, and `GET /v1/discord-link` reports `username` and `linkedAt` from the stored link; the username is kept in the link's optional `label`, so links made before it existed show the Discord id.
5. Approval buttons (`src/discord/approval-cards.ts`, `src/discord/approvals.ts`). Command approvals, credential (keychain) requests and app-access requests post as messages with buttons; a click is deferred within Discord's 3 seconds and decided through the same core paths Slack uses. Command approvals go to the requester's DM, as on Slack (the approval store now enqueues them for any chat surface), and only the requester's click counts; the resumed turn replays the stored request with an idempotency key, and its reply lands in the original conversation. Credential cards post in the requesting conversation and only the credential owner can decide; app-access cards go to the owner's DM and carry the delivery id, from which the request is read back. Button ids are `qm:cmd:<once|session|always|deny>:<id>`, `qm:key:<once|standing|deny>:<askId>` and `qm:app:<approve|decline>:<deliveryId>`. A credential card decided elsewhere keeps its buttons until clicked, then shows the outcome. `getApproval`, `decideDeploymentAccess` and `keychainApprovals` moved into the shared surface core client.
6. Per-session models. A session can carry its own model choice (`sessions.runtime`, JSONB), which a turn uses when it does not name a model itself: per-turn request > session > scope override > org default. Subscription (Codex/Claude) accounts route to the session's model on every surface. `/qm model` opens a picker for the current Discord DM or thread's session: a provider dropdown (Claude, Codex for a ChatGPT subscription, then other providers by name), then a model dropdown with the current model preselected, with Back, Use default and Cancel buttons; `/qm model name:` sets a model directly and autocompletes, and `default` clears it. The web composer reads the session's model first (browser storage is only a cache for chats not yet created), saves deliberate pick changes through the session patch (`POST /v1/sessions/:id` with `runtime`, `null` to clear), and web turns carry `pinRuntime` so the first message of a new chat saves its pick. Changing a session's model requires write access to the session (web: `App.writableSession`; Discord: a linked participant acting in that thread), is validated like the model picker (`setSessionRuntime`, `availableRuntimeError`) and audited as `session-runtime.update`. At turn time the saved model applies only if it is still available to the speaker's account; otherwise the turn falls back to the scope or org default, so a stale pick or a participant on a different subscription never fails the turn.
7. Crons created in a Discord thread or DM default to that conversation and their fires queue `discord` deliveries back to it. A scheduled run now gets the surface tool of the chat surface it delivers to instead of always Slack's. Not yet: `reach` to a named channel (`#name`) resolves only Slack channels.
8. Live status for runs the bot didn't submit. While it holds the gateway, the bot checks every 5 seconds, and on connect, for active runs in `discord:` threads that would get a result delivery (`deliversRunResult`). It follows any run it isn't already following. A Discord human run, such as one left behind by a deploy or an approval resume, is followed like a submitted turn: live status, then the reply, or a failure note, in its status message. A secret-drop or keychain-ask resume gets status only, removed when the run ends, because its reply goes through the resume's own delivery. Other surfaces' runs, crons and monitors are not followed. A run with no status message yet is adopted only after 5 seconds, and never while the bot is still submitting to that thread, so the bot doesn't race its own submits. A pending run's wait counts progress of the run ahead of it, so a message queued behind working runs keeps its `Queued` status instead of reporting a stall.

## Remaining

### PR 3 follow-ups

- Independent review accepted at `a899994` (88/100) after four rounds of fixes.
- Live QA once the bot is in the test server with Message Content enabled, then the staging end-to-end pass.

### PR 4: interactions, files, reactions

- Status-message stop button; reaction and member intents when their features land.
- Inbound attachments only from Discord's CDN hosts into `stageBlob`; outbound uploads within the server limit, otherwise a QM file link.
- `[[react: …]]` directives and inbound reactions on messages the bot has a stake in.
- Private replies: ephemeral for interactions, DM otherwise.

### PR 5: directory, hand-offs, admin, docs

- Channel audience: the requester plus linked members who can view the channel (needs the GuildMembers intent).
- Channel directory push with `discord:` ids; people come from QM links, not a Discord roster.
- `reach` and principal deliveries target the configured platform.
- Pinned model header and channel topic.
- Admin install page (stored bot token) and linked-accounts view.
- Operator docs: this file, plus what Discord cannot do (email lookup, group DMs, acting as the user, Slack's AI pane, Slack Connect external access, HTTP events).

## Voice notes

`TRANSCRIBE_MODEL=<custom provider id>:<model id>` (for example `allmodels:openai/gpt-transcribe`) turns on transcription: a Discord voice message's audio goes to that OpenAI-protocol custom provider's `/audio/transcriptions` endpoint with its stored key, and QM gets `(voice note) <transcript>` with the audio still attached. It is the only setting; there is no schema change. A malformed value fails at startup; a missing, Anthropic-protocol or keyless provider fails per message, leaving the audio attached with a note that it couldn't be transcribed. When transcription fails, QM also posts "⚠️ I couldn't transcribe that voice note." once, where the turn replies, as soon as the turn is accepted. Unlike turn-failure notes it does not require a mention: a voice message cannot mention QM, and only voice notes QM already handles are transcribed.

A voice message has no text, so it can't mention QM: voice notes are handled in DMs, in replies that ping QM, and in threads QM follows, where every linked participant's voice note is transcribed and its audio sent to the provider. Unlinked senders and messages QM ignores are never transcribed.

## Verification

- Tests through real paths with a fake Discord REST client and gateway, in the style of `test/slack-*.test.ts`; each bug-fix test fails on old code.
- Locally: affected tests, `npm run typecheck`, lint. CI runs the full suite.
- Live QA in the developer's Discord test server: link from a DM prompt, DM conversation, mention to thread to unprompted follow-up, approval button, file round trip, unlinked user sees only the prompt, deactivated user refused. The OAuth link step needs a public portal, so the final end-to-end pass runs on the Fly staging app with its callback registered in the Discord app.
- Per PR: an independent fresh-context review and the Wall of shame lens reviews recorded in the PR description.
