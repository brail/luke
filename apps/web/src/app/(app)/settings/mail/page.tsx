'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import React, { useEffect, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';

import { APP_CONFIG_DEFAULTS, mailSmtpConfigSchema, type MailSmtpConfigInput } from '@luke/core';

import { SectionCard } from '../../../../components/SectionCard';
import { KeyValueGrid } from '../../../../components/settings/KeyValueGrid';
import { SensitiveField } from '../../../../components/settings/SensitiveField';
import { SettingsActions } from '../../../../components/settings/SettingsActions';
import { SettingsFormShell } from '../../../../components/settings/SettingsFormShell';
import { TestStatusBanner } from '../../../../components/settings/TestStatusBanner';
import { Button } from '../../../../components/ui/button';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '../../../../components/ui/form';
import { Input } from '../../../../components/ui/input';
import { Label } from '../../../../components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../../components/ui/select';
import { usePermission } from '../../../../hooks/usePermission';
import { numberInputProps } from '../../../../lib/numberInput';
import { trpc } from '../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../lib/trpcErrorMessages';

/** The port the server reads while none is saved: the registry default. */
const DEFAULT_PORT = Number(APP_CONFIG_DEFAULTS['smtp.port']);

export default function MailPage() {
  const { can } = usePermission();
  const canUpdate = can('config:update');
  const [testStatus, setTestStatus] = useState<'idle' | 'success' | 'error'>(
    'idle'
  );
  const [testMessage, setTestMessage] = useState<string>('');
  const [testEmail, setTestEmail] = useState('');

  // Form with react-hook-form and Zod validation
  const form = useForm<MailSmtpConfigInput>({
    resolver: zodResolver(mailSmtpConfigSchema),
    defaultValues: {
      host: '',
      port: DEFAULT_PORT,
      secure: false,
      user: '',
      pass: '',
      from: '',
      baseUrl: process.env.NEXT_PUBLIC_FRONTEND_URL || '',
    },
  });

  const host = useWatch({ control: form.control, name: 'host' });
  const from = useWatch({ control: form.control, name: 'from' });

  // Load the existing configuration
  // The SMTP keys by prefix (the first page of all configs would miss them once there are more than
  // 100 rows), plus the base URL the mail links use.
  const { data: existingConfigs, isPending: smtpPending, error: smtpError, refetch: refetchSmtp } = trpc.config.list.useQuery({
    category: 'smtp',
    page: 1,
    pageSize: 100,
  });
  const { data: baseUrlConfig, isPending: baseUrlPending, error: baseUrlError, refetch: refetchBaseUrl } = trpc.config.getMultiple.useQuery({
    keys: ['app.baseUrl'],
  });

  const baseUrlEncrypted = !!baseUrlConfig?.[0]?.isEncrypted;

  useEffect(() => {
    if (existingConfigs) {
      const configs = existingConfigs.items;
      const smtpHost = configs.find(c => c.key === 'smtp.host');
      const smtpPort = configs.find(c => c.key === 'smtp.port');
      const smtpSecure = configs.find(c => c.key === 'smtp.secure');
      const smtpUser = configs.find(c => c.key === 'smtp.user');
      const smtpFrom = configs.find(c => c.key === 'smtp.from');

      form.reset({
        host: smtpHost?.valuePreview || '',
        port: smtpPort?.valuePreview ? parseInt(smtpPort.valuePreview) : DEFAULT_PORT,
        secure: smtpSecure?.valuePreview === 'true',
        user: smtpUser?.valuePreview || '',
        pass: '',
        from: smtpFrom?.valuePreview || '',
        // A base URL not stored, or not read, keeps the deployment's own address; one stored
        // encrypted cannot be shown, and the empty field keeps it on save.
        baseUrl: baseUrlEncrypted ? '' : baseUrlConfig?.[0]?.value || process.env.NEXT_PUBLIC_FRONTEND_URL || '',
      });
    }
  }, [existingConfigs, baseUrlConfig, baseUrlEncrypted, form]);

  const { data: passwordState, isPending: passwordPending, error: passwordError, refetch: refetchPassword } =
    trpc.integrations.mail.getPasswordState.useQuery();
  const hasPassword = passwordState?.hasPassword;
  const utils = trpc.useUtils();
  const saveConfigMutation = trpc.integrations.mail.saveConfig.useMutation({
    onSuccess: () => {
      // The cached rows predate the save: coming back to the page must not refill the old values.
      void utils.config.invalidate();
      void utils.integrations.mail.getPasswordState.invalidate();
      toast.success('Configurazione SMTP salvata con successo');
      setTestStatus('idle');
      setTestMessage('');
    },
    onError: error => {
      toast.error('Errore durante il salvataggio', {
        description: getTrpcErrorMessage(error),
      });
    },
  });

  const testMailMutation = trpc.integrations.mail.test.useMutation({
    onSuccess: data => {
      setTestStatus('success');
      setTestMessage(
        data.sentTo
          ? `Email di test inviata a ${data.sentTo}. Controlla la casella di posta.`
          : data.message
      );
      toast.success('Test riuscito');
      setTestEmail('');
    },
    onError: error => {
      setTestStatus('error');
      const message = getTrpcErrorMessage(error);
      setTestMessage(message);
      toast.error('Test fallito', {
        description: message,
      });
    },
  });

  const onSubmit = (data: MailSmtpConfigInput) => {
    // Empty keeps only a base URL the page cannot show, one stored encrypted; the server refuses it too.
    if (!data.baseUrl && !baseUrlEncrypted) {
      form.setError('baseUrl', { message: 'URL valido richiesto' });
      return;
    }
    // If the password is empty and already configured, leave it out of the payload
    const { pass, ...payloadWithoutPassword } = data;
    const payload = !pass || pass.trim() === '' ? payloadWithoutPassword : data;

    saveConfigMutation.mutate(payload);
  };

  const handleTestMail = () => {
    setTestStatus('idle');
    setTestMessage('');

    const trimmedEmail = testEmail.trim();
    testMailMutation.mutate(
      trimmedEmail ? { testEmail: trimmedEmail } : { testEmail: undefined }
    );
  };

  return (
    <SettingsFormShell
      title="Configurazione Mail"
      description="Gestisci l'integrazione SMTP per l'invio delle email transazionali (reset password, verifica email)"
      isPending={smtpPending || baseUrlPending || passwordPending}
      // Both: the form saves `app.baseUrl` too, and a fallback written over an unread value would
      // replace the address of every password-reset and verification link.
      error={smtpError ?? baseUrlError ?? passwordError}
      hasData={!!existingConfigs && !!baseUrlConfig && !!passwordState}
      onRetry={() => {
        void refetchSmtp();
        void refetchBaseUrl();
        void refetchPassword();
      }}
    >
      <SectionCard
        title="Parametri SMTP"
        description="Configura il server SMTP per l'invio delle email"
      >
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
            <KeyValueGrid cols={2}>
              {/* Host SMTP */}
              <FormField
                control={form.control}
                name="host"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      Host SMTP <span className="text-red-500">*</span>
                    </FormLabel>
                    <FormControl>
                      <Input placeholder="es. smtp.gmail.com" {...field} />
                    </FormControl>
                    <FormDescription>
                      Server SMTP per l&apos;invio email
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="port"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      Porta <span className="text-red-500">*</span>
                    </FormLabel>
                    <FormControl>
                      <Input
                        type="number"
                        placeholder={APP_CONFIG_DEFAULTS['smtp.port']}
                        {...field}
                        {...numberInputProps(field.value, field.onChange)}
                      />
                    </FormControl>
                    <FormDescription>
                      587 (STARTTLS) o 465 (SSL/TLS)
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="secure"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      Tipo Connessione <span className="text-red-500">*</span>
                    </FormLabel>
                    <Select
                      value={field.value ? 'true' : 'false'}
                      onValueChange={value => field.onChange(value === 'true')}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="false">
                          STARTTLS (porta 587)
                        </SelectItem>
                        <SelectItem value="true">
                          SSL/TLS (porta 465)
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <FormDescription>
                      STARTTLS è raccomandato per Gmail
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />

              {/* User SMTP */}
              <FormField
                control={form.control}
                name="user"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      Email/User SMTP <span className="text-red-500">*</span>
                    </FormLabel>
                    <FormControl>
                      <Input
                        type="email"
                        placeholder="noreply@example.com"
                        {...field}
                      />
                    </FormControl>
                    <FormDescription>
                      Account email per autenticazione SMTP
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </KeyValueGrid>

            {/* Password SMTP */}
            <FormField
              control={form.control}
              name="pass"
              render={({ field }) => (
                <SensitiveField
                  label={
                    <>
                      Password SMTP{' '}
                      {passwordState && !hasPassword && !passwordState.passwordUnreadable && <span className="text-red-500">*</span>}
                    </>
                  }
                  description={
                    hasPassword
                      ? undefined
                      : 'Per Gmail: usa App Password (non la password normale)'
                  }
                  hasValue={hasPassword}
                  unreadable={passwordState?.passwordUnreadable}
                  placeholder="App Password o password account"
                  field={field}
                />
              )}
            />

            {/* From Email */}
            <FormField
              control={form.control}
              name="from"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    Indirizzo Mittente (From){' '}
                    <span className="text-red-500">*</span>
                  </FormLabel>
                  <FormControl>
                    <Input
                      type="text"
                      placeholder='es. noreply@example.com oppure Luke <noreply@example.com>'
                      {...field}
                    />
                  </FormControl>
                  <FormDescription>
                    Indirizzo email che apparirà come mittente delle email
                    transazionali
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            {/* Base URL */}
            <FormField
              control={form.control}
              name="baseUrl"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    URL Base Applicazione{' '}
                    <span className="text-red-500">*</span>
                  </FormLabel>
                  <FormControl>
                    <Input
                      type="url"
                      placeholder="https://luke.example.com"
                      {...field}
                    />
                  </FormControl>
                  <FormDescription>
                    URL base per i link nelle email (reset password, verifica
                    email).
                    {baseUrlEncrypted &&
                      ' Il valore salvato è cifrato e qui non si vede: lascia il campo vuoto per mantenerlo, un nuovo valore viene salvato in chiaro.'}
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            {/* Notes for common providers */}
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-800 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-300">
              <h4 className="mb-2 font-semibold">
                ℹ️ Configurazione provider comuni
              </h4>
              <ul className="list-inside list-disc space-y-1">
                <li>
                  <strong>Google Workspace/Gmail:</strong> Host: smtp.gmail.com,
                  Porta: 587, STARTTLS. Usa <strong>App Password</strong>{' '}
                  (richiede 2FA attiva)
                </li>
                <li>
                  <strong>Microsoft 365/Outlook:</strong> Host:
                  smtp.office365.com, Porta: 587, STARTTLS
                </li>
                <li>
                  <strong>SendGrid:</strong> Host: smtp.sendgrid.net, Porta:
                  587, STARTTLS. User: &quot;apikey&quot;, Pass: tua_api_key
                </li>
                <li>
                  <strong>Amazon SES:</strong> Host:
                  email-smtp.[region].amazonaws.com, Porta: 587, STARTTLS. Usa
                  SMTP credentials di IAM
                </li>
              </ul>
            </div>

            {/* Action buttons */}
            <div className="flex justify-end space-x-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => form.reset()}
                disabled={
                  saveConfigMutation.isPending ||
                  testMailMutation.isPending ||
                  !canUpdate
                }
              >
                Reset
              </Button>
              <Button
                type="submit"
                disabled={
                  saveConfigMutation.isPending ||
                  testMailMutation.isPending ||
                  !canUpdate
                }
              >
                {saveConfigMutation.isPending
                  ? 'Salvataggio...'
                  : 'Salva Configurazione'}
              </Button>
            </div>
          </form>
        </Form>
      </SectionCard>

      {/* Test Email */}
      <SectionCard
        title="Test Connessione SMTP"
        description="Invia un'email di test per verificare la configurazione"
      >
        <div className="space-y-4">
          <div className="flex items-end gap-3">
            <div className="flex-1 space-y-2">
              <Label htmlFor="test-email">Email Destinatario (opzionale)</Label>
              <Input
                id="test-email"
                type="email"
                value={testEmail}
                onChange={e => setTestEmail(e.target.value)}
                placeholder={from || 'Destinatario email di test'}
                disabled={
                  testMailMutation.isPending ||
                  !host ||
                  !canUpdate
                }
              />
            </div>
            <SettingsActions
              onTest={handleTestMail}
              isTesting={testMailMutation.isPending}
              disabled={
                testMailMutation.isPending || !host || !canUpdate
              }
            />
          </div>

          <p className="text-sm text-muted-foreground">
            Se lasciato vuoto, l&apos;email di test verrà inviata
            all&apos;indirizzo mittente configurato (
            <code className="rounded bg-muted px-1 py-0.5">
              {from || '(non configurato)'}
            </code>
            )
          </p>

          {/* Test result */}
          <TestStatusBanner status={testStatus} message={testMessage} />
        </div>
      </SectionCard>
    </SettingsFormShell>
  );
}
