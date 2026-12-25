import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { readNewMail, verifyInbox, type InboxLogin } from '../../src/modules/inbox/imapClient.js';

/** Just enough IMAP for signing in, opening the inbox read-only, searching and fetching. */
const startImap = async (mails: Map<number, string>, uidValidity = 7) => {
  const commands: string[] = [];
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on('error', () => {});
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag, ...rest] = line.split(' ');
        const command = rest.join(' ');
        commands.push(command);
        const ok = (untagged = '', done = 'done') => socket.write(`${untagged}${tag} OK ${done}\r\n`);
        const uids = [...mails.keys()].sort((a, b) => a - b);
        if (/^CAPABILITY/i.test(command)) ok('* CAPABILITY IMAP4rev1\r\n');
        else if (/^LOGIN/i.test(command)) command.includes('right') ? ok() : socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        else if (/^LIST|^LSUB/i.test(command)) ok('* LIST () "/" INBOX\r\n');
        else if (/^(EXAMINE|SELECT)/i.test(command)) {
          ok(`* FLAGS ()\r\n* ${mails.size} EXISTS\r\n* OK [UIDVALIDITY ${uidValidity}] ok\r\n* OK [UIDNEXT ${(uids.at(-1) ?? 0) + 1}] ok\r\n`, '[READ-ONLY] done');
        } else if (/^UID SEARCH/i.test(command)) {
          const from = Number(command.match(/UID (\d+):\*/i)?.[1] ?? 0);
          // As real servers do: n:* always includes the newest message.
          const hits = uids.filter((u) => u >= from);
          ok(`* SEARCH ${(hits.length ? hits : uids.slice(-1)).join(' ')}\r\n`);
        } else if (/^UID FETCH/i.test(command)) {
          const uid = Number(command.match(/^UID FETCH (\d+)/i)![1]);
          const body = mails.get(uid)!;
          ok(`* ${uids.indexOf(uid) + 1} FETCH (UID ${uid} BODY[]<0> {${Buffer.byteLength(body)}}\r\n${body})\r\n`);
        } else if (/^LOGOUT/i.test(command)) { ok('* BYE bye\r\n'); socket.end(); }
        else ok();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const login: InboxLogin = { host: '127.0.0.1', port: (server.address() as AddressInfo).port, secure: false, username: 'ann', password: 'right', allowInsecure: true };
  return { login, commands, close: () => { open.forEach((s) => s.destroy()); return new Promise((r) => server.close(r)); } };
};

const mail = (n: number) => `Subject: mail ${n}\r\n\r\nbody ${n}\r\n`;

test('reads each message once, resumes after the last one, and never marks mail as read', async () => {
  const mails = new Map([[3, mail(3)], [5, mail(5)]]);
  const imap = await startImap(mails);
  try {
    const first = await readNewMail(imap.login, { uidValidity: null, lastUid: null });
    assert.deepEqual(first.messages.map((m) => m.uid), [3, 5]);
    assert.equal(first.messages[1].source.toString(), mail(5));
    assert.deepEqual([first.uidValidity, first.lastUid], ['7', 5]);

    const none = await readNewMail(imap.login, first);
    assert.deepEqual([none.messages.length, none.lastUid], [0, 5]);
    mails.set(9, mail(9));
    assert.deepEqual((await readNewMail(imap.login, first)).messages.map((m) => m.uid), [9]);
    // Renumbered inbox: the old position means nothing, so it starts over.
    assert.deepEqual((await readNewMail(imap.login, { uidValidity: '1', lastUid: 500 })).messages.length, 3);

    assert.ok(imap.commands.some((c) => /^EXAMINE/i.test(c)));
    assert.ok(!imap.commands.some((c) => /^(SELECT|STORE|UID STORE|EXPUNGE)/i.test(c)));
    assert.ok(imap.commands.filter((c) => /^UID FETCH/i.test(c)).every((c) => /BODY\.PEEK/i.test(c)));
  } finally {
    await imap.close();
  }
});

test('a refused sign-in says what to do about it', async () => {
  const imap = await startImap(new Map());
  try {
    await verifyInbox(imap.login);
    await assert.rejects(verifyInbox({ ...imap.login, password: 'wrong' }), /refused the username or password.*IMAP/);
  } finally {
    await imap.close();
  }
});
