/**
 * Send Individual Thank-You Emails to All Previous Community Applicants
 *
 * SAFETY FEATURES:
 *   - Sends ONE separate email per unique applicant (`to: email` ONLY — NO CC, NO BCC).
 *   - Defaults to DRY RUN mode (no emails are sent unless `--send` is passed).
 *   - Deduplicates by email address so repeat applicants only receive 1 email.
 *   - Persists `thankYouSent: true` in MongoDB after each send (safe to resume).
 *   - Adds a 1.2s delay between sends to avoid Gmail SMTP throttling.
 *
 * Usage:
 *   node scripts/send-previous-thank-you.js                 # Dry run (preview count & recipients)
 *   node scripts/send-previous-thank-you.js --test-to=you@gmail.com  # Send 1 preview email to yourself
 *   node scripts/send-previous-thank-you.js --send          # Send to all unsent previous applicants
 */

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');

const ADMIN_EMAIL = 'Independentminds.in@gmail.com';
const SEND_DELAY_MS = 1200;

function loadEnv() {
  for (const f of ['.env.local', '.env']) {
    const fullPath = path.join(process.cwd(), f);
    if (!fs.existsSync(fullPath)) continue;
    const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatCandidateName(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return 'there';

  return cleaned
    .split(' ')
    .map((word) => {
      if (/^([A-Za-z]\.)+[A-Za-z]?$/.test(word)) return word.toUpperCase();
      if (word.length <= 2 && word === word.toUpperCase()) return word;
      if (word === word.toUpperCase() || word === word.toLowerCase()) {
        return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
      }
      return word;
    })
    .join(' ');
}

function getPurposeLine(rawRole) {
  const role = String(rawRole || '').trim().toLowerCase();
  if (role.includes('volunteering') || role === 'वॉलंटियरिंग') {
    return 'Thank you for reaching out about volunteering with Independent Minds Initiative! Our team will review your details and connect with you regarding opportunities to contribute.';
  }
  if (role.includes('event') || role.includes('program') || role === 'इवेंट्स और प्रोग्राम') {
    return 'Thank you for reaching out about events and programs at Independent Minds Initiative! We will keep you updated on upcoming sessions and activities.';
  }
  if (role.includes('learning')) {
    return 'Thank you for reaching out to learn more about Independent Minds Initiative! We are glad to have your curiosity and interest in our work.';
  }
  if (role.includes('collaborat') || role.includes('partner')) {
    return 'Thank you for reaching out about collaborating and partnering with Independent Minds Initiative! Our team will follow up with you soon.';
  }
  if (role.includes('writing') || role.includes('contribut')) {
    return 'Thank you for reaching out about writing and contributing to Independent Minds Initiative! Our editorial team will get in touch with you soon.';
  }
  return 'Thank you for reaching out about joining the Independent Minds Initiative community!';
}

function buildThankYouEmail(recipient, config) {
  const displayName = formatCandidateName(recipient.name);
  const safeName = escapeHtml(displayName);
  const purposeLine = getPurposeLine(recipient.role);
  const envSiteUrl = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '');
  const siteUrl =
    envSiteUrl && !/localhost|127\.0\.0\.1/i.test(envSiteUrl)
      ? envSiteUrl
      : 'https://independent-minds-initiative.onrender.com';

  const allParagraphs = [purposeLine, ...config.paragraphs];
  const paragraphsHtml = allParagraphs
    .map(
      (p) =>
        `<p style="margin:0 0 16px; color:#374151; font-size:15px; line-height:1.65;">${escapeHtml(p)}</p>`
    )
    .join('\n          ');

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color:#ffffff; color:#1f2937; margin:0; padding:24px 16px;">
      <div style="max-width:560px; margin:0 auto; border:1px solid #e5e7eb; border-radius:6px; overflow:hidden;">
        <div style="background-color:#071727; padding:20px 24px; border-bottom:2px solid #d9bd78;">
          <p style="margin:0; color:#d9bd78; font-size:17px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase;">Independent Minds Initiative</p>
          <p style="margin:4px 0 0; color:#d1d5db; font-size:12px;">${escapeHtml(config.tagline)}</p>
        </div>
        <div style="padding:24px;">
          <p style="margin:0 0 16px; color:#111827; font-size:15px; font-weight:600;">${escapeHtml(config.greetingPrefix)} ${safeName},</p>
          ${paragraphsHtml}

          <div style="margin:22px 0; padding:16px 18px; background-color:#f9fafb; border:1px solid #e5e7eb; border-radius:4px;">
            <p style="margin:0 0 10px; font-size:12px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; color:#071727;">Join &amp; Follow Us</p>
            <p style="margin:0 0 8px; font-size:14px; line-height:1.6;">
              WhatsApp Channel: <a href="${config.links.whatsapp}" target="_blank" rel="noopener noreferrer" style="color:#0f4c81; text-decoration:underline;">Join here</a>
            </p>
            <p style="margin:0 0 8px; font-size:14px; line-height:1.6;">
              YouTube: <a href="${config.links.youtube}" target="_blank" rel="noopener noreferrer" style="color:#0f4c81; text-decoration:underline;">Subscribe here</a>
            </p>
            <p style="margin:0; font-size:14px; line-height:1.6;">
              Instagram: <a href="${config.links.instagram}" target="_blank" rel="noopener noreferrer" style="color:#0f4c81; text-decoration:underline;">Follow here</a>
            </p>
          </div>

          <p style="margin:20px 0 4px; color:#374151; font-size:15px; line-height:1.6;">${escapeHtml(config.signOff)}</p>
          <p style="margin:0; color:#071727; font-size:15px; font-weight:700;">${escapeHtml(config.teamName)}</p>
        </div>
        <div style="background:#f9fafb; padding:14px 24px; border-top:1px solid #e5e7eb; font-size:12px; color:#6b7280;">
          Independent Minds Initiative | <a href="${siteUrl}" style="color:#0f4c81; text-decoration:none;">Visit Website</a><br>
          Questions? Reply to this email or write to <a href="mailto:${ADMIN_EMAIL}" style="color:#0f4c81; text-decoration:none;">${ADMIN_EMAIL}</a>
        </div>
      </div>
    </body>
    </html>
  `;

  const text = [
    `${config.greetingPrefix} ${displayName},`,
    '',
    ...allParagraphs.flatMap((p) => [p, '']),
    `Join our WhatsApp Channel: ${config.links.whatsapp}`,
    `Subscribe on YouTube: ${config.links.youtube}`,
    `Follow on Instagram: ${config.links.instagram}`,
    '',
    config.signOff,
    config.teamName,
    config.tagline,
    '',
    `Website: ${siteUrl}`,
  ].join('\n');

  return { subject: config.subject, html, text };
}

function createTransporter() {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = parseInt(process.env.SMTP_PORT || '465', 10);
  const user = process.env.SMTP_USER || '';
  const pass = process.env.SMTP_PASS || '';

  if (!user || !pass) return null;

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!domain) return email;
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${'*'.repeat(Math.max(1, local.length - visible.length))}@${domain}`;
}

async function main() {
  loadEnv();

  const args = process.argv.slice(2);
  const shouldSend = args.includes('--send');
  const testArg = args.find((a) => a.startsWith('--test-to='));
  const testTo = testArg ? testArg.slice('--test-to='.length).trim().toLowerCase() : null;

  const configPath = path.join(process.cwd(), 'src', 'lib', 'welcome-email.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const fromAddress = process.env.SMTP_FROM || `"Independent Minds Initiative" <${process.env.SMTP_USER}>`;

  console.log('='.repeat(64));
  console.log('IMI Individual Thank-You Mailer (NO CC / NO BCC)');
  console.log('='.repeat(64));
  console.log('Subject  :', config.subject);
  console.log('WhatsApp :', config.links.whatsapp);
  console.log('YouTube  :', config.links.youtube);
  console.log('Instagram:', config.links.instagram);
  console.log('SMTP_USER:', process.env.SMTP_USER ? 'configured' : 'MISSING');
  console.log('SMTP_PASS:', process.env.SMTP_PASS ? 'configured' : 'MISSING');
  console.log('='.repeat(64));

  // Optional single test email mode
  if (testTo) {
    const transporter = createTransporter();
    if (!transporter) {
      console.error('ERROR: Cannot send test email — SMTP_USER or SMTP_PASS is missing in .env.local');
      process.exit(1);
    }
    const { subject, html, text } = buildThankYouEmail({ name: 'Friend', email: testTo }, config);
    await transporter.sendMail({
      from: fromAddress,
      to: testTo,
      replyTo: ADMIN_EMAIL,
      subject: `[TEST] ${subject}`,
      html,
      text,
    });
    console.log(`Test preview email sent individually to: ${testTo}`);
    return;
  }

  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error('ERROR: MONGODB_URI is missing in .env.local');
    process.exit(1);
  }

  await mongoose.connect(mongoUri, {
    dbName: 'independent_minds',
    serverSelectionTimeoutMS: 10000,
  });
  const col = mongoose.connection.db.collection('applications');

  const allApps = await col.find({}).sort({ createdAt: 1 }).toArray();
  const alreadySentEmails = new Set(
    allApps
      .filter((a) => a.thankYouSent === true && a.email)
      .map((a) => String(a.email).trim().toLowerCase())
  );

  // Deduplicate unsent recipients by normalized email
  const recipientMap = new Map();
  for (const app of allApps) {
    const email = String(app.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) continue;
    if (email.endsWith('@example.com')) continue; // Skip dummy/test seed addresses
    if (alreadySentEmails.has(email)) continue;
    if (!recipientMap.has(email)) {
      recipientMap.set(email, {
        name: app.name || 'Friend',
        email,
        role: app.role || 'Joining the community',
        createdAt: app.createdAt,
      });
    }
  }

  const recipients = Array.from(recipientMap.values());
  console.log(`Total application records : ${allApps.length}`);
  console.log(`Already thanked emails    : ${alreadySentEmails.size}`);
  console.log(`Unique pending recipients : ${recipients.length}`);
  console.log('-'.repeat(64));

  if (recipients.length === 0) {
    console.log('Nothing to send — every unique applicant has already been thanked.');
    await mongoose.disconnect();
    return;
  }

  if (!shouldSend) {
    console.log('DRY RUN MODE — No emails were sent.');
    recipients.forEach((r, i) => {
      console.log(`  ${i + 1}. ${r.name} <${maskEmail(r.email)}>`);
    });
    console.log('-'.repeat(64));
    console.log('To send a single test email first:');
    console.log('  node scripts/send-previous-thank-you.js --test-to=your@email.com');
    console.log('To send individually to all pending recipients above (no CC/BCC):');
    console.log('  node scripts/send-previous-thank-you.js --send');
    await mongoose.disconnect();
    return;
  }

  const transporter = createTransporter();
  if (!transporter) {
    console.error('ERROR: SMTP_USER or SMTP_PASS is missing in .env.local — aborting send.');
    await mongoose.disconnect();
    process.exit(1);
  }

  let sentCount = 0;
  let failedCount = 0;

  for (let i = 0; i < recipients.length; i++) {
    const recipient = recipients[i];
    try {
      const { subject, html, text } = buildThankYouEmail(recipient, config);
      await transporter.sendMail({
        from: fromAddress,
        to: recipient.email, // Strictly single recipient — zero CC/BCC
        replyTo: ADMIN_EMAIL,
        subject,
        html,
        text,
      });

      const sentAt = new Date();
      // Mark all application docs for this email as thanked so duplicates are skipped next run
      await col.updateMany(
        { email: new RegExp(`^${recipient.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        {
          $set: {
            thankYouSent: true,
            thankYouSentAt: sentAt,
            thankYouStatusMessage: `Thank-you email delivered individually to ${recipient.email}`,
          },
        }
      );

      sentCount++;
      console.log(`[${i + 1}/${recipients.length}] SENT -> ${maskEmail(recipient.email)}`);
    } catch (err) {
      failedCount++;
      console.error(`[${i + 1}/${recipients.length}] FAILED -> ${maskEmail(recipient.email)}: ${err.message}`);
    }

    if (i < recipients.length - 1) {
      await sleep(SEND_DELAY_MS);
    }
  }

  console.log('='.repeat(64));
  console.log(`Done. Sent: ${sentCount} | Failed: ${failedCount}`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
