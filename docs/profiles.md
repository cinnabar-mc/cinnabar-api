# Public player profiles

A saved profile follows its owner's visibility choice. When `PUBLIC_PROFILES_BY_DEFAULT` is enabled, an eligible
account with an allowed username and no saved choice has a minimal public page. It shows the handle, account ID,
and default styling. The player can turn visibility off in Privacy Settings. The default page does not expose
outfits, badges, account dates or links from in-game player lists. Staff hides and account suspensions take precedence.
`GET /v1/me/profile` keeps the two apart: `profile` is the player's own choice, and `public` is the page others see now,
or null.

Enable the default only after the signed-in Privacy Settings control is live and verified. Only the boolean `true` enables
it. Turning the default off hides implicit pages and respects all saved choices.

Deleting a profile erases its content, removes resolved reports and keeps it hidden until the player publishes again.
Open reports keep the reported handle, bio and text until staff resolve them, and lose them then. A suspended account can
delete its profile but not the reports about it.

## Identity

- `id` is the Cinnabar account ID: opaque, permanent and already public as a marketplace creator. **Features that credit
  a player store this ID**, never the handle.
- `handle` is the account's username. It can change, so resolve it when showing it with
  `ProfileStore.published(accountId)`, and show no owner when that returns null.
- A username can change once every 30 days. The old name is then held for 30 days, so nobody can take over its links. The
  hold applies to everyone, including the old owner, and doesn't record who that was. Changing only capitals holds nothing.
- Marketplace credits of a creator or reviewer follow a rename at once. If publication fails, the rename still succeeds and cron updates them.

## Routes

All bodies are JSON. Writes need the session cookie, the website `Origin` and `X-Cinnabar-CSRF`.

| Route | Caller | Result |
| --- | --- | --- |
| `GET /v1/profiles/:handle` | anyone | `PublicProfile`, never cached |
| `POST /v1/profiles/:handle/reports` | signed in | `{reason, details}`, see [Reports](#reports) |
| `GET /v1/me/profile` | owner | saved profile, exact public view, badges, wearable items and editor options |
| `POST /v1/me/profile` | owner | replaces the profile with a `ProfileEdit` |
| `POST /v1/me/profile/username` | owner | `{username}` claims or changes the handle |
| `POST /v1/me/profile/delete` | owner | erases the profile |
| `GET /v1/staff/profiles/reports` | moderator | 200 reports, open first; follow the `Link` header's `next` for more |
| `POST /v1/staff/profiles/reports/:id/resolve` | moderator | `{note}`; 409 once resolved |
| `POST /v1/staff/profiles/hide` | moderator | `{id, hidden, reason, player_reason?}`, see [Moderation](#moderation) |

Private, hidden, suspended, reserved and unused handles all answer the same 404. An account can save or delete its profile
20 times per ten minutes in total, and try five usernames per ten minutes. `schema/v1.json` defines `PublicProfile`,
`ProfileEdit` and every choice and limit; the editor receives them as `options`.

## Content

- The bio is one line of plain text of at most 160 characters. Controls, line breaks, direction overrides, invisible
  characters and stacked marks are refused, and a bio that isn't empty needs at least one visible character. Clients must
  render it as text, never as markup.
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
| `partner` | linked Xbox account in `partners` (Media Partner) |
| `verified_creator` | at least one reviewed, public marketplace mod |
| `early_adopter` | account created before `EARLY_ADOPTER_BEFORE` |

## Reports

- `reason` is `impersonation`, `abusive`, `spam` or `other`. `details` is optional and cut at 1,000 characters.
- A report stores the handle and bio as they were. Repeating an open report with the same reason, details, handle and bio
  adds nothing; anything new is kept as another report.
- An account can file ten reports a day.
- A moderator sees reports about their own profile without the reporter or the resolution, and can't resolve them.
- Following `next` never lists a report twice. One resolved after the first page is left out of the resolved ones.

## Moderation

- Hiding or restoring a profile needs a sign-in from the last 10 minutes. Only admins restore, and only owners can hide or
  restore the profile of an admin or owner.
- `reason` is the staff note. It goes to the audit log and is never shown to the player, even one who is staff.
- `player_reason` is optional text for the player, returned as `hidden_reason`. Without it they are told to contact staff.
- Staff text with malformed Unicode answers 422.

## In game

`lookup_result.profiles` lists `{id, handle}` for identifiers that the same result already reports as Cinnabar players,
when the player published a profile and left `players_list` on. A player without one looks the same as before, so the
field never reveals that a private profile exists.
