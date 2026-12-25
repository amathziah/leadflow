import nodemailer, { type Transporter } from 'nodemailer';
import logger from '../../shared/logger.js';

/**
 * Real outbound email over SMTP.
 *
 * SMTP is deliberately the only transport: it works with Gmail app passwords,
 * SendGrid, Mailgun, Postmark, Amazon SES and self-hosted relays alike, so the
 * tool stays usable without binding anyone to one vendor.
 *
 * Which mailbox to send from is decided by EmailAccountService. A failed send
 * throws, and callers must not record that message as SENT: a state machine
 * that marks delivery it never performed is worse than one that refuses to act.
 */

export interface Sender {
  host: string;
  port: number;
  /** TLS from the first byte; otherwise the connection is upgraded with STARTTLS. */
  secure: boolean;
  /** Refuse to sign in when the server does not offer STARTTLS. */
  requireTLS: boolean;
  username: string;
  password: string;
  from: { name: string; address: string };
  /** Most emails from this mailbox in any 24 hours. */
  dailyLimit: number;
}

/** Added under every outreach email; the review screen shows it. Replies are read, so it works. */
export const OPT_OUT_LINE = 'If you would rather not hear from me again, reply "unsubscribe".';

/** The connection was lost after sending began: the email may or may not have been accepted. */
export class SendUnclearError extends Error {
  constructor(reason: string) {
    super(`The connection was lost while sending, so it is not known whether this email went out (${reason}). Check the mailbox's Sent folder, then say here whether it was sent.`);
    this.name = 'SendUnclearError';
  }
}

export interface SendResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
}

const createTransport = (sender: Sender): Transporter =>
  nodemailer.createTransport({
    host: sender.host,
    port: sender.port,
    secure: sender.secure,
    requireTLS: !sender.secure && sender.requireTLS,
    auth: { user: sender.username, pass: sender.password },
    // The defaults wait up to ten minutes on a stalled server; a person is watching.
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });

/** Turns the common SMTP failures into something a person can act on. */
export const explainSmtpError = (err: any, sender: Pick<Sender, 'host' | 'port'>): Error => {
  const where = `${sender.host}:${sender.port}`;
  if (err?.code === 'EAUTH') {
    const hint = /gmail|google|yahoo|me\.com|icloud/i.test(sender.host)
      ? ' Use an app password, not your normal password.'
      : /office365|outlook/i.test(sender.host)
        ? ' Microsoft accounts work only if an administrator has enabled SMTP AUTH for the mailbox.'
        : '';
    return new Error(`${sender.host} refused the username or password.${hint}`);
  }
  if (err?.code === 'EDNS' || err?.code === 'ENOTFOUND') return new Error(`Mail server ${sender.host} was not found.`);
  if (['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED'].includes(err?.code)) {
    return new Error(`Could not connect to ${where}: ${err.message}`);
  }
  return err instanceof Error ? err : new Error(String(err));
};

class EmailService {
  /** Signs in to the server without sending, so setup problems surface early. */
  public async verify(sender: Sender): Promise<void> {
    const transporter = createTransport(sender);
    try {
      await transporter.verify();
    } catch (err) {
      throw explainSmtpError(err, sender);
    } finally {
      transporter.close();
    }
  }

  public async send(sender: Sender, params: { to: string; subject: string; body: string; optOut?: boolean }): Promise<SendResult> {
    // Signing in first separates "could not connect" (not sent, safe to retry)
    // from a connection lost while sending (unknown).
    await this.verify(sender);
    const transporter = createTransport(sender);
    let info;
    try {
      info = await transporter.sendMail({
        from: sender.from,
        to: { name: '', address: params.to },
        subject: params.subject,
        text: params.body,
        ...(params.optOut ? { headers: { 'List-Unsubscribe': `<mailto:${sender.from.address}?subject=unsubscribe>` } } : {}),
        // Preserve the author's line breaks without inventing any other markup.
        html: params.body
          .split('\n')
          .map((line) => escapeHtml(line))
          .join('<br>'),
      });
    } catch (err: any) {
      // An answer from the server, or a message it never got, is definite.
      const definite = err?.responseCode || ['EAUTH', 'EENVELOPE', 'EMESSAGE', 'ESTREAM', 'EDNS', 'ENOTFOUND', 'ECONNREFUSED', 'ETLS'].includes(err?.code);
      if (!definite) throw new SendUnclearError(String(err?.message || err).slice(0, 120));
      throw explainSmtpError(err, sender);
    } finally {
      transporter.close();
    }

    logger.info(`📧 Email sent to ${params.to} from ${sender.from.address} (messageId: ${info.messageId})`);
    return {
      messageId: info.messageId,
      accepted: (info.accepted || []).map(String),
      rejected: (info.rejected || []).map(String),
    };
  }
}

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export const emailService = new EmailService();
