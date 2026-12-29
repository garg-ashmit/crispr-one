import { Mailer, mailSettings, testMessage, MailError } from '../mail/mailer.js';

// Operator check of the SMTP settings:  node dist/tools/mail-test.js you@example.com      (deploy/mail-test.sh runs it in the app container)
const to = process.argv[2];
if (!to) {
  console.error('usage: mail-test <recipient address>');
  process.exit(2);
}
let settings;
try {
  settings = mailSettings(process.env);
} catch (e) {
  console.error(`mail settings are invalid: ${(e as Error).message}`);
  process.exit(2);
}
if (!settings) {
  console.error('mail is not configured (SMTP_HOST is not set)');
  process.exit(2);
}
try {
  const info = await new Mailer(settings).send(testMessage(to));
  console.log(`the server ${settings.host} accepted the message for: ${info.accepted.join(', ')}`);
  console.log(`  sender:     ${settings.from}`);
  console.log(`  subject:    Crispr One mail test`);
  console.log(`  server said: ${info.response}`);
  console.log(`  message id: ${info.messageId}`);
  console.log('Not in the inbox? Check Spam, then search Gmail for:  subject:"Crispr One mail test"   or   rfc822msgid:' + info.messageId.replace(/^<|>$/g, ''));
  console.log(`The sending account also keeps a copy under Sent mail, which proves Gmail took it.`);
} catch (e) {
  console.error(e instanceof MailError ? e.message : `unexpected error: ${(e as Error).message}`);
  process.exit(1);
}
