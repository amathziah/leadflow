import { simpleParser } from 'mailparser';

/** What LeadFlow needs from an incoming email (pure parsing; nothing here acts on it). */

export interface InboundMail {
  messageId: string | null;
  from: string | null;
  subject: string;
  /** The new text only: quoted earlier messages are cut off. */
  text: string;
  /** Message-IDs this email answers, newest first. */
  answers: string[];
  /** An out-of-office or other automatic answer, not something a person wrote. */
  automatic: boolean;
  bounce: { hard: boolean; recipient: string | null; reason: string } | null;
}

/**
 * The text a person typed, without the messages they quoted. Without this, our
 * own opt-out line, quoted under a friendly reply, would read as an opt-out.
 */
export const stripQuoted = (text: string): string => {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const end = lines.findIndex((line, i) => {
    const next = `${line} ${lines[i + 1] ?? ''}`;
    return (
      /^\s*>/.test(line) ||
      /^\s*-{2,}\s*(original message|forwarded message|ursprüngliche nachricht|message d'origine)/i.test(line) ||
      /^\s*_{10,}\s*$/.test(line) ||
      // "On Tue, 3 Mar 2026 at 10:12, Ann <ann@acme.com> wrote:", often wrapped onto two lines.
      (/^\s*(on|le|am|el)\s.+/i.test(line) && /\b(wrote|écrit|schrieb|escribió)\s*:\s*$/i.test(/:\s*$/.test(line) ? line : next.trimEnd())) ||
      // Outlook's header block.
      (/^\s*\*?from:\*?\s.+/i.test(line) && lines.slice(i + 1, i + 5).some((l) => /^\s*\*?(sent|date|to|subject):/i.test(l)))
    );
  });
  return (end < 0 ? lines : lines.slice(0, end)).join('\n').trim();
};

const ids = (value: string | null | undefined) => value?.match(/<[^<>\s]+>/g) ?? [];

/** Status codes and phrases that mean the address itself does not work, not that this email was refused. */
const NO_SUCH_ADDRESS = /\b5\.1\.(1|2|3|6|10)\b|\b5\.2\.1\b|\b5\.4\.4\b/;
const NO_SUCH_ADDRESS_TEXT = /user unknown|unknown user|no such (user|address|recipient|mailbox)|address (not found|rejected|does not exist)|does not exist|recipient not found|mailbox (unavailable|not found)|couldn'?t be found/i;

const readBounce = (source: string, from: string | null, subject: string): InboundMail['bounce'] => {
  const report = /content-type:\s*multipart\/report[^]*?delivery-status/i.test(source.slice(0, 20_000));
  const daemon = /^(mailer-daemon|postmaster)@/i.test(from ?? '') && /undeliver|deliver|fail|return|status notification|rejected/i.test(subject);
  if (!report && !daemon) return null;
  const status = source.match(/^status:\s*([245]\.\d{1,3}\.\d{1,3})/im)?.[1] ?? null;
  const action = source.match(/^action:\s*(\w+)/im)?.[1]?.toLowerCase() ?? null;
  // Delayed and delivered notices are not bounces.
  if (action && action !== 'failed') return null;
  if (status && !status.startsWith('5')) return null;
  const recipient = source.match(/^(?:final|original)-recipient:\s*[^;\n]*;\s*<?([^\s<>]+@[^\s<>]+)>?/im)?.[1]?.toLowerCase() ?? null;
  const diagnostic = source.match(/^diagnostic-code:\s*([^\n]+(?:\n[ \t][^\n]+)*)/im)?.[1]?.replace(/\s+/g, ' ').trim() ?? '';
  // 5.2.2 (mailbox full) and 5.7.x (refused by policy) say nothing about the address.
  const hard = status ? NO_SUCH_ADDRESS.test(status) || (status === '5.0.0' && NO_SUCH_ADDRESS_TEXT.test(diagnostic)) : NO_SUCH_ADDRESS_TEXT.test(source.slice(0, 50_000));
  return { hard, recipient, reason: (diagnostic || status || subject).slice(0, 300) };
};

export const parseMail = async (raw: Buffer): Promise<InboundMail> => {
  const source = raw.toString('utf8').replace(/\r\n/g, '\n');
  const mail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const from = mail.from?.value[0]?.address?.toLowerCase() ?? null;
  const subject = mail.subject?.trim() ?? '';
  const header = (name: string) => String(mail.headers.get(name) ?? '').toLowerCase();
  const references = Array.isArray(mail.references) ? mail.references : mail.references ? [mail.references] : [];
  const bounce = readBounce(source, from, subject);
  const answers = [...ids(mail.inReplyTo), ...references.flatMap((r) => ids(r)).reverse()];
  if (bounce) answers.push(...[...source.matchAll(/^message-id:\s*(<[^<>\s]+>)/gim)].map((m) => m[1]));
  return {
    messageId: mail.messageId ?? null,
    from,
    subject,
    text: stripQuoted(mail.text ?? ''),
    answers: [...new Set(answers)],
    automatic:
      (header('auto-submitted') !== '' && header('auto-submitted') !== 'no') ||
      header('x-autoreply') !== '' || header('x-autorespond') !== '' || header('precedence') === 'auto_reply' ||
      /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|abwesenheitsnotiz|réponse automatique)\b/i.test(subject),
    bounce,
  };
};
