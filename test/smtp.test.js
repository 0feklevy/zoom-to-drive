/**
 * Drives the SMTP client against a real socket speaking the real protocol,
 * so the test fails the same way a mail server would: on a wrong verb, a
 * missing CRLF, an unterminated DATA block or a mangled encoding.
 */
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { sendMail } from '../src/smtp.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}\n      ${err.message.split('\n').slice(0, 3).join('\n      ')}`);
    failed++;
  }
}

/** A minimal SMTP server that records the whole conversation. */
function startServer({ failAt } = {}) {
  const log = { commands: [], data: [] };
  const server = createServer((socket) => {
    let inData = false;
    let buf = '';

    socket.write('220 test.local ESMTP ready\r\n');

    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 2.0.0 Ok: queued\r\n');
          } else {
            log.data.push(line);
          }
          continue;
        }

        log.commands.push(line);
        const verb = line.split(' ')[0].toUpperCase();

        if (failAt && line.toUpperCase().startsWith(failAt)) {
          socket.write('550 5.1.1 rejected by test\r\n');
          continue;
        }

        switch (verb) {
          case 'EHLO':
            // Multi-line reply — the client must wait for the "250 " line.
            socket.write('250-test.local greets you\r\n250-AUTH LOGIN PLAIN\r\n250 SIZE 35882577\r\n');
            break;
          case 'AUTH':
            socket.write('334 VXNlcm5hbWU6\r\n');
            break;
          case 'MAIL':
          case 'RCPT':
            socket.write('250 2.1.0 Ok\r\n');
            break;
          case 'DATA':
            inData = true;
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
            break;
          case 'QUIT':
            socket.write('221 2.0.0 Bye\r\n');
            socket.end();
            break;
          default:
            // base64 auth payloads arrive as bare lines
            if (log.commands.filter((c) => /^[A-Za-z0-9+/=]+$/.test(c)).length === 1) {
              socket.write('334 UGFzc3dvcmQ6\r\n');
            } else {
              socket.write('235 2.7.0 Authentication successful\r\n');
            }
        }
      }
    });
    socket.on('error', () => {});
  });

  return new Promise((resolve) => server.listen(0, () => resolve({ server, log })));
}

const decodeBody = (log) => {
  const blank = log.data.indexOf('');
  return Buffer.from(log.data.slice(blank + 1).join(''), 'base64').toString('utf8');
};
const header = (log, name) => log.data.find((l) => l.toLowerCase().startsWith(name.toLowerCase() + ':'));

console.log('smtp client tests');

{
  const { server, log } = await startServer();
  const port = server.address().port;

  const hebrew = 'קישור להקלטה של היום:\nhttps://drive.google.com/drive/folders/abc123';
  const ok = await sendMail({
    host: '127.0.0.1',
    port,
    secure: false,
    user: 'me@gmail.com',
    pass: 'app password',
    from: 'me@gmail.com',
    to: 'me@gmail.com',
    subject: '🎥 הקלטה חדשה — 16.8.2026',
    text: hebrew,
  });
  server.close();

  await test('reports success', () => assert.equal(ok, true));
  await test('speaks the protocol in order', () => {
    const verbs = log.commands.map((c) => c.split(' ')[0].toUpperCase()).filter((v) => /^[A-Z]+$/.test(v));
    assert.deepEqual(
      verbs.filter((v) => ['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'QUIT'].includes(v)),
      ['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'QUIT'],
    );
  });
  await test('waits through a multi-line 250- reply', () =>
    assert.ok(log.commands.some((c) => c.startsWith('MAIL FROM'))));
  await test('authenticates with base64 credentials', () => {
    const b64 = log.commands.filter((c) => /^[A-Za-z0-9+/=]+$/.test(c) && c.length > 6);
    assert.equal(Buffer.from(b64[0], 'base64').toString(), 'me@gmail.com');
    assert.equal(Buffer.from(b64[1], 'base64').toString(), 'app password');
  });
  await test('encodes a Hebrew subject as RFC 2047', () => {
    const subj = header(log, 'Subject');
    assert.match(subj, /^Subject: =\?UTF-8\?B\?/);
    const b64 = subj.match(/=\?UTF-8\?B\?(.*)\?=/)[1];
    assert.equal(Buffer.from(b64, 'base64').toString('utf8'), '🎥 הקלטה חדשה — 16.8.2026');
  });
  await test('declares UTF-8 and base64 transfer encoding', () => {
    assert.match(header(log, 'Content-Type'), /charset=UTF-8/);
    assert.match(header(log, 'Content-Transfer-Encoding'), /base64/);
  });
  await test('body round-trips Hebrew exactly', () => assert.equal(decodeBody(log), hebrew));
  await test('base64 body lines stay within 76 chars', () => {
    const blank = log.data.indexOf('');
    for (const line of log.data.slice(blank + 1)) assert.ok(line.length <= 76, `line ${line.length} chars`);
  });
  await test('a body line of dots cannot terminate DATA early', async () => {
    // base64 output can never be a lone '.', which is the whole point of
    // encoding it — verify that property holds for a hostile body.
    const { server: s2, log: l2 } = await startServer();
    await sendMail({
      host: '127.0.0.1',
      port: s2.address().port,
      secure: false,
      from: 'a@b.c',
      to: 'd@e.f',
      subject: 'x',
      text: '.\n.\nhello\n.',
    });
    s2.close();
    assert.equal(decodeBody(l2), '.\n.\nhello\n.');
  });
}

{
  const { server, log } = await startServer();
  await sendMail({
    host: '127.0.0.1',
    port: server.address().port,
    secure: false,
    from: 'a@b.c',
    to: 'one@x.com, two@y.com',
    subject: 'x',
    text: 'y',
  });
  server.close();
  await test('sends RCPT TO for each recipient', () => {
    const rcpts = log.commands.filter((c) => c.startsWith('RCPT TO'));
    assert.deepEqual(rcpts, ['RCPT TO:<one@x.com>', 'RCPT TO:<two@y.com>']);
  });
}

{
  const { server } = await startServer({ failAt: 'RCPT' });
  const port = server.address().port;
  let error = null;
  try {
    await sendMail({ host: '127.0.0.1', port, secure: false, from: 'a@b.c', to: 'd@e.f', subject: 'x', text: 'y' });
  } catch (err) {
    error = err;
  }
  server.close();
  await test('throws with the server reply when a recipient is rejected', () => {
    assert.ok(error, 'no error thrown');
    assert.match(error.message, /550/);
    assert.match(error.message, /RCPT TO/);
  });
}

{
  let error = null;
  try {
    await sendMail({ host: '127.0.0.1', port: 1, secure: false, from: 'a@b.c', to: 'd@e.f', subject: 'x', text: 'y' });
  } catch (err) {
    error = err;
  }
  await test('fails cleanly when the server is unreachable', () => assert.ok(error));
}

{
  let error = null;
  try {
    await sendMail({ host: '127.0.0.1', port: 25, secure: false, from: 'a@b.c', to: '', subject: 'x', text: 'y' });
  } catch (err) {
    error = err;
  }
  await test('refuses to send with no recipients', () => assert.match(error?.message ?? '', /no recipients/));
}

console.log('\n' + '─'.repeat(50));
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
