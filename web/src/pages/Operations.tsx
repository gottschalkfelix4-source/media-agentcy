import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { Operations, Simulation } from '../../../src/operations.types';
import { api, queryClient } from '../api';
import { Button, Card, ErrorBox, Input, Loading, PageHeader, Select, toast, toastError } from '../components/ui';
import { Link } from '../router';

const labels: Record<string,string> = {
  accounts:'Konten abgleichen', health:'Erreichbarkeit', 'request-sync':'Webanfragen abgleichen', 'bot-requests':'Bot-Anfragen',
  seerr:'Jellyseerr', ombi:'Ombi', watches:'Reparaturen', hermes:'Hermes', 'stuck-requests':'Überfällige Anfragen',
  cleanup:'Löschvorschläge', digest:'Wochenrückblick', follows:'Merklisten', audit:'Medienprüfung', backup:'Tagessicherung',
  buffered:'Vorgemerkt', retry:'Wiederholung', sending:'Versand läuft', failed:'Fehlgeschlagen', sent:'Gesendet', cancelled:'Verworfen',
};
const date = (value: string | number) => new Date(value).toLocaleString('de-DE',{ dateStyle:'short',timeStyle:'short' });
const row = 'flex flex-wrap items-center justify-between gap-3 border-b border-line py-3 last:border-0';
function useOperations() {
  return useQuery({ queryKey:['operations'], queryFn:() => api<Operations>('/operations'), refetchInterval:10000 });
}

export function OperationsSummary() {
  const { data } = useOperations();
  if (!data) return null;
  const failures = data.deliveries.filter(d => ['failed','retry'].includes(d.status)).length;
  return <Link to="/operations" className="mb-5 flex flex-wrap items-center gap-x-5 gap-y-1 rounded-lg border border-line px-4 py-3 text-sm hover:bg-surface-2">
    <strong>Aufgaben und Betrieb</strong>
    <span>{data.tasks.length} offen</span>
    <span className={failures ? 'text-danger' : ''}>{failures} Versandprobleme</span>
    {data.jobs.some(job => job.history[0]?.ok === false) && <span className="text-danger">Aufgabe fehlgeschlagen</span>}
    <span>{data.audit ? data.audit.count + ' Prüfhinweise' : 'Medienprüfung ausstehend'}</span>
    <span className="ml-auto text-fg-3">{data.audit?.disks[0] ?? 'Details ansehen →'}</span>
  </Link>;
}

