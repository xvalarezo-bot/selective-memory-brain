# How it compares

We looked at popular note and AI memory tools before rebuilding this project, to decide what a
finished version needs and what should stay different. Details and prices were checked in
December 2026 and change often, so check each product's own site.

| | Selective Memory | Basemode | Basic Memory | Mem0 | Obsidian |
|---|---|---|---|---|---|
| What it is | Personal memory server for AI apps | Team memory for Claude Code | Markdown notes AI can read and write | Memory API for developers | Notes app |
| How memories come back | Cues matched by exact phrase **or meaning**; only cued memories load | Hand-written whole-word keyword triggers, plus a block loaded every time | AI searches notes (full text and semantic) | Retrieved by the developer's app | You open them |
| Web app to browse and edit | Yes | Yes | Cloud plan | Dashboard | Desktop and mobile app |
| Connect AI apps | MCP with OAuth, read-only option | Claude Code | MCP, read-only option | SDKs and MCP | Community plugins |
| Self-host for free | Yes (MIT) | No | Yes (AGPL) | Open-source core | App is free, sync is paid |
| Paid hosted plan | Optional, off by default | Yes | Yes | Yes | Sync and Publish |

Others we looked at: **Zep** and **Letta** (memory for agent developers), **Supermemory** (hosted
memory, broad recall), **Alma** (a full memory app with quick setup).

## What a finished version needed

Every product people actually use had these, so this rebuild has them too:

- Sign-up and a short first-run setup that ends with a working recall.
- Browse, search, edit, archive and delete memories in a web app, as a list or as a graph of shared cues.
- The web app in English and Spanish.
- Clear connection steps for each AI app, with OAuth, and read-only connections.
- Privacy controls: pause, see and disconnect apps, export, import, delete account.
- Easy self-hosting and plain docs.

## What stays different

**Recall by cues, the way people remember.** A smell or a song brings back a memory without being
asked for by name. Here, each memory has a few cues, and a message wakes a memory when it touches
a cue in words or in meaning.

- Unlike **keyword triggers** (Basemode), you don't have to predict every wording. "Is the satay
  safe for me?" wakes a memory cued "peanut allergy".
- Unlike **loading everything** or a large block every time, a memory costs nothing until
  something cues it, so a big memory stays cheap and quiet.
- Unlike **search-only tools**, the AI doesn't have to think of searching. The sweep runs on every
  message, and an empty result means nothing is added.

**Meeting rooms** let several AI apps work through one question with you as chair, and save the
outcome as a memory. We didn't find this elsewhere.

## A paid plan, if you run it for others

The project is free to self-host, with nothing held back. Whoever hosts it for other people can turn on a paid
plan that raises one limit, how many memories an account holds ([DEPLOY.md](DEPLOY.md#charging-for-a-plan)). It is off
unless the host sets it up.
