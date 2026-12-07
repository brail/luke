# ADR-055 — Google Calendar: a Binding Whose Calendar Is Gone Is Rebound, Braked

## Status

Accepted

## Context

Each (season calendar, function) pair is bound to one Google calendar (`GoogleCalendarBinding`).
[ADR-054](054-google-calendar-sync-owned-labelled-and-convergent.md) made writes idempotent and
added a reconciler that never deletes a bound calendar. It did not decide what happens when the
calendar behind a binding no longer answers (#322):

- the reader pass skipped it with one warning per process;
- the event pass failed every write of the pair, every sweep, and the administrators got only the
  generic `Sincronizzazione eventi` notice, not the cause;
- the events of that function stopped reaching Google, and nothing brought them back.

The calendar can disappear because someone deleted it in Google, or become invisible after a change
of Google identity: Google answers 404 to both, so Luke cannot tell them apart. The 3.1 upgrade
moves production from a service account to an OAuth mailbox (#223); bindings made by the service
account would all answer 404 afterwards.

The owner chose, on 2026-12-07 (K1d plan, #322 box 2), among: report only and let an administrator
act; recreate automatically with a threshold brake; recreate automatically without one. The plan
was reviewed by Codex (round 1, six findings applied) and an independent verifier.

## Decision

- **Gone.** A binding whose calendar is not in the identity's owned calendar list is checked with
  `calendars.get`. One that answers is reported only (writer access, removed from the list). One
  that answers 404 is gone; any other answer decides nothing.
- **Two observations.** A binding is rebound only when two calendar GCs in a row found it gone
  (per process: after a restart the first GC only observes).
- **Brake.** The gone bindings of one GC are one held unit, `rebind`: more than 3, or at least 2 and
  more than 20 % of the bindings, or every binding gone (one included) waits for an administrator's
  `Conferma` on the Google settings page (`*:*`, as the other held units). The digest covers each
  pair and the calendar observed; the rules of the other held units apply (a changed set is held
  again, a confirmation is spent once). Pairs a confirmed run could not reach (lock busy) stay
  confirmed for the next GC.
- **Rebind.** Under the pair's calendar lock (`google-sync:<seasonCalendarId>`, the lock every pass
  takes), in one transaction: the binding is deleted only while it still names the calendar observed,
  then the mappings naming that calendar for that pair, then a system audit row
  `GOOGLE_CALENDAR_REBIND`. The next pass provisions a new calendar for the pair and writes its events
  there, within the sweep's budget of new calendars.
- **Meanwhile.** A pass leaves the pairs of a gone calendar alone: not listed by the event audit,
  not written, not deleted, mappings kept. It records one failure per pair naming the cause
  (`Calendario Google non raggiungibile: …`). It learns of a gone calendar from the GC, or itself from
  a write answered 404 (`GoogleCalendarUnreachableError`). The reader pass records the same cause.
- **Told.** The administrators are told why, once per window, whether the set proceeds or is held.

## Consequences

- Events of a function whose calendar disappeared reach Google again within two sweeps, or after one
  confirmation.
- Each recreated calendar is shared again with its readers, and Google emails each of them.
- A calendar that still exists under another identity keeps its old events for whoever still reads
  it; Luke cannot reach it to clean it.
- A wrong identity or credential, which makes every binding answer 404, never rebinds without an
  administrator.
- The two observations and the held state live in the API process (one replica, ADR-011): a restart
  delays a rebind by one sweep and holds a held set again.
- The 3.1 upgrade's move to an OAuth mailbox converges by itself when production holds service-account
  bindings: one confirmation, then new calendars at the sweep's pace.
