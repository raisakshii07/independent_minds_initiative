import { CommunityApplication } from './types';
import { sendApplicationEmail, sendThankYouEmail } from './mailer';
import { updateApplicationEmailStatus } from './db';

interface EmailJob {
  applicationId: string;
  application: CommunityApplication;
  isResend: boolean;
  enqueuedAt: number;
}

interface QueueMetrics {
  pending: number;
  processing: boolean;
  processedTotal: number;
  failedTotal: number;
}

const MAX_QUEUE_SIZE = 500;
const JOB_DELAY_MS = 1200; // Spacing between sequential emails to avoid SMTP throttling

class SequentialEmailQueue {
  private queue: EmailJob[] = [];
  private activeIds: Set<string> = new Set();
  private processing = false;
  private processedTotal = 0;
  private failedTotal = 0;

  enqueue(
    application: CommunityApplication,
    isResend = false
  ): { accepted: boolean; position: number; alreadyQueued: boolean } {
    const appId = application.id;

    // Prevent duplicate jobs for the same application sitting in the queue
    if (this.activeIds.has(appId)) {
      const idx = this.queue.findIndex((j) => j.applicationId === appId);
      return { accepted: true, position: idx >= 0 ? idx + 1 : 0, alreadyQueued: true };
    }

    // Backpressure cap to protect memory during sudden traffic spikes
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      console.warn(`[EmailQueue] Queue full (${MAX_QUEUE_SIZE}); skipping enqueue for ${appId}.`);
      return { accepted: false, position: -1, alreadyQueued: false };
    }

    this.queue.push({
      applicationId: appId,
      application,
      isResend,
      enqueuedAt: Date.now(),
    });
    this.activeIds.add(appId);

    const position = this.queue.length;
    console.log(
      `[EmailQueue] Enqueued ${appId} (${isResend ? 'resend' : 'new'}) at position #${position}.`
    );

    // Kick off sequential FIFO worker without blocking the caller
    if (!this.processing) {
      void this.drain();
    }

    return { accepted: true, position, alreadyQueued: false };
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;

    try {
      while (this.queue.length > 0) {
        // Strict FIFO dequeue
        const job = this.queue.shift()!;
        const { application, applicationId } = job;

        try {
          // Send applicant thank-you email first, then admin notification (one by one)
          const thankYouResult = await sendThankYouEmail({
            name: application.name,
            email: application.email,
            role: application.role,
          });

          await this.sleep(400);

          const adminEmailResult = await sendApplicationEmail(application);

          await updateApplicationEmailStatus(applicationId, {
            emailSent: adminEmailResult.success,
            emailStatusMessage: adminEmailResult.message,
            thankYouSent: thankYouResult.success,
            thankYouSentAt: thankYouResult.success ? new Date().toISOString() : undefined,
            thankYouStatusMessage: thankYouResult.message,
          });

          this.processedTotal++;
          console.log(
            `[EmailQueue] Processed ${applicationId} | thankYou=${thankYouResult.success} | admin=${adminEmailResult.success} | remaining=${this.queue.length}`
          );
        } catch (jobErr) {
          this.failedTotal++;
          console.error(`[EmailQueue] Job error for ${applicationId}:`, jobErr);
        } finally {
          this.activeIds.delete(applicationId);
        }

        // Wait before taking the next job to stay gentle on SMTP / server resources
        if (this.queue.length > 0) {
          await this.sleep(JOB_DELAY_MS);
        }
      }
    } finally {
      this.processing = false;
    }
  }

  getStats(): QueueMetrics {
    return {
      pending: this.queue.length,
      processing: this.processing,
      processedTotal: this.processedTotal,
      failedTotal: this.failedTotal,
    };
  }
}

// Keep a single shared FIFO queue instance on globalThis across route invocations
const globalForQueue = globalThis as unknown as { __imiEmailQueue?: SequentialEmailQueue };
const emailQueue = globalForQueue.__imiEmailQueue || (globalForQueue.__imiEmailQueue = new SequentialEmailQueue());

export function enqueueApplicationEmails(application: CommunityApplication, isResend = false) {
  return emailQueue.enqueue(application, isResend);
}

export function getEmailQueueStats(): QueueMetrics {
  return emailQueue.getStats();
}
