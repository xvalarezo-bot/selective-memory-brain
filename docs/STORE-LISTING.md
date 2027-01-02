# Claude connector directory: listing draft

Nothing here has been submitted. It is the text for the form and what has to be settled first. The rules
are Anthropic's [review criteria](https://claude.com/docs/connectors/building/review-criteria),
[submission guide](https://claude.com/docs/connectors/building/submission) and
[directory policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy),
read on 2027-01-01. Read them again before sending: they change.

## The form

**Server name** (100 characters at most)

> Selective Memory Brain

**One-liner** (200 at most)

> Memories that stay asleep until something you say wakes them. Private, yours, and shared by the AI apps you connect.

**Description** (2,000 at most)

> Selective Memory Brain keeps facts, preferences, decisions and plans you want your AI apps to remember. Save something in one chat and it can come back in the next, in Claude or in another app you connect.
>
> Each memory has cues: words you would really use when it matters. When a message touches a cue, that memory comes back and the rest stay out of the chat. You can also search your memories, or ask what is saved about something.
>
> It also keeps a to-do list, project boards for work that spans chats, links between memories, and meeting rooms where several AI apps talk a question through with you as chair.
>
> You stay in charge in the web app: see, edit, archive, restore, delete and export everything. Turn on Review to approve each new memory first, or pause memory at any time. Apps can connect with read and write access, or read only. Messages are used to find matching memories and are not saved.
>
> You need a free account, and you must be at least 18 years old. The service is in beta, in English and Spanish.

**Categories** (one to five): pick from the form's own list. Productivity fits; the list wasn't readable from outside the form.

**Addresses**, on the live domain:

| Field | Address |
|---|---|
| Server | `/mcp` |
| Documentation | `/docs` |
| Privacy policy | `/legal/privacy` |
| Support | `/legal/support` |
| Icon | `/icon-512.png` (512 x 512, no transparency) |

**Use cases**: the six under "Things to try" in [GUIDE.md](GUIDE.md). Three are required.
**Before connecting**: an account on the web app. **Access**: reads and writes.
**Sign-in**: OAuth 2.0 with dynamic client registration and PKCE (S256).

## Where each rule stands

| Rule | Here |
|---|---|
| A title, `readOnlyHint` and `destructiveHint` on every tool | `src/mcp-hints.ts`. A tool without a line doesn't compile; `test/e2e/tool-hints.test.ts` calls every read, every tool that says it only adds, and twice every tool marked as safe to repeat, and compares the account's tables before and after |
| Reads and writes in separate tools | Yes. `brain_project_update` makes several kinds of change to one board, all of them writes |
| Descriptions say what a tool does, and don't tell Claude how to behave | Reworded, with the server instructions; `test/unit/store.test.ts` |
| No tool named that isn't offered | Friend and share tools are left out, with every mention, while `MEMORY_SHARING` is off |
| Only the conversation data the tool needs | `brain_sweep` takes the current message, matches it and doesn't store it |
| Public documentation, troubleshooting, three examples | `/docs`, English and Spanish |
| Money | The directory policy has no rule against a paid plan; the submission form asks what people need first, accounts and plans included. No tool sells, pays or mentions a plan |
| Sign-in discovery | `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, both pointing at the guide, the policy and the terms |

## To settle before sending

1. **Ask Anthropic about sweeping each message.** This is the one most likely to hold up the listing. Rule 1.E allows only the data a tool needs, and `brain_sweep` takes every message. The case to make: a cue can only wake on words the tool sees, and the message isn't kept. With the user's yes, its text also goes to OpenAI to be turned into numbers, as the privacy policy says. Write to mcp-review@anthropic.com first.
2. **Memory as a category.** The policy (1.G) says software must not store conversation content to build user profiles, or change Claude's behavior across sessions. Nothing published says how that applies to a memory the user owns, but the directory lists several, seen on 2027-01-02: [Mem0](https://claude.com/connectors/mem0), [Vertiso Memory](https://claude.com/connectors/vertiso-memory) and [Configure Memory](https://claude.com/connectors/configure). That makes a refusal on this ground less likely, not impossible. Ask in the same message.
3. **Return addresses on a changing port.** Claude Code signs in through `localhost` on any port, and Anthropic asks servers to ignore the port there. This server wants the exact address that was registered. It is a change to sign-in, so it needs a pull request of its own.
4. **A test account with made-up memories**, for the verified review. Its password never goes in this repo or in the form.
5. **The business name and postal address** on the legal pages still say "not published yet".
6. **The address name in the directory** can't be changed once published. Choose it with care.

**With the paid plan on** ([DEPLOY.md](DEPLOY.md#charging-for-a-plan)), read on 2027-01-02:

- **Claude**: say in the form that an account is free up to its limit, and that a paid plan raises it.
- **ChatGPT**: OpenAI's [app guidelines](https://developers.openai.com/apps-sdk/app-submission-guidelines) don't allow an app to sell a subscription, show plans or
  promote an upgrade, or link to where one is bought. People may sign in to an account they already pay for. So no tool, answer or listing text may
  name the plan, its price or the page; `test/unit/billing.test.ts` and `test/e2e/billing-stripe.test.ts` hold the tools and the words at the limit to that.

Left out on purpose: an MCP server card. It is still in beta, and Claude doesn't ask for one.