function Lab({ providers }: Pick<Operations,'providers'>) {
  const [admin,setAdmin] = useState(false);
  const [text,setText] = useState('');
  const [prompt,setPrompt] = useState('');
  const [model,setModel] = useState('');
  const [id,setId] = useState(providers.find(p => p.active)?.id ?? providers[0]?.id ?? '');
  const [runs,setRuns] = useState<(Simulation & { question:string; model:string; admin:boolean })[]>([]);
  const test = useMutation({
    mutationFn:() => api<Simulation>('/operations/simulate',{body:{id,admin,text,prompt,model}}),
    onSuccess:r => setRuns(prev => [{...r,question:text,model,admin},...prev].slice(0,6)), onError:toastError,
  });
  return <Card title="KI-Testzentrum">
    <p className="mb-4 text-fg-3">Der ausgewählte Anbieter erhält die Testeingabe mit einer fiktiven Person. Der Test zeigt vorgeschlagene Werkzeuge und führt sie nicht aus.</p>
    <fieldset disabled={test.isPending} className="grid gap-3 md:grid-cols-3">
      <label>Rolle<Select value={admin?'admin':'user'} onChange={e => setAdmin(e.target.value==='admin')}><option value="user">Nutzer</option><option value="admin">Admin</option></Select></label>
      <label>Anbieter<Select value={id} onChange={e => setId(e.target.value)}>{providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></label>
      <label>Modell<Input value={model} placeholder="Standard des Anbieters" onChange={e => setModel(e.target.value)}/></label>
      <label className="md:col-span-3">Ergänzung zum Systemprompt<Input value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="Optional"/></label>
      <label className="md:col-span-3">Nachricht<Input value={text} onChange={e => setText(e.target.value)} placeholder="Welche Filme passen zu mir?"/></label>
      <Button loading={test.isPending} disabled={!text.trim() || !id} onClick={() => test.mutate()}>Antwort testen</Button>
    </fieldset>
    {runs.map((r,i) => <div key={i} className="mt-4 border-t border-line pt-3">
      <strong>{r.provider} · {r.model || 'Standard'} · {r.admin ? 'Admin' : 'Nutzer'}</strong>
      <p className="text-fg-3">{r.question}</p><p className="whitespace-pre-wrap">{r.answer}</p>
      {r.calls.map((call,k) => <pre className="overflow-auto py-2" key={k}>{call.name} {call.arguments}</pre>)}
    </div>)}
  </Card>;
}

export function OperationsPage() {
  const q = useOperations();
  const [tab,setTab] = useState('Aufgaben');
  const action = useMutation({
    mutationFn:({path,body={}}:{path:string; body?:unknown}) => api('/operations/'+path,{body}),
    onSuccess:() => toast('Ausgeführt'), onError:toastError,
    onSettled:() => queryClient.invalidateQueries({queryKey:['operations']}),
  });
  const d = q.data;
  if (q.isError) return <ErrorBox error={q.error}/>;
  if (!d) return <Loading/>;
  const deliveries = d.deliveries.filter(x => ['retry','failed'].includes(x.status));
  function delivery(x: Operations['deliveries'][number]) {
    return <div key={x.id} className={row}>
      <Link to={'/users/'+x.user_id}>Nutzer #{x.user_id} · Nachricht #{x.id}</Link>
      <span>{labels[x.status]} · {x.attempts} Versuche · {date(x.updated)}</span>
      {x.status==='retry' && <span>Nächster Versuch {date(x.due)}</span>}
      {['retry','failed'].includes(x.status) && <Button size="sm" disabled={action.isPending} onClick={() => action.mutate({path:'retry/'+x.id})}>Erneut senden</Button>}
    </div>;
  }
  return <>
    <PageHeader title="Aufgaben und Betrieb" actions={<Link to="/activity">Aktivität ansehen →</Link>}/>
    <div className="mb-5 flex flex-wrap gap-2">{['Aufgaben','Versand','Zeitplan','KI-Test','Sicherungen'].map(name =>
      <Button key={name} variant={tab===name?'primary':'secondary'} onClick={() => setTab(name)}>{name}</Button>)}</div>
    <div className="space-y-5 text-sm">
      {tab==='Aufgaben' && <>
        <Card title="Handlungsbedarf">
          {!d.tasks.length && !deliveries.length && <p>Keine offenen Aufgaben.</p>}
          {deliveries.map(delivery)}
          {d.tasks.map((t,i) => <Link key={i} className={row} to={t.link}>{t.label}<span>Öffnen →</span></Link>)}
        </Card>
        <Card title="Speicher und Medien" actions={<Button size="sm" loading={action.isPending} onClick={() => action.mutate({path:'run/audit'})}>Jetzt prüfen</Button>}>
          {d.audit ? <>
            <p className="text-fg-3">{date(d.audit.at)} · {d.audit.count} Hinweise · letzte Stichproben, bis zu 20 Filme pro Durchlauf</p>
            {d.audit.disks.map((v,i) => <p key={i} className="mt-2">{v}</p>)}
            {d.audit.findings.map((v,i) => <div className={row} key={i}>{v}</div>)}
          </> : 'Noch kein Prüfergebnis.'}
        </Card>
      </>}
      {tab==='Versand' && <Card title="Benachrichtigungen">{d.deliveries.length ? d.deliveries.map(delivery) : 'Keine Nachrichten.'}</Card>}
      {tab==='Zeitplan' && <Card title="Hintergrundaufgaben">
        {d.jobs.map(j => <div className={row} key={j.name}>
          <details className="min-w-0 flex-1"><summary className="cursor-pointer">{labels[j.name]} · alle {j.minutes} min</summary>
          {j.history.map(h => <p className="mt-2 text-fg-3" key={h.at}>{date(h.at)} · {h.ok?'Erfolgreich':'Fehler'} · {h.duration} ms</p>)}</details>
          <span className={j.history[0]?.ok===false ? 'text-danger':''}>{j.running?'Läuft':!j.history.length?'Ausstehend':j.history[0].ok?date(j.history[0].at):'Fehler'}</span>
          <Button size="sm" disabled={j.running || action.isPending} onClick={() => action.mutate({path:'run/'+j.name})}>Starten</Button>
        </div>)}
      </Card>}
      {tab==='KI-Test' && <>
        <Card title="Ersatzanbieter">
          <p className="mb-3 text-fg-3">Bei einem Ausfall erhält der gewählte Anbieter den Gesprächskontext einschließlich möglicher Anhänge.</p>
          <Select aria-label="Ersatzanbieter" disabled={action.isPending} value={d.fallback} onChange={e => action.mutate({path:'fallback',body:{id:e.target.value}})}>
            <option value="">Deaktiviert</option>{d.providers.filter(p => !p.active).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </Card>
        <Lab providers={d.providers}/>
      </>}
      {tab==='Sicherungen' && <>
        <Card title="Datenbank" actions={<Button size="sm" disabled={action.isPending} onClick={() => action.mutate({path:'run/backup'})}>Tagessicherung prüfen</Button>}>
          <p>Die letzten sieben Tagesstände liegen im Datenverzeichnis unter backups/. Für die Wiederherstellung den Bot stoppen und den Befehl aus der README ausführen.</p>
          {d.backups.map(name => <p className={row} key={name}>{name}</p>)}
        </Card>
        <Card title="Einstellungen übertragen">
          <p className="mb-3">Aufräumen, Benachrichtigungen, Wochenrückblick, Limits, automatische Reparaturen und Feineinstellungen. Zugangsdaten bleiben lokal.</p>
          <div className="flex flex-wrap gap-4"><a download="media-agentcy.json" href="/api/operations/settings">JSON exportieren ↓</a>
          <label>Importieren <input type="file" accept=".json" onChange={async e => {
            const file=e.target.files?.[0]; e.target.value='';
            if (!file) return;
            try {
              const body=JSON.parse(await file.text());
              if (confirm('Diese Einstellungen überschreiben? ' + Object.keys(body).join(', '))) action.mutate({path:'settings',body});
            } catch { toast('Ungültige JSON-Datei','danger'); }
          }}/></label></div>
        </Card>
      </>}
    </div>
  </>;
}
