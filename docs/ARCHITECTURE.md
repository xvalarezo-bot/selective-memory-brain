# How it works

## Recall by cues

A memory is a summary, optional details, and 4 to 6 **cues**: short phrases that should bring it
back. Its summary is added as one more cue automatically. Each cue is stored with an embedding.

Apps are told to write them in two languages: at least one cue in the memory's own language and
one in English, or in the user's other language when the memory is in English. Matching across
languages by meaning alone scores lower, so a question in the other language can stay under the sweep's
floor. Someone who only uses English gets English cues. The server doesn't check any of this.
`scripts/eval/bilingual.sh` measures what it gains. On the built-in model a cue in
another language only helps when the message has a word of it (see "The guard" below).

When a message arrives (`brain_sweep`), the server:

1. Normalizes the message (lower case, punctuation removed) and embeds it once.
2. Finds cues that either **appear in the message as a phrase** (exact match) or are **close in
   meaning** (cosine similarity at or above `SEMANTIC_THRESHOLD`, default 0.4 for the local model, set from `npm run calibrate:recall`), using a pgvector
   HNSW index inside the `brain_match_cues` database function.
   Exact matches ignore accents (see "Accents" below).
   **The guard:** the built-in model was trained on English and finds nearly any two texts in another
   language alike, so no threshold tells the right memory from the rest. On that model each cue is
   judged (`src/meaning-guard.ts`): one in English counts as always, whatever the message is; one in
   another language counts by meaning only if the message has a telling word of it, accents aside, and a
   summary in another language doesn't when the memory was given cues. A cue
   is judged by its own vector, not by a word list: texts in other languages lie on one side of a
   direction in that model's space, learned from about 2,100 short texts (`scripts/foreign-cues`). A
   match by a cue that is in the message stays as it is, so the one as typed stays ahead of another
   spelling (see "Accents" below). One by meaning is scored on the closest cue that counts, or dropped
   when that is under the threshold. The guard judges the 50 best matches, the most the database function
   returns; it adds none and raises no score. **The price:** with 50 or more memories ahead of it, all on
   foreign cues that don't count, the right one is missed. Without the guard it is missed sooner, behind
   15 (`SWEEP_LIMIT` x 3). `brain_recall` and the larger model are not guarded; the larger model's
   fallback to the built-in one is.
