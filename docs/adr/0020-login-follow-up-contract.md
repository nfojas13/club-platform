# 0020 - Server-decided choices for the manager screens, and names without invisible characters

- Status: Accepted (2026-12-27)
- Date: 2026-12-27

## Context
P1-37 left the web app guessing: it builds the time zone list from the browser, offers actions the server
will refuse, compares a temporary password's deadline with the device clock, and loads every operator to
learn who has a permission set. The contract's name pattern also allows invisible characters that the
server and the database already refuse.

## Decision
All additions are optional for existing clients: new operations, new optional response fields, one optional
header, one more declared status. Nothing is removed or renamed.

### Time zones
`GET /time-zones` (`organization.view`) returns `{ timeZones }`, sorted by code point and not paged: it is
one short, fixed set that a form needs whole. The list is what `PATCH /organization` accepts as a change:
names the database knows (exact spelling) that also pass `isIanaTimeZone`, without old names that have a
current one (`Asia/Calcutta`, `America/Coral_Harbour` and the like), plus `UTC`. A stored zone that is not
listed stays valid until someone changes it.

### What the caller may do
- `Operator.callerAccess` holds one flag per action (rename, reset, changeStatus, replaceAssignments,
  revokeSessions, unlockLogin), from the permissions of caller and target only, not the target's state.
- `PermissionSet.callerAccess` holds `grantAllBranches` and `grantBranchIds`, because the grant rule
  depends on the branch.
- Both are hints for hiding controls. Every request is checked again (rule 10). They are absent from an
  older server, and a client then offers the control and shows the refusal.
- They are part of the answer, not of the record: an idempotent replay computes them again or leaves them
  out, and they are never audited.

### Temporary password expiry
`Operator.mustChangeExpired`, present with `mustChangeBy`. The expiry, also at sign-in and password change,
is judged by the database clock.

### Who has a permission set
`GET /permission-sets/{id}/operators`, paged, one entry per operator. It needs `operators.view`, which
already shows every assignment, so it discloses nothing new. A caller with only `permission_sets.manage`
gets 403. No list is added to `PermissionSet` itself (for the count, see below).

### Addition (2026-12-27): how many operators use a set
The list screen shows "used by N" for every set, which the route above cannot give without one request per
set. `PermissionSet.operatorCount` is an optional field:
- It counts distinct operators with at least one assignment of the set: for all branches or for one, archived
  branches and disabled operators included. This is what the web list counts today, and the number of entries
  of `GET /permission-sets/{id}/operators` over all pages.
- It is present only when the caller holds `operators.view` at the time of the answer, on every answer that
  holds a set. A caller who only has `permission_sets.manage` does not get it.
- Absent means unknown, never zero. A client then shows no count.
- Like `callerAccess` it is part of the answer, not of the record: an idempotent replay computes it again,
  by the permission held then, and never returns a stored one. It is not audited.

### One set, and idempotent edit and delete
`GET /permission-sets/{id}` needs `operators.view`, like the list. `PATCH` and `DELETE` take an **optional**
`Idempotency-Key` and can answer 422; a repeat answers with the stored first response. Keys are scoped by caller, method and resource: the same
key on another set is a new request, never the first set's answer, and a different body or version on the
same set is 422. Optional, so that a
client that does not send it keeps working.

### Full hashing queue
`POST /operators` and `reset-password` declare the 429 `rate_limited` they already give.

### Names
The schema `DisplayName`, and the names of operators, permission sets, branches and the organization,
refuse:
- control characters (C0, DEL, C1) and bidirectional controls;
- every Unicode `Default_Ignorable_Code_Point`: zero-width space, **U+200C and U+200D joiners**, word joiner,
  byte order mark, soft hyphen, combining grapheme joiner, Arabic letter mark, Hangul fillers, Khmer and
  Mongolian invisible marks, **variation selectors** and tag characters;
- U+2028, U+2029, U+FFF9 to U+FFFB and the blank braille pattern U+2800.

The server also keeps refusing leading, trailing and doubled white space. The class is exported once as
`NAME_FORBIDDEN_CLASS` from `@club/contracts`, written as explicit ranges so that every JavaScript engine
reads it the same way.

The `deviceLabel` pattern is not changed: `LoginRequest` and `MobileLoginRequest` still refuse C0, DEL, C1 and
bidirectional control characters with 400. The server cleans the other forbidden characters from a label
instead of refusing the sign-in.

This keeps what the server and the database (migrations 0002 to 0004) already refuse, and adds U+034F,
U+17B4, U+17B5, U+180B to U+180F, U+2800, U+FFA0, U+FFF0 to U+FFFB, U+1BCA0 to U+1BCA3, U+1D173 to U+1D17A
and the rest of the U+E0000 block. No migration: the server check is stricter than the database, and a
stored name that has one of the added characters can be read, and must be cleaned when it is next changed.

## Alternatives
- Allow U+200D and U+FE0F inside emoji sequences, and joiners between letters of the scripts that need them:
  contextual rules (UTS 39 style) in the contract, the server and the forms, plus a migration to relax three
  database constraints. It can be added later without breaking a client.
- Separate "access" endpoints instead of `callerAccess`: a second request per screen and a second thing to
  keep in step with the list.
- A client-side permission calculation: needs the owner flag and every set of the target, and repeats the
  rule outside the server.
- A required `Idempotency-Key` on PATCH and DELETE: breaks clients already built.

## Consequences
- Emoji that are built with U+200D (family, profession) or need U+FE0F cannot be used in a name, and names
  that need a joiner (some Persian and Indic spellings) cannot be written that way. English and Filipino
  names are not affected. The human chose to keep the strict rule (2026-12-27).
- A page of sets costs one more grouped query for the counts, none per set.
- Lists of operators and sets cost a permission evaluation per row. The server computes them from one read
  of the caller and one query for the page's grants.
- `callerAccess` can be out of date by the time of the click; the refusal stays the answer.
