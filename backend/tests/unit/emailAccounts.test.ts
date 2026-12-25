import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { decryptSecret, encryptSecret } from '../../src/shared/secretBox.js';
import { emailService, SendUnclearError, type Sender } from '../../src/modules/outreach/emailService.js';
import { parseAccountInput, parseAddress } from '../../src/modules/outreach/emailAccountService.js';

const KEY = 'a'.repeat(32);

test('a secret survives encryption, and the same secret encrypts differently each time', () => {
  const boxed = encryptSecret('pässword', KEY);
  assert.ok(!boxed.includes('pässword'));
  assert.equal(decryptSecret(boxed, KEY), 'pässword');
  assert.notEqual(boxed, encryptSecret('pässword', KEY));
});

test('a changed value or another key is refused, not decrypted to garbage', () => {
  const boxed = encryptSecret('secret', KEY);
  const parts = boxed.split('.');
  parts[3] = Buffer.from('secres').toString('base64url');
  assert.throws(() => decryptSecret(parts.join('.'), KEY));
  assert.throws(() => decryptSecret(boxed, 'b'.repeat(32)));
});

test('a recipient is exactly one plain address', () => {
  assert.equal(parseAddress(' ann@example.com '), 'ann@example.com');
  for (const bad of ['', 'ann', 'a@example.com, b@example.com', 'Ann <ann@example.com>', 'a@example.com\r\nBcc: b@example.com', undefined, ['a@example.com']]) {
    assert.throws(() => parseAddress(bad), /valid email address/, String(bad));
  }
});

const valid = { email: 'Ann@Example.com', host: 'smtp.example.com', port: 587, password: 'p w' };

test('account settings: the username defaults to the address and errors name the field', () => {
  const parsed = parseAccountInput(valid);
  assert.equal(parsed.email, 'ann@example.com');
  assert.equal(parsed.username, 'ann@example.com');
  assert.equal(parsed.password, 'p w');
  assert.equal(parseAccountInput({ ...valid, host: 'smtp.gmail.com', password: 'abcd efgh' }).password, 'abcdefgh');
  assert.throws(() => parseAccountInput({ ...valid, port: 5432 }), /port/);
  assert.throws(() => parseAccountInput({ ...valid, host: 'http://x/' }), /host name/);
  assert.throws(() => parseAccountInput({ ...valid, fromName: 'A\r\nBcc: b@example.com' }), /sender name/);
  assert.throws(() => parseAccountInput({ ...valid, password: '' }), /password/);
});

/** Just enough SMTP to accept one user and record what was sent. */
const startSmtp = async (options: { dropAfterData?: boolean } = {}) => {
  const mails: Array<{ from: string; to: string; data: string }> = [];
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    let mail = { from: '', to: '', data: '' };
    let inData = false;
    let buffer = '';
    socket.on('error', () => {});
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line !== '.') { mail.data += `${line}\n`; continue; }
          inData = false;
          mails.push(mail);
          if (options.dropAfterData) { socket.destroy(); return; }
          mail = { from: '', to: '', data: '' };
          socket.write('250 queued\r\n');
        } else if (/^EHLO/i.test(line)) socket.write('250-test\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH PLAIN /i.test(line)) {
          const [, , password] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
          socket.write(password === 'right' ? '235 ok\r\n' : '535 bad credentials\r\n');
        } else if (/^MAIL FROM/i.test(line)) { mail.from = line; socket.write('250 ok\r\n'); }
        else if (/^RCPT TO/i.test(line)) { mail.to = line; socket.write('250 ok\r\n'); }
        else if (/^DATA/i.test(line)) { inData = true; socket.write('354 go\r\n'); }
        else if (/^STARTTLS/i.test(line)) socket.write('502 not offered\r\n');
        else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sender: Sender = {
    host: '127.0.0.1', port: (server.address() as AddressInfo).port, secure: false, requireTLS: false,
    username: 'ann@example.com', password: 'right', from: { name: 'Ann', address: 'ann@example.com' }, dailyLimit: 50,
  };
  return { mails, sender, close: () => {
    open.forEach((socket) => socket.destroy());
    return new Promise((resolve) => server.close(resolve));
  } };
};

test('each message goes out from the sender and to the recipient it was given', async () => {
  const smtp = await startSmtp();
  try {
    const bob = { ...smtp.sender, username: 'bob@example.org', from: { name: '', address: 'bob@example.org' } };
    await emailService.send(smtp.sender, { to: 'x@one.example', subject: 'Hi', body: 'a < b' });
    await emailService.send(bob, { to: 'y@two.example', subject: 'Hi', body: 'text' });
    assert.match(smtp.mails[0].from, /<ann@example\.com>/);
    assert.match(smtp.mails[0].to, /<x@one\.example>/);
    assert.match(smtp.mails[0].data, /^From: Ann <ann@example\.com>$/m);
    assert.match(smtp.mails[0].data, /a &lt; b/);
    assert.match(smtp.mails[1].from, /<bob@example\.org>/);
    assert.match(smtp.mails[1].to, /<y@two\.example>/);
  } finally {
    await smtp.close();
  }
});

test('a wrong password, and a server without TLS where it is required, are both refused', async () => {
  const smtp = await startSmtp();
  try {
    await emailService.verify(smtp.sender);
    await assert.rejects(emailService.verify({ ...smtp.sender, password: 'wrong' }), /refused the username or password/);
    await assert.rejects(emailService.send({ ...smtp.sender, requireTLS: true }, { to: 'x@one.example', subject: 's', body: 'b' }));
    assert.equal(smtp.mails.length, 0);
  } finally {
    await smtp.close();
  }
});

test('a connection lost after the text was sent is "unknown", never "not sent"', async () => {
  const smtp = await startSmtp({ dropAfterData: true });
  try {
    await assert.rejects(emailService.send(smtp.sender, { to: 'x@one.example', subject: 's', body: 'b' }), SendUnclearError);
    assert.equal(smtp.mails.length, 1, 'the server did receive it');
  } finally {
    await smtp.close();
  }
  // Nothing listening: definitely not sent, so it may be retried.
  await assert.rejects(emailService.send(smtp.sender, { to: 'x@one.example', subject: 's', body: 'b' }), (err: any) => !(err instanceof SendUnclearError));
});

test('outreach carries a working opt-out header; test emails do not', async () => {
  const smtp = await startSmtp();
  try {
    await emailService.send(smtp.sender, { to: 'x@one.example', subject: 's', body: 'b', optOut: true });
    await emailService.send(smtp.sender, { to: 'x@one.example', subject: 's', body: 'b' });
    assert.match(smtp.mails[0].data, /^List-Unsubscribe: <mailto:ann@example\.com\?subject=unsubscribe>$/m);
    assert.doesNotMatch(smtp.mails[1].data, /List-Unsubscribe/);
  } finally {
    await smtp.close();
  }
});
