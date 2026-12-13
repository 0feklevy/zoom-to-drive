/**
 * The automation is supposed to run unattended, so the failure modes that
 * matter are the quiet ones — the ones where nothing errors, nothing is
 * obviously wrong, and recordings simply stop being backed up.
 *
 * Each check here answers "would I find out?" rather than "is it working right
 * now". Anything that returns a warning gets pushed to WhatsApp, because a
 * warning nobody reads is the same as no warning.
 */
import { config } from './config.js';
import { getStorageQuota } from './drive.js';

const GB = 1024 ** 3;
const gb = (n) => (n / GB).toFixed(2);

export async function runHealthChecks({ meetings, transferred }) {
  const warnings = [];
  const lines = [];

  // ---- Drive headroom -----------------------------------------------------
  // The single most likely way this dies: a free Google account is 15 GB
  // shared with Gmail and Photos, and lecture video is ~300 MB apiece.
  try {
    const q = await getStorageQuota();
    if (q.unlimited) {
      lines.push('Drive storage: unlimited');
    } else {
      lines.push(
        `Drive storage: ${gb(q.usage)} / ${gb(q.limit)} GB used ` +
          `(${q.percentUsed.toFixed(1)}%), ${gb(q.free)} GB free`,
      );

      // Roughly how many more lectures fit, using this run's own file sizes.
      const avg = averageRecordingBytes(meetings);
      if (avg > 0) {
        const room = Math.floor(q.free / avg);
        lines.push(`  ≈ ${room} more lecture(s) at ${gb(avg)} GB each`);
        if (room < 5) {
          warnings.push(
            `⚠️ מקום בדרייב עומד להיגמר: נשארו ${gb(q.free)}GB, מקום ל-${room} הרצאות בלבד`,
          );
        }
      }
      if (q.percentUsed > 90) {
        warnings.push(`⚠️ דרייב ${q.percentUsed.toFixed(0)}% מלא`);
      }
    }
  } catch (err) {
    warnings.push(`⚠️ לא הצלחתי לבדוק מקום בדרייב: ${err.message}`);
  }

  // ---- Notification channels ---------------------------------------------
  // With none of these set the automation still runs, but you would never hear
  // about any of the warnings above — including this one.
  const channels = [];
  if (config.email.host && config.email.user && config.email.to) channels.push('email');
  if (config.telegram.botToken && config.telegram.chatId) channels.push('telegram');
  if (config.whatsapp.pingwaKey) channels.push('WhatsApp via Pingwa (new recordings only)');
  else if (config.whatsapp.phone && config.whatsapp.apiKey) channels.push('whatsapp');

  if (channels.length) {
    lines.push(`Notifications: ${channels.join(', ')}`);
  } else {
    lines.push('Notifications: NONE CONFIGURED — nothing can reach you');
  }

  // ---- Transcripts --------------------------------------------------------
  // Silent by nature: Zoom just omits the file, nothing errors.
  const withFiles = meetings.filter((m) => (m.recording_files || []).length);
  const withTranscript = withFiles.filter((m) =>
    (m.recording_files || []).some((f) => f.file_type === 'TRANSCRIPT' || f.file_type === 'CC'),
  );
  if (withFiles.length && withTranscript.length === 0) {
    lines.push(`Transcripts: none across ${withFiles.length} recording(s)`);
    warnings.push(
      'ℹ️ אין תמלולים באף הקלטה — צריך להפעיל Audio transcript בהגדרות ההקלטה בזום',
    );
  } else if (withFiles.length) {
    lines.push(`Transcripts: ${withTranscript.length}/${withFiles.length} recordings`);
  }

  // ---- Quarantine posture -------------------------------------------------
  lines.push(
    `Retention: ${config.quarantineDays}-day hold, ` +
      `deletion ${config.deleteFromZoom ? 'ENABLED' : 'disabled'}, ` +
      `deep verify ${config.deepVerify ? 'on' : 'off'}`,
  );

  if (!config.deleteFromZoom && meetings.length > 20) {
    lines.push(`  note: ${meetings.length} recordings still occupying Zoom cloud storage`);
  }

  return { lines, warnings, transferred };
}

function averageRecordingBytes(meetings) {
  const sizes = meetings
    .map((m) => (m.recording_files || []).reduce((sum, f) => sum + Number(f.file_size || 0), 0))
    .filter((n) => n > 0);
  if (!sizes.length) return 0;
  return sizes.reduce((a, b) => a + b, 0) / sizes.length;
}
