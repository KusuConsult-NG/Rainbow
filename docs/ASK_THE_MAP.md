# Ask the map

HQ's question desk (intelligence layer, phase 3). A commander types a question
in English, Hausa or Nigerian Pidgin:

- "How many unconfirmed reports in Riyom since 6 pm?"
- "Show fires near Bokkos tonight."
- "Rahotanni nawa ne ba a tabbatar da su ba a Riyom tun ƙarfe 6 na yamma?"
- "Wetin happen for Barkin Ladi today? How many report dey open?"

The answer comes from Rainbow's database, in the language of the question. It
gives the number first, then a short breakdown, then where it came from and how
old that is. If the data cannot answer, it says so.

The console tab is **Ask the Map**. It is for HQ only (HQ_COMMAND, STATE_COMMANDER
and the other HQ roles).

## How an answer is made

1. The console server checks that the asker is HQ, then sends the question to
   Claude (Anthropic, model `claude-opus-5-5`) with the time it was asked.
2. Claude can call four read-only tools (`hq-dashboard-next/src/lib/ask-map-tools.ts`):
   - `find_place` turns "Gindiri 2" or "riyom lga" into the names the database
     stores. A place it does not know is reported as unknown, never swapped for
     another.
   - `count_incidents` counts incidents in a window, statewide or in an LGA or
     ward. Duplicate reports are folded and scored exactly as on the HQ board:
     UNCONFIRMED is one independent source, CORROBORATED is two or more, and
     STRONG is three or more over two or more channels.
   - `fires_from_space` gives NASA FIRMS detections, and when the feed last ran.
   - `advisories` gives HQ's advisories (unusual night fires, wards gone quiet)
     and their review state.
3. Every read uses **the asker's own session**, so row-level security applies
   as it does on the board. The desk can never see more than the person asking.
4. Claude writes the answer from those results only. Under the answer the
   console lists every read the server actually made: what was read, for which
   place and window, how many rows, and how fresh the feed is. That list comes
   from the server, not from Claude's words. An answer with no read behind it is
   flagged as unverified.

The instructions (`ASK_MAP_SYSTEM` in `lib/ask-map.ts`) also say:

- give no number that is not in a tool result;
- refuse to guess;
- name places, never people or groups (no ethnicity, religion, tribe or
  occupation, even if asked);
- describe, never order. Dispatch, arrests and public warnings stay with HQ.

## What is sent to Anthropic

The question, the earlier questions and answers in the same conversation (up to
four), and the tool results. The tool results hold category, status, severity,
LGA, ward, times, corroboration level and channel names. Fire points are rounded
to about 100 m; they are public NASA data.

**Never sent:** who reported, their phone number, what they wrote, or where a
report's phone was. A report's position is a person's position.

Anthropic's terms on data use apply to the API key's organisation. Record this
use in the data protection impact assessment the plan requires before launch.

## The record and the measure

Every question is kept in `ask_map_questions` (migration 52) for a year:
the question, the answer, the reads, the model, who asked and how long it took.
HQ can read the desk's log; nobody signed in can write or edit it.

**Mark wrong** on an answer records who marked it and when. The plan measures
the desk by *questions answered, and answers marked wrong*. The tab shows both
for the last 7 days.

Limits:

- 30 questions per officer per 10 minutes;
- at most 6 rounds of reads per question;
- questions up to 500 characters;
- incidents up to 31 days back.

## Setting it up

1. Apply migration 52 (`20261201200000_ask_the_map.sql`). It needs migration 48.
2. Create an API key at console.anthropic.com for the organisation that will be
   billed. Set it on the console service as `ANTHROPIC_API_KEY`. It is a server
   secret; never use a `NEXT_PUBLIC_` name.
3. Redeploy. Until the key is set, the tab says the desk is not set up, and
   nothing else changes.

## Not yet

- **Voice.** The plan reuses Guardian's on-phone Hausa speech model so that a
  commander can ask aloud. The desk is typed for now.
- **Partner agencies.** The desk is HQ's. Agencies query their tier through the
  partner API (`docs/PARTNER_API.md`).
- **Movement and history.** Unit positions and the corridor model come with
  phase 3D and phase 4.
