# Public player profiles

A saved profile follows its owner's visibility choice. When `PUBLIC_PROFILES_BY_DEFAULT` is enabled, an eligible
account with an allowed username and no saved choice has a minimal public page. It shows the handle, account ID,
and default styling. The player can turn visibility off in Privacy Settings. The default page does not expose
outfits, badges, account dates or links from in-game player lists. Staff hides and account suspensions take precedence.

Enable the default only after the signed-in Privacy Settings control is live and verified. Turning the default
off hides implicit pages and respects all saved choices. Deleting a profile erases its content and reports and keeps it
hidden until the player publishes again. If any report was open, the staff audit log records the deletion with the
account ID, time and a fixed note.

## Identity

- `id` is the Cinnabar account ID: opaque, permanent and already public as a marketplace creator. **Features that credit
  a player store this ID**, never the handle.
- `handle` is the account's username. It can change, so resolve it when showing it with
  `ProfileStore.published(accountId)`, and show no owner when that returns null.
- A username can change once every 30 days. The old name stays held for its owner for 30 days, so nobody can take over
  its links.

## Routes

All bodies are JSON. Writes need the session cookie, the website `Origin` and `X-Cinnabar-CSRF`.

| Route | Caller | Result |
| --- | --- | --- |
| `GET /v1/profiles/:handle` | anyone | `PublicProfile`, never cached |
| `POST /v1/profiles/:handle/reports` | signed in | `{reason, details}`; ten a day |
| `GET /v1/me/profile` | owner | saved profile, exact public view, badges, wearable items and editor options |
| `POST /v1/me/profile` | owner | replaces the profile with a `ProfileEdit` |
| `POST /v1/me/profile/username` | owner | `{username}` claims or changes the handle |
| `POST /v1/me/profile/delete` | owner | erases the profile |
| `GET /v1/staff/profiles/reports` | moderator | reports, open first |
| `POST /v1/staff/profiles/reports/:id/resolve` | moderator | `{note}` |
| `POST /v1/staff/profiles/hide` | moderator | `{id, hidden, reason}`; needs a sign-in from the last 10 minutes; only admins restore |

Private, hidden, suspended, reserved and unused handles all answer the same 404. An account can make 20 changes per ten
minutes. `schema/v1.json` defines `PublicProfile`, `ProfileEdit` and every choice and limit; the editor receives them as
`options`.

## Content

- The bio is one line of plain text of at most 160 characters. Controls, line breaks, direction overrides, invisible
  characters and stacked marks are refused. Clients must render it as text, never as markup.
- Banner and colour are fixed choices. The showcase holds up to six cosmetics the player may wear. Items they stop
  owning disappear from the public view.
- `character` is the outfit last worn in game on the linked Xbox account while presence was visible. It is stored only
  for players who saved a profile with that section on. Unlinking Xbox clears the stored outfit.
- A hidden section is left out of the public body.

## Badges

Badges are computed on each read and never accepted from a client.

| Badge | Source |
| --- | --- |
| `developer` | account role `admin` or `owner` |
| `contributor` | linked Xbox account in `contributors` |
| `verified_creator` | at least one reviewed, public marketplace mod |
| `early_adopter` | account created before `EARLY_ADOPTER_BEFORE` |

## In game

`lookup_result.profiles` lists `{id, handle}` for identifiers that the same result already reports as Cinnabar players,
when the player published a profile and left `players_list` on. A player without one looks the same as before, so the
field never reveals that a private profile exists.
