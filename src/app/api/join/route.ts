import { NextRequest, NextResponse } from 'next/server';
import { addApplication, getApplicationByEmail, updateApplicationByEmail } from '@/lib/db';
import { enqueueApplicationEmails } from '@/lib/email-queue';
import { checkRateLimit, checkKeyRateLimit, getKeyCooldownRemaining } from '@/lib/rate-limiter';

const IP_WINDOW_MS = 60 * 1000; // 1 minute
const IP_MAX_REQUESTS = 5;
const EMAIL_RESEND_COOLDOWN_MS = 120 * 1000; // 2 minutes per email account
const EMAIL_COOLDOWN_ACTION = 'community_join_email_cooldown';

export async function POST(req: NextRequest) {
  // 1. Per-IP rate limit: max 5 join requests per minute
  const ipLimit = checkRateLimit(req, {
    windowMs: IP_WINDOW_MS,
    maxRequests: IP_MAX_REQUESTS,
    actionName: 'community_join_ip',
  });

  if (!ipLimit.allowed) {
    return NextResponse.json(
      {
        error: `Too many requests from your device. Please wait ${ipLimit.resetInSeconds} seconds before trying again.`,
        retryAfterSeconds: ipLimit.resetInSeconds,
      },
      {
        status: 429,
        headers: { 'Retry-After': String(ipLimit.resetInSeconds) },
      }
    );
  }

  try {
    const body = await req.json();
    const { name, email, city, role, message, agreeToContact, resend } = body;
    const isResendRequest = Boolean(resend);

    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const trimmedCity = typeof city === 'string' ? city.trim() : '';
    const selectedRole = typeof role === 'string' && role.trim() ? role.trim() : 'Joining the community';
    const trimmedMessage = typeof message === 'string' ? message.trim() : '';

    if (!trimmedName) {
      return NextResponse.json({ error: 'Please enter your full name.' }, { status: 400 });
    }

    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return NextResponse.json({ error: 'Please provide a valid email address.' }, { status: 400 });
    }

    if (!agreeToContact) {
      return NextResponse.json(
        { error: 'Please agree to be contacted about Independent Minds Initiative activities.' },
        { status: 400 }
      );
    }

    // 2. Check if this email has already submitted a response (prevents duplicate DB rows)
    const existing = await getApplicationByEmail(normalizedEmail);

    if (existing && !isResendRequest) {
      const retryAfterSeconds = getKeyCooldownRemaining(
        normalizedEmail,
        EMAIL_COOLDOWN_ACTION,
        EMAIL_RESEND_COOLDOWN_MS
      );
      return NextResponse.json(
        {
          success: false,
          alreadySubmitted: true,
          canResend: true,
          retryAfterSeconds,
          existingName: existing.name,
          existingRole: existing.role,
          message:
            'Thank you! We already have a response on file for this email. You can resend/update your response below if needed.',
        },
        { status: 409 }
      );
    }

    // 3. Per-email resend cooldown guard (prevents spamming same inbox)
    const emailLimit = checkKeyRateLimit(normalizedEmail, {
      windowMs: EMAIL_RESEND_COOLDOWN_MS,
      maxRequests: 1,
      actionName: EMAIL_COOLDOWN_ACTION,
    });

    if (!emailLimit.allowed) {
      return NextResponse.json(
        {
          error: `A response for this email was just sent. Please wait ${emailLimit.resetInSeconds} seconds before resending.`,
          retryAfterSeconds: emailLimit.resetInSeconds,
          alreadySubmitted: Boolean(existing),
          canResend: true,
        },
        {
          status: 429,
          headers: { 'Retry-After': String(emailLimit.resetInSeconds) },
        }
      );
    }

    // 4. Save new record OR update existing record (keeps database duplicate-free)
    let savedApp;
    if (existing && isResendRequest) {
      savedApp =
        (await updateApplicationByEmail(normalizedEmail, {
          name: trimmedName,
          city: trimmedCity,
          role: selectedRole,
          message: trimmedMessage,
          agreeToContact: Boolean(agreeToContact),
        })) || existing;
    } else {
      savedApp = await addApplication({
        name: trimmedName,
        email: normalizedEmail,
        city: trimmedCity,
        role: selectedRole,
        message: trimmedMessage,
        agreeToContact: Boolean(agreeToContact),
        emailSent: false,
      });
    }

    // 5. Enqueue into FIFO sequential email queue (processes one by one, never blocks response)
    const queueResult = enqueueApplicationEmails(savedApp, isResendRequest);

    return NextResponse.json({
      success: true,
      resent: isResendRequest,
      queued: queueResult.accepted,
      queuePosition: queueResult.position,
      retryAfterSeconds: Math.ceil(EMAIL_RESEND_COOLDOWN_MS / 1000),
      message: isResendRequest
        ? 'Your response has been updated and queued for email delivery again. Thank you!'
        : 'Thank you for joining Independent Minds Initiative! Your response has been saved and queued — please check your inbox shortly.',
      applicationId: savedApp.id,
    });
  } catch (err: unknown) {
    console.error('Error handling community application:', err);
    return NextResponse.json(
      { error: 'An unexpected error occurred while submitting your application.' },
      { status: 500 }
    );
  }
}
