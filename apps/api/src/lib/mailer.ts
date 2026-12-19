/**
 * Transactional email layer for Luke API.
 * Sends all outbound emails via Nodemailer using SMTP settings from AppConfig.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

import { TRPCError } from '@trpc/server';
import nodemailer from 'nodemailer';

import { calcBackoffDelay, DEFAULT_LOCALE, formatInstant, isTransientNetworkCode } from '@luke/core';
import { assertOutboundAllowed } from '@luke/core/server';
import type { PrismaClient } from '@luke/db';

import { getConfig, getConfigOrDefault, getStoredConfigOrDefault, InvalidStoredConfigError } from './configManager';
import { toErrorMessage } from './error';
import { rootLogger } from './logger';

import type Mail from 'nodemailer/lib/mailer';

const logger = rootLogger.child({ module: 'mailer' });

/**
 * Assembled SMTP configuration read from AppConfig keys.
 */
export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: {
    user: string;
    pass: string;
  };
  from: string;
}

/**
 * Reads and assembles the SMTP configuration from AppConfig.
 * The `smtp.pass` key is decrypted automatically; an unset `smtp.port` reads its declared default.
 *
 * @throws {TRPCError} PRECONDITION_FAILED if any required SMTP key (host, user, pass, from) is
 *   missing, or the stored `smtp.port` fails its schema (refused, never replaced by the default):
 *   an admin fixes either in the mail settings, so the text must not be masked as a 5xx.
 */
export async function getSmtpConfig(prisma: PrismaClient): Promise<SmtpConfig> {
  const [host, port, secure, user, pass, from] = await Promise.all([
    getConfig(prisma, 'smtp.host'),
    getStoredConfigOrDefault(prisma, 'smtp.port').catch((error: unknown) => {
      if (!(error instanceof InvalidStoredConfigError)) throw error;
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'La porta SMTP salvata non è valida: inseriscila di nuovo e salva.',
        cause: error,
      });
    }),
    getConfigOrDefault(prisma, 'smtp.secure'),
    getConfig(prisma, 'smtp.user'),
    getConfig(prisma, 'smtp.pass'),
    getConfig(prisma, 'smtp.from'),
  ]);

  if (!host || !user || !pass || !from) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Configurazione SMTP incompleta. Verifica che smtp.host, smtp.user, smtp.pass e smtp.from siano configurati in AppConfig.',
    });
  }

  return {
    host,
    port,
    secure,
    auth: {
      user,
      pass,
    },
    from,
  };
}

/**
 * The SMTP transport for `smtp`: the mail boundary (#309). Every message, the settings test's
 * included, goes through it.
 *
 * @throws {OutboundRefusedError} when this instance may not call mail servers.
 */
export function createMailTransport(smtp: SmtpConfig) {
  assertOutboundAllowed('mail');
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure, // true for SSL/TLS, false for STARTTLS
    auth: smtp.auth,
  });
}

/**
 * Whether another attempt can change a failed send (#323). A refused login never: retried, it is
 * another strike toward the account's lockout, even under a 4yz reply (`454 Too many login
 * attempts`). Otherwise the SMTP reply decides (RFC 5321 §4.2.1: 4yz transient, 5yz permanent),
 * whatever `code` says; without one, nodemailer 10's `code` does — a TLS handshake (a certificate)
 * and a connection destroyed by the caller are not retried, a timeout or a dropped connection is.
 */
function isRetryableMailError(error: unknown): boolean {
  // Narrowed from `unknown`: the fields nodemailer's `_formatError` sets, each type-checked before use.
  const { code, responseCode, originalCode } = (error ?? {}) as { code?: unknown; responseCode?: unknown; originalCode?: unknown };
  if (code === 'EAUTH') return false;
  if (typeof responseCode === 'number') return responseCode >= 400 && responseCode < 500;
  switch (code) {
    case 'ETIMEDOUT':
      return true;
    case 'ECONNECTION':
    case 'ETLS':
      return error instanceof Error && error.message.startsWith('Connection closed unexpectedly');
    case 'ESOCKET':
    case 'EDNS':
      return isTransientNetworkCode(originalCode);
    default:
      return false;
  }
}

/**
 * Sends a generic email, with up to 3 attempts and exponential backoff for a failure another
 * attempt can change (`isRetryableMailError`); any other failure is thrown at once.
 * The SMTP transporter is created fresh on each attempt and closed afterwards.
 *
 * @param prisma - Prisma client used to load SMTP configuration.
 * @param to - Recipient email address.
 * @param subject - Email subject line.
 * @param html - HTML body content.
 * @param text - Plain-text body content (fallback).
 * @throws {Error} If the last attempt fails, with its error as the cause.
 */
