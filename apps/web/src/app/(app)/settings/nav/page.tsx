'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import React, { useEffect, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';

import { APP_CONFIG_DEFAULTS, navConfigSchema, type NavConfigInput } from '@luke/core';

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
import { Switch } from '../../../../components/ui/switch';
import { usePermission } from '../../../../hooks/usePermission';
import { numberInputProps } from '../../../../lib/numberInput';
import { trpc } from '../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../lib/trpcErrorMessages';

/** The port the server reads while none is saved: the registry default. */
const DEFAULT_PORT = Number(APP_CONFIG_DEFAULTS['integrations.nav.port']);

export default function NavSettingsPage() {
  const { can } = usePermission();
  const canUpdate = can('config:update');
  const [testStatus, setTestStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [testMessage, setTestMessage] = useState('');

  const form = useForm<NavConfigInput>({
    resolver: zodResolver(navConfigSchema),
    defaultValues: {
      host: '',
      port: DEFAULT_PORT,
      database: '',
      user: '',
      password: '',
      company: '',
      readOnly: true,
      syncEnabled: false,
    },
  });

  const host = useWatch({ control: form.control, name: 'host' });
  const database = useWatch({ control: form.control, name: 'database' });
  const company = useWatch({ control: form.control, name: 'company' });

  // By prefix: the first page of all configs would miss these keys once there are more than 100 rows.
  const { data: existingConfigs, isPending, error, refetch } = trpc.config.list.useQuery({
    category: 'integrations.nav',
    page: 1,
    pageSize: 100,
  });

  useEffect(() => {
    if (existingConfigs) {
      const configs = existingConfigs.items;
      const find = (key: string) => configs.find(c => c.key === key);

      const host = find('integrations.nav.host');
      const port = find('integrations.nav.port');
      const database = find('integrations.nav.database');
      const user = find('integrations.nav.user');
      const company = find('integrations.nav.company');
      const readOnly = find('integrations.nav.readOnly');
      const syncEnabled = find('integrations.nav.syncEnabled');

      form.reset({
        host: host?.valuePreview || '',
        port: port?.valuePreview ? parseInt(port.valuePreview) : DEFAULT_PORT,
        database: database?.valuePreview || '',
        user: user?.valuePreview || '',
        password: '',
        company: company?.valuePreview || '',
        readOnly: (readOnly?.valuePreview ?? APP_CONFIG_DEFAULTS['integrations.nav.readOnly']) === 'true',
        syncEnabled: (syncEnabled?.valuePreview ?? APP_CONFIG_DEFAULTS['integrations.nav.syncEnabled']) === 'true',
      });
    }
  }, [existingConfigs, form]);

  const { data: passwordState, isPending: passwordPending, error: passwordError, refetch: refetchPassword } =
    trpc.integrations.nav.getPasswordState.useQuery();
  const hasPassword = passwordState?.hasPassword;
  const utils = trpc.useUtils();
  const saveConfigMutation = trpc.integrations.nav.saveConfig.useMutation({
    onSuccess: data => {
      // The cached rows predate the save: coming back to the page must not refill the old values.
      void utils.config.invalidate();
      void utils.integrations.nav.getPasswordState.invalidate();
      setTestStatus('idle');
      setTestMessage('');
      if (data.connectionChanged) {
        toast.warning('Configurazione salvata — connessione cambiata', {
          description:
            'I parametri di connessione sono cambiati. Verifica i filtri di sync in Admin › Sincronizzazione NAV.',
        });
      } else {
        toast.success('Configurazione NAV salvata con successo');
      }
    },
    onError: error => {
      toast.error('Errore durante il salvataggio', { description: getTrpcErrorMessage(error) });
    },
  });

  const testConnectionMutation = trpc.integrations.nav.testConnection.useMutation({
    onSuccess: data => {
      setTestStatus('success');
      setTestMessage(data.message);
      toast.success('Connessione riuscita');
    },
    onError: error => {
      setTestStatus('error');
      const message = getTrpcErrorMessage(error);
      setTestMessage(message);
      toast.error('Test fallito', { description: message });
    },
  });

  const onSubmit = (data: NavConfigInput) => {
    const { password, ...rest } = data;
    const payload = !password || password.trim() === '' ? rest : data;
    saveConfigMutation.mutate(payload as NavConfigInput);
  };

  const handleTestConnection = () => {
    setTestStatus('idle');
    setTestMessage('');
    testConnectionMutation.mutate();
  };

  return (
    <SettingsFormShell
      title="Configurazione Microsoft NAV"
      description="Gestisci la connessione a Microsoft Dynamics NAV tramite SQL Server"
      isPending={isPending || passwordPending}
      error={error ?? passwordError}
      hasData={!!existingConfigs && !!passwordState}
      onRetry={() => {
        void refetch();
        void refetchPassword();
      }}
    >
      <SectionCard
        title="Connessione SQL Server"
        description="Parametri di accesso al database NAV"
      >
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
            <KeyValueGrid cols={2}>
              {/* Host */}
              <FormField
                control={form.control}
                name="host"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      Host <span className="text-red-500">*</span>
                    </FormLabel>
                    <FormControl>
                      <Input placeholder="es. 192.168.1.32" {...field} />
                    </FormControl>
                    <FormDescription>Indirizzo IP o hostname del server SQL</FormDescription>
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
                        placeholder={APP_CONFIG_DEFAULTS['integrations.nav.port']}
                        {...field}
                        {...numberInputProps(field.value, field.onChange)}
                      />
                    </FormControl>
                    <FormDescription>Porta SQL Server (default: {DEFAULT_PORT})</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />

              {/* Database */}
              <FormField
                control={form.control}
                name="database"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      Database <span className="text-red-500">*</span>
                    </FormLabel>
                    <FormControl>
                      <Input placeholder="es. NAV_DATABASE" {...field} />
                    </FormControl>
                    <FormDescription>Nome del database NAV su SQL Server</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="user"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      Utente SQL <span className="text-red-500">*</span>
                    </FormLabel>
                    <FormControl>
                      <Input placeholder="es. nav_user" {...field} />
                    </FormControl>
                    <FormDescription>Utente per l&apos;autenticazione SQL Server</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </KeyValueGrid>

            {/* Password */}
            <FormField
              control={form.control}
              name="password"
              render={({ field }) => (
                <SensitiveField
                  label={
                    <>
                      Password SQL{' '}
                      {passwordState && !hasPassword && !passwordState.passwordUnreadable && <span className="text-red-500">*</span>}
                    </>
                  }
                  hasValue={hasPassword}
                  unreadable={passwordState?.passwordUnreadable}
                  placeholder="Password utente SQL Server"
                  field={field}
                />
              )}
            />

            {/* Company */}
            <FormField
              control={form.control}
              name="company"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    Company NAV <span className="text-red-500">*</span>
                  </FormLabel>
                  <FormControl>
                    <Input placeholder="es. MYCOMPANY" {...field} />
                  </FormControl>
                  <FormDescription>Prefisso tabelle NAV (es. MYCOMPANY$Item)</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="readOnly"
              render={({ field }) => (
                <FormItem className="flex items-center justify-between rounded-lg border p-4">
                  <div className="space-y-0.5">
                    <FormLabel>Modalità sola lettura</FormLabel>
                    <FormDescription>
                      Se attivo, la connessione SQL Server usa <code className="rounded bg-muted px-1 py-0.5 text-xs">ApplicationIntent=ReadOnly</code> (ottimale con SQL Server AG).
                    </FormDescription>
                  </div>
                  <FormControl>
                    <Switch
                      checked={field.value}
                      onCheckedChange={field.onChange}
                      disabled={!canUpdate}
                    />
                  </FormControl>
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="syncEnabled"
              render={({ field }) => (
                <FormItem className="flex items-center justify-between rounded-lg border p-4">
                  <div className="space-y-0.5">
                    <FormLabel>Sincronizzazione abilitata</FormLabel>
                    <FormDescription>
                      Abilita globalmente la replica NAV → database locale. Disabilita per mettere in pausa tutti i sync senza modificare gli altri parametri.
                    </FormDescription>
                  </div>
                  <FormControl>
                    <Switch
                      checked={field.value}
                      onCheckedChange={field.onChange}
                      disabled={!canUpdate}
                    />
                  </FormControl>
                </FormItem>
              )}
            />

            <div className="flex justify-end space-x-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => form.reset()}
                disabled={saveConfigMutation.isPending || !canUpdate}
              >
                Reset
              </Button>
              <Button
                type="submit"
                disabled={saveConfigMutation.isPending || !canUpdate}
              >
                {saveConfigMutation.isPending ? 'Salvataggio...' : 'Salva Configurazione'}
              </Button>
            </div>
          </form>
        </Form>
      </SectionCard>

      <SectionCard
        title="Test Connessione"
        description="Verifica autenticazione SQL Server, accesso al database e nome Company"
      >
        <div className="space-y-4">
          <SettingsActions
            onTest={handleTestConnection}
            isTesting={testConnectionMutation.isPending}
            disabled={
              testConnectionMutation.isPending || !host || !canUpdate
            }
          />
          <p className="text-sm text-muted-foreground">
            Il test apre una connessione reale a SQL Server e verifica: credenziali, database{' '}
            <code className="rounded bg-muted px-1 py-0.5">{database || '…'}</code>{' '}
            e tabella{' '}
            <code className="rounded bg-muted px-1 py-0.5">
              {company ? `[${company}$Vendor]` : '[COMPANY$Vendor]'}
            </code>
            . Salva la configurazione prima di testare.
          </p>
          <TestStatusBanner status={testStatus} message={testMessage} />
        </div>
      </SectionCard>
    </SettingsFormShell>
  );
}
