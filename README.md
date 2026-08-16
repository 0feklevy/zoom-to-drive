# zoom-to-drive

Moves Zoom cloud recordings into Google Drive, one folder per lecture, verifies
every byte arrived, deletes the originals from Zoom, and sends you the folder
link on WhatsApp.

Runs hourly on GitHub Actions. Free. No server, and your Mac does not need to
be on.

```
today   Zoom cloud ──► download + MD5 ──► Drive (dated folder) ──► verify MD5
                                                    │
                                                    └──► WhatsApp: folder link

+14d    re-verify from scratch ──► all checks pass? ──► trash the Zoom original
                                          │
                                          └── any check fails ──► keep it, alert
```

Backup and deletion are deliberately separate. A lecture is copied and verified
the day it happens; the Zoom original is not touched for another two weeks, and
only then after being re-proved byte-for-byte.

---

## What ends up in Drive

```
Zoom recordings/
├── 2026/
│   ├── 3.5.2026/
│   │   ├── video.mp4
│   │   ├── audio.m4a
│   │   └── transcript.vtt
│   ├── 3.5.2026 (18:45)/      ← a second lecture the same day
│   └── 14.8.2026/
└── 2027/                       ← creates itself when you get there
    └── 1.1.2027/
```

Everything that exists in the Zoom cloud for that meeting comes across — video,
audio-only, transcript, captions, chat and timeline — not just the video.

Dates are your local calendar dates, never UTC. A 21:30 lecture files under
that day, and a lecture at 00:30 on 1 January lands in `2027/`, not `2026/`.

---

## Setup

See the full click-through guide for the Zoom, Google and CallMeBot consoles.
Short version:

1. **Zoom** — Server-to-Server OAuth app. Copy the Account ID, Client ID,
   Client Secret. Scopes: recording read + recording delete.
2. **Zoom** — turn on automatic cloud recording and audio transcript, so you
   never have to press Record and there is always a transcript to move.
3. **Google** — a Cloud project with the Drive API enabled and an OAuth client
   of type *Desktop app*. Then run `npm run auth` locally and copy the printed
   refresh token.
4. **CallMeBot** — WhatsApp `+34 644 51 95 23` with
   `I allow callmebot to send me messages` and keep the API key it replies with.
5. **GitHub** — push this repo **private**, add the secrets below, run the
   workflow manually once to check it.

### Secrets

| Secret | Where it comes from |
|---|---|
| `ZOOM_ACCOUNT_ID` | Zoom app credentials page |
| `ZOOM_CLIENT_ID` | Zoom app credentials page |
| `ZOOM_CLIENT_SECRET` | Zoom app credentials page |
| `GOOGLE_CLIENT_ID` | Google Cloud OAuth client |
| `GOOGLE_CLIENT_SECRET` | Google Cloud OAuth client |
| `GOOGLE_REFRESH_TOKEN` | printed by `npm run auth` |
| `SMTP_USER` / `SMTP_PASS` | Gmail address + a Google **App Password** |
| `EMAIL_TO` | where notifications go |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | optional, from @BotFather and @userinfobot |
| `CALLMEBOT_PHONE` / `CALLMEBOT_APIKEY` | optional WhatsApp relay |

### Variables (Settings → Secrets and variables → Actions → Variables)

| Variable | Default | Meaning |
|---|---|---|
| `DELETE_FROM_ZOOM` | `false` | Master switch for deletion |
| `QUARANTINE_DAYS` | `14` | Days a verified backup must age before deletion |
| `DEEP_VERIFY` | `true` | Re-download from Zoom and compare MD5 before deleting |
| `MAX_DELETES_PER_RUN` | `10` | Spreads a backlog across runs |
| `SHARE_FOLDER` | `true` | Dated folders get "anyone with the link can view" |
| `LOOKBACK_DAYS` | `14` | How far back to scan |
| `MIN_DURATION_MINUTES` | `0` | Ignore recordings shorter than this |
| `TIMEZONE` | `Asia/Jerusalem` | Timezone for folder dates |

`DELETE_FROM_ZOOM=true` does not mean "delete now". It means "allow deletion of
things that already cleared the quarantine".

---

## Running it

```bash
npm test        # 72 tests against mocked APIs, no credentials needed
npm run sync    # a real run, reading .env
npm run dry-run # list what would move, change nothing
```

`npm run sync` loads `.env` through Node's own `--env-file-if-exists`, so there
is no dotenv package involved.

On GitHub: **Actions → Zoom to Drive → Run workflow**. There is a dry-run
checkbox on the manual trigger.

---

## How it protects your recordings

**On the day of the lecture:**

1. Download from Zoom to disk, hashing the stream as it arrives.
2. Compare the received byte count against the size Zoom reported. A truncated
   download stops here.
3. Upload to Drive in 32 MB resumable chunks, so a dropped connection retries
   from where Google says it actually stopped rather than restarting.
4. Read the file back from Drive and compare **Drive's own MD5** against the
   hash computed during download. That MD5 is then stored on the Drive file
   itself, which is what makes step 7 possible weeks later.
5. Mark the folder verified and stamp the time. **Nothing is deleted.**

**Two weeks later**, `reap.js` revisits the folder and re-establishes every
fact from scratch — it trusts nothing recorded earlier:

6. The Drive folder still exists, is not in the trash, still has a parent.
   Zoom still lists the recording. Drive holds at least as many files as Zoom
   does. Every file Zoom has is present in Drive under the expected name, at
   the expected byte count, and its checksum still equals the one recorded at
   upload — proving it has not been swapped or corrupted while it sat there.