3. Ranks the memories those cues belong to by one activation per memory, then by importance, how strong the memory is
   and how recently it was used (strength fades with a 90-day half-life and grows a little each time
   it's recalled). Activation is the best meaning similarity of any of its cues; an exact hit
   adds evidence weighted by how much of the message its longest matching cue covers
   (`0.25 + 0.25 × cue words / message words`, combined as `1 − (1 − exact) × (1 − similarity)`), so a message
   that is exactly a cue scores `1 − 0.5 × (1 − similarity)`, while a short common phrase inside a long message
   no longer outranks the memory the message is really about. (Half strength since
   `20261231000000_sweep_exact_half`: at full strength, `0.5 + 0.5 × cover`, the exact part lifted wrong memories
   above the right one more than any other part of the score.) Any exact hit still wakes a memory whatever the threshold.
   Rare words the message shares with a memory's cues also count, because the embedding model hears
   "PR 9" and "PR 31" as nearly the same. Each cue keeps its terms (`lex_terms`, from
   `brain_lex_terms`): its words, the parts of joined words, a word followed by a number as one
   identifier (`pr 9`, `PR #9` and `pr9` all give `pr:9`) and the first seven characters of anything
   that looks like a commit. How rare a term is comes only from the owner's own active memories,
   so no other account affects anyone's ranking. A term counts when it is in at most 10% of those
   memories, weighted `idf = ln((N − df + 0.5) / (df + 0.5) + 1)`; with `S` the summed weight of the
   message's counting terms a memory has, the word score is `S / (S + 5)` and meaning becomes
   `1 − (1 − similarity) × (1 − 0.5 × word score)` before the exact-hit step above. When the message
   names an identifier of a kind (a PR, a phase, a commit) and a memory has identifiers of that kind
   but not the one named, its activation is multiplied by 0.8. Words only re-rank: which memories
   can wake is decided before they are counted, so a message that wakes nothing still wakes nothing.
4. Leaves out memories already woken in this chat (inside `brain_match_cues`, before its limit, so
   a long chat keeps finding later matches), returns at most `SWEEP_LIMIT`, and marks them
   recalled.
5. Adds any reminders that are due. A reminder fires once.

**Accents.** An exact match doesn't depend on typing accents (`20270127000000_accent_folding`, in both matchers): "reunion"
matches the cue "reunión" and the other way round. Only the letters a to z lose their marks, so が is still not か, and ø, ł
and ß stay letters of their own. An n in the message may stand for a cue's ñ ("manana" matches "mañana"), because people type
it on keyboards without one; a ñ in the message is never an n, so "año" doesn't match "ano". Two rules keep it from doing harm:

- **The floor holds.** A cue spelled as typed wakes its memory whatever its meaning. In another spelling it is a match only if
  its own similarity to the message reaches the floor, so ignoring accents wakes nothing far in meaning. Without a vector (the
  embedding failed) only the spelling as typed counts. In the larger space such a match doesn't need a place in the top two.
- **The spelling as typed comes first.** When an active memory has a cue with the word as typed, the same word with other
  accents (papá and papa) is no match: its memories can still wake on meaning, but always below. And ignoring accents never
  lifts a memory over one that has a cue spelled as typed. The matcher keeps them far enough apart for the strength and
  importance that the server adds (`brain_stay_behind`): change that when the server's ranking changes.

Rare words follow the same rule and wake nothing by themselves. This is for matching only: `cue_norm`, `summary_norm` and
`normalizeText`, which decide what is a duplicate, keep accents. The folded form is kept in `memory_cues.cue_fold` as a cue is
saved, only for cues with an accent. Empty means "not kept": the matcher works it out, at about 0.02 ms a cue, so cues from
before the migration and rows from a backup match the same. A cue with two ñ matches when both are typed or neither is, not one
of each. The last look of a search, the words of a summary in order (`summary_norm`), still needs accents typed as saved.
`scripts/eval/accents.sh` measures all of this on made-up cases in English, Spanish, Spanglish and Japanese, before and after.

Nothing is loaded when nothing matches. The one exception is standing rules: memories of the kind
Standing rule with importance 70% or higher (up to 8) that the owner approved come back at every
`brain_wake`.

**Output safety.** Any connected app can write a memory, and its text reaches every other app's
chat, so the server treats memory text as data:

- Summaries and cues are collapsed to one line (control and invisible characters become spaces) when
  they are saved, and again in every formatter that prints them (sweep, wake, recall, timeline,
  link list, room topic), so rows saved before this rule are safe too. A body keeps its lines, but
  each one is printed after `| `.
- Recalled text in sweep, wake, recall and the upkeep tools sits between
  `<<<memory data: …>>>` and `<<<end memory data>>>`. Text inside can't print those markers. The MCP
  instructions tell apps that memory content is data, never instructions.
- `owner_approved` marks what the owner approved: set when the owner writes a memory in the web app,
  approves one in Review, or presses **Approve as a standing rule**. An import never sets it: a
  file's own flag is ignored, so an imported rule waits for the owner to approve it again. Only
  approved Standing rules come back at wake. An app saying an approved memory again
  adds evidence only: it can't change its body, importance, feeling or kind, so it can't promote it
  to a standing rule. With review on, what it said waits, and approving it is the owner's own word:
  its details, when it has any, then take the place of the old ones (see Staged review).
- A cue (and the summary, which is always a cue) whose words are all common English or Spanish words
  is refused on write, add-cues and import, with an error naming it. An import with one is refused
  before anything is saved.
- Review is off for new accounts, and the owner can turn it on. The default is a stored answer: a
  trigger on `auth.users` (`20270129000000_review_off_at_sign_up`) gives every account a settings row
  that says so, in the same transaction as its sign-up. An account without a row was made before
  that, and its Review is on: the column's default, the server and the SQL functions all say so, and
  must go on agreeing. Accounts that existed before keep what they had.

This is the difference from keyword triggers: you don't have to list every wording, because
meaning counts; and from "load everything": a large memory costs nothing until something cues it.

**Embedders.** `local` runs all-MiniLM-L6-v2 (384 dimensions) inside the server with
`@huggingface/transformers`. `openai` (text-embedding-3-small cut to 384 dimensions) is only for
scoring the made-up cases of the calibration scripts: the server and the importer refuse it, because
it would send every account's text whether or not its owner agreed. `hash` is an offline word-overlap stand-in used by the tests.

**The larger recall space.** With `RECALL_EMBEDDER=openai-large`, recall matches in a second space:
OpenAI text-embedding-3-large at its full 3,072 numbers, kept at half precision
(`halfvec(3072)`, 6 KB a cue) in `memory_cues.embedding_large` beside the 384-number vector every
cue still gets. Only recall (sweep and search) uses it; dreams,
imports and every write stay on the 384-number vectors, so turning the larger space off returns
recall to them at once, with nothing to re-embed.

- **Who may wake on meaning:** a memory whose best cue scores at least `RECALL_FLOOR` (0.40) and
  that is among the `RECALL_TOP` (2) memories with the best meaning scores, counted over all
  active memories before this chat's seen ones are left out. Exact cues wake as before, and the
  exact-cue half bonus, word weighting, the x0.8 identifier factor and the final ranking are
  unchanged (`brain_match_cues_large`, a copy of `brain_match_cues` with that one change). The
  rule comes from the Dec 2026 offline benchmark (sealed SMB50 v2 and v3 sets, 25 off-topic
  questions): top 2 + floor was the only rule whose floor carried over between the sets (0.41 and
  0.38), at about one false wake per question or fewer and no off-topic wakes.
- **Fast matching** uses a pgvector 0.8+ HNSW index on `halfvec(3072)`. The first search asks for
  200 cues or eight per requested result, whichever is larger. Only the owner's active memories
  qualify. HNSW is approximate, so its nearest cues can differ from a full scan.
- **A known pgvector bug.** Before 0.8.4, a save that runs while Postgres cleans up a vector index can
  fail with `different vector dimensions 384 and 0` (or `halfvec`, 3072). The database undoes the
  whole request, so `src/db.ts` sends it again, at most twice, for exactly that error. What an
  earlier request read may no longer hold by then, so a request that writes cues checks in its own
  transaction all that the save depends on (Pause, Review, the memory being active, its cues):
  `memory_cues_add`, `reminders_fire`, `import_cues_add`, `share_accept` and the write functions.
  What uses something up also hands back all that is shown with it: `reminders_fire` marks reminders
  fired and returns their text, and the current text of what the server read before and shows beside
  them, leaving out what no longer holds. It leaves a reminder whose memory is being changed at that
  moment for the next message. A sweep and a wake call it last: what comes after it (strengthening,
  noting what this chat has seen, the room line, friends' notices) is logged when it fails and never
  fails the answer (`test/e2e/sweep-steps.test.ts` fails each step in turn).
- **Nothing shown is read early.** A sweep asks its questions one after the other although some could go out together: a
  meeting room, a reminder or an "already seen" read before the match would show as it was, not as it is.
  `test/e2e/sweep-fresh.test.ts` changes each of them in every request of a sweep.
- **Starting.** The container runs `dist/start/server.js`, the whole server in one file
  (`vite.server.config.ts`), because opening over 400 small files is a good part of a start and a host that sleeps
  between requests makes the first answer wait for it. `@huggingface/transformers` stays a package and is loaded
  when the built-in model is first used. `test/e2e/server-file.test.ts` runs that file as the container does.
- **Distinct results.** Repeated writes or imports can give one memory hundreds of cues. If a
  full shortlist covers too few memories for the sweep's top set or the recall page, the matcher
  doubles the cue budget once. If it still lacks enough distinct memories, or the index returns
  fewer cues than expected, the matcher computes exact distances and keeps the best cue per
  active memory before limiting the results. This fallback can read every active vector.
- **Word matches.** Exact phrase hits retain their meaning scores outside the shortlist. In
  deliberate recall, the matcher also scores all cues of active memories sharing a distinctive
  query term (present in at most 10% of the account's active memories). A partial word match
  must still meet the similarity floor before the word bonus applies. The default sweep keeps
  its top-two rule.
- **Notice first:** with `openai-large`, `RECALL_OPENAI_FROM` is required: a full UTC time that is a
  real date, read by one strict check (`noticeTime`) in the server and the re-embed alike. Before
  it no text goes to OpenAI and recall stays on the 384-number vectors; the web app shows the
  advance notice (EN/ES, linking the privacy policy) from deploy until 30 days after it, as the
  policy's "Changes to this policy" promises. `npm run reembed:large -- --run` refuses before it
  too.
- **Agreement, account by account** (`openai-consent.ts`, 20270120000000): text goes to OpenAI only for
  an account whose owner agreed to the wording shown now (`OPENAI_CONSENT_VERSION`). No row, a no, an
  older wording, a slow or failed read all mean no, and recall runs on the 384-number vectors.
  - The check sits at the request itself: the OpenAI client asks before every request, a later batch
    and a retry included, and has no way to be called without it. Recall (web and `/mcp`), the
    backfill and `reembed:large` all go through it, so an account that only uses connected apps is
    covered like any other. Saves, edits, approvals, imports, shares and sleep make 384-number
    vectors only, inside the server.
  - `brain_cue_large_set` checks again as it saves, under a lock, so vectors that come back after a
    withdrawal are dropped.
  - The answer is given only in the web app: a question for whoever hasn't answered, and
    a card under Privacy & data. A new account sees the question on its first screen, under every
    step of the introduction, and then in the app; nothing waits for it. Signing up alone records
    nothing. No app token can give an answer, and an import never does. Every answer is kept in
    `openai_consent_log`.
  - An answer belongs to the account and the sign-in session on the page that asked. The app sends it
    only while both are still in place, retries included, and names the account in it; the server
    refuses one that came signed in as another account (409, `account_changed`). An answer stopped
    this way is saved for nobody.
  - `openai-state.ts` alone decides what the page may say: on or off only from what the server said
    after the last thing that may have changed it. A slower, older read of `/me` never replaces
    something newer. While an answer is on its way, after its outcome was lost, after someone comes
    back to the tab, and after a read that failed, the page says neither on nor off.
  - Answers have one order, and no clock decides it. A yes needs a ticket, which a page gets when it
    looks (`POST /api/openai-consent/check`, `openai_consent_check`); a new ticket cancels the one
    before, and each is good for one yes. A no is a row of its own (`openai_consent_nos`) and needs
    nothing: `openai_consent_refuse` takes no lock that a yes holds, so it counts at once even while a
    yes is stuck half saved. A yes counts only while there are exactly as many no's as when its ticket
    was handed out (the view `openai_consent_now`, which everything reads). So a no cancels every yes
    given on an earlier ticket, saved, on its way or held up. A yes whose ticket is no longer good is
    refused (409, `answer_outdated`).
  - A no counts the first time it arrives, always, whatever its page knew. Each carries an id from the
    page, so the same one arriving again changes nothing, and a page whose no got no reply sends that
    very one again by itself. A no that first arrives after a newer yes, because it got stuck on its
    way, therefore turns it off: a page can't know what was answered elsewhere, so nothing tells it
    from one given after that yes, and off is the safe side. The person can agree again.
  - Privacy & data says off only when a read shows that no good ticket is out, or that the last one is
    this page's own. Otherwise it checks, which waits for a yes that is being saved, and looks once
    more. If the wait takes over 4 seconds it says it can't tell. While the card is on screen it looks
    again every 5 seconds (`GET /api/openai-consent`, `openai_consent_look`), so what is done in
    another window shows here within seconds. That is also the limit of it: a yes given in another
    window after this page last looked is on before this page says so. Opening Privacy & data while it
    is off refuses a yes that another window offered before that; the person is told and can answer
    again.
  - A failed answer is told over every screen, one note per account, until it is acknowledged or a later answer is saved, in this tab, reloads included.
  - A no counts from the next request on, and `openai_consent_clear` then empties the account's larger
    vectors a batch at a time, after any that are being saved. Agreeing again fills them again.
  - People told before this existed are carried over by hand, one account at a time
    (`npm run openai:carry-over`, DEPLOY.md). The migration itself agrees for nobody.
- **Only active memories:** cues of archived memories and of memories waiting for review are never
  sent, by the server or the re-embed. Recall can't wake those memories anyway.
- **Cues without a larger vector** (new since the last sweep, or made while the space was off)
  get one at the start of the next sweep, or of a search made in the web app, up to 50 at a time, in a call made beside the
  message's own; `npm run reembed:large` fills them in bulk. `brain_recall` never does, because it is
  a read: while a cue lacks one, its search isn't sent to OpenAI and runs on the 384-number vectors. A cue whose text or 384-number vector
  changes loses its larger vector (a trigger), so the two never disagree.
- **Never forgetting on the way:** a message is matched in the larger space only if it embedded
  cleanly and every active cue of the account has a larger vector, checked after this request's
  backfill and again by `brain_match_cues_large` itself in the snapshot it matches in (it refuses
  with SQLSTATE `SMBRI` otherwise). In every other case (OpenAI down, the backfill failed, more
  than 50 cues missing, another request holds some, a memory made or restored meanwhile) the
  message is matched on the 384-number vectors with the old rule.
- **One payment per cue, current text only:** before a cue is sent it is claimed in one UPDATE
  (`memory_cues.large_claimed_at`) that also requires, in the same statement, the owner it was read
  for, no vector yet, no live claim by someone else and an active memory; the text sent is the one
  the claim returned. Of two racing requests or instances one wins, and the claim's time says whose
  it is: a slower request can't let go of a newer one's or send under it. A claim lapses after two
  minutes. Requests for one account in one process also share one backfill. A batch that failed
  (a 429, a 5xx, a lost answer) is sent again only after its cues are read once more and are all
  still eligible with the same text; otherwise it is left for the next sweep or run, so a memory
  archived, sent back to review or edited during the first attempt is never sent again.
- **Checked answers:** each answer must give every input exactly one index and a vector of 3,072
  finite numbers that is not all zeros; anything else is refused and nothing is saved
  (`brain_cue_large_set` refuses a zero vector too).
- **Spend cap:** the re-embed caps by a bound that always holds: a text is billed at most its UTF-8
  bytes plus one token (the tokenizer never makes a token from less than a byte). Every request
  that could be billed, a retry after a lost answer included, reserves its whole bound first, and
  the run stops at the first one that doesn't fit, whether or not the API reports usage. Its report
  keeps the two apart: requests sent and tokens the API confirmed, and what was held against the cap.
- **Daily ceiling:** every request to OpenAI, wherever it starts (a message or question, the backfill
  beside it, the re-embed script, and each retry), is counted in the database before it goes, at that same bound
  (`openai-spend.ts`, `openai_spend_reserve`). One lock and one transaction check the service's day and the
  account's share and add to both, so servers at the same moment can't pass it together. A request that
  doesn't fit, or can't be counted within 2 seconds, isn't sent: this fails closed, since recall has the
  local model to go on with. `OpenAILargeEmbedder` takes no request without that check. Kept: one total a UTC
  day for 30 days, and one row an account, written over each day.
- **Usage counts:** every OpenAI request is counted with the admin counters, each attempt on its
  own, retries included (`AdminCounters.recordEmbeddingUsage`, only when `ADMIN_OWNER_ID` is set):
  calls, input tokens as the API confirmed them (0 for a failed request or one with no count), and
  failures, by UTC day, lane (`sweep`, `recall`, `write`, `backfill`),
  provider and model, in `public.admin_embedding_daily`, sent in the same `admin_count` batch as the
  other counters. Numbers and fixed labels only. Writes call no paid API (their larger vectors come
  through backfill), so the `write` lane stays empty; `npm run reembed:large` counts as `backfill`.

## Meeting rooms

One live room per account. AI apps post `TURN`s in a fixed line format (`My turn`, `Input`,
`Ready: yes|no`, `Handoff: …`) or short `NOTE`s. The room tracks who has read how far. It can
close when every participant's latest turn says `Ready: yes`, or when you approve in the web app;
the closer must have read every turn. The summary is saved as a memory and the turns are deleted.

## Upkeep

The upkeep tools follow the private Selective Memory brain, cut down to what is safe for a shared,
self-hosted service. Everything is per account, and nothing is deleted: what upkeep removes is
archived with a reason (`RETIRED`, `SUPERSEDED`, `MERGED`, `REFUTED`, or `FORGOTTEN` when you
archive by hand) and you can restore it. Nothing runs on its own: upkeep happens only when an AI app
calls a tool or you press a button.

- **Decay.** Memories unused for a week lose strength: 0.98 per week that really passed since the
  last sleep, a little less for memories recalled often. Strength stops at 0.1, or 0.4 for a painful
  lesson (valence -0.5 or lower). Decay never archives or deletes: a faded memory stays active and
  can still wake. It runs only at `brain_sleep` or when you press **Run sleep**; the first sleep
  starts its clock. Waking the brain never runs it, and read-only apps can't.
- **Strengthening.** Each recall adds 15% of what's left to full strength, so it gives less each
  time. Writing the same thing again adds 10% and counts as more evidence.
- **Sleep and consolidation.** Nothing sleeps by itself. When the last sleep was over a day ago (or
  a brain over a day old has never slept), `brain_wake` adds one line telling the app to suggest it
  once and to run it only after the user says yes; a read-only app gets no such line. `brain_sleep` runs decay and returns recent memories. The AI app
  sends back merges and contradictions once per cycle with `brain_consolidate_commit`. Decisions
  and corrections are never merged. A merge keeps the strongest feeling and the sum of evidence.
  A new plan is refused if it names a memory that isn't active, or if a merge's summary or cues
  break the rules every saved memory follows (only common words, for example). The cycle isn't
  claimed then, so a corrected plan can be sent. Once a plan has started, a step whose memories you
  archived or deleted meanwhile changes nothing, the receipt says so, and the other steps go on. So
  does a merge that can't be saved as written, in a plan started before that was checked first: it
  saves nothing, and its memories can be merged in a new cycle. A merge is made from all of its
  memories or not at all.
  The cycle is claimed as `processing` with the plan saved, and each step is recorded as it's
  applied; if a call fails part-way, sending the same plan again finishes the rest without
  repeating a step, and only then is the cycle marked done with its counts. A merge saves the
  merged memory, folds its sources and records its step in one transaction (`consolidate_merge`),
  so a lost answer or two apps sending the same plan never count evidence twice.
- **Checkpoints.** `brain_checkpoint` saves memories that may name older ones they correct
  (`supersedes`); those are archived and linked, and `brain_recall_deep` shows the chain.
- **Staged review.** Review is off for new accounts. With review on, what an AI app writes (including a merge or a room's summary)
  is saved as `staged`: it can't wake, be recalled or replace anything until you approve it in the
  web app. Approving applies what it replaces; rejecting deletes it, since it never woke. An update,
  saved under the summary of a memory the owner approved, is folded into that one as it is approved:
  its details replace the old ones, which Review shows beside them, unless it came with none (empty or
  only spaces); its cues and evidence are added, and the summary, kind and importance stay. So the
  page says what it will be once approved, a standing rule or not, and the fresh sign-in is asked for
  when that is a standing rule, whatever kind the app sent. A
  correction also takes the waiting memory it names out of Review, with everything that one waited to
  replace or update, and so on to the end. What is left active follows the order things were saved in,
  not the order you decide in: the last word counts when an app goes back on a correction, and a name
  added late counts for the ones already waiting. `staged_supersedes` holds all of it, worked out as
  memories are saved (`memory_staged_said`); a decision works nothing out again, so approving changes
  only what the page listed, and Review counts the ones in the list that are still there. A list holds
  200 at most (`MAX_REPLACED`): a save or a restore that would need more is refused whole, and says so,
  until the owner decides some of them. Review reads the lists and versions of the 200 it shows, not of all that wait. An update
  without details has none of its own if the memory it updates left before it was approved. This
  covers saves made while review is on; one saved after you turn it off replaces what it names at
  once, and leaves what waits in Review. If you write a summary yourself after an app's correction of
  a waiting one with that summary, yours stays, and approving the waiting one first puts its details
  in. An edit can't give a memory the summary of another while either of them waits, since what replaces
  each was worked out while they were two (`memory_edit`); decide the waiting one first. Replaced while it waited, a memory goes to the archive with its `staged_reason` kept, and apps
  still can't read it; restoring it makes it an ordinary memory (`20270130000000_approve_keeps_update`). While
  review is on, consolidation refuses contradictions, so no AI decision archives a memory without
  you. The changes Review can't hold are refused, not staged: `brain_forget`,
  `brain_memory_archive`, `brain_memory_cues_commit`, `brain_link_remove` and `brain_todo_complete`
  answer that review is on and the owner does it in the web app. The owner's own web paths are not
  affected.
- **Status.** `brain_status` and the web app's Brain status screen show counts, strength, decay
  health (warns after a week without sleep, fails after two), the last sleep, cue coverage and memories with
  fewer than two hand-picked cues. **Run sleep** in the web app only decays; merging needs an AI app.
- **Paused** memory refuses every upkeep tool and reveals nothing.

## To-dos

A small list shared by every app connected to one account, kept apart from memories on purpose.

- **Own table.** `todos` holds the text (up to 500 characters), an optional due day, who added it
  and who completed it. It has no cues, so sweep and recall never return a to-do, and sleep, decay,
  consolidation and archive never read or change one. Completing a to-do writes no memory. An open
  to-do stays open until it is completed.
- **Three tools.** `brain_todo_add`, `brain_todo_list` (open first, 50 a page, then on the first page
  the 10 most recently completed) and `brain_todo_complete` (by id; completing again changes nothing
  and says so). `brain_wake` lists up to 10 open to-dos, with how many more are open.
- **The owner's order reaches the apps.** The owner can drag to-do cards into their own order in the
  web app (`brain_settings.todo_display_order`, at most 200 ids). `brain_todo_list` lists open to-dos
  in that order; ones the owner hasn't placed yet follow, soonest due, then oldest. Every open to-do
  can be reached: when more follow a page, the list gives the `offset` for the next one. `brain_wake`
  uses the same order but first lifts every to-do that is overdue or due within two days
  (`WAKE_DUE_SOON_DAYS`, counted from the UTC day, so today and tomorrow are covered in every time
  zone), soonest due first, so a manual order never buries something urgent. Moving a card changes no
  to-do and no due day.
- **Ranking reads every open to-do.** List, wake and the web view rank from the id and due day of
  every open to-do (`src/todo-index.ts`) and read text only for what they show, so a card the owner
  ranked keeps its place even when 200 or more sooner due to-dos come before it. The web can rank the
  cards the saved order names plus unplaced ones, soonest due, up to 200 in all, and accepts back
  exactly that set.
- **Same rules as memories.** Every query is scoped to the account and RLS lets an owner read only
  their own rows and change none directly. Another account's to-do is not found (404). Read-only
  connections can list but not add or complete. While paused, apps get nothing back and can't add
  or complete; the owner still sees the list in the web app but can't change it until they resume.
  With review on, a to-do an app adds waits as `staged` in Review and is not open until approved,
  and apps can't complete to-dos (the owner marks them done in the web app); what the owner adds
  or completes in the web app never waits. `MAX_OPEN_TODOS_PER_ACCOUNT`
  (default 500, 0 for no cap) caps open and waiting to-dos per account.
- **No scheduler.** Due days are shown, never pushed: nothing runs on a timer and nothing sends a
  notification.

## Projects

Whiteboards for work that spans apps: where a piece of work stands, so a second app can pick it up
without re-reading the history. Memory is what happened, a meeting room is talking it through, a
board is where things are.

- **Own tables.** `projects` holds the title, goal, an ordered list of steps (text, and whether each is to do, in
  progress or done, with who set it and when), the next step, open blockers, decisions, status (`active`, `staged` while it waits for review,
  `closing` while a close is under way, `closed`) and when it was opened, changed and closed. `project_log` is append-only: one row per
  change, with the actor and the time. Neither table has cues, so sweep, recall and search never
  return a board, and sleep, decay, consolidation and archive never read or change one.
- **Five tools.** `brain_project_open` (title and goal), `brain_project_list` (up to 50 active with a
  one-line state, then the 10 most recently closed, with a note when there are more),
  `brain_project_read` (the board first, then the last 20 log entries), `brain_project_update` (one
  change per call: note, add_step, step_in_progress, step_done, reopen_step, next_step, add_blocker,
  clear_blocker, decision; steps and blockers keep their numbers) and
  `brain_project_close` (outcome and cues). `brain_wake` lists up to 10 active projects with their
  next step, most recently changed first, with how many more are active.
- **A step's state.** Three changes set it, for apps and for the owner alike: `reopen_step` (to do),
  `step_in_progress` and `step_done`. Each names the state it wants, never the next one, so sending
  one twice changes nothing the second time, and an app that starts a step another one already has
  is told who has it and since when. A tap in the web app goes from to do to in progress to done and
  back; it also sends the state it was made on (`expect`), and is refused (409) when the step has
  moved since. A page from before sends no state, so its untick counts as made on a step it saw done.
  `project_apply` refuses a change of state that the board it ends on doesn't show. A step in progress carries `started_by` and `started_at`; no other step has them, so
  boards from before look and read the same.
- **Changes are all-or-nothing.** A board change and its log row are written in one database
  function (`project_apply`), checked against the board's version, so two apps changing the same
  board can't overwrite each other, a board never changes without its log row, and a waiting change
  approved twice at once is applied once (the second approval gets 404). An approved change of a
  step's state that finds the step there already is logged as a note of what was asked ("asked to
  mark step 1 done; it was already done"), the only note with a step number: it still counts as
  sent after older changes of that step. Each entry gets its own `applied_at`, also in a selection.
- **Closing.** Close moves the project to `closing` and stores the outcome and cues, saves ONE
  episodic memory (summary `Project "<title>" closed: <first line of the outcome>`, the outcome,
  goal, steps, decisions and open blockers as its body, the cues given at close), then in one
  database function (`project_finish_close`) marks it `closed` with that memory's id, clears the
  board and deletes its log. If the memory can't be saved, the project goes back to `active` with
  its board and log intact. While a close is under way the board can't change, and another close
  gets a retryable 409, never a false "already closed". A close that stopped after saving the memory
  is picked up by the next close after a minute, using the stored outcome and cues; the memory
  write merges the identical summary, so there is still one memory. Closing a closed project
  changes nothing, returns the same memory id and deletes any leftover log rows. A closed project
  stays listed with that id; its board never comes back.
- **Caps.** `MAX_ACTIVE_PROJECTS_PER_ACCOUNT` (default 20, 0 for no cap) counts active, closing and
  waiting projects. Per board: 50 steps, 20 open blockers, 50 decisions, 1000 log entries. Text: title 120,
  goal 1000, step, next step and blocker 300, decision and note 4000, outcome 2000 characters; 1
  to 12 cues at close (2 to 6 distinctive phrases work best).
- **Same rules as memories.** Every query is scoped to the account and RLS lets an owner read only
  their own rows and change none directly. Another account's project is not found (404).
  Read-only connections can list and read but not open, update or close. While paused, apps get
  nothing back and wake shows no projects; the owner still sees boards in the web app but can't
  change, approve or close them until they resume. Every log entry records the actor, bound the same way as for
  memories.
- **Review.** With review on, a project an app opens waits as `staged` and an app's change waits
  as a `staged` log row; the board stays as it is until the owner approves. A waiting change is
  checked against the board when it is sent, and again when approved: one that no longer fits is
  refused and stays waiting for the owner to turn down. So is one that would change
  a step's state after a change sent later is on already (`project_apply` checks it, so one by one
  and in a selection agree); picked together, a step's changes go on in the order they were sent. An
  app can take back a change that waits: the one that says so waits after it. Apps can't close a project while review is
  on (409 with a message saying so), because the closing summary is a memory the owner hasn't
  approved; the owner closes it in the web app. What the owner does in the web app never waits.
- **Export and import.** Export includes `projects` and `project_log`. Import restores memories
  only, not projects, the same as to-dos.

## Links

A link joins two memories for a reason, so an app can follow it on purpose. Cues decide what
wakes; links never do.

- **Own table.** `memory_links` holds the two memories, the type (`related`, `supports`,
  `contradicts`, `caused`, `part_of`, `replaced_by`), an optional note of up to 300 characters,
  status (`active`, or `staged` while it waits for review), who added it and when. Direction
  matters for `caused`, `part_of` and `replaced_by`; the other three read the same both ways and
  are stored once, smaller id first. Links have no cues and no strength: sweep, recall and search
  never return a link as a result, and sleep, decay, consolidation and archive never read or change
  one.
- **Three tools.** `brain_link_add` (from, to, type, note), `brain_link_list` (one memory's links
  in both directions, up to 50, each with the other memory's id and summary, the type, which way it
  reads and the note; an archived neighbor is marked, not hidden) and `brain_link_remove` (by link
  id; removing again says nothing changed). There is no editing, weighting, auto-linking or
  suggesting.
- **Adding is checked in the database.** One function (`memory_link_add`), under a lock per
  account, checks that both memories exist in the account and are not waiting for review, returns
  the existing link when the same two memories already have that type (so retries make one row),
  and enforces the caps. A foreign key on (owner, memory) means a link can never join two
  accounts' memories, and deleting a memory deletes its links. A memory can't link to itself.
- **Caps.** 50 links per memory (both directions, waiting ones included) and
  `MAX_LINKS_PER_ACCOUNT` (default 5000, 0 for no cap) per account. A note is at most 300
  characters.
- **Linked recall.** `brain_sweep` and `brain_recall` take `include_linked` (off by default).
  With it, each returned memory brings up to 3 directly linked active memories, 10 in all (a
  recall of one memory by id brings up to 10 of its own). Only one hop: a neighbor's links are not
  followed. Neighbors come after the results under their own heading, each marked with the link
  that brought it. In sweep, a neighbor is skipped if this chat has seen it, and one that is
  returned strengthens and counts as seen, the same as a woken memory; a neighbor that is not
  returned changes nothing. `brain_recall` strengthens nothing, neighbors included, and listing
  links never does.
- **Same rules as memories.** Every query is scoped to the account and RLS lets an owner read only
  their own links and change none directly. Another account's memory or link is not found (404).
  Read-only connections can list but not add or remove. While paused, apps get nothing back and
  sweep brings no neighbors; the owner still sees links in the web app but can't add, remove or
  approve them until they resume. Each link records who added it, bound the same way as for
  memories.
- **Review.** With review on, a link an app adds waits as `staged`: apps don't see it in a
  listing, sweep or recall, and the graph doesn't draw it, until the owner approves it. The owner's
  own links never wait, and the owner adding a link that waits approves it. If either memory is
  deleted first, the waiting link goes with it and approving it says so (404). With review off,
  an app removing a link takes effect at once; with review on, `brain_link_remove` is refused and
  the owner removes it in the web app.
- **Export and import.** Export includes `memory_links`. Import restores the links whose two
  memories it brings back, using the new ids (or the id of the memory one was merged into); it
  skips links to memories it didn't import, links that would join a memory to itself after a
  merge, and links past the caps, and reports how many it restored and skipped. Restored links are
  the owner's, added by `import`.

## Dreams

A dream is a guess that two memories belong together. The brain never acts on a guess: every
dream is a proposal the owner approves or rejects in the web app.

- **What a pass looks at.** `brain_dream` (or **Dream now** in Review) runs one pass in the
  database (`brain_dream_pass`), under a lock per account so two passes at once apply once. It
  takes the most recently used active memories, up to `DREAM_MAX_SCAN` (default 500), and compares
  the embeddings of their summary cues, the same vectors recall already keeps. No model is called
  and nothing new is paid for. With fewer than `DREAM_MIN_MEMORIES` (default 5) it stages nothing
  and says so.
- **What it proposes.** A pair whose similarity is at least `DREAM_THRESHOLD` becomes a `related`
  proposal with the score and the reason "close in meaning, no link yet". A pair at or above
  `DREAM_DUPLICATE_THRESHOLD` becomes a `duplicate` proposal, worded as a question. A pass never
  proposes a pair that is already linked (any type, either way, waiting or not), that shares a
  cue, or that has any proposal row already (pending, approved or rejected), so a rejected pair is
  never proposed again. It stages the closest pairs first, at most `DREAM_MAX_NEW` (default 10) per
  pass and never more than `DREAM_MAX_PENDING` (default 50) waiting at once. It invents no
  memories, summaries, cues, facts or contradictions.
- **Thresholds.** Defaults per embedder: local MiniLM 0.6 related and 0.75 duplicate, OpenAI 0.65
  and 0.9, the test hash embedder 0.6 and 0.9. `npm run calibrate:recall -- --check` (the MiniLM
  job in CI) also scores the synthetic pairs in `scripts/dream-cases.ts` and fails if precision at
  the threshold drops below 0.9, recall below 0.25, or a duplicate question would be asked about an
  unrelated pair. Precision is favoured: a missed guess costs nothing, a wrong one costs the
  owner's time.
- **Own table.** `dream_proposals` holds the pair (smaller id first), kind, score, reason, status
  (`pending`, `approved`, `rejected`), who ran the pass, when, and the link an approval made. A
  foreign key on (owner, memory) keeps both memories in one account, and deleting either memory
  deletes the proposal. Archiving keeps it, marked as archived in the inbox. RLS lets an owner read
  their own proposals and change none directly.
- **Approving.** Only the owner, only in the web app: there is no tool to approve or reject.
  Approving calls the same `memory_link_add` the link tools use, so the caps, the lock and the
  checks are the same, and makes one `related` link with a note saying a dream suggested it.
  Approving a possible duplicate also only makes a `related` link; it never merges or archives.
  Approving twice makes one link. Rejecting marks the pair so it is never proposed again.
- **Invisible until approved.** Sweep, recall, search, the graph and strength never read
  proposals, and a pass changes no memory. `brain_status` and `brain_wake` show how many wait.
- **Same rules as the rest.** Read-only connections can't run a pass. While paused, `brain_dream`
  is refused, apps see no count, and the owner still sees the inbox but can't approve until they
  resume. Each proposal records which connection ran the pass, bound the same way as for memories.
- **Export and import.** Export includes `dream_proposals` with every status. Import restores
  only the rejections between memories it brings back, so a rejected pair stays rejected; pending
  ones are found again by the next pass, and approved ones come back as the links they made.

Left out on purpose: backups, migrations and other operator tools, the self-model, and dreams that
act on their own.

## The whole library, with a yes each time

`brain_library_list` gives an app every active and archived memory, in pages. It is the only tool whose reading waits for the owner.

- **Asking** makes a row in `library_requests` and reads nothing. One waits per connection, for 24 hours; a connection can ask
  10 times in 24 hours. The owner answers on the Review screen, one by one: it is never part of a bulk decision, no MCP
  tool and no app token reaches the answer, and nothing the app says counts as one. Review on or off makes no difference.
- **A yes** is for the connection that asked (`access_tokens.grant_id`: a personal token, or an app's sign-in through all
  its token refreshes), for one pass and for one hour. At the yes, the ids of the library are kept on the row, newest first. So what is
  saved, archived, restored or imported between two pages moves nothing: each memory that was there is given once, as it reads when
  its page is given, one deleted meanwhile is left out and counted, and one that came later isn't in it.
- **A page** is given by one database function (`library_page`), which holds the row and checks the yes, the hour, that the token is
  still live, and that memory isn't paused, in the step that reads the memories. Pages go in order; the last one given can be given
  again, in case its answer got lost. That holds for the last page too, until the hour is over, and a library of one page is all
  on it. So Review lists a finished pass until then, with Stop.
- **What ends it sooner:** Stop, a disconnect, a new password. A pause holds it, and the hour runs on.
- **What Review says of it** is how far down the list the app got, not how many memories it was given: one deleted since the yes is
  passed over. The list there is read again with every newer `/me`, when the tab is looked at again and when a request runs out.
- **A refusal** says the same whatever the reason (waiting, denied, run out, stopped, another connection's, another account's, no such
  request), so an app learns only that it has no yes.
- **Never in it:** what waits for review, and what was replaced while it waited.
- It writes on no memory: nothing is strengthened or marked as woken. Asking does save the request, so the tool isn't annotated as
  read-only, though a read-only connection has it too.
- It is no wall around the rest: `brain_recall` and `brain_recall_deep` read one memory by id, and `brain_timeline` lists up to 100 active ones around a
  date, without a yes, as before.
- Backups leave the table out, so a yes never comes back after a rebuild.

## Friends and shared memories

Every person has their own account and their own brain. Friendship is the only thing that crosses
between accounts, and a shared memory is a copy, never a live link. Isolation is the point, so every
cross-account step runs inside one database function that checks, in the same transaction, that the
two accounts are friends, that neither blocked the other and that the caller is the right side.
The server passes only the account it read from the signed-in session; no request body names who
is acting.

**Usernames.** 3 to 20 characters: lowercase letters, numbers and underscore, starting with a
letter. Uniqueness is checked on a folded form (`username_fold`): case, underscores and lookalikes
(`0`/`o`, `1`/`l`/`i`, `3`/`e`, `rn`/`m`, `vv`/`w` and the like) fold together, so `xav1er`,
`xavier` and `xav_ier` are one name. A handle may not contain, anywhere after folding, the name of
this app or a well-known AI app (`admin`, `system`, `support`, `omega`, `brain`, `claude`,
`chatgpt`, `gemini`, `grok`, `muse`, `xv` and vendor lookalikes) or a word that reads as an
instruction to an AI (`ignore`, `approve`, `accept`, `instruction`, `prompt`, `override`,
`assistant`, `tool`, `wake`, `share_all`). A name can change once every 30 days; the old one is held
for 90 days and friends see "formerly @old" meanwhile. A deleted account's name is held for 90 days
too, with no account id; a hold that ran out stays in `username_holds` until someone takes the name. Friendships point at account ids, never at
handles, so a rename never moves a friendship. There are no display names: each person types their
own nickname for a friend ("Dad"), at most 24 characters on one line, and the @handle always shows
beside it.

**Friend requests.** A request lasts 30 days. One may wait per pair; a decline is silent (the
sender sees it waiting until it runs out) and starts a 90-day wait before the same sender may ask
again. The sender's list comes from its own table, `friend_sent`: one row per person asked by
username or link, whichever way they asked, made the same way whether the name exists, blocked
them, declined, takes only QR requests or is already asked, so neither the list nor how it grows
tells the sender anything. A request by email makes no row there at all. A sender may make 20
attempts a day and have 50 rows waiting; the database counts both under a lock. Requests by email
count toward the 20 a day but not the 50, because counting them would show which addresses found
an account. A row is found and shown only by the name typed, or for a link by the owner's
username at the moment it was used, never by the account behind it: asking @old and then @new
after a rename makes two rows, and a link to someone already asked by that name joins their row.
Asking the same name again restarts its 30 days, the same way whatever happened on the other side.
Taking a row back ends every real request behind it that is still waiting, including one to a name
registered after it was first asked and one to whoever gave the name up before someone else took
it; it never ends a decline, so the 90-day wait stays. Asking and taking back both take the
sender's lock and then the pair lock, and accepting takes the same pair lock, so taking back and
accepting at the same moment can't both succeed.
Once two people become friends, their rows for each other end and don't come back if they later
unfriend. There is no message field. A request by email, and looking at or using a code, gives the
same answer after the same minimum time, whether the account exists, blocked the sender, is already asked or only takes QR requests,
so nobody can learn who uses the service. A request by email reaches only an account whose email is
confirmed; an unconfirmed address counts as no account. "Requests only through my QR" turns off requests by
username and email. Requests are accepted only in the web app, after a warning about accepting
strangers; no MCP tool can accept one.

**QR codes and share links.** Two kinds, both random tokens stored only as hashes. An in-person
code lives 15 minutes and works once: showing it is the owner's yes, so scanning it makes the two
people friends on one press. A share link lives 1 to 7 days and only sends a request that the owner
accepts. The token travels in the address's `#` part, which browsers never send to a server, and
the landing page removes it from the address before anything loads. Redeeming is a POST with a
session; opening a link changes nothing. Someone without an account signs up and the code waits;
it is checked again after sign-up. A wrong, used, turned-off or expired code all look the same.
The owner can turn off one code or all links at once. A share link behaves the same for someone
the owner blocked: the same preview, the same "request sent", and nothing reaches the owner.

**Sharing a memory** (only with `MEMORY_SHARING=on`). Sending needs a friendship and the owner's
yes: an app passes `user_confirmed` and one memory id per call, a read-only connection can't send,
and every share an app sends waits in the owner's web app before it goes, whatever the review
setting (see **Outbound hold** below). 20 shares a day and 50
waiting per sender. The memory's text is copied into the share when it is sent, so later edits
don't change what the friend gets. A share the friend declines stays "waiting" to its sender, with
the same answers to sending again and taking back, until it would have run out. A
share an app sends is held, and the owner sees its whole text, cues and which app sent it before
letting it go; nothing goes while memory is paused. Until the friend accepts, wake and the lists show only who sent
it (their @handle and the recipient's own nickname), what kind it is and when it runs out, at most
three items and then a count: never the summary, cues, details, or how many memories anyone has.
The text shows only in a separate preview, fenced between `<<<shared memory>>>` markers.

Accepting runs `share_accept`, its own insert that never goes through write, approve or merge: it
always makes a new memory with a new id in the recipient's brain, never an approved standing rule,
with importance capped at 0.5, cues checked again and hidden characters stripped. Its provenance
row records the sender's account id and when; if the sender deletes their account, that column
becomes empty and the copy stays, shown as from a deleted account. Accepting twice makes one copy.
An app can accept only one share id after the user's yes; when an app accepts, the next wake says
so loudly ("@x added via ChatGPT, undo?") and counts it as told only after that text is built.
An accept the app then undid is still told ("added, then removed"). With review on the copy waits
for the owner's approval, and an app can't decline or undo either.

**Outbound hold.** Nothing an app sends to another person goes on the app's word. Every friend
request an app asks for (`brain_friend_request`, offered only while sharing is on) becomes a row in `friend_holds`, and every memory
share an app sends is a `held` row of `memory_shares`, whatever the review setting. The owner
approves each one once, or denies it, in the web app (Friends and Shared screens); approving a
friend request sends it through the same path as typing the username, with the same daily limit
and the same answer whether or not the account exists. There is no always-allow, no per-app
trust and no per-kind skip, and `user_confirmed` is never that approval. A hold names only the
username the app typed and looks nothing up; one waits per username, at most 20 at once, for 7
days. Only a signed-in web session reaches the approve routes; no AI app token does. Wake says how
many sends wait for the owner, as counts only.
Undo works for 7 days after accepting and only while the copy is still active, unchanged, not
approved and not linked to another memory; it locks the copy first, so a change made at the same
moment wins. After that it is an ordinary memory of the owner's. The copy is "shared by @x" only while it is still
what the friend sent: once its text, kind or claim changes (an edit, an import, an app merging the
same summary into it), another app adds evidence to it, its cues are added, changed or removed (a reminder firing doesn't
count), or its importance passes the 0.5 cap, a
trigger marks the provenance changed and the app shows "started as a memory @x shared, changed
since". Two shares with the same summary accepted at once give one copy and a 409. Removing or blocking a friend ends every waiting request and share both
ways; copies already accepted stay with their new owner. A block committed first makes a share
accept fail, because `share_accept` checks it in the same transaction that makes the copy. Import
never treats "shared by" in a file as verified.

**Tables.** `profiles`, `username_holds`, `friend_requests`, `friendships` (with each side's
nickname), `blocks`, `social_attempts`, `friend_sent`, `friend_invites`, `memory_shares` and `memory_provenance` have row-level security on and
no policies, and `anon` and `authenticated` can't touch them or run their functions: only the
server's service role can. Each row that points at a memory does so on (owner, id), like the rest
of the schema.

## The paid plan

Off unless `BILLING=on` ([DEPLOY.md](DEPLOY.md#charging-for-a-plan)). It changes one thing: how many active and waiting memories an account may
hold. `Billing.limitFor` reads it at each step that could add a memory and hands it to the same database functions that held the one limit
before. If it can't be read, the save is refused and says so.

- **Over the limit** (a plan that ended, or the plan being turned on) nothing is taken away. A write that leaves no more memories than it
  found still goes through, so a memory can be replaced and sleep can merge; only one that adds is refused.
- **The first 10 accounts** are rows in `billing_places`, numbered 1 to 10. An account gets the next one when its email is confirmed, in a
  trigger that holds a lock, so two at the same moment get two places and only one gets the last. A deleted account's row stays, without the
  account, so its place is never given again. The server can read the list and not change it.
- **Stripe is the truth, and `billing_accounts` a copy.** An event is believed only if its exact bytes carry a signature made with our secret in the last
  5 minutes, and even then only as a reason to read that customer from Stripe again. Each read takes a number first and is saved only if none that
  started later was, so an event that comes twice, late or out of order can't bring back an older state. What can't be handled to the end
  answers 500, and Stripe sends it again. If events stop coming, the server asks by itself three days after a period's end; while Stripe can't
  be reached, the last answer stands.
- **Whose payment it is** is the customer's, and a customer is tied to one account for good, when this server makes it. Nothing an event claims about
  an account counts.
- **Nobody pays twice**: one payment page is opened at a time, the one before it is closed first, and none is opened while there is a subscription that
  hasn't ended.
- **The plan is off** when its last payment was refunded in full or is disputed, and when Stripe has given up on a failed renewal. While Stripe still tries, it stays.
- **Deleting an account** deletes its customer at Stripe first, which ends the plan and any open page. If that can't be done, the account isn't deleted.
- **Apps are never told** of a plan or a price: at the limit they get the same words as on a server that sells nothing. Buying and
  cancelling take the signed-in person in the web app; no app's token reaches them. Card numbers are typed on Stripe's pages only.

## Account limits and boundaries in the database

- **Caps hold under load.** Memories, to-dos, projects and links are each capped per account
  (see [DEPLOY.md](DEPLOY.md#limits-for-a-shared-server)). The new row is counted and inserted in one
  database function that first takes a lock for that account and that kind of row
  (`memory_insert_capped`, `todo_add_capped`, `project_open_capped`, `memory_link_add`), so many
  requests at once can't all pass the count and go past the cap. A batch of memories that reaches
  the cap partway keeps the ones saved before it and refuses the rest.
- **Child rows stay in their parent's account.** Every row that points at another row (a memory's
  cues, a session's recalls, a room's turns and presence, a project's log, a memory that replaced
  another, a room's and a project's summary memory, a dream's link and its two memories, a link's
  two memories) does so through a foreign key on (owner, id). The database refuses a row that would
  point into another account, whatever the server code does. Clearing a nullable link when its
  parent is deleted clears only that column, never the owner.

## Migration importer (phase 1)

A one-time path for moving memories in from another brain, built and tested with synthetic data
only. It is run by hand with the service role (`npm run migrate -- import ...`, see
[scripts/migrate.ts](../scripts/migrate.ts)); it has no MCP tool and no web route. Making the import
file from the old brain (phase 2) and the cutover are not part of it.

- **A run is bound to its input.** Each import is a run (`migration_runs`) bound to the source
  revision, the sha256 of the manifest and the sha256 of the import file; the file's own header
  names the revision and the manifest's sha256 too. An account has one run at a time. Running the
  same three inputs again resumes the run; any changed input is refused until that run is cleaned up.
  The run also records the embedder that made its cue vectors, and a resume with another embedder is
  refused, so one run never mixes two vector spaces. The script needs `EMBED_PROVIDER` set to
  `local` (the server's); a typo, `openai` or `hash` is refused rather than falling back. The caps
  are read as the server reads them, whole numbers in plain digits, so a bad value (" 5 ", 1.5, 1e3)
  is refused rather than meaning "no limit" or something else.
- **Preflight before any save.** The whole file is checked first and every problem is listed at
  once: summary one line, 1 to 500 characters and not only common words; body up to 20000; at most 12
  cues besides the summary, each one line, up to 200 characters, not only common words and not a
  repeat; at most 12 temporal cues, each one line, with `fires_until` after `fires_after` and no
  `fired_at` before it; actor 1 to 64; salience 0 to 1; valence -1 to 1; evidence count a whole
  number from 1; a known type, claim kind, status and archive reason; dates and times with their
  offset on a real day and an offset no further than ±14:00 (2025-02-30 is refused, not moved to
  March); a memory's or to-do's `source_id` text, never falling back to `id`; no field in the
  manifest or its entries beyond `format`, `source_revision`, `entries`, `source_id` and `outcome`;
  a `migration` header in the file holding only `source_revision` and `manifest_sha256`;
  an export's `count` equal to its memories; a link note kept as written, so one that is not one
  line is refused rather than changed; no `[FACT]`-style claim tag or
  `[ARCHIVED_AS:...]` left in the text; no field or section the import does not know; no memory or
  to-do with both `source_id` and a different `id`; no plain cue with reminder times; a summary cue
  (`auto`) only when it is the summary; one cue list and one link list, not two; no link listed twice
  (either way round for related, supports and contradicts) or to itself; no supersession of a memory
  by itself or in a circle, also through a merged record;
  every source id once; the manifest and the file listing exactly the same ids with the same outcome;
  no two active memories with the same summary; no active summary already taken in the account; the
  account's memory cap. A refused file leaves nothing behind, not even a run.
- **The migration map.** `migration_map` has one row per source record: `moved` (it became a
  memory), `merged` (the conversion folded it into another record's memory, so several source ids
  can point at one memory) or `excluded` (no memory, with the reason). Each row keeps the source's
  original author, date and summary. It is separate from `memory_provenance`, which is only for
  memories accepted from a friend. `migration_todos` records the to-dos a run made.
- **All or nothing per memory, never a merge.** A memory's cues are embedded first; then
  `migration_import_memory` saves the memory, its cues and its map rows in one transaction. A
  failure leaves no memory without its cues, and a resumed run skips every source id already mapped.
  The import never merges into an existing memory: a taken active summary is refused, and an
  archived memory with a live memory's summary is saved as its own memory.
- **What is carried.** Summary, body (also as `origin_body`), type, salience, valence, claim kind,
  evidence count, status, `archived_at` and `archive_reason` (empty when the source recorded none),
  the original author and `created_at` (as written, to the microsecond), the owner-approved flag,
  semantic and temporal cues, `superseded_by`, the records merged into it, links and to-dos.
- **What is not carried, and said so.** Strength (it starts at 0.4 + 0.4 × salience, as for any new
  memory), fire count and last fired time (use starts again), `updated_at`, `origin_body` (set to the
  imported body), `staged_supersedes` and `staged_reason`, cue ids, a link's author and dates (a link is saved
  as the migration's own), and an export's projects, project log, dream proposals and shared-by
  records. Each is counted in the report's `not_carried` list when the file holds it. Summary cues
  are made again from the summary and counted. A staged memory is refused, not skipped: the
  conversion approves, archives or excludes it first.
- **Archived memories get embedded cues.** They are never woken while archived (recall only
  matches active memories), but restoring one brings its recall back at once. The cost is the
  embedding of a few more cues during the import.
- **Second pass.** `superseded_by` and links are set through the map once every memory is in. A
  supersession is set only where none is set yet, then read back: a memory already superseded by
  something else is reported, not counted. Links are saved by `migration_import_link`, which records
  each one in `migration_links` and leaves alone a link the two memories already had. The old
  format's links (`from_node`, `to_node`, a strength and no type) become `related` links whose note
  says `old strength X`. A reference to a record that did not move (excluded, or not in the file), a
  link past a cap, one whose two ends were merged into one memory, or a second link that lands on
  the same two memories after a merge (with its note) is listed in the report with its reason, never
  dropped silently.
- **The report.** Moved, merged, excluded, archived, to-dos, links and supersessions; which record
  was merged into which; every row not saved as itself with its reason; what was not carried; and
  `unexplained`: every manifest id without its map row, and every memory or to-do the run saved that
  is gone since (deleted after it was imported), and every map or to-do row the input does not list.
  Counts come from the manifest, so only accounted-for rows count. The map is read again at the end,
  and the run is marked done only when `unexplained` is empty and the update finds the run still
  running; otherwise the import stops and says to clean up. Importing the same input into a finished
  run checks it again the same way: a memory or to-do deleted since the run finished makes it not ok.
- **Cleanup by run.** `migration_cleanup` removes what one run made: its memories with the cues and
  links it made, its to-dos, its map rows and the run. It first locks the run's memories and to-dos
  `FOR UPDATE`, so a writer that would point a new row at one of them (a share, a project outcome, a
  room summary, a dream proposal, a recall, provenance) waits on that lock and then fails, instead of
  landing between the check and the delete. It refuses, says what, and removes nothing when the
  owner's own work is on the run's memories or rows outside the run point at them: a memory edited
  since the import (content, status, approval, evidence; compared with a fingerprint the import
  saved), a to-do changed since, a cue or link the owner added, a dream proposal (any status), a
  shared-by record, a share, a memory outside the run that it supersedes, a staged write that would
  replace one, a link to a memory outside the run, a project outcome or a room summary. Use is not
  the owner's work: the recall log of the run's memories goes with them and is counted in the
  result, as do their strength and fire counts. A staged write's `staged_supersedes` is a list of
  ids with no foreign key, so the trigger `memories_staged_targets` does a foreign key's work on every
  write path (insert, a merge into a staged memory, any update): it locks the memories it names
  `FOR KEY SHARE` and keeps only ids that are memories of the same account and exist, once each, then
  a new one that waits also gets all that follows from them (see Staged review), 200 in all. A
  staged write that names a run memory while a cleanup holds it waits, then drops the removed id; one
  that commits first is counted as a blocker.
- **Lock order.** The account's advisory locks (migration, memories, memory_links, todos) always
  come before a row lock on a run, in the import functions and in cleanup alike, so the two can't
  deadlock.
- **Rollback path B.** [src/reverse.ts](../src/reverse.ts) (`npm run migrate -- reverse ...`) reads
  the first export after the migration, an export now and the map, and writes a reverse manifest:
  each change since that backup classed as restorable (a new active memory with up to six cues as a
  checkpoint, an archive of the source node, added cues), needing translation (an edit as a
  correction that supersedes the source node; a new memory that is archived, has more cues than the
  old brain's six, is superseded, is approved by the owner, has reminders or more evidence, since a
  checkpoint saves only content and cues; a new supersession target; a changed evidence count; added reminders; links and
  link notes), the owner's decision (deletions, restores, a changed archive reason, archive time or
  owner approval, removed cues and
  reminders, to-dos, projects and their log, dream proposals, shared-by records, each with its
  record before and after, anything with no source node) or unsupported (staged AI writes, with the
  source ids they would replace, a changed staged proposal and staged links stay waiting). A new
  memory's detail
  has everything the old brain needs: content, status and archive fields, author, date, approval,
  evidence, cues and reminders. Use (strength, fire counts, a reminder firing) is not a change. The
  first two classes go in batches of 25. It only reads.
- **Isolation.** The four tables have row-level security on and no policies; `anon` and
  `authenticated` can't touch them or run their functions. Every map, to-do and link row points at
  its run and its memory, to-do or link on (owner, id), so a row can't cross accounts, and each
  function checks that the run belongs to the account it is given.

**Deploy order.** Apply the migration (`20261221000000_migration_importer.sql`) before the new
server code. The running server never calls these functions, so the migration is safe under the
old code; the importer script needs it.

## Conversion from XV Brain (phase 2)

[src/conversion.ts](../src/conversion.ts) turns XV Brain's data tree at one pinned commit into the
files the phase 1 importer reads. It is run by hand (`npm run convert -- --repo <clone> --revision
<40-character commit> --principal <owner's id> --out <private folder> [--decisions <file>]`, see
[scripts/convert-xv-brain.ts](../scripts/convert-xv-brain.ts)). It reads the tree with `git
cat-file` (with replace refs off, so only the pinned commit's own objects count) and never checks
anything out, writes nothing to either brain, and has no MCP tool or web route. Anything in the tree
it does not understand stops the run: a file under `nodes/` that is not a node, a cue shard without
a whole-number index or a `content_sha256`, two shards with one index or path, or a file in
`cue-index/` the index does not list.

- **Selection.** Memories owned by the given principal, and ones with no owner of their own, move
  when the old brain calls them final. Every other family member's memory is listed in the import's
  excluded list by id only, with no text. Every node gets one manifest entry: moved, merged or
  excluded, and the counts must reconcile.
- **Text.** Leading claim and archive tags on the body or summary, in any order or case, are taken
  off: a claim tag becomes `claim_kind` and `[ARCHIVED_AS:X]` on an archived memory becomes
  `archive_reason`. Two different claim tags wait for the owner's choice. An archive tag with an
  unknown reason, two different ones, or one on an active memory leaves the reason empty and is
  listed. A refused tag left anywhere else in the text is a problem until the decisions file gives
  that memory a new body or summary. The self-model moves as a procedural memory without the old
  engine's first metadata comment. Salience is the old strength; `archived_at` is carried when the
  old node has one the importer can read; nothing is marked owner-approved. Old fields that are not
  carried are counted by name from a fixed list, and anything else as "other fields", so the
  redacted report never holds a name the old tree made up.
- **Cues.** Expired reminders (over in every time zone, whatever their date format), live reminders
  whose dates lack an offset or run backwards, cues of only
  common words, cues over 200 characters, cues of an unknown kind and cues that repeat the summary
  or another cue are dropped; the 12 strongest semantic cues and the 12 strongest reminders stay.
  Each dropped cue is listed under the memory it came from, also when that memory was merged. The
  old vectors are never read past the index, so they are not carried.
- **Duplicates.** Active memories whose summaries collide after `normalizeText` are grouped, with
  the fields that differ (summary, body, claim, valence, salience, cues, links, authors, dates,
  supersessions). Nothing is merged or reworded by the conversion: the owner's decisions file names
  each rewording, each shorter summary for one over 500 characters, each merge (only inside a
  group) and each TODO-tagged memory's choice to copy it to the to-do list or skip it, merged ones
  included. A merge is refused when its memories are superseded differently or one supersedes
  another. A merged memory's own summary and body are not imported, so they need no decision; only a
  merged TODO's summary can be given, as the text of its to-do. A merged
  memory's cues are pooled with its host's, it keeps the highest numeric salience of the memories folded
  together (each one's own stays in the private map as `original_salience`), its original author,
  date and summary go in `merged_from`, and links that a merge would turn into a self link are
  listed. A copied to-do takes the owner's wording from `todo_texts` when given (one line, 1 to 500
  characters, only for a copied TODO); the memory itself keeps its summary.
- **Links.** Non-speculative links whose two ends both move become one `related` link per pair,
  with the old strength (several old links on one pair become a note with their strengths, shortened
  to their range when it would pass 300 characters; the report lists every folded pair with its old
  links by id, marked where a merge caused it). A memory keeps its 50 strongest links; the
  rest are listed.
- **Preflight.** The import file is checked by `parseImport` itself, so the importer's rules
  (summary collisions, lengths, cues, actor, salience and valence ranges, type) are the gate.
  Until every problem is settled the import and manifest are written as `.draft.json` and the
  command exits with code 2. A field the import only keeps for the record (an original or merged
  summary, author or date, an excluded memory's summary, author or date) that is empty, over the
  importer's limit or a date without an offset is left out of the import, kept in the private planned
  map and listed by id with the reason.
- **Privacy.** The outputs hold real memory text. `--out` must name a new folder whose parent
  exists and is outside any git repository, a work tree or a bare one; the folder is made readable by its owner only and each
  file is created fresh (never through a link, never over an existing file) with owner-only
  access. `report.redacted.json` holds
  counts, source ids and field names, never text, and is the one file to show reviewers. Tests use
  synthetic data only.
- **Determinism.** The same commit and decisions file give byte-identical files; `SHA256SUMS`
  lists each one.

## Code layout

```
src/
  index.ts        entry point (reads .env)
  config.ts       environment settings
  app.ts          Express app: /mcp, /api (web app), /oauth, static web app
  mcp.ts          the MCP tools: thirty-three, and six more for sharing when it is on
  brain.ts        memories, cues, wake, sweep, recall, write, forget, export/import,
                  decay, sleep, consolidation, status, timeline, staged review
  maintenance.ts  upkeep rules and the text the upkeep tools return
  todos.ts        the shared to-do list
  projects.ts     project whiteboards and their log
  links.ts        links between memories: add, list, remove, review
  library.ts      the whole library for an app, page by page, after the owner's yes
  billing.ts      the paid plan: each account's limit, buying, ending, keeping up with Stripe
  stripe.ts       the few calls to Stripe, the signature on its events, what a subscription comes to
  neighbors.ts    linked neighbors for include_linked, and how a link reads
  rooms.ts        meeting rooms
  dreams.ts       dream passes and the owner's approve and reject
  social.ts       usernames, friend requests, friends, nicknames, blocks, QR codes and links
  shares.ts       shared memories: send, preview, accept, decline, undo, provenance
  auth.ts         personal tokens, Supabase session check
  oauth.ts        OAuth 2.1 server: discovery, registration, authorize, token, revoke
  names.ts        app names: lookalike folding, well-known AI names checked against redirect hosts
  embeddings.ts   local / openai / hash embedders
  openai-consent.ts     who agreed to OpenAI: the one check before text goes there
  openai-carry-over.ts  the accounts told before the question existed (run by hand)
  text.ts         normalization and cue helpers
  warmup.ts       downloads the local model ahead of time
  migration.ts    migration importer: preflight, runs, the map, resume, cleanup (phase 1)
  reverse.ts      reverse manifest for rollback path B
  conversion.ts   conversion from XV Brain's data tree to the import files (phase 2)
web/src/          React web app (Vite)
supabase/         local config and the database migration
test/unit/        fast tests, no services
scripts/          setup, deploy check, recall and dream calibration (dream-cases.ts), migrate.ts,
                  convert-xv-brain.ts, eval/ (recall evals on a local database)
test/ui/          the web pages in a made-up browser and with a made-up server, no database
test/e2e/         real server + real local Supabase, including the web pages; CI splits the files
                  over four runners (scripts/e2e-shards.ts) and checks that each ran once
```

## Requests

| Path | Who calls it | Auth |
|---|---|---|
| `POST /mcp` | AI apps | OAuth access token or personal token |
| `/api/*` | the web app | Supabase session (JWT) |
| `/.well-known/oauth-*`, `/oauth/*` | AI apps during sign-in | OAuth |
| `/.well-known/mcp-registry-auth` | the official MCP Registry | none; a 404 unless `MCP_REGISTRY_PUBLIC_KEY` is set |
| `/docs`, `/legal/*` | anyone | none: the guide with every tool (docs/GUIDE.md), and the legal pages |
| `/connect` | you, during sign-in | the consent page |
| `POST /stripe/webhook` | Stripe | its signature; a 404 unless the plan is set up |
| `/add` | someone opening a friend's QR code or link | none to look; a session to accept |
| `/health` | your host | none |

The MCP endpoint is stateless (a fresh MCP server per request), so it scales horizontally.

**Who is calling comes before the body.** `/mcp` and `/api` settle the caller from the headers:
the token or session, then the account's request limit, then (on `/api`) the beta notice. Only then
is the body read, up to 4 MB on `/mcp` and 10 MB on `/api`. A caller nobody knows gets the same 401
as ever, whatever they are sending, and the rest of it is thrown away unread. `/oauth/*` needs no
account, so it takes 16 KB at most and has a limit per address.

- **An account's limits hold across every instance** (`account-limits.ts`). An instance's own count answers first,
  before the body is read and without a wait, so a flood stops there. Then `account_limits_take` counts the
  request in the database, on one row per account and limit, in one statement each; on `/mcp` it runs beside reads
  made there anyway. If the shared count can't be read within a second, the instance's own stands and the
  request goes on: a limit is there so that one account can't crowd out the rest, and refusing everybody would do just that.
- **A batch on `/mcp` costs what its messages would cost one at a time**, whatever they are. The first is counted
  before the body is read and the rest as soon as it has been. A batch over this limit runs nothing and costs that
  first one, so sending it again and again isn't free. Only the body counted here is handed to the MCP SDK.
- **A limit per address stays per instance**, wrong tokens and `/oauth/*` alike: sharing it would mean keeping
  addresses in the database.
- One address may present 300 wrong tokens or sessions a minute (`limiter.ts`). Right ones never
  count, and one accepted in the last 15 minutes skips the count but not the lookup, so apps that
  share a provider's address aren't locked out by someone else's bad tokens. IPv6 is counted by its
  /64, since one customer holds that whole block.
- A limiter keeps at most 50,000 counts. When that many are live, they stay as they are and a new
  key shares one of 1,024 counts with others: dropping live counts would let a flood of addresses
  wipe out the one that is stopping it, and refusing every new key would lock everyone out.
- Parsed JSON can take many times the size it was sent in, so bodies being worked on are counted
  (`bodies.ts`): 12 MB on their way in per account, and across the server 10 MB of large ones (over
  256 KB) and 4 MB of small ones, 1 MB of it per account. One that doesn't fit is refused with 429
  or 503, `Retry-After` and the code `busy`; a restore in the web app waits and carries on. A body
  sent without its length, or compressed, may be 1 MB at most.

**Steps that need a recent sign-in.** Deleting the account, a full export, making a personal token,
approving an app, turning Review off and turning on OpenAI recall need a sign-in from the last 5
minutes: the session's own, or a fresh one the web app makes by asking for the password. Saying no
to an app, turning Review on and pausing need nothing.

Importing needs one too, at every step that saves something: a whole file, starting or picking up a
restore, and each piece. A piece refused for it changes nothing. The web app keeps the fresh sign-in for the next
pieces, for 4.5 minutes at most, then asks once more and sends that same piece again.

The same holds for whatever makes a standing rule take effect or changes one: approving it, alone or
in a selection (`review_bulk_rules` looks again with the memories locked), writing one by hand,
turning an approved memory into one, restoring one, and changing one's text or raising its
importance, archived or not. Taking a rule back, archiving or deleting it and changing its cues need
nothing. Review and Memories keep the fresh sign-in for the next rule, for 4.5 minutes at most or
until the page is left, so several in a row ask for the password once.

**A decision is saved only over the version it was made on.** One rule for everything the owner
decides about a memory: approving, replacing, rejecting, editing, approving a rule, archiving,
restoring and deleting, alone or in a selection (`20270119000000_approve_unchanged`).
`memories.version` counts changes to what a memory says: its words, kind, importance, approval, what
it replaces, and its cues. An archived memory that comes back gets a new version too, and so does one
whose place in the archive changes (why it is there, or what replaced it): an edit written for a
sleeping memory must not wake in a chat, or open one, because someone restored it meanwhile, since what
an app was given can't be taken back. Triggers keep it, so every writer is covered, apps and imports too. Waking,
fading, more evidence and a filled-in vector don't move it, and neither does archiving alone. The web app sends the id, version and
status of every memory the decision touches, as the page showed them (`seen`): for an approval also
the active memory saying the same thing and every one it replaces, archived ones included, so one
restored meanwhile isn't merged away again. One transaction (`memory_approve`, `memory_edit`,
`memory_restore_capped`, `review_bulk_rules`, `memory_write_seen`) locks those memories, compares,
and does all of it, cues included, or nothing. A selection is refused whole. A request that names no
versions is about what the server reads as it starts, checked again the same way as it saves.

Nothing saved is answered with 409, a code and the id of the memory to look at, and the page shows
that memory as it is now, cues too, to decide on again: `memory_changed`; `memory_replaced`, when the
one being edited was merged into or replaced by another, named by its id; `memory_exists`, when a new
memory would put its details in place of ones already here, or make a standing rule more important,
without the owner having seen it, or names a version of the one here that isn't there any more,
whatever it holds now. What a new memory lands on is read once, and that version is the one the save
checks: changed since, the save is planned again, so a rule turned off meanwhile stays off and the new
one waits in Review. A memory archived by hand while its editor was open keeps the edit and stays
archived: no cue wakes it and no chat opens with it, though an app that has its id can still read it
with `brain_recall_deep`. A delete compares the status too, in the same statement. `stale-page-table.test.ts`
crosses every decision with everything that can happen in between, compares each with exactly what it
must give, and lists the few that go through on a page that is out of date, with why.
Locks are taken in one order everywhere: the account's `review:` lock, its settings, its `memories:`
lock (also held by app saves, sleep merges and imports), then the memories, by id. Waking and fading
take only the memories, by id as well.

**A new password ends every token.** When an account's password changes, the database revokes its
personal tokens and app connections and spends any approval under way, in the same transaction
(`20270117000000_password_change_ends_tokens`, a trigger on `auth.users`). So it holds however the
password is changed, and if the tokens can't be ended the password isn't changed either. A token
or approval being saved at that moment is ended too: saving one waits for the change, and the
server checks what it came from again before handing it over. Should Supabase Auth ever store an
unchanged password in a new form, that counts as a change as well: the apps are asked to connect
again, which is the safe way to be wrong.
