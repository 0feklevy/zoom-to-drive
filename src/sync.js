import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config, assertConfig } from './config.js';
import { listRecordings, downloadRecordingFile } from './zoom.js';
import {
  findFolderByZoomUuid,
  ensureRootFolder,
  ensureYearFolder,
  findFolderByName,
  createFolder,
  updateAppProperties,
  listChildren,
  getFile,
  deleteFile,
  shareAnyoneReader,
  uploadFile,
  driveToken,
} from './drive.js';
import { sendWhatsApp, buildMessage } from './notify.js';
import { reap } from './reap.js';
import { runHealthChecks } from './health.js';

const TEMP_DIR = process.env.RUNNER_TEMP || tmpdir();

const MIME_BY_EXT = {
  mp4: 'video/mp4',
  m4a: 'audio/mp4',
  vtt: 'text/vtt',
  txt: 'text/plain',
  json: 'application/json',
  csv: 'text/csv',
};

const BASE_NAME_BY_TYPE = {
  MP4: 'video',
  M4A: 'audio',
  TRANSCRIPT: 'transcript',
  CC: 'captions',
  CHAT: 'chat',
  SUMMARY: 'summary',
  TIMELINE: 'timeline',
  CLOSED_CAPTION: 'captions',
};

const bytesToMb = (n) => (Number(n) / 1024 / 1024).toFixed(1);

// file_extension, file_type and recording_type all come from Zoom's response
// and both end up in a filename and a temp path. Constrain them so a hostile
// or malformed value cannot climb out of the temp directory.
const safeExt = (value) => {
  const v = String(value || '').toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(v) ? v : 'bin';
};

const slug = (value) => {
  const v = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return v.slice(0, 40) || 'file';
};

/** Strips characters Drive dislikes and keeps folder names a sane length. */
function sanitize(name) {
  const cleaned = (name || '')
    .replace(/[\\/]/g, '-')
    .replace(/\p{C}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .trim();
  return cleaned || 'הקלטה';
}

/**
 * Every date below is the lecture's local calendar date, never the UTC one —
 * a 21:30 lecture in Israel is already the next day in UTC and would otherwise
 * file itself under the wrong day, and on 31 December under the wrong year.
 */
function localParts(isoString) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: config.timezone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(new Date(isoString));
  const get = (type) => parts.find((p) => p.type === type).value;
  return { day: get('day'), month: get('month'), year: get('year') };
}

/** ISO date, used for logging and the WhatsApp message. */
function localDate(isoString) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: config.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(isoString));
}

/** The folder name you asked for: 3.5.2026 — no leading zeros. */
function dayFolderName(isoString) {
  const { day, month, year } = localParts(isoString);
  return `${Number(day)}.${Number(month)}.${year}`;
}

function localTime(isoString) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: config.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(isoString));
}

/** video.mp4, audio.m4a, transcript.vtt — with suffixes when Zoom sends several of a kind. */
function fileNameFor(file, used) {
  const ext = safeExt(file.file_extension);
  let base = BASE_NAME_BY_TYPE[file.file_type] || slug(file.file_type);

  // Zoom can produce more than one MP4 per meeting (speaker view, gallery view,
  // shared screen). Keep the default view unqualified and label the rest.
  if (file.file_type === 'MP4' && file.recording_type && file.recording_type !== 'shared_screen_with_speaker_view') {
    base = `video-${slug(file.recording_type)}`;
  }

  let name = `${base}.${ext}`;
  let n = 2;
  while (used.has(name)) name = `${base}-${n++}.${ext}`;
  used.add(name);
  return name;
}

/**
 * Two lectures on the same day would both want "3.5.2026". The first keeps the
 * plain date; later ones get their start time appended so neither is buried.
 */
async function uniqueDayFolderName(yearFolderId, dayName, startTime) {
  if (!(await findFolderByName(yearFolderId, dayName))) return dayName;

  const withTime = `${dayName} (${localTime(startTime)})`;
  if (!(await findFolderByName(yearFolderId, withTime))) return withTime;

  for (let n = 2; n <= 20; n++) {
    const candidate = `${withTime} #${n}`;
    if (!(await findFolderByName(yearFolderId, candidate))) return candidate;
  }
  throw new Error(`Could not find a free folder name for ${dayName}`);
}

function transferable(meeting) {
  return (meeting.recording_files || []).filter(
    (f) => f.download_url && (!f.status || f.status === 'completed') && Number(f.file_size) > 0,
  );
}

