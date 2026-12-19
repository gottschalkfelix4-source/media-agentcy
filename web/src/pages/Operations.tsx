import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { Operations, Simulation } from '../../../src/operations.types';
import { api, queryClient } from '../api';
import { Button, Card, ErrorBox, Input, Loading, PageHeader, Select, toast, toastError } from '../components/ui';
import { Link, useLocation } from '../router';
import { UnraidContainers } from './Unraid';

const labels: Record<string,string> = {
  accounts:'Konten abgleichen', health:'Erreichbarkeit', 'request-sync':'Webanfragen abgleichen', 'bot-requests':'Bot-Anfragen',
  seerr:'Jellyseerr', ombi:'Ombi', watches:'Reparaturen', infra:'Unraid und Docker', 'stuck-requests':'Überfällige Anfragen',
  cleanup:'Löschvorschläge', digest:'Wochenrückblick', follows:'Merklisten', audit:'Medienprüfung', backup:'Tagessicherung',
  feedback:'Ticket-Rückfragen und Störungen', playback:'Wiedergabeprüfung', morning:'Admin-Tagesbericht',
  buffered:'Vorgemerkt', retry:'Wiederholung', sending:'Versand läuft', failed:'Fehlgeschlagen', sent:'Gesendet', cancelled:'Verworfen',
};
const date = (value: string | number) => new Date(value).toLocaleString('de-DE',{ dateStyle:'short',timeStyle:'short' });
const row = 'flex flex-wrap items-center justify-between gap-3 border-b border-line py-3 last:border-0';
export function useOperations() {
  return useQuery({ queryKey:['operations'], queryFn:() => api<Operations>('/operations'), refetchInterval:10000 });
}

const tabs = ['Aufgaben','Unraid','Versand','Zeitplan','KI-Test','Sicherungen'];

function Infra({data}:{data:Operations['infra']}) {
  const [target,setTarget] = useState('');
  const [confirm,setConfirm] = useState('');
  const restart = useMutation({
    mutationFn:() => api('/operations/restart',{body:{name:target,confirm}}),
    onSuccess:() => { setTarget(''); setConfirm(''); toast('Neustart angefordert. Ergebnis nach der nächsten Host-Prüfung.'); },
    onError:toastError,
  });
  if (!data) return <Card title="Unraid">Noch keine Messung. Prüfe den Host-Monitor und den Aufgabenplan auf Unraid.</Card>;
  const modes:Record<string,string> = {observe:'Nur beobachten',manual:'Manuell',auto:'Automatisch'};
  const logs:Record<string,string> = {memory:'RAM',disk:'Datenträger',network:'Netzwerk',permissions:'Zugriff',other:'Sonstige'};
  const results:Record<string,string> = {verified:'Neustart bestätigt',failed:'Nachprüfung fehlgeschlagen',limited:'Limit erreicht',skipped:'Übersprungen',recovered:'Wieder erreichbar'};
  return <>
    <Card title="Unraid und Docker">
      <p className="text-fg-3">Letzte Messung · {date(data.at)}</p>
      {data.issues.map(i => <p key={i} className="mt-2 font-semibold">{i}</p>)}
      <div className="mt-4 grid grid-cols-2 gap-4 md:grid-cols-4">
        {[{name:'CPU',busy:data.cpu},{name:'RAM',busy:data.ram},...data.gpu].map(x =>
          <div key={x.name}>{x.name}<strong className="block text-xl">{x.busy===null?'–':x.busy.toFixed(1)+' %'}</strong></div>)}
      </div>
    </Card>
    <Card title="Dienste und Verbindungen">
      <p className="text-fg-3">HTTP aus dem Bot-Netz · Fehler aus den letzten 5 Minuten. Automatik ab {data.threshold} Fehlprüfungen, mindestens {data.cooldown} Minuten Abstand, höchstens {data.max} Neustarts je Dienst in 24 Stunden.</p>
      {data.containers.map(c => <div key={c.name} className={row}>
        <div>
          <strong>{c.name}</strong> · {c.state} · {c.health==='none'?'kein Docker-Healthcheck':c.health} · {c.http?'HTTP '+c.http:'keine Antwort'}
          <p>CPU {c.cpu ?? '–'} · RAM {c.memory ?? '–'} · {c.failures} Fehlprüfungen</p>
          <p className="text-fg-3">{c.logs ? Object.entries(c.logs).map(([k,v])=>logs[k]+' '+v).join(' · ') : 'Protokoll nicht verfügbar'}</p>
          {c.result && <strong>{results[c.result]}</strong>}
        </div>
        <span>{modes[c.mode]}</span>
        {c.mode!=='observe' && !data.stale && c.state==='running' && (target===c.name ?
          <div className="flex flex-wrap gap-2"><Input value={confirm} onChange={e=>setConfirm(e.target.value)} placeholder={c.name+' zur Bestätigung eingeben'}/>
            <Button disabled={confirm!==target || restart.isPending} onClick={()=>restart.mutate()}>Neustart bestätigen</Button>
            <Button onClick={()=>setTarget('')}>Abbrechen</Button></div> :
          <Button size="sm" onClick={()=>{setTarget(c.name);setConfirm('');}}>Neu starten</Button>)}
      </div>)}
    </Card>
    <Card title="Datenträger und Cache">
      {data.storage.map(s => <div key={s.mount} className={row}><strong>{s.mount}</strong>
        <span>{(s.freeKiB/1048576).toFixed(1)} GiB frei · {(100*s.freeKiB/s.totalKiB).toFixed(1)} %</span></div>)}
      {data.disks.map(d => <div key={d.name} className={row}>{d.name} · {d.status}<span>{d.temp && d.temp!=='*'?d.temp+' °C':'–'} · {d.numErrors ?? '–'} Fehler</span></div>)}
    </Card>
  </>;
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
  const { query } = useLocation();
  const tab = tabs.find(t => t === query.get('tab')) ?? tabs[0];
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
    <nav aria-label="Betriebsbereiche" className="mb-5 flex gap-5 overflow-x-auto border-b border-line">
      {tabs.map(name => <Link key={name} to={'/operations?tab='+name} aria-current={tab===name?'page':undefined}
        className={'shrink-0 border-b-2 px-1 pb-3 font-medium ' + (tab===name?'border-accent text-accent-text':'border-transparent text-fg-2 hover:text-fg')}>{name}</Link>)}
    </nav>
    <div className="space-y-5 text-sm">
      {tab==='Unraid' && <><UnraidContainers />{d.infra && <Infra data={d.infra}/>}</>}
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