export async function sendEmail(
  prisma: PrismaClient,
  to: string,
  subject: string,
  html: string,
  text: string
): Promise<void> {
  const retries = 3;

  // Load SMTP config once instead of on every retry attempt
  const smtpConfig = await getSmtpConfig(prisma);

  const mailOptions: Mail.Options = {
    from: smtpConfig.from,
    to,
    subject,
    text,
    html,
  };

  for (let attempt = 0; attempt < retries; attempt++) {
    // Outside the `try`: a refused family is not an SMTP failure to retry.
    const transporter = createMailTransport(smtpConfig);

    try {
      await transporter.sendMail(mailOptions);

      logger.info({ to, subject, attempt: attempt + 1 }, 'Email sent');
      return;
    } catch (error) {
      if (attempt === retries - 1 || !isRetryableMailError(error)) {
        // The caller logs the thrown error whole, this one as its cause: the message is enough here.
        logger.warn({ to, subject, attempts: attempt + 1, error: toErrorMessage(error) }, 'Email not sent');
        throw new Error(
          `Impossibile inviare email: ${toErrorMessage(error)}`,
          { cause: error }
        );
      }
      await new Promise(resolve => setTimeout(resolve, calcBackoffDelay(attempt, 250, 1000)));
    } finally {
      // Always close the TCP connection to the SMTP server
      transporter.close();
    }
  }
}

/**
 * Loads a plain-text email template and fills its `{{key}}` placeholders in one pass, so a value
 * that itself contains `{{otherKey}}` stays as it is. The replacement is a function: a string one
 * would read `$&` and the like in the value. A placeholder with no variable is left in place.
 */
function loadTextTemplate(
  templateName: string,
  variables: Record<string, string>
): string {
  const templatePath = join(__dirname, '../templates', `${templateName}.txt`);
  return readFileSync(templatePath, 'utf-8').replace(/\{\{(\w+)\}\}/g, (placeholder, key: string) =>
    Object.hasOwn(variables, key) ? variables[key] : placeholder
  );
}

// Email logo: an "L" on a slate background as the fallback (Gmail and clients that strip SVG),
// with an SVG of white circles positioned absolutely on top (it covers the "L" in clients that support it).
// Technique: <td position:relative> + <span>L</span> in flow + <svg position:absolute top:0 left:0>
const LOGO_TD =
  '<td style="width:72px;height:72px;background-color:#1e293b;border-radius:8px;text-align:center;vertical-align:middle;position:relative;">' +
  '<span style="color:#fff;font-size:28px;font-weight:700;line-height:72px;display:block;">L</span>' +
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 629.54 628.34" width="72" height="72" fill="#ffffff" style="position:absolute;top:0;left:0;display:block;">' +
  '<circle cx="379.54" cy="50" r="14.49"/><circle cx="250.6" cy="51.45" r="15.1"/>' +
  '<circle cx="378.42" cy="121.64" r="28.65"/><circle cx="250.62" cy="121.8" r="28.65"/>' +
  '<circle cx="122.32" cy="121.83" r="28.65"/><circle cx="506.56" cy="122.38" r="28.65"/>' +
  '<circle cx="385.8" cy="242.42" r="50.26"/><circle cx="244.16" cy="242.67" r="50.26"/>' +
  '<circle cx="579.54" cy="250" r="14.49"/><circle cx="507.19" cy="250.41" r="29.6"/>' +
  '<circle cx="51.09" cy="250.5" r="14.49"/><circle cx="122.98" cy="250.83" r="29.6"/>' +
  '<circle cx="506.63" cy="377.52" r="29.6"/><circle cx="578.37" cy="377.78" r="14.49"/>' +
  '<circle cx="122.54" cy="377.89" r="29.6"/><circle cx="50" cy="378.34" r="14.49"/>' +
  '<circle cx="385.78" cy="385.72" r="50.26"/><circle cx="244.22" cy="385.89" r="50.26"/>' +
  '<circle cx="123.16" cy="506.26" r="28.65"/><circle cx="379.04" cy="506.85" r="28.65"/>' +
  '<circle cx="507.31" cy="506.91" r="28.65"/><circle cx="251.27" cy="507.02" r="28.65"/>' +
  '<circle cx="378.9" cy="576.86" r="15.1"/><circle cx="250" cy="578.34" r="14.49"/>' +
  '</svg>' +
  '</td>';

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * `text` as HTML text or attribute content — the one way user-entered text (a name, a title, a
 * reason) enters an email body. Interpolated raw, it would put real markup or a link inside a
 * trusted Luke email.
 */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => HTML_ESCAPES[c]!);
}

