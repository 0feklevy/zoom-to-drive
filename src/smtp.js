/**
 * A small SMTP client, written against Node's tls module rather than pulling
 * in a mail library.
 *
 * The whole project has no npm dependencies, which is what makes it safe to
 * leave running for years without patching anything. One email channel is not
 * worth giving that up, and SMTP submission is a short, stable protocol.
 *
 * Connects with implicit TLS on port 465, which avoids the STARTTLS upgrade
 * dance entirely. The body is base64-encoded, which sidesteps dot-stuffing,
 * line-length limits and any question about how Hebrew survives the wire.
 */
import { connect as tlsConnect } from 'node:tls';
import { connect as netConnect } from 'node:net';
import { createInterface } from 'node:readline';

const CRLF = '\r\n';

/** RFC 2047 encoded word, so a Hebrew subject line survives every mail client. */
function encodeHeader(value) {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function base64Lines(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return (b64.match(/.{1,76}/g) || ['']).join(CRLF);
}

class SmtpSession {
  constructor(socket) {
    this.socket = socket;
    this.lines = [];
    this.waiters = [];
    this.reader = createInterface({ input: socket, crlfDelay: Infinity });
    this.reader.on('line', (line) => this.#onLine(line));
    this.buffer = [];
  }

  #onLine(line) {
    this.buffer.push(line);
    // A reply is complete when the code is followed by a space rather than '-'.
    if (/^\d{3} /.test(line)) {
      const reply = { code: Number(line.slice(0, 3)), text: this.buffer.join('\n') };
      this.buffer = [];
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(reply);
      else this.lines.push(reply);
    }
  }

  read() {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      setTimeout(() => reject(new Error('SMTP timeout waiting for a reply')), 30_000).unref();
    });
  }

  async send(command, expect) {
    if (command !== null) this.socket.write(command + CRLF);
    const reply = await this.read();
    if (expect && !expect.includes(reply.code)) {
      const shown = command?.startsWith('AUTH') ? 'AUTH …' : command;
      throw new Error(`SMTP ${shown || '(greeting)'} → ${reply.code}: ${reply.text.slice(0, 200)}`);
    }
    return reply;
  }
}

function openSocket({ host, port, secure }) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tlsConnect({ host, port, servername: host }, () => resolve(socket))
      : netConnect({ host, port }, () => resolve(socket));
    socket.setTimeout(30_000);
    socket.once('error', reject);
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error(`SMTP connection to ${host}:${port} timed out`));
    });
  });
}

export async function sendMail({
  host,
  port = 465,
  secure = true,
  user,
  pass,
  from,
  to,
  subject,
  text,
  date = new Date(),
}) {
  const recipients = (Array.isArray(to) ? to : String(to).split(',')).map((s) => s.trim()).filter(Boolean);
  if (!recipients.length) throw new Error('sendMail: no recipients');

  const socket = await openSocket({ host, port, secure });
  const session = new SmtpSession(socket);

  try {
    await session.send(null, [220]);
    await session.send('EHLO zoom-to-drive', [250]);

    if (user) {
      await session.send('AUTH LOGIN', [334]);
      await session.send(Buffer.from(user, 'utf8').toString('base64'), [334]);
      await session.send(Buffer.from(pass, 'utf8').toString('base64'), [235]);
    }

    await session.send(`MAIL FROM:<${from}>`, [250]);
    for (const rcpt of recipients) {
      await session.send(`RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await session.send('DATA', [354]);

    const headers = [
      `From: ${encodeHeader('Zoom to Drive')} <${from}>`,
      `To: ${recipients.join(', ')}`,
      `Subject: ${encodeHeader(subject)}`,
      `Date: ${date.toUTCString()}`,
      `Message-ID: <${date.getTime()}.${Math.abs(hash(text))}@zoom-to-drive>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
    ].join(CRLF);

    socket.write(headers + CRLF + CRLF + base64Lines(text) + CRLF + '.' + CRLF);
    await session.send(null, [250]);

    await session.send('QUIT', [221]).catch(() => {});
    return true;
  } finally {
    session.reader.close();
    socket.destroy();
  }
}

// Deterministic, so a retry of the same message keeps one Message-ID rather
// than looking like two separate emails to the mail client.
function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
