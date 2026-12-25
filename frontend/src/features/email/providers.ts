export interface Provider {
  id: string;
  label: string;
  host: string;
  port: number;
  /** Incoming mail server, for reading replies and bounces. */
  imapHost?: string;
  /** Address domains that belong to this provider. */
  domains: string[];
  help: string;
  helpUrl?: string;
  /** Set when the sign-in name is not the email address. */
  username?: string;
}

/** Known mail servers, so most people only type an address and a password. */
export const PROVIDERS: Provider[] = [
  {
    id: 'gmail', label: 'Gmail or Google Workspace', host: 'smtp.gmail.com', imapHost: 'imap.gmail.com', port: 465, domains: ['gmail.com', 'googlemail.com'],
    help: 'Use an app password, not your Google password. It needs 2-Step Verification.', helpUrl: 'https://myaccount.google.com/apppasswords',
  },
  {
    id: 'microsoft', label: 'Microsoft 365 (work or school)', host: 'smtp.office365.com', port: 587, domains: [],
    help: 'Works only if your administrator has enabled SMTP AUTH for the mailbox. Personal Outlook.com and Hotmail accounts do not accept password sign-in.',
  },
  {
    id: 'yahoo', label: 'Yahoo Mail', host: 'smtp.mail.yahoo.com', imapHost: 'imap.mail.yahoo.com', port: 465, domains: ['yahoo.com', 'yahoo.co.uk', 'yahoo.co.in', 'ymail.com'],
    help: 'Use an app password from your Yahoo account security page.', helpUrl: 'https://login.yahoo.com/account/security',
  },
  {
    id: 'icloud', label: 'iCloud Mail', host: 'smtp.mail.me.com', imapHost: 'imap.mail.me.com', port: 587, domains: ['icloud.com', 'me.com', 'mac.com'],
    help: 'Use an app-specific password from your Apple account.', helpUrl: 'https://account.apple.com',
  },
  {
    id: 'zoho', label: 'Zoho Mail', host: 'smtp.zoho.com', imapHost: 'imap.zoho.com', port: 465, domains: ['zoho.com', 'zohomail.com'],
    help: 'Use an app password if two-factor sign-in is on. Accounts outside the US may use another server, such as smtp.zoho.eu or smtp.zoho.in: choose Other for those.',
  },
  {
    id: 'sendgrid', label: 'SendGrid', host: 'smtp.sendgrid.net', port: 587, domains: [], username: 'apikey',
    help: 'Use an API key as the password. The address must be a verified sender in SendGrid.',
  },
  {
    id: 'other', label: 'Other mail server', host: '', port: 587, domains: [],
    help: 'Your email provider lists these as “SMTP” or “outgoing mail” settings.',
  },
];

export const providerForAddress = (email: string) => {
  const domain = email.split('@')[1]?.trim().toLowerCase();
  return domain ? PROVIDERS.find((p) => p.domains.includes(domain)) : undefined;
};