/**
 * The single source of truth for what each file is called in Drive. Both the
 * transfer pass and the deletion pass go through this, so two weeks later the
 * reaper looks for exactly the names that were written.
 */
export function assignNames(meeting) {
  const used = new Set();
  return transferable(meeting).map((file) => ({ name: fileNameFor(file, used), file }));
}

async function processMeeting(meeting, rootFolderId) {
  const date = localDate(meeting.start_time);
  const topic = sanitize(meeting.topic);
  const files = transferable(meeting);

  if (!files.length) {
    console.log(`  · no downloadable files yet — Zoom may still be processing. Skipping.`);
    return null;
  }

  let folder = await findFolderByZoomUuid(meeting.uuid);
  if (folder?.appProperties?.status === 'done') {
    console.log('  · already transferred. Skipping.');
    return null;
  }

  if (!folder) {
    const { year } = localParts(meeting.start_time);
    const dayName = dayFolderName(meeting.start_time);

    if (config.dryRun) {
      console.log(`  · would create ${year}/${dayName} (${files.length} file(s))`);
      return null;
    }

    // Zoom recordings / 2026 / 3.5.2026 — the year folder appears the first
    // time a lecture falls in it, so 2027 creates itself when you get there.
    const yearFolder = await ensureYearFolder(rootFolderId, year);
    const name = await uniqueDayFolderName(yearFolder.id, dayName, meeting.start_time);

    console.log(`  · creating ${year}/${name}`);
    folder = await createFolder(name, yearFolder.id, {
      zoomUuid: meeting.uuid,
      zoomMeetingId: String(meeting.id ?? ''),
      status: 'uploading',
    });
  } else {
    console.log(`  · resuming into existing folder "${folder.name}"`);
  }

  if (config.dryRun) {
    console.log(`  · dry run — would transfer ${files.length} file(s)`);
    return null;
  }

  const existing = new Map((await listChildren(folder.id)).map((f) => [f.name, f]));
  // Names come only from Zoom's file list, never from what Drive already holds,
  // so a resumed run derives the same name and recognises the file it left behind.
  const assigned = new Set();
  let transferred = 0;

  for (const file of files) {
    const name = fileNameFor(file, assigned);
    const already = existing.get(name);

    if (already && Number(already.size) === Number(file.file_size)) {
      console.log(`  · ${name} already in Drive (${bytesToMb(already.size)} MB) — skipping`);
      continue;
    }

    if (already) {
      // A previous attempt left a wrong-sized copy. Drive happily keeps two
      // files with the same name, so clear the bad one before retrying instead
      // of stacking duplicates on every failed run.
      console.log(`  · replacing incomplete ${name} from an earlier attempt`);
      await deleteFile(already.id);
    }

    const ext = safeExt(file.file_extension);
    const tempPath = join(TEMP_DIR, `zoom-${randomUUID()}.${ext}`);

    try {
      console.log(`  ↓ downloading ${name} (${bytesToMb(file.file_size)} MB)`);
      const { md5, bytes } = await downloadRecordingFile(file, tempPath);

      if (Number(file.file_size) !== bytes) {
        throw new Error(
          `Truncated download of ${name}: Zoom reported ${file.file_size} bytes, received ${bytes}`,
        );
      }

      console.log(`  ↑ uploading ${name}`);
      const uploaded = await uploadFile({
        localPath: tempPath,
        name,
        parentId: folder.id,
        mimeType: MIME_BY_EXT[ext] || 'application/octet-stream',
        size: bytes,
        // Recorded so the deletion pass, weeks later, can prove the file in
        // Drive is still the exact bytes that were verified against Zoom.
        appProperties: { srcMd5: md5, srcSize: String(bytes) },
      });

      // The verification the whole design hangs on: read the file back from
      // Drive and compare Drive's own checksum against what we downloaded.
      // Nothing is deleted from Zoom unless every file clears this.
      const stored = await getFile(uploaded.id, 'id,name,size,md5Checksum');
      if (Number(stored.size) !== bytes) {
        throw new Error(`Size mismatch for ${name}: Drive has ${stored.size}, expected ${bytes}`);
      }
      if (stored.md5Checksum && stored.md5Checksum !== md5) {
        throw new Error(`Checksum mismatch for ${name} — the copy in Drive is corrupt`);
      }

      console.log(`  ✓ ${name} verified in Drive`);
      transferred++;
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  // verifiedAt starts the quarantine clock. Deletion from Zoom is not this
  // pass's job at all — see reap.js, which revisits this folder once the hold
  // has expired and re-proves the backup before touching the original.
  await updateAppProperties(folder.id, {
    zoomUuid: meeting.uuid,
    zoomMeetingId: String(meeting.id ?? ''),
    status: 'done',
    verifiedAt: new Date().toISOString(),
  });

  if (config.shareFolder) {
    await shareAnyoneReader(folder.id);
  }

  console.log(`  ✓ backed up — Zoom copy held for ${config.quarantineDays} more days`);

  return {
    topic: meeting.topic || topic,
    date,
    folderName: folder.name,
    time: localTime(meeting.start_time),
    folderUrl: `https://drive.google.com/drive/folders/${folder.id}`,
    fileCount: transferred,
  };
}

async function main() {
  assertConfig();

  console.log(`Looking back ${config.lookbackDays} days (timezone ${config.timezone})`);
  if (config.dryRun) console.log('DRY RUN — nothing will be written or deleted.\n');

  // Fail fast on bad credentials rather than halfway through a transfer.
  await driveToken();

  const root = config.google.rootFolderId
    ? { id: config.google.rootFolderId }
    : await ensureRootFolder(config.google.rootFolderName);
  console.log(`Drive root: https://drive.google.com/drive/folders/${root.id}\n`);

  const meetings = (await listRecordings(config.lookbackDays))
    .filter((m) => (m.duration || 0) >= config.minDurationMinutes)
    .sort((a, b) => new Date(a.start_time) - new Date(b.start_time));

  console.log(`Found ${meetings.length} recording(s) in Zoom cloud.\n`);

  const completed = [];
  const failures = [];

  for (const meeting of meetings) {
    console.log(`▸ ${localDate(meeting.start_time)} ${localTime(meeting.start_time)} — ${meeting.topic}`);
    try {
      const result = await processMeeting(meeting, root.id);
      if (result) completed.push(result);
    } catch (err) {
      console.error(`  ✗ ${err.message}`);
      failures.push({ topic: meeting.topic, error: err.message });
    }
    console.log('');
  }

  // Deletion is a separate pass over everything ever backed up, not just what
  // moved today — a lecture from two weeks ago becomes eligible on a day when
  // nothing new was recorded at all.
  const meetingsByUuid = new Map(meetings.map((m) => [m.uuid, m]));
  const reaped = await reap(meetingsByUuid, assignNames);

  const health = await runHealthChecks({ meetings, transferred: completed.length });

  console.log('\n' + '─'.repeat(52));
  console.log(`Transferred: ${completed.length} | Failed: ${failures.length}`);
  console.log(
    `Quarantine: ${reaped.started} started, ${reaped.waiting} waiting, ` +
      `${reaped.deleted} deleted, ${reaped.blocked} blocked`,
  );
  for (const line of health.lines) console.log(line);
  for (const f of failures) console.log(`  ✗ ${f.topic}: ${f.error}`);
  // Warnings go to the log as well as to WhatsApp — the run log is where you
  // look when you are already suspicious, and it must not be the poorer view.
  for (const w of health.warnings) console.log(w);

  // One message per run, carrying whatever actually matters. Anything that
  // needs your attention has to arrive here — a warning only written to a log
  // nobody opens is the same as no warning at all.
  const parts = [];
  if (completed.length) parts.push(buildMessage(completed));
  if (reaped.deleted) parts.push(`🗑 נמחקו מזום ${reaped.deleted} הקלטות ישנות (אחרי אימות מלא)`);
  if (reaped.blocked) {
    parts.push(`❌ ${reaped.blocked} הקלטות לא נמחקו — האימות נכשל, המקור בזום נשמר`);
  }
  if (failures.length) {
    parts.push(`❌ ${failures.length} העברות נכשלו:\n` + failures.map((f) => `• ${f.topic}`).join('\n'));
  }
  parts.push(...health.warnings);

  if (parts.length) await sendWhatsApp(parts.join('\n\n'));

  // Failing the job is what makes GitHub email you. Silence and success look
  // identical from the outside, so anything wrong must exit non-zero.
  if (failures.length || reaped.blocked) process.exitCode = 1;
}

main().catch(async (err) => {
  console.error(err.stack || err.message);
  // A crash is exactly the case where you would otherwise never find out.
  await sendWhatsApp(`🚨 האוטומציה של זום נכשלה:\n${String(err.message).slice(0, 300)}`).catch(() => {});
  process.exit(1);
});
