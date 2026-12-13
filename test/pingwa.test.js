import assert from 'node:assert/strict';
import test from 'node:test';

process.env.PINGWA_API_KEY = 'mock-key';
const { sendRecordings } = await import('../src/notify.js');

test('Pingwa sends bounded personal messages without leaking the key', async t => {
  const texts = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://pingwa.dev/v1/notify');
    assert.equal(options.headers.Authorization, 'Bearer mock-key');
    const { text } = JSON.parse(options.body);
    assert.ok(text.length <= 1024);
    assert.ok(!text.includes('mock-key'));
    texts.push(text);
    return new Response('{}');
  });
  const recordings = Array.from({length: 20}, (_, i) => ({
    date: '2026-03-11',
    archiveUrl: 'https://drive.google.com/drive/folders/root',
    mediaUrl: 'https://drive.google.com/file/d/media-' + i + '/view',
    folderUrl: 'https://drive.google.com/drive/folders/folder-' + i,
  }));
  assert.ok((await sendRecordings(recordings)).ok);
  assert.ok(texts.length > 1);
  assert.equal(texts[0].split('\n\n')[0],
    '🎥 לצפייה להרצאה האחרונה (11.3): ' + recordings[0].mediaUrl +
    '\n📁 קישור לתיקייה עם כל ההקלטות שלנו: ' + recordings[0].archiveUrl);
  for (const recording of recordings) assert.equal(texts.join('').split(recording.mediaUrl).length, 2);
});