/**
 * The branded HTML email with the Luke logo. `message` is HTML: the caller escapes any user-entered
 * text it interpolates; `buttonUrl` is escaped here.
 */
function generateBrandedHtml(
  title: string,
  heading: string,
  message: string,
  buttonText: string,
  buttonUrl: string,
  note: string
): string {
  return `<!doctype html><html lang="it"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${title}</title></head><body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;background-color:#f9fafb"><table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f9fafb;padding:40px 20px"><tr><td align="center"><table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background-color:#fff;border-radius:8px;box-shadow:0 1px 3px rgba(0,0,0,.1)"><tr><td style="padding:40px 40px 32px;text-align:center;border-bottom:1px solid #e5e7eb"><table cellpadding="0" cellspacing="0" style="margin:0 auto"><tr>${LOGO_TD}</tr></table><h1 style="margin:16px 0 0;font-size:28px;font-weight:700;color:#1e293b;letter-spacing:-.5px">Luke</h1></td></tr><tr><td style="padding:40px"><h2 style="margin:0 0 24px;font-size:24px;font-weight:600;color:#1e293b">${heading}</h2><p style="margin:0 0 24px;font-size:16px;line-height:1.6;color:#475569">${message}</p><table width="100%" cellpadding="0" cellspacing="0" style="margin:32px 0"><tr><td align="center"><a href="${escapeHtml(buttonUrl)}" style="display:inline-block;padding:14px 32px;background-color:#1e293b;color:#f8fafc;text-decoration:none;border-radius:6px;font-size:16px;font-weight:600;letter-spacing:.3px">${buttonText}</a></td></tr></table><p style="margin:24px 0 0;font-size:14px;line-height:1.6;color:#64748b">Se il pulsante non funziona, copia questo link:<br/><span style="color:#3b82f6;word-break:break-all">${escapeHtml(buttonUrl)}</span></p><table width="100%" cellpadding="0" cellspacing="0" style="margin-top:32px;padding-top:24px;border-top:1px solid #e5e7eb"><tr><td><p style="margin:0;font-size:13px;line-height:1.5;color:#94a3b8"><strong>Nota:</strong> ${note}</p></td></tr></table></td></tr><tr><td style="padding:24px 40px;background-color:#f8fafc;border-top:1px solid #e5e7eb;border-radius:0 0 8px 8px"><p style="margin:0;font-size:13px;text-align:center;color:#94a3b8">© Luke. Tutti i diritti riservati.</p></td></tr></table></td></tr></table></body></html>`;
}

/**
 * Sends a branded password-reset email containing a one-time link.
 * The link is valid for 30 minutes.
 *
 * @param token - Plaintext reset token (hashed version is stored in the DB).
 * @param baseUrl - Application base URL used to build the reset link.
 */
export async function sendPasswordResetEmail(
  prisma: PrismaClient,
  to: string,
  token: string,
  baseUrl: string
): Promise<void> {
  const resetUrl = `${baseUrl}/auth/reset?token=${token}`;
  const subject = 'Reset Password - Luke';

  const html = generateBrandedHtml(
    'Reset Password - Luke',
    'Reimposta la tua password',
    'Abbiamo ricevuto una richiesta per reimpostare la password del tuo account. Clicca sul pulsante qui sotto per procedere:',
    'Reset Password',
    resetUrl,
    'Questo link è valido per 30 minuti. Se non hai richiesto il reset, ignora questa email.'
  );

  const text = loadTextTemplate('reset', {
    resetUrl,
  });

  await sendEmail(prisma, to, subject, html, text);
}

/**
 * Sends a branded email-verification email containing a one-time link.
 * The link is valid for 24 hours.
 *
 * @param token - Plaintext verification token (hashed version is stored in the DB).
 * @param baseUrl - Application base URL used to build the verification link.
 */
export async function sendEmailVerificationEmail(
  prisma: PrismaClient,
  to: string,
  token: string,
  baseUrl: string
): Promise<void> {
  const verifyUrl = `${baseUrl}/auth/verify?token=${token}`;
  const subject = 'Verifica Email - Luke';

  const html = generateBrandedHtml(
    'Verifica Email - Luke',
    'Verifica il tuo indirizzo email',
    'Grazie per esserti registrato! Per completare la configurazione del tuo account, verifica il tuo indirizzo email cliccando sul pulsante qui sotto:',
    'Verifica Email',
    verifyUrl,
    'Questo link è valido per 24 ore. Se non hai richiesto questa verifica, ignora questa email.'
  );

  const text = loadTextTemplate('verify', {
    verifyUrl,
  });

  await sendEmail(prisma, to, subject, html, text);
}