7. With `DEEP_VERIFY` on, each file is downloaded from Zoom **again** and
   re-hashed against the Drive copy. This is the only check that proves the two
   are identical *today* rather than identical when first written.

Only if all of that passes is the Zoom original removed — to Zoom's trash,
recoverable for 30 days, never a permanent delete.

Any failure at any point: nothing is deleted, the Zoom original stays, the job
exits non-zero so GitHub emails you, and WhatsApp gets an alert naming what
failed. The next run retries from where it stopped.

Reruns are safe. Each lecture folder carries its Zoom meeting UUID and its
lifecycle state (`uploading` → `done` → `reaped`) in Drive `appProperties`,
which is how a later run knows what it already did — no database, no state file
to lose.

---

## Security notes

- **Keep the repository private.** GitHub encrypts secrets and masks them in
  logs either way, but a private repo removes the whole question.
- **`SHARE_FOLDER=true` is on by default because you asked for a forwardable
  link** — each dated folder gets *anyone on the internet with the link can
  view*. Two consequences worth holding in mind: lecture recordings contain
  students' faces, voices, names and chat, and a forwarded link cannot be
  un-forwarded. Only the dated folders are shared; the `Zoom recordings` root
  and the year folders stay private, so nobody can walk up the tree from one
  link to the whole archive. Set the variable to `false` if you would rather
  share manually from Drive each time.
- **CallMeBot is an unofficial third party.** Your message — including the Drive
  link — passes through their server, and with sharing on that link opens the
  recording. WhatsApp does not sanction this service, so there is a small chance
  of it breaking or of a number being flagged; treat it as a notification
  channel, not something to depend on.
- **The Google token is deliberately weak.** The `drive.file` scope grants
  access only to files this app itself created. Even if the refresh token
  leaked, it could not read the rest of your Drive. This is also why the app
  creates its own root folder instead of writing into one you made by hand.
- **The Zoom token is not weak** — Server-to-Server OAuth is account-level, and
  the delete scope can remove recordings. Treat `ZOOM_CLIENT_SECRET` as the most
  sensitive value here. Rotate it from the Zoom Marketplace app page if you ever
  suspect exposure.
- **No npm dependencies.** Nothing but the Node standard library, so there is no
  package supply chain to compromise and nothing to keep patched.
- Values Zoom supplies (`file_extension`, `file_type`, `recording_type`) are
  constrained before they reach a filesystem path, and folder queries escape
  quotes, so a malformed API response cannot write outside the temp directory or
  alter a Drive query.

---

## Things that will bite you eventually

- **GitHub disables scheduled workflows after 60 days without repository
  activity.** You get an email; re-enable it in the Actions tab, or push any
  commit to reset the clock.
- **Zoom cloud storage fills up.** That is what `DELETE_FROM_ZOOM` is for.
- **No transcript appears** unless *Audio transcript* is enabled in Zoom's cloud
  recording settings. It is off by default, and it cannot be generated after the
  fact.
- **Cron is best-effort.** GitHub delays scheduled runs under load. An hourly
  job may fire 10–20 minutes late; it catches up on the next pass.
- **A recording still processing in Zoom is skipped**, not failed. Zoom takes
  roughly as long as the meeting to produce the files. The next hourly run
  collects it.

---

## Running unattended

The point is that you never have to check. What makes that true:

- **It tells you when something is wrong.** Every run sends one message
  carrying whatever mattered: new lecture links, deletions performed,
  verifications that failed, transfers that failed, and health warnings. A
  crash sends its own alert. Every configured channel — email, Telegram,
  WhatsApp — receives it, so one channel breaking is not silence. Anything at
  alert level *also* opens a GitHub issue, which GitHub emails to you; that
  path needs no secrets at all, so the automation can always reach you even
  before anything is configured.
- **Lecture links stay one tap from WhatsApp.** Each message embeds a
  \`wa.me\` link with the text pre-composed, so forwarding to students works
  without any WhatsApp API in the pipeline.
- **It watches its own runway.** Drive headroom is checked every run and
  estimates how many more lectures fit. Lecture video is ~300 MB apiece and a
  free Google account is 15 GB shared with Gmail and Photos, so this is the
  most likely way the whole thing eventually stops.
- **It keeps itself enabled.** `keepalive.yml` commits once a month, which
  resets GitHub's 60-day inactivity timer before it can disable the schedule.
- **It notices silent gaps.** No transcripts across every recording means
  Zoom's *Audio transcript* setting is off — nothing errors, the files simply
  never exist, so the health check calls it out.

What it cannot detect for you:

- **A Google OAuth app left in "Testing".** Google then expires the refresh
  token every 7 days and the automation dies with `invalid_grant`. You will get
  the crash alert, but the fix is to set the consent screen to *In production*.
- **Zoom cloud storage filling up.** A two-week hold means recordings occupy
  Zoom for two weeks longer than before. If Zoom runs out, it stops recording
  new meetings — upstream of anything this code can see.

---

## Checking on it

```
Actions → Diagnose → Run workflow
```

Read-only. It walks the Drive tree — not the search index the sync relies on —
and reconciles it against Zoom, so it can distinguish "never backed up" from
"backed up, but the sync can no longer see it". It reports which recordings are
missing or incomplete, which folders ended up in the Drive trash, Drive
headroom, and where every lecture sits in its quarantine. Exits non-zero if
anything is unaccounted for.
