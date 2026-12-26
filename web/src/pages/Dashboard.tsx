import { MessageHistory } from '../components/MessageHistory';
import { useOperations } from './Operations';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, ChevronRight, Clapperboard, Film, Inbox, LifeBuoy, MessageSquare, RefreshCw, Tv, Users, UserPlus, Wrench, Clock3, Trash2, CircleCheck } from 'lucide-react';
import { useState } from 'react';
import { api, queryClient, type BotRequest, type DisruptionState, type Overview } from '../api';
import { WA_STATE } from '../components/Layout';
import { RequestStatus } from '../components/RequestStatus';
import { ActivityList } from './Activity';
import {
  Avatar,
  Badge,
  Button,
  Card,
  Dot,
  EmptyState,
  ErrorBox,
  KeyValue,
  Loading,
  PageHeader,
  RelTime,
  RuntimeChip,
  Select,
  Textarea,
  fmtDuration,
  fmtNum,
  fmtTokens,
  parseDate,
  toast,
  toastError,
  useNow,
} from '../components/ui';
import { Link } from '../router';

const SERVICE_NAMES: Record<string, string> = { jellyfin: 'Jellyfin', plex: 'Plex', silo: 'Silo', seerr: 'Jellyseerr', ombi: 'Ombi', sonarr: 'Sonarr', radarr: 'Radarr' };

interface NowPlaying {
  sessions: { server: string; user?: string; userId?: number; title?: string; device?: string; method?: string; paused?: boolean }[];
  errors: string[];
}

const SERVICE_LABEL = (s: string) => SERVICE_NAMES[s] ?? s;

