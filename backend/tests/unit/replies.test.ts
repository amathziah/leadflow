import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMail, stripQuoted } from '../../src/modules/inbox/mailParsing.js';
import { ResponseAnalysisService } from '../../src/modules/replies/responseAnalysisService.js';

const mail = (headers: string, body: string) => parseMail(Buffer.from(`${headers.trim().replace(/\n\s*/g, '\r\n')}\r\n\r\n${body.replace(/\n/g, '\r\n')}`));

test('quoted text is cut, so our own opt-out line does not read as an opt-out', async () => {
  const m = await mail(
    `From: Ann <Ann@Acme.com>
     To: me@us.com
     Subject: Re: Berlin
     Message-ID: <r1@acme.com>
     In-Reply-To: <m1@us.com>
     References: <m0@us.com> <m1@us.com>`,
    'Sounds good, can we do Tuesday at 10?\n\nOn Tue, 3 Mar 2026 at 10:12, Me <me@us.com>\nwrote:\n> Hi Ann\n> If you would rather not hear from me again, reply "unsubscribe".');
  assert.equal(m.text, 'Sounds good, can we do Tuesday at 10?');
  assert.equal(m.from, 'ann@acme.com');
  assert.deepEqual(m.answers, ['<m1@us.com>', '<m0@us.com>']);
  assert.equal(ResponseAnalysisService.classify(m.text).classification, 'INTERESTED');
  assert.equal(stripQuoted('No thanks\n\nFrom: Me <me@us.com>\nSent: Monday\nTo: Ann\nreply "unsubscribe"'), 'No thanks');
  assert.equal(stripQuoted('On reflection, yes.\nCall me'), 'On reflection, yes.\nCall me');
});

test('automatic answers are recognised', async () => {
  assert.equal((await mail('From: a@b.com\nSubject: Automatic reply: Berlin', 'I am away. Call me on Monday.')).automatic, true);
  assert.equal((await mail('From: a@b.com\nSubject: Hi\nAuto-Submitted: auto-replied', 'x')).automatic, true);
  assert.equal((await mail('From: a@b.com\nSubject: Re: Berlin\nAuto-Submitted: no', 'x')).automatic, false);
});

const report = (status: string, diagnostic: string, action = 'failed') => mail(
  `From: Mail Delivery <MAILER-DAEMON@us.com>
   Subject: Undelivered Mail Returned to Sender
   Content-Type: multipart/report; report-type=delivery-status; boundary="b"`,
  `--b\nContent-Type: text/plain\n\nSorry.\n--b\nContent-Type: message/delivery-status\n\nReporting-MTA: dns; us.com\n\nFinal-Recipient: rfc822; Ann@Acme.com\nAction: ${action}\nStatus: ${status}\nDiagnostic-Code: smtp; ${diagnostic}\n\n--b\nContent-Type: message/rfc822\n\nMessage-ID: <m1@us.com>\nSubject: Berlin\n\nHi\n--b--`);

test('a hard bounce means the address does not exist; a full or guarded mailbox is not one', async () => {
  const hard = await report('5.1.1', '550 5.1.1 User unknown');
  assert.deepEqual([hard.bounce?.hard, hard.bounce?.recipient], [true, 'ann@acme.com']);
  assert.ok(hard.answers.includes('<m1@us.com>'), 'matched to the message that bounced');
  assert.equal((await report('5.2.2', '552 mailbox full')).bounce?.hard, false);
  assert.equal((await report('5.7.1', '550 blocked by policy')).bounce?.hard, false);
  assert.equal((await report('4.4.1', 'timeout')).bounce, null, 'a temporary failure');
  assert.equal((await report('5.0.0', 'x', 'delayed')).bounce, null, 'a delay notice');
  assert.equal((await mail('From: ann@acme.com\nSubject: Re: delivery failed?', 'does not exist')).bounce, null, 'a person writing about delivery');
});

test('rules decide only what is clear; mixed or unmatched replies go on to the model', () => {
  const read = (t: string) => { const { classification, sure } = ResponseAnalysisService.classify(t); return [classification, sure]; };
  assert.deepEqual(read('Please take me off your list'), ['UNSUBSCRIBE', true]);
  assert.deepEqual(read('Not interested, thanks'), ['NOT_INTERESTED', true]);
  assert.deepEqual(read("Don't call me"), ['NOT_INTERESTED', true]);
  assert.deepEqual(read('Can you book some time next week?'), ['INTERESTED', true]);
  assert.deepEqual(read('Not now, but send it over for May'), ['NOT_INTERESTED', false]);
  assert.deepEqual(read('Who gave you my name?'), ['FOLLOW_UP', false]);
});

test('the model may only answer with a known intent', () => {
  assert.deepEqual(ResponseAnalysisService.parseVerdict('```json\n{"intent":"interested","confidence":3,"reason":"asks price"}\n```'), { classification: 'INTERESTED', confidence: 1, reasoning: 'asks price' });
  assert.throws(() => ResponseAnalysisService.parseVerdict('{"intent":"SEND_MONEY","confidence":1}'), /unknown intent/);
  assert.equal(ResponseAnalysisService.parseVerdict('{"intent":"FOLLOW_UP"}').confidence, 0, 'no confidence given means a person looks');
});
