# zoom-to-drive

Moves Zoom cloud recordings into Google Drive, one folder per lecture, verifies
every byte arrived, deletes the originals from Zoom, and sends you the folder
link on WhatsApp.

Runs hourly on GitHub Actions. Free. No server, and your Mac does not need to
be on.

```
Zoom cloud ──► download + MD5 ──► Drive (dated folder) ──► verify MD5 ──┐
                                                                        │
   WhatsApp ◄── folder link ◄── trash the Zoom original ◄───────────────┘
```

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
| `CALLMEBOT_PHONE` | your number, `+972…` |
| `CALLMEBOT_APIKEY` | CallMeBot's reply |

### Variables (Settings → Secrets and variables → Actions → Variables)

| Variable | Default | Meaning |
|---|---|---|
| `DELETE_FROM_ZOOM` | `false` | Trash the Zoom copy once Drive is verified |
| `SHARE_FOLDER` | `true` | Dated folders get "anyone with the link can view" |
| `LOOKBACK_DAYS` | `14` | How far back to scan (Zoom caps at 30) |
| `MIN_DURATION_MINUTES` | `0` | Ignore recordings shorter than this |
| `TIMEZONE` | `Asia/Jerusalem` | Timezone for folder dates |

Leave `DELETE_FROM_ZOOM` off until you have watched one real lecture make the
trip and confirmed the files play in Drive.

---

## Running it

```bash
npm test        # 36 end-to-end tests against mocked APIs, no credentials needed
npm run sync    # a real run, reading .env
npm run dry-run # list what would move, change nothing
```

`npm run sync` loads `.env` through Node's own `--env-file-if-exists`, so there
is no dotenv package involved.

On GitHub: **Actions → Zoom to Drive → Run workflow**. There is a dry-run
checkbox on the manual trigger.

---

## How it protects your recordings

The order of operations is the whole point:

1. Download from Zoom to disk, hashing the stream as it arrives.
2. Compare the received byte count against the size Zoom reported. A truncated
   download stops here.
3. Upload to Drive in 32 MB resumable chunks, so a dropped connection retries
   from where Google says it actually stopped rather than restarting.
4. Read the file back from Drive and compare **Drive's own MD5** against the
   hash computed during download.
5. Only if every file in the lecture clears steps 2–4 does anything get deleted
   from Zoom — and deletion means Zoom's trash, recoverable for 30 days, never
   a permanent delete.

If any file fails, nothing is deleted, the job exits non-zero so GitHub emails
you, and the next run picks up where it stopped. A half-uploaded file from a
failed attempt is replaced rather than duplicated.

Reruns are safe. Each lecture folder carries its Zoom meeting UUID in Drive
`appProperties`, which is how a later run recognises work it already did — no
database, no state file to lose.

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
