# Engagement + AI Summary tabs: agreed design (2026-12-10)

> **Historical:** written for the multi-flavour app (Windows app, browser extension, screenpipe, Ollama; tag
> `archive/multi-flavour`). See [README.md](../README.md) for what Activity Log is today: one web container.

Two new tabs next to Timeline | Actions | Sessions, in every flavour (PARITY.md applies). Since 0.2.0 the web
container is the only flavour; the Windows app and extension notes below are history (tag `archive/multi-flavour`).

## Model
- Every flavour connects to an OpenAI-compatible endpoint: LiteLLM in production (vLLM behind it),
  Ollama `/v1` for testing. Settings > AI model: base URL, key, model, optional vision model.
  The Windows app drops its Ollama-only code (sp-ask.mjs, start/stop Ollama).
- No model configured: both tabs show "Connect an AI model in Settings"; features.mjs declares it.

## Engagement
- Counts: messages the user sent, posts/comments/replies, reactions/follows/connects, profiles viewed.
  Received messages are context inside a conversation, not engagements. AI assistants (Claude,
  ChatGPT, Copilot) are NOT engagements.
- "Social" = somewhere a person talks to or publishes to other people (social networks, messaging,
  work chat, forums/comments, email). Not job boards, shopping, news, search, banking.
- No per-platform rules. The AI classifies each app/site once (cached per install); analyst can
  override in Settings (list of classified sites/apps, social on/off).
- Detection: live AI pass every ~2 min while recording over new social-app actions; fuller pass at
  stop; on demand ("Build summary and engagements") for older/imported sessions. AI-found rows marked.
- People: exact display-name match merges automatically (case/accents ignored); analyst merges/splits
  by hand; AI suggests likely matches, never merges silently. Per session only; cross-session
  linking is done by another system from the JSON.
- Profile pictures: small crops (~96 px) of the person's avatar, located by the vision model, taken
  even when "Keep screenshots" is off (full picture discarded). Extension captures the tab only on
  social sites for this. Marked AI-found; click to see source screenshot (if kept), remove, or pick
  another crop. Merged person: newest picture large, others on platform chips. No vision model:
  initials in a coloured circle.
- Layout: People cards (newest first) with platform chips and engagements in time order; "Your posts
  and comments" by platform; "Suggested matches" (merge / dismiss). Each row links to Timeline.
- Works live (current recording) and for saved sessions.

## AI Summary
- Only after recording stops. One short paragraph, 3-8 timed bullets, one engagement line.
  No judgements; only what the log shows; redacted text never sent.
- Saved in the session (model + time), in JSON/TXT export and share file, Regenerate button.

## Ask AI
- Gets a tool to look up engagements and people.

## Session JSON (format version 2)
people[{id,name,identities[{platform,display_name,handle,profile_url,avatar{jpeg_base64,time,frame,source}}],
        merged_by,suggested_matches[{person,reason,confidence}]}]
engagements[{id,time,platform,platform_kind,kind,person,text,url,thread,source,confidence,actions[],frame}]
platforms[{key,name,social,source}]
summary{text,bullets[{time,text}],engagements,model,generated_at}
JSON export includes avatars unless "Leave out profile pictures" is ticked; TXT never does.
