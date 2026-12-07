'use client';

import type { RouterOutputs } from '@luke/api';

import { SectionCard } from '../../../../components/SectionCard';
import { useFormatDate } from '../../../../hooks/useFormatDate';

type CleanupReport = NonNullable<RouterOutputs['integrations']['google']['getCleanupReport']>;
type ReportList = Exclude<keyof CleanupReport, 'checkedAt'>;

/** The report's lists, in the order shown, each with what it means for the administrator. */
const SECTIONS: { key: ReportList; title: string; description: string }[] = [
  {
    key: 'forgedTokens',
    title: 'Calendari con il token di Luke ma di un altro proprietario',
    description: 'Non sono di Luke anche se lo dichiarano: Luke non li adotta e non li elimina.',
  },
  {
    key: 'boundNotOwned',
    title: 'Calendari collegati che Luke non possiede',
    description: 'Luke ci scrive gli eventi, ma il proprietario è un altro account.',
  },
  {
    key: 'bindingsNotListed',
    title: 'Collegamenti a calendari non trovati',
    description: "Il calendario collegato risponde, ma non è tra quelli di cui l'account di Luke è proprietario: Luke non lo tocca.",
  },
  {
    key: 'bindingsGone',
    title: 'Collegamenti a calendari spariti',
    description: 'Il calendario non risponde più (eliminato, o di un altro account): Luke lo ricrea se lo trova sparito anche al controllo successivo.',
  },
  {
    key: 'mappedUnbound',
    title: 'Calendari non più collegati con copie di eventi',
    description: 'Copie di eventi registrate in calendari che nessuna funzione usa più.',
  },
  {
    key: 'legacyOrphans',
    title: "Calendari creati prima dell'aggiornamento e non collegati",
    description: 'Luke li ha creati, ma non li elimina da solo: sono solo segnalati.',
  },
];

/**
 * What the last calendar GC found and left unchanged (ADR-054, #110), one list per kind with the
 * calendars' names and Google ids. A line when nothing was found; nothing before the first check.
 */
export function GoogleCleanupReport({ report }: { report: CleanupReport | null }) {
  const fmt = useFormatDate();
  if (!report) return null;
  const found = SECTIONS.filter(section => report[section.key].length > 0);

  return (
    <SectionCard title="Pulizia dei calendari" description={`Ultimo controllo: ${fmt.dateTime(report.checkedAt)}`}>
      {found.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nessuna anomalia trovata.</p>
      ) : (
        <div className="space-y-4">
          {found.map(section => (
            <section key={section.key} className="space-y-1 text-sm">
              <h4 className="font-medium">
                {section.title} ({report[section.key].length})
              </h4>
              <p className="text-muted-foreground">{section.description}</p>
              <ul className="space-y-1">
                {/* Two bindings can name one calendar: the index keeps the keys apart. */}
                {report[section.key].map((calendar, index) => (
                  <li key={`${calendar.googleCalendarId}:${index}`} className="break-all">
                    {calendar.label && <span>{calendar.label} · </span>}
                    <span className="font-mono text-xs text-muted-foreground">{calendar.googleCalendarId}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </SectionCard>
  );
}
