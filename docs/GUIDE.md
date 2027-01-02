# Guide and tools

Last updated: 2027-01-01

Selective Memory Brain is a private, long-term memory for the AI apps you use. What you save in one
chat can come back in the next one, in the same app or another. A memory stays asleep until you say
something that touches one of its cues, so only what matters comes into the chat.

## Connect it to Claude

1. Create an account on the [home page](/) and accept the terms. You must be at least 18 years old.
2. In Claude, open Settings, then Connectors, and choose Add custom connector.
3. Paste the address shown on the Connect apps screen. It ends in `/mcp`.
4. Sign in when asked, and choose read and write, or read only.
5. If you want Claude to use your memory in every chat, copy the instructions on the Connect apps screen into your Claude preferences. They are yours to change.

Other apps that take a remote MCP server connect with the same address. You can disconnect any app on
the Connect apps screen.

## Things to try

- **Save a fact**: "Remember that I'm allergic to peanuts and that my sister Ana picks the restaurants." Claude saves two memories and tells you what it saved.
- **Have it come back**: in a new chat, ask "Is the satay sauce safe for me?" The peanut memory wakes, because the question is close to its cues.
- **Ask what is saved**: "What do you have saved about my trip to Lisbon?" Claude searches your memories and shows what matches.
- **Correct something**: "The dentist moved from Tuesday to Friday at 9." Claude saves the new time and archives the old one.
- **Keep work going across apps**: "Open a project for the garage cleanout. The goal is an empty garage by March." Any app you connect can read the board and carry on.
- **Keep a to-do**: "Remind me to buy fish oil by Friday." It is listed at the start of each chat until you say it's done.

## The tools

Claude picks these itself; you never have to name one. **Reads** changes nothing you saved.
**Adds** puts in something new. **Changes** can replace, archive, close or delete something that was
there. Tools that keep track of the chat note when it started and what it was shown, and your next
app is told when the last chat was and with which app. With write access they also use up a
reminder once it is given, and make a memory that comes back a little stronger. A read-only
connection gets the tools that read, and can ask you for the list of your whole library. It never
changes a memory or uses up a reminder.

### Memories

| Tool | What it does | Access |
|---|---|---|
| `brain_wake` | Opens your memory at the start of a chat: the time, rules you approved, reminders, open to-dos and active projects | Reads, and keeps track of the chat |
| `brain_sweep` | Finds the memories your message touches. The message is used for matching and is not saved | Reads, and keeps track of the chat |
| `brain_recall` | Searches your memories, or reads one in full | Reads |
| `brain_recall_deep` | Reads one memory with its history: first version, strength, and what replaced it | Reads |
| `brain_timeline` | Lists the memories made around a date | Reads |
| `brain_library_list` | Lists every active and archived memory, a page at a time. You say yes each time, in Review | Asks you first |
| `brain_write` | Saves memories, one per fact. It can add to a memory you already have, or archive one it corrects | Changes |
| `brain_checkpoint` | Saves where a long chat stands, after you say yes | Changes |
| `brain_forget` | Archives a memory. You can restore it in the web app | Changes |
| `brain_memory_archive` | Archives a memory that no longer holds, and names the one that replaces it | Changes |
| `brain_memory_cues_commit` | Adds cues to memories, so they wake more easily | Adds |

### Upkeep

| Tool | What it does | Access |
|---|---|---|
| `brain_status` | Counts your memories and shows how upkeep is going | Reads |
| `brain_memory_cue_audit` | Lists memories that have no cues of their own | Reads |
| `brain_sleep` | Weakens memories unused for a week, after you say yes. It never deletes or archives one | Changes |
| `brain_consolidate_commit` | Finishes a sleep: joins memories that say the same and archives ones that were contradicted | Changes |
| `brain_dream` | Suggests pairs of memories that may belong together. Each waits for you in Review | Adds |
| `brain_link_add` | Links two memories and says why | Adds |
| `brain_link_list` | Lists a memory's links | Reads |
| `brain_link_remove` | Removes a link. The memories stay | Changes |

### To-dos and projects

| Tool | What it does | Access |
|---|---|---|
| `brain_todo_add` | Adds a to-do, with a due day if you give one | Adds |
| `brain_todo_list` | Lists your to-dos | Reads |
| `brain_todo_complete` | Marks a to-do done | Changes |
| `brain_project_open` | Opens a board for work that spans chats | Adds |
| `brain_project_list` | Lists your projects | Reads |
| `brain_project_read` | Reads one board | Reads |
| `brain_project_update` | Makes one change to a board | Changes |
| `brain_project_close` | Saves the outcome as a memory and clears the board | Changes |

### Meeting rooms

| Tool | What it does | Access |
|---|---|---|
| `brain_room_open` | Opens a room where several AI apps talk a question through, with you as chair | Adds |
| `brain_room_post` | Posts in the room | Adds |
| `brain_room_read` | Reads the room | Reads, and keeps track of the chat |
| `brain_room_close` | Saves a summary as a memory and deletes the posts, once you allow it in the web app | Changes |

### Friends and shared memories

| Tool | What it does | Access |
|---|---|---|
| `brain_friends_list` | Lists your friends by username | Reads |
| `brain_friend_request` | Asks to send a friend request. It waits until you approve it in the web app | Adds |
| `brain_shares_list` | Lists memories sent to you and by you | Reads |
| `brain_share_preview` | Shows the text of a memory a friend sent you | Reads |
| `brain_share_send` | Asks to send a friend a copy of one memory. It waits until you approve it in the web app | Adds |
| `brain_share_accept` | Accepts one memory from a friend, after you say yes | Changes |
| `brain_share_decline` | Turns one down | Changes |
| `brain_share_undo` | Removes a memory you accepted in the last 7 days | Changes |

## You stay in charge

- **Review**: turn it on, and each new memory waits for your approval before any app can recall it.
- **Pause**: while memory is paused, apps get nothing back and save nothing.
- **Edit, archive, restore, delete and export**: all in the web app.
- **What not to save**: passwords, sign-in codes and card numbers. The tools tell apps to leave them out, but nothing blocks one, so don't ask for it.
- **What we keep**: the memories, not your chats. The [Privacy Policy](PRIVACY.md) has the full list, who can see it and how long it stays.

## If something doesn't work

- **Claude says it can't reach the connector**: open Claude's Connectors settings, disconnect it and connect it again. Changing your password also disconnects every app.
- **It doesn't remember**: check that the connector is on for this chat. Then look in the web app: memory may be paused, or the memory may be waiting in Review.
- **It saves too little**: ask it to save, or paste the instructions from the Connect apps screen into your Claude preferences.
- **It refuses to change something**: with Review on, apps can't archive memories, add cues, remove links or complete to-dos. You do it in the web app.
- **"Too many requests"**: wait the number of seconds it gives and try again.

Still stuck, or found a security problem? See [Support](SUPPORT.md). The [Terms](TERMS.md) cover using the service.
