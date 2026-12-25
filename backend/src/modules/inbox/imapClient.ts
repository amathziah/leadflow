import { ImapFlow } from 'imapflow';

/**
 * Reads new mail from one inbox over IMAP. The inbox is opened read-only:
 * nothing is marked as read, moved or deleted.
 */

export interface InboxLogin {
  host: string;
  port: number;
  /** TLS from the first byte; otherwise the connection must upgrade with STARTTLS. */
  secure: boolean;
  username: string;
  password: string;
  /** Local test servers only. */
  allowInsecure: boolean;
}

/** Where the last read of this inbox stopped. UIDs mean nothing once `uidValidity` changes. */
export interface InboxCursor {
  uidValidity: string | null;
  lastUid: number | null;
}

const MAX_PER_READ = 200;
/** Enough for any reply or bounce; attachments past it are cut off unread. */
const MAX_BYTES = 512 * 1024;
/** How far back the first read of an inbox looks. */
const FIRST_READ_DAYS = 3;

const connect = (login: InboxLogin) =>
  new ImapFlow({
    host: login.host,
    port: login.port,
    secure: login.secure,
    // Refuse to sign in over an unencrypted connection, except to a local test server.
    ...(login.secure ? {} : { doSTARTTLS: !login.allowInsecure }),
    auth: { user: login.username, pass: login.password },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });

const explain = (err: any, login: InboxLogin): Error => {
  if (err?.authenticationFailed) {
    return new Error(`${login.host} refused the username or password for reading mail. Check that IMAP is turned on for this mailbox, or leave the inbox server empty.`);
  }
  return new Error(`Could not read the inbox at ${login.host}:${login.port}: ${err?.responseText || err?.message || err}`);
};

const withInbox = async <T>(login: InboxLogin, use: (client: ImapFlow) => Promise<T>): Promise<T> => {
  const client = connect(login);
  // Without a listener, a dropped connection would crash the process.
  client.on('error', () => {});
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      return await use(client);
    } finally {
      lock.release();
    }
  } catch (err) {
    throw explain(err, login);
  } finally {
    await client.logout().catch(() => client.close());
  }
};

/** Signs in and opens the inbox, so setup problems surface when the mailbox is connected. */
export const verifyInbox = (login: InboxLogin): Promise<void> => withInbox(login, async () => {});

/** Messages that arrived since `cursor`, oldest first, with the cursor to store after each. */
export const readNewMail = (login: InboxLogin, cursor: InboxCursor): Promise<{ uidValidity: string; messages: Array<{ uid: number; source: Buffer }>; lastUid: number }> =>
  withInbox(login, async (client) => {
    const box = client.mailbox;
    if (!box) throw new Error('the inbox did not open');
    const uidValidity = String(box.uidValidity);
    const resume = cursor.lastUid !== null && cursor.uidValidity === uidValidity;
    let uids: number[];
    if (resume) {
      const found = box.uidNext > cursor.lastUid! + 1 ? await client.search({ uid: `${cursor.lastUid! + 1}:*` }, { uid: true }) : [];
      // `n:*` always matches the newest message, even when it is older than n.
      uids = (found || []).filter((uid) => uid > cursor.lastUid!);
    } else {
      uids = (await client.search({ since: new Date(Date.now() - FIRST_READ_DAYS * 86400000) }, { uid: true })) || [];
    }
    uids = uids.sort((a, b) => a - b).slice(0, MAX_PER_READ);
    const messages: Array<{ uid: number; source: Buffer }> = [];
    for (const uid of uids) {
      const message = await client.fetchOne(String(uid), { source: { maxLength: MAX_BYTES } }, { uid: true });
      if (message && message.source) messages.push({ uid, source: message.source });
    }
    return { uidValidity, messages, lastUid: uids.length ? uids[uids.length - 1] : resume ? cursor.lastUid! : Math.max(0, box.uidNext - 1) };
  });
