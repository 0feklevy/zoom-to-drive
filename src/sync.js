import { publicLog } from './public-logs.js';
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
import { notify, buildMessage } from './notify.js';
import { safeExt, fileNameFor, transferable, assignNames } from './naming.js';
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

const bytesToMb = (n) => (Number(n) / 1024 / 1024).toFixed(1);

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


async function copyFiles(folder, files) {
  const existing = new Map((await listChildren(folder.id)).map((f) => [f.name, f]));
  // Names come only from Zoom's file list, never from what Drive already holds,
  // so a resumed run derives the same name and recognises the file it left behind.
  const assigned = new Set();
  let transferred = 0;
  const media = new Map();

  for (const file of files) {
    const name = fileNameFor(file, assigned);
    const already = existing.get(name);

    if (already && Number(already.size) === Number(file.file_size)) {
      media.set(name, already.id);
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
      if (stored.md5Checksum !== md5) {
        throw new Error(`Checksum mismatch for ${name} — the copy in Drive is corrupt`);
      }

      console.log(`  ✓ ${name} verified in Drive`);
      media.set(name, uploaded.id);
      transferred++;
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  const names = [...media.keys()];
  const primary = names.find(n => n.endsWith('.mp4')) || names.find(n => n.endsWith('.m4a'));
  return { transferred, mediaId: media.get(primary) };
}

// Zoom can publish a shorter edit under the original meeting UUID.
// Preserve the old backup and only switch after verifying every new file.
async function saveRevision(meeting, folder) {
  const { year } = localParts(meeting.start_time);
  const root = config.google.rootFolderId
    ? { id: config.google.rootFolderId }
    : await ensureRootFolder(config.google.rootFolderName);
  const parent = await ensureYearFolder(root.id, year);
  const revision = await createFolder(
    folder.name + ' — Zoom ' + new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC',
    parent.id, { revisionOf: folder.id },
  );
  await copyFiles(revision, transferable(meeting));
  await updateAppProperties(folder.id, {
    revisionId: revision.id, verifiedAt: new Date().toISOString(),
  });
  console.log('Verified new version, restarted hold: https://drive.google.com/drive/folders/' + revision.id);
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

  const { transferred, mediaId } = await copyFiles(folder, files);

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
    archiveUrl: `https://drive.google.com/drive/folders/${rootFolderId}`,
    folderUrl: `https://drive.google.com/drive/folders/${folder.id}`,
    mediaUrl: mediaId ? `https://drive.google.com/file/d/${mediaId}/view` : null,
    fileCount: transferred,
  };
}

/** Email subject only. It should say what happened without being opened. */
function subjectFor(completed, reaped, failures, health) {
  if (failures.length || reaped.blocked) return '❌ Zoom to Drive — needs attention';
  if (health.warnings.length) return '⚠️ Zoom to Drive — warning';
  if (completed.length === 1) return `🎥 הקלטה חדשה — ${completed[0].folderName}`;
  if (completed.length > 1) return `🎥 ${completed.length} הקלטות חדשות`;
  if (reaped.deleted) return `🗑 ${reaped.deleted} הקלטות נמחקו מזום`;
  return 'Zoom to Drive';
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
  const reaped = await reap(meetingsByUuid, assignNames, saveRevision);

  const health = await runHealthChecks({ meetings, transferred: completed.length });

  console.log('\n' + '─'.repeat(52));
  console.log(`Transferred: ${completed.length} | Failed: ${failures.length}`);
  publicLog(`Transferred: ${completed.length} | Failed: ${failures.length} | Zoom deletions: ${reaped.deleted} | Blocked: ${reaped.blocked}`);
  console.log(
    `Quarantine: ${reaped.started} started, ${reaped.waiting} waiting, ` +
      `${reaped.deleted} deleted, ${reaped.blocked} blocked`,
  );
  for (const line of health.lines) console.log(line);
  for (const f of failures) console.log(`  ✗ ${f.topic}: ${f.error}`);
  for (const w of health.warnings) console.log(w);

  // Operational details stay separate from personal recording notifications.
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

  // Alert level opens a GitHub issue. Reserve it for things that are broken —
  // a failed transfer, a blocked deletion — not for advisory health warnings,
  // which would turn a standing condition into an issue every hour.
  const severity = failures.length || reaped.blocked ? 'alert' : 'info';
  if (parts.length) await notify(parts.join('\n\n'), subjectFor(completed, reaped, failures, health), severity, completed);

  // Failing the job is what makes GitHub email you. Silence and success look
  // identical from the outside, so anything wrong must exit non-zero.
  if (failures.length || reaped.blocked) process.exitCode = 1;
}

main().catch(async (err) => {
  console.error(err.stack || err.message);
  // A crash is exactly the case where you would otherwise never find out.
  await notify(`🚨 האוטומציה של זום נכשלה:\n${String(err.message).slice(0, 300)}`, '🚨 Zoom to Drive crashed', 'alert').catch(() => {});
  process.exit(1);
});
