/**
 * The single source of truth for what each recording file is called in Drive.
 *
 * The transfer pass, the deletion pass and the diagnostic all derive names
 * from here. If they ever disagreed, the reaper would look for files that do
 * not exist and refuse to delete anything — or worse, believe a backup is
 * complete when a file is filed under a different name.
 */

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

// file_extension, file_type and recording_type all come from Zoom's response
// and end up in both a filename and a temp path. Constrain them so a hostile
// or malformed value cannot climb out of the temp directory.
export const safeExt = (value) => {
  const v = String(value || '').toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(v) ? v : 'bin';
};

const slug = (value) => {
  const v = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return v.slice(0, 40) || 'file';
};

/** video.mp4, audio.m4a, transcript.vtt — suffixed when Zoom sends several of a kind. */
export function fileNameFor(file, used) {
  const ext = safeExt(file.file_extension);
  let base = BASE_NAME_BY_TYPE[file.file_type] || slug(file.file_type);

  // Zoom can produce more than one MP4 per meeting (speaker view, gallery
  // view, shared screen). Keep the default view unqualified and label the rest.
  if (
    file.file_type === 'MP4' &&
    file.recording_type &&
    file.recording_type !== 'shared_screen_with_speaker_view'
  ) {
    base = `video-${slug(file.recording_type)}`;
  }

  let name = `${base}.${ext}`;
  let n = 2;
  while (used.has(name)) name = `${base}-${n++}.${ext}`;
  used.add(name);
  return name;
}

export function transferable(meeting) {
  return (meeting.recording_files || []).filter(
    (f) => f.download_url && (!f.status || f.status === 'completed') && Number(f.file_size) > 0,
  );
}

export function assignNames(meeting) {
  const used = new Set();
  return transferable(meeting).map((file) => ({ name: fileNameFor(file, used), file }));
}