function MaintenanceCard() {
  const q = useQuery({ queryKey: ['maintenance'], queryFn: () => api<DisruptionState>('/maintenance'), refetchInterval: 60_000 });
  const [message, setMessage] = useState('');
  const [hours, setHours] = useState('');
  const save = useMutation({
    mutationFn: (b: { message: string | null; hours?: number }) => api<DisruptionState & { notified?: number }>('/maintenance', { method: 'PUT', body: b }),
    onSuccess: (r) => {
      queryClient.setQueryData(['maintenance'], r);
      setMessage('');
      setHours('');
      toast(r.maintenance ? 'Wartungshinweis ist aktiv' : `Wartungshinweis aufgehoben${r.notified ? ` – ${r.notified} Nutzer haben eine Entwarnung bekommen` : ''}`);
    },
    onError: toastError,
  });
  const m = q.data?.maintenance;
  const o = q.data?.outage;
  return (
    <Card title="Störungen & Wartung">
      {q.isPending ? (
        <Loading />
      ) : (
        <div className="space-y-3 text-[13px]">
          {o ? (
            <div className="flex items-start gap-2.5 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-danger">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>
                <strong>{o.services.map(SERVICE_LABEL).join(' und ')}</strong> nicht erreichbar (erkannt <RelTime value={o.since} />). Nutzer bekommen automatisch einen Hinweis.
              </span>
            </div>
          ) : (
            <p className="flex items-center gap-2 text-fg-2">
              <Dot tone={q.data?.detection ? 'ok' : 'neutral'} />
              {q.data?.detection ? 'Keine Störung erkannt' : 'Automatische Erkennung ist aus'}
            </p>
          )}
          {m ? (
            <div className="space-y-2">
              <div className="rounded-lg border border-warn/30 bg-warn-soft px-3 py-2 text-warn">
                <div className="flex items-center gap-1.5 font-medium">
                  <Wrench className="size-3.5" /> Wartungshinweis aktiv
                </div>
                <p className="mt-1 whitespace-pre-wrap text-fg">{m.message}</p>
                <p className="mt-1 text-xs text-fg-3">
                  gesetzt <RelTime value={m.since} />
                  {m.until && (
                    <>
                      {' '}
                      · endet <RelTime value={m.until} />
                    </>
                  )}
                </p>
              </div>
              <Button size="sm" loading={save.isPending} onClick={() => save.mutate({ message: null })}>
                Aufheben & Entwarnung senden
              </Button>
            </div>
          ) : (
            <div className="space-y-2">
              <Textarea rows={2} value={message} maxLength={500} onChange={(e) => setMessage(e.target.value)} placeholder="z. B. Server-Umbau heute Abend, bis ca. 22 Uhr kann es haken." />
              <div className="flex flex-wrap gap-2">
                <Select value={hours} onChange={(e) => setHours(e.target.value)} className="min-w-44 flex-1">
                  <option value="">bis ich ihn aufhebe</option>
                  <option value="1">für 1 Stunde</option>
                  <option value="3">für 3 Stunden</option>
                  <option value="12">für 12 Stunden</option>
                  <option value="24">für 1 Tag</option>
                </Select>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!message.trim()}
                  loading={save.isPending}
                  icon={<Wrench className="size-3.5" />}
                  onClick={() => save.mutate({ message: message.trim(), ...(hours ? { hours: Number(hours) } : {}) })}
                >
                  Aktivieren
                </Button>
              </div>
              <p className="text-xs text-fg-3">Wer schreibt, bekommt den Hinweis (höchstens alle 2 Stunden) und eine Entwarnung, wenn du ihn aufhebst.</p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

/** pingAll reports "ok" or "ok (v10.10.3)" when the service tells its version, otherwise "FEHLER: …". */
const serviceOk = (s: string) => s === 'ok' || s.startsWith('ok (');
const serviceVersion = (s: string) => s.match(/^ok \((v[^)]+)\)/)?.[1];

function ServicesCard() {
  const q = useQuery({ queryKey: ['services'], queryFn: () => api<Record<string, string>>('/services'), refetchInterval: 60_000 });
  const refresh = useMutation({
    mutationFn: () => api<Record<string, string>>('/services?refresh=1'),
    onSuccess: (data) => {
      queryClient.setQueryData(['services'], data);
      const allOk = Object.values(data).every(serviceOk);
      toast(allOk ? 'Alle Dienste erreichbar' : 'Mindestens ein Dienst hat ein Problem', allOk ? 'ok' : 'danger');
    },
    onError: toastError,
  });
  const entries = Object.entries(q.data ?? {});
  return (
    <Card
      title="Dienste"
      actions={
        <Button size="sm" variant="ghost" loading={refresh.isPending} icon={<RefreshCw className="size-3.5" />} onClick={() => refresh.mutate()}>
          Prüfen
        </Button>
      }
    >
      {q.isPending ? (
        <Loading />
      ) : q.isError ? <ErrorBox error={q.error} /> : entries.length === 0 ? (
        <EmptyState title="Keine Dienste eingerichtet">
          <Link to="/settings?group=jellyfin" className="text-accent-text underline">
            Jellyfin, Plex, Silo, Seerr & Co. verbinden
          </Link>
        </EmptyState>
      ) : (
        <ul className="space-y-4">
          {entries.map(([name, status]) => (
            <li key={name} className="flex items-center gap-2.5 text-[13px]">
              <Dot tone={serviceOk(status) ? 'ok' : 'danger'} />
              <span className="font-medium">{SERVICE_NAMES[name] ?? name}</span>
              <span className="ml-auto truncate text-xs text-fg-3" title={status}>
                {serviceOk(status) ? ['Erreichbar', serviceVersion(status)].filter(Boolean).join(' · ') : status}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function NowPlayingCard() {
  const q = useQuery({ queryKey: ['now-playing'], queryFn: () => api<NowPlaying>('/now-playing'), refetchInterval: 30_000 });
  const sessions = q.data?.sessions ?? [];
  return (
    <Card title={`Läuft gerade${sessions.length ? ` (${sessions.length})` : ''}`} padded={false}>
      {q.isPending ? (
        <Loading />
      ) : q.isError ? <ErrorBox error={q.error} /> : sessions.length === 0 ? (
        <EmptyState icon={<Clapperboard className="size-6" />} title="Niemand schaut gerade">
          {q.data?.errors.map((e) => (
            <span key={e} className="block text-danger">
              {e}
            </span>
          ))}
        </EmptyState>
      ) : (
        <ul className="divide-y divide-line">
          {sessions.map((s, i) => (
            <li key={i} className="flex items-start gap-3 px-4 py-2.5">
              <Clapperboard className="mt-0.5 size-4 shrink-0 text-fg-3" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13px] font-medium">{s.title ?? '?'}</p>
                <p className="truncate text-xs text-fg-3">
                  {s.userId ? (
                    <Link to={`/users/${s.userId}`} className="text-accent-text hover:underline">
                      {s.user}
                    </Link>
                  ) : (
                    s.user
                  )}
                  {s.device ? ` · ${s.device}` : ''}
                </p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <Badge>{s.server}</Badge>
                {s.method && <span className="text-[11px] text-fg-3">{s.method}</span>}
                {s.paused && <Badge tone="warn">Pausiert</Badge>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}


function More({to}:{to:string}) {
  return <Link to={to} className="flex items-center gap-1 text-[13px] font-medium text-accent-text hover:underline">Alle anzeigen <ArrowRight className="size-3.5"/></Link>;
}

function ActionQueue() {
  const q = useOperations();
  if (q.isError) return <ErrorBox error={q.error}/>;
  if (!q.data) return <Loading/>;
  const { tasks, deliveries, jobs, audit, failedDeliveries, lastBackup } = q.data;
  const latestFailed = deliveries.find(d => d.status === 'failed');
  const retrying = deliveries.some(d => d.status === 'retry' && d.attempts > 0);
  const errors = jobs.filter(j=>j.history[0]?.ok === false).length;
  const items: {label: string; link: string; delivery?: typeof latestFailed}[] = [
    ...(failedDeliveries ? [{label:failedDeliveries === 1 ? '1 WhatsApp-Nachricht fehlgeschlagen' :
      failedDeliveries+' WhatsApp-Nachrichten fehlgeschlagen',link:'/operations?tab=Versand',delivery:latestFailed}] : []),
    ...(retrying ? [{label:'WhatsApp-Versand wird wiederholt',link:'/operations?tab=Versand'}] : []),
    ...(errors ? [{label:errors+' fehlgeschlagene Aufgaben',link:'/operations?tab=Zeitplan'}] : []),
    ...tasks.filter(t=>t.link.startsWith('/tickets')),
    ...tasks.filter(t=>!t.link.startsWith('/tickets')),
    ...(audit?.count ? [{label:audit.count+' Hinweise zur Mediathek',link:'/operations'}] : []),
  ];
  return <Card title={'Offene Aufgaben ('+items.length+')'} actions={<More to="/operations"/>} padded={false}>
    {!items.length && <div className="flex items-center gap-2 p-5 text-fg-2"><CircleCheck className="size-4 text-ok"/>Alles erledigt</div>}
    {items.slice(0,5).map(({link,label,delivery},i)=>{
      const [Icon, kind, color] = link.startsWith('/tickets') ? [LifeBuoy,'Eskaliert','text-danger'] as const
        : link.startsWith('/users') ? [UserPlus,'Freigabe','text-info'] as const
        : link.startsWith('/requests') ? [Clock3,'Überfällig','text-warn'] as const
        : link==='/console' ? [Trash2,'Löschfreigabe','text-warn'] as const
        : [AlertTriangle,'Prüfen','text-danger'] as const;
      return <Link key={i} to={link} className="flex min-h-13 items-center gap-3 border-b border-line px-5 py-3 last:border-0 hover:bg-surface-2">
        <Icon className={'size-4 shrink-0 '+color}/>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 font-medium" title={label}>{label.replace(/^(Freischaltung|Überfällig|Löschfreigabe) · /,'')}</span>
          {delivery && <span className="mt-1 block text-xs text-fg-3">
            Nachricht #{delivery.id} · Nutzer #{delivery.user_id} · <RelTime value={new Date(delivery.updated).toISOString()}/>
          </span>}
        </span>
        <span className={'text-xs font-medium '+color}>{kind}</span>
        <ChevronRight className="size-4 shrink-0 text-fg-3"/>
      </Link>;
    })}
    <Link to="/operations?tab=Sicherungen" className="flex items-center justify-between gap-2 px-5 py-3 text-xs text-fg-2 hover:bg-surface-2">
      <span>Letzte Sicherung</span>
      {lastBackup ? <time dateTime={lastBackup} className={Date.now() - Date.parse(lastBackup) > 36 * 3600000 ? 'text-warn' : ''}
        >{new Date(lastBackup).toLocaleString('de-DE',{dateStyle:'short',timeStyle:'short'})}</time>
        : <span className="text-warn">Keine gültige Sicherung</span>}
    </Link>
  </Card>;
}

function Requests() {
  const q = useQuery({queryKey:['requests'],queryFn:()=>api<BotRequest[]>('/requests')});
  return <Card title="Letzte Anfragen" actions={<More to="/requests"/>} padded={false}>
    {q.isPending ? <Loading/> : q.isError ? <ErrorBox error={q.error}/> : !q.data.length ? <EmptyState title="Noch keine Anfragen"/> :
      q.data.slice(0,4).map(r=>{
        const Icon = r.media_type==='movie' ? Film : Tv;
        return <Link key={r.id} to={'/requests?q='+encodeURIComponent(r.title)} className="flex items-center gap-3 border-b border-line px-5 py-3 last:border-0 hover:bg-surface-2">
          <Icon className="size-4 shrink-0 text-fg-3"/>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{r.title}</p>
            <p className="truncate text-xs text-fg-3">{r.user_name ?? 'Nutzer #'+r.user_id} · <RelTime value={r.created_at}/></p>
          </div>
          <RequestStatus request={r} />
        </Link>;
      })}
  </Card>;
}

export function Dashboard() {
  const q = useQuery({ queryKey: ['overview'], queryFn: () => api<Overview>('/overview'), refetchInterval: 60_000 });
  const now = useNow();
  const poll = useMutation({
    mutationFn: () => api('/poll/availability', { body: {} }),
    onSuccess: () => toast('Anfragen abgeglichen'),
    onError: toastError,
    onSettled: () => Promise.all(['overview','operations','requests'].map(key => queryClient.invalidateQueries({queryKey:[key]}))),
  });
  if (q.isPending) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const o = q.data;
  const wa = WA_STATE[o.bot.whatsapp.state] ?? WA_STATE.starting;
  const metrics = [
    {label:'Eingang heute', value:o.messages.today, icon:MessageSquare, to:'/', hint:fmtNum(o.messages.week)+' in 7 Tagen'},
    {label:'Aktive Nutzer', value:o.users.active, icon:Users, to:'/users?filter=active', hint:o.users.pending+' warten auf Freigabe'},
    {label:'Offene Tickets', value:o.tickets.active, icon:LifeBuoy, to:'/tickets', hint:(o.tickets.escalated ?? 0)+' eskaliert'},
    {label:'Offene Anfragen', value:o.requests.pending, icon:Inbox, to:'/requests?filter=waiting', hint:o.requests.week+' neue in 7 Tagen'},
  ];
  return <>
    <PageHeader title="Übersicht" subtitle={new Date(now).toLocaleDateString('de-DE',{ weekday:'long', day:'numeric', month:'long', year:'numeric' })}
      actions={<Button icon={<RefreshCw className="size-4"/>} loading={poll.isPending} onClick={()=>poll.mutate()}>Anfragen prüfen</Button>} />
      {(o.bot.whatsapp.state !== 'open' || o.bot.adminNumbers === 0) && (
        <div className="mb-5 space-y-2">
          {o.bot.whatsapp.state !== 'open' && (
            <Link to="/whatsapp" className="flex items-center gap-3 rounded-xl border border-warn/30 bg-warn-soft px-4 py-3 text-[13px] text-warn hover:opacity-90">
              <AlertTriangle className="size-4 shrink-0" />
              <span>
                WhatsApp: <strong>{wa.label}</strong>. Der Bot kann gerade keine Nachrichten empfangen.{o.bot.whatsapp.state === 'qr' && ' Jetzt QR-Code scannen →'}
              </span>
            </Link>
          )}
          {o.bot.adminNumbers === 0 && (
            <Link to="/settings?group=general" className="flex items-center gap-3 rounded-xl border border-danger/30 bg-danger-soft px-4 py-3 text-[13px] text-danger hover:opacity-90">
              <AlertTriangle className="size-4 shrink-0" />
              <span>Keine Admin-Nummer eingetragen – Eskalationen erreichen niemanden. Jetzt eintragen →</span>
            </Link>
          )}
        </div>
      )}


    {o.bot.voiceFailure && <Link to={o.bot.voiceFailure.download ? '/whatsapp' : '/settings?group=voice'}
      className="mb-5 flex items-center gap-3 rounded-lg border border-warn/30 bg-warn-soft px-4 py-3 text-warn">
      <AlertTriangle className="size-4 shrink-0"/>
      <span className="flex-1">Letzte Sprachnachricht · {o.bot.voiceFailure.download ? 'Download' : 'Umwandlung'} {o.bot.voiceFailure.timeout ? 'wegen Zeitüberschreitung abgebrochen' : 'fehlgeschlagen'} · <RelTime value={o.bot.voiceFailure.at}/></span>
      <ChevronRight className="size-4"/>
    </Link>}
    <div className="mb-5 grid grid-cols-2 overflow-hidden rounded-xl border border-line bg-surface sm:grid-cols-4">
      {metrics.map(({label, value, icon:Icon, hint, to})=><Link key={to} to={to} onClick={e=>{
        if (to === '/') {
          e.preventDefault();
          document.getElementById('history')?.scrollIntoView({block:'center'});
        }
      }} className="group min-w-0 border-line p-3 sm:p-4 odd:border-r hover:bg-surface-2 max-sm:[&:nth-child(-n+2)]:border-b sm:border-r sm:last:border-0 lg:p-5">
        <div className="flex items-center gap-2 text-[13px] text-fg-2"><Icon className="size-4 shrink-0 text-fg-3 group-hover:text-accent-text"/>{label}</div>
        <p className="my-1 text-[30px] font-semibold tracking-tight tabular-nums">{fmtNum(value)}</p>
        <p className="text-xs text-fg-3">{hint}</p>
      </Link>)}
    </div>

    {o.busy.length > 0 && <div className="mb-5 space-y-2">
      {o.busy.map(b=><Link key={b.userId} to={'/users/'+b.userId} className="flex items-center gap-3 text-sm">
        <Avatar name={b.name} className="size-7 text-xs"/>{b.name}<RuntimeChip runtime={b}/>
      </Link>)}
    </div>}
    <div className="grid items-start gap-5 min-[1100px]:grid-cols-[minmax(0,1.65fr)_minmax(344px,1fr)]">
      <div className="contents min-[1100px]:block min-[1100px]:min-w-0 min-[1100px]:space-y-5">
        <div id="history" className="order-2 min-w-0"><MessageHistory data={o.messages.byDay}/></div>
        <div className="order-4 min-w-0"><Requests/></div>
        <div className="order-6 min-w-0">
          <Card title="Letzte Aktivität" padded={false} actions={<More to="/activity"/>}>
            <ActivityList items={o.activity} compact />
          </Card>
        </div>
      </div>
      <div className="contents min-[1100px]:block min-[1100px]:min-w-0 min-[1100px]:space-y-5">
        <div className="order-1 min-w-0"><ActionQueue/></div>
        <div className="order-3 min-w-0"><ServicesCard/></div>
        <div className="order-5 min-w-0"><NowPlayingCard/></div>
        <div className="order-7 min-w-0"><MaintenanceCard/></div>
        <div className="order-8 min-w-0">
          <Card title="Bot">
            <KeyValue
              items={[
                ['Laufzeit', fmtDuration(now - parseDate(o.bot.startedAt).getTime())],
                ['Tokens (30 Tage)', fmtTokens(o.usage.month.input + o.usage.month.output)],
                ['Modell', <span className="font-mono text-xs">{o.bot.llm.model || 'automatisch'}</span>],
                ['Admin-Modell', <span className="font-mono text-xs">{o.bot.llm.adminModel || 'automatisch'}</span>],
                ['Anbieter', o.bot.llm.provider],
                [
                  'WhatsApp',
                  <span className="flex flex-wrap items-center gap-x-1.5">
                    <Dot tone={wa.tone} /> {wa.label}
                    {o.bot.whatsapp.me && <span className="text-fg-3">· +{o.bot.whatsapp.me.id.split(/[:@]/)[0]}</span>}
                  </span>,
                ],
                ['Antwortzeit Ø', o.usage.month.avg_ms ? fmtDuration(Math.round(o.usage.month.avg_ms)) : null],
                ['Anfragen', `${o.requests.week} diese Woche · ${o.requests.pending} offen`],
                [
                  'Benachrichtigungen',
                  <span>
                    alle {o.bot.poller.intervalMinutes} min
                    {o.bot.poller.lastRun && (
                      <span className="text-fg-3">
                        {' '}
                        · zuletzt <RelTime value={o.bot.poller.lastRun.at} />
                        {!o.bot.poller.lastRun.ok && <Badge tone="danger" className="ml-1">Fehler</Badge>}
                      </span>
                    )}
                  </span>,
                ],
              ]}
            />

          </Card>
        </div>
      </div>
    </div>
  </>;
}
