import { S3Client } from '@aws-sdk/client-s3';
import { google } from 'googleapis';
import { Client, Client as LdapClient } from 'ldapts';
import mssql from 'mssql';
import nodemailer from 'nodemailer';

import { assertOutboundAllowed, outboundFetch, resetOutboundPolicyForTests, type OutboundFamily } from '@luke/core/server';

declare const smtp: { host: string };
declare const family: OutboundFamily;
declare const ok: boolean;

// --- luke-outbound-boundary -------------------------------------------------------------------

export function mailTransport() {
  assertOutboundAllowed('mail');
  // ok: luke-outbound-boundary
  return nodemailer.createTransport({ host: smtp.host });
}

export function mailUnchecked() {
  // ruleid: luke-outbound-boundary
  return nodemailer.createTransport({ host: smtp.host });
}

export function mailWrongFamily() {
  assertOutboundAllowed('public-data');
  // ruleid: luke-outbound-boundary
  return nodemailer.createTransport({ host: smtp.host });
}

export function mailConditional() {
  if (ok) assertOutboundAllowed('mail');
  // ruleid: luke-outbound-boundary
  return nodemailer.createTransport({ host: smtp.host });
}

export function mailCheckedAfter() {
  // ruleid: luke-outbound-boundary
  const transport = nodemailer.createTransport({ host: smtp.host });
  assertOutboundAllowed('mail');
  return transport;
}

export function mailSwallowed() {
  try {
    assertOutboundAllowed('mail');
  } catch {
    // the refusal is swallowed
  }
  // ruleid: luke-outbound-boundary
  return nodemailer.createTransport({ host: smtp.host });
}

/** A helper outside any boundary builds the client: refused like any other unchecked site. */
export const helperClient = () =>
  // ruleid: luke-outbound-boundary
  new Client({ url: 'ldaps://dc.test' });

export function ldapClient() {
  assertOutboundAllowed('ldap');
  // ok: luke-outbound-boundary
  return new Client({ url: 'ldaps://dc.test' });
}

export function ldapAlias() {
  // ruleid: luke-outbound-boundary
  return new LdapClient({ url: 'ldaps://dc.test' });
}

export async function navPool() {
  assertOutboundAllowed('nav');
  // ok: luke-outbound-boundary
  return new mssql.ConnectionPool({ server: 'nav.test' }).connect();
}

export async function navUnchecked() {
  // ruleid: luke-outbound-boundary
  return mssql.connect({ server: 'nav.test' });
}

export class Storage {
  readonly client: S3Client;
  constructor() {
    assertOutboundAllowed('storage');
    // ok: luke-outbound-boundary
    this.client = new S3Client({});
  }
}

export class StorageUnchecked {
  // ruleid: luke-outbound-boundary
  readonly client = new S3Client({});
}

export function calendarClient() {
  assertOutboundAllowed('google');
  // ok: luke-outbound-boundary
  return google.calendar({ version: 'v3' });
}

export function googleAuthUnchecked() {
  // ruleid: luke-outbound-boundary
  return new google.auth.OAuth2({ clientId: 'id' });
}

// --- luke-outbound-fetch ----------------------------------------------------------------------

export async function direct() {
  // ruleid: luke-outbound-fetch
  return fetch('https://example.test/');
}

export async function throughGlobal() {
  // ruleid: luke-outbound-fetch
  return globalThis.fetch('https://example.test/');
}

export function aliased() {
  // ruleid: luke-outbound-fetch
  const f = fetch;
  return f;
}

export function handedOn(use: (f: typeof fetch) => void) {
  // ruleid: luke-outbound-fetch
  use(fetch);
}

// ruleid: luke-outbound-fetch
import { fetch as undiciFetch } from 'undici';

export async function loadedAtRuntime() {
  // ruleid: luke-outbound-fetch
  const https = await import('node:https');
  return [https, undiciFetch];
}

export async function checked() {
  // ok: luke-outbound-fetch
  return outboundFetch('public-data', 'https://example.test/');
}

// ok: luke-outbound-fetch
export let fetchType: typeof fetch | undefined;

// --- luke-outbound-runtime-load ---------------------------------------------------------------

export async function lateMailer() {
  // ruleid: luke-outbound-runtime-load
  const { createTransport } = await import('nodemailer');
  return createTransport;
}

export async function lateStream() {
  // ok: luke-outbound-runtime-load
  return import('node:stream');
}

// --- luke-outbound-family-literal -------------------------------------------------------------

export async function variableFamily() {
  // ruleid: luke-outbound-family-literal
  return outboundFetch(family, 'https://example.test/');
}

export async function literalFamily() {
  // ok: luke-outbound-family-literal
  return outboundFetch('github', 'https://api.github.test/');
}

// --- luke-outbound-test-seam ------------------------------------------------------------------

export function widen() {
  // ruleid: luke-outbound-test-seam
  resetOutboundPolicyForTests();
}

export function narrow() {
  // ok: luke-outbound-test-seam
  assertOutboundAllowed('mail');
}
