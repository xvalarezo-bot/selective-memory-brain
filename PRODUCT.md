# Product

<!-- impeccable:product-schema 1 -->

Written from Xavier's redesign brief (December 2026) and the README. Nothing here came from an
interview; lines marked *(inferred)* are read from the code or docs and wait for his confirmation.

## Platform

web

## Users

People who use more than one AI app (Claude, ChatGPT, Gemini, Grok, Muse) and are tired of
re-explaining themselves to each one. The web app is the owner's window into their own brain.
Most owner checks happen on a phone: a quick look at what an app saved, a tap to approve or
reject something waiting in Review, a glance at a project's next step. Longer sessions (editing
cues, reading the graph, setting up connections) happen at a desk *(inferred)*.

## Product Purpose

Selective Memory Brain lets someone switch AI apps without starting over. Every connected app
shares one private brain. A memory stays asleep until a cue in the conversation wakes it, and
only the memory that matters wakes, not everything the brain knows. Success is the handoff: told
ChatGPT something in the store, and Claude had it at the desk, with nothing pasted between them.

## Positioning

Memory that remembers the way people do, by cues, and is shared across rival AI apps instead of
locked inside one. Other AI memory either loads everything into every chat or waits for exact
trigger words; this one wakes one memory when the conversation touches its cue.

## Operating Context

- AI apps connect over MCP with a personal URL or token, approved for read or read and write.
- Apps save memories, to-dos, project whiteboard changes and links straight away; with Review on
  (off for new accounts, the owner's choice) those wait in the owner's Review inbox until approved.
- The owner's web app screens: landing and sign-in, Memories (list, spiderweb graph, timeline),
  Review inbox, Projects whiteboards, To-dos, Brain status, Recall, Rooms, Connect, Privacy and
  settings, plus first-run onboarding and the consent screen an app opens when it asks to connect.
- English and Spanish everywhere, chosen with a toggle and remembered.

## Capabilities and Constraints

- Memories carry cues, a type (fact, event, how-to rule), salience, strength that grows with use
  and fades with disuse, and links (related, supports, contradicts, part of, replaces).
- A brain can be paused; a paused brain returns nothing on purpose.
- Strict Content-Security-Policy: only the server's own scripts. No third-party requests from the
  page, so no hosted webfonts, analytics or CDNs.
- No router or component library; React 19 + Vite with plain CSS.
- Redesign work changes presentation only: no behavior, API, MCP tool or database changes.

## Brand Commitments

- Name: Selective Memory (Selective Memory Brain in docs). Tagline: "Switch AI apps without
  starting over."
- The spiderweb memory graph is the signature element; Xavier's verdict on it was "love".
  Everything else quiets down around it.
- The app names may be named in text (seven in the no-account demo at /demo, as simulated chats). No app logos, no copied app screens, no implied
  endorsement by any AI company.
- The README walkthrough wording ("purple umbrella", "the handoff worked") is the canonical demo.
- Not wanted: a generic SaaS dashboard look, purple-gradient AI styling, cream and terracotta,
  near-black with one acid accent.

## Evidence on Hand

- README.md "Try the handoff" walkthrough and docs/ (CONNECT, ARCHITECTURE, DEPLOY).
- No testimonials, user counts, press or benchmarks exist. Do not invent any.
- Screenshots and tests use synthetic data only.

## Product Principles

1. Quiet until cued: screens stay calm, and emphasis appears where something woke or waits.
2. The owner is in charge: anything an app saved is visible, reviewable and reversible.
3. Private by default: nothing on the page talks to anyone but this server.
4. Phone first: every owner check works one-handed on a phone.
5. Both languages are first-class: every new string ships in English and Spanish.

## Accessibility & Inclusion

WCAG 2.2 AA: text contrast 4.5:1 (3:1 for large text), visible keyboard focus on every control,
touch targets at least 44 px on phone, prefers-reduced-motion respected including the spiderweb
animation, and no sideways scrolling at phone width on any screen.