/**
 * Sends a branded account-activation notification email after admin approval.
 */
export async function sendAccountApprovedEmail(
  prisma: PrismaClient,
  to: string,
  firstName: string,
  baseUrl: string
): Promise<void> {
  const loginUrl = `${baseUrl}/login`;
  const subject = 'Account Attivato - Luke';

  const displayName = firstName || 'Utente';

  const html = generateBrandedHtml(
    'Account Attivato - Luke',
    'Il tuo account è stato attivato!',
    `Ciao ${escapeHtml(displayName)}! Il tuo account su Luke è stato approvato da un amministratore. Puoi ora accedere al sistema con le tue credenziali.`,
    'Accedi ora',
    loginUrl,
    'Se non hai richiesto questo account, contatta il tuo amministratore di sistema.'
  );

  const text = loadTextTemplate('approved', {
    firstName: displayName,
    loginUrl,
  });

  await sendEmail(prisma, to, subject, html, text);
}

/**
 * Sends a branded notice that a maintenance window has been scheduled or started.
 * `reason` is the free-text message the admin entered when scheduling/activating, if any.
 * `timeZone` is the recipient's (`resolveUserTimeZone`): the time is written there, with the
 * zone's short name.
 */
export async function sendMaintenanceScheduledEmail(
  prisma: PrismaClient,
  to: string,
  scheduledAt: Date,
  reason: string | null,
  baseUrl: string,
  timeZone: string
): Promise<void> {
  const subject = 'Manutenzione programmata - Luke';
  const whenLabel = formatInstant(scheduledAt, timeZone, {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  }, DEFAULT_LOCALE);
  const message = reason
    ? `È stata programmata una manutenzione del sistema per ${whenLabel}.<br/><br/><strong>Motivo:</strong> ${escapeHtml(reason)}<br/><br/>Salva il lavoro in corso prima di quel momento: durante la manutenzione l'accesso sarà bloccato.`
    : `È stata programmata una manutenzione del sistema per ${whenLabel}. Salva il lavoro in corso prima di quel momento: durante la manutenzione l'accesso sarà bloccato.`;

  const html = generateBrandedHtml(
    subject,
    'Manutenzione programmata',
    message,
    'Vai a Luke',
    baseUrl,
    'Riceverai ulteriori avvisi mano a mano che si avvicina il momento della manutenzione.'
  );
  const text = `Manutenzione programmata\n\nÈ stata programmata una manutenzione del sistema per ${whenLabel}.${reason ? `\n\nMotivo: ${reason}` : ''}\n\nSalva il lavoro in corso prima di quel momento.\n\n${baseUrl}`;

  await sendEmail(prisma, to, subject, html, text);
}

/**
 * Sends a branded notice that a maintenance window has concluded and the system is available again.
 * Only sent to users who received the corresponding `sendMaintenanceScheduledEmail` (i.e. when
 * the admin opted in to email notifications for that specific maintenance window).
 */
export async function sendMaintenanceEndedEmail(
  prisma: PrismaClient,
  to: string,
  baseUrl: string
): Promise<void> {
  const subject = 'Manutenzione conclusa - Luke';
  const message = 'La manutenzione programmata del sistema è terminata. Il servizio è di nuovo pienamente disponibile.';

  const html = generateBrandedHtml(subject, 'Manutenzione conclusa', message, 'Vai a Luke', baseUrl, 'Grazie per la pazienza.');
  const text = `Manutenzione conclusa\n\n${message}\n\n${baseUrl}`;

  await sendEmail(prisma, to, subject, html, text);
}

/**
 * Fans a per-item send out in parallel via `Promise.allSettled`, tolerating individual failures
 * (never throws) — shared by any bulk-notification email flow. Generic over `T` (not just a
 * recipient address) so a caller whose per-recipient content varies (e.g. a personalized digest)
 * can pass richer items instead of re-deriving content from the address alone.
 */
export async function sendBulkEmail<T>(
  items: T[],
  send: (item: T) => Promise<void>
): Promise<{ sent: number; failed: number }> {
  const results = await Promise.allSettled(items.map(send));
  const sent = results.filter(r => r.status === 'fulfilled').length;
  return { sent, failed: results.length - sent };
}
