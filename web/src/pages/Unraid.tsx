import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, queryClient } from '../api';
import { Badge, Button, Card, ErrorBox, Field, Input, Loading, Toggle, toast, toastError } from '../components/ui';
import { Link } from '../router';
import { SshConnection } from './Ssh';

type Target = { id:string; name:string };
type Row = Target & { state:string; status:string; own:boolean };
type Connection = { url:string; revision:string; allowed:Target[] };
const key = ['unraid'];
const useConnection = () => useQuery({ queryKey:key, queryFn:() => api<Connection>('/unraid') });
const refresh = () => queryClient.invalidateQueries({queryKey:key});
const settings = '/settings?group=unraid';
const operations = '/operations?tab=Unraid';

export function UnraidConnection() {
  const q = useConnection();
  if (q.isError) return <ErrorBox error={q.error}/>;
  if (!q.data) return <Loading/>;
  return <>
    <ConnectionForm key={q.data.url} connection={q.data}/>
    <SshConnection/>
    {q.data.url && <ContainerList connection={q.data} edit/>}
  </>;
}

function ConnectionForm({connection}:{connection:Connection}) {
  const [url,setUrl] = useState(connection.url);
  const [secret,setSecret] = useState('');
  const [remove,setRemove] = useState(false);
  const [report,setReport] = useState('');
  const connect = useMutation({
    mutationFn:(save:boolean) => api<{count:number}>('/unraid/connect',{body:{url,key:secret,save,revision:connection.revision}}),
    onMutate:()=>setReport(''),
    onSuccess:async ({count},save) => {
      setReport('Verbindung erfolgreich · ' + count + ' Container gefunden');
      if (save) {
        setSecret('');
        toast('Unraid-Verbindung gespeichert');
        await refresh();
      }
    },
    onError:toastError,
  });
  const disconnect = useMutation({
    mutationFn:()=>api('/unraid/disconnect',{body:{revision:connection.revision}}),
    onSuccess:async ()=>{toast('Verbindung und Freigaben entfernt');await refresh();},
    onError:toastError,
  });
  const ready = url.trim() && (secret.trim() || connection.url && url.trim()===connection.url);
  const busy = connect.isPending || disconnect.isPending;
  return <Card title="Unraid-API" actions={<Link to={operations}>Zum Betrieb →</Link>}>
    <p className="mb-4 text-sm text-fg-2">Container anzeigen und freigegebene Dienste manuell neu starten. Den SSH-Zugang für Diagnosen kannst du unten separat einrichten.</p>
    <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
      <Field label="Unraid-Server" help="Webadresse mit Port, optional mit /graphql">
        <Input type="url" autoComplete="off" placeholder="https://tower.example.com" value={url}
          onChange={e=>{setUrl(e.target.value);setReport('');}}/>
      </Field>
      <Field label="Unraid-API-Schlüssel" help={connection.url?'Leer lassen, um den bisherigen Schlüssel am selben Host zu verwenden.':'Eigener Schlüssel mit Docker-Lesezugriff'}>
        <Input type="password" autoComplete="new-password" value={secret} placeholder={connection.url?'Schlüssel hinterlegt':'API-Schlüssel einfügen'}
          onChange={e=>{setSecret(e.target.value);setReport('');}}/>
      </Field>
      <div className="space-y-2 text-[13px] text-fg-2 sm:col-span-2">
        <p>Erstelle in Unraid unter Einstellungen → Management Access → API Keys einen Schlüssel mit Docker READ_ANY. Für manuelle Neustarts benötigst du zusätzlich UPDATE_ANY und eine Freigabe je Container.</p>
        <p>Beim Wechsel von Server oder Schlüssel werden alle API-Freigaben zurückgesetzt. Der Schlüssel liegt in der lokalen Bot-Datenbank und ihren Sicherungen.</p>
        {/^http:\/\//i.test(url) && <p className="text-warn">HTTP überträgt den Schlüssel unverschlüsselt. Verwende nach Möglichkeit HTTPS.</p>}
        {report && <p className="text-ok" role="status">{report}</p>}
      </div>
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        <Button disabled={!ready || busy} loading={connect.isPending && !connect.variables} onClick={()=>connect.mutate(false)}>Verbindung testen</Button>
        <Button variant="primary" disabled={!ready || busy} loading={connect.isPending && !!connect.variables} onClick={()=>connect.mutate(true)}>Prüfen und speichern</Button>
        {connection.url && <Button variant="danger-ghost" onClick={()=>setRemove(!remove)}>{remove?'Abbrechen':'Verbindung entfernen'}</Button>}
        {remove && <Button variant="danger" loading={disconnect.isPending} onClick={()=>disconnect.mutate()}>Schlüssel und Freigaben löschen</Button>}
      </div>
    </fieldset>
  </Card>;
}

export function UnraidContainers() {
  const q = useConnection();
  if (q.isError) return <ErrorBox error={q.error}/>;
  if (!q.data) return <Loading/>;
  if (!q.data.url) return <Card title="Unraid-API" actions={<Link to={settings}>Verbindung einrichten →</Link>}>
    Über die API kannst du Docker-Container auflisten und freigegebene Dienste manuell neu starten. Der lokale Host-Monitor funktioniert unabhängig davon.
  </Card>;
  return <ContainerList connection={q.data}/>;
}

function ContainerList({connection,edit=false}:{connection:Connection;edit?:boolean}) {
  const {revision,allowed,url} = connection;
  const [filter,setFilter] = useState('');
  const [selected,setSelected] = useState('');
  const [confirm,setConfirm] = useState('');
  const q = useQuery({queryKey:['unraid','containers',revision],
    queryFn:()=>api<{revision:string;rows:Row[]}>('/unraid/containers'),retry:false,refetchInterval:edit?false:30000});
  const grant = useMutation({
    mutationFn:({target,allow}:{target:Target;allow:boolean})=>api<Connection>('/unraid/grant',{body:{revision,target,allow}}),
    onSuccess:data=>{queryClient.setQueryData(key,data);toast('Freigabe gespeichert');},
    onError:toastError,
  });
  const restart = useMutation({
    mutationFn:(target:Target)=>api<{running:boolean}>('/unraid/restart',{body:{revision,target,confirm}}),
    onSuccess:({running})=>toast(running?'Neustart bestätigt. Container läuft.':'Neustart angenommen. Container läuft noch nicht.'),
    onError:toastError,
    onSettled:()=>{setSelected('');setConfirm('');void refresh();},
  });
  const valid = q.data?.revision === revision && !q.isError;
  const rows = valid ? q.data!.rows : [];
  const matches = (t:Target,r:Target) => t.id===r.id && t.name===r.name;
  const unavailable = allowed.filter(t=>!rows.some(r=>matches(r,t)));
  const visible = rows.filter(r=>r.name.toLowerCase().includes(filter.toLowerCase()));
  const busy = grant.isPending || restart.isPending;
  return <Card title={edit?'Neustartfreigaben':'Docker über Unraid-API'} actions={<Link to={edit?operations:settings}>{edit?'Zum Betrieb':'Freigaben ändern'} →</Link>}>
    <p className="break-all text-fg-3">{url}</p>
    <p className="my-3 text-[13px]">{edit?'Nur einzeln freigegebene Container können über die API neu gestartet werden. Ein Wechsel der Container-ID macht die Freigabe ungültig.':'Manuelle Neustarts mit Namensbestätigung. Mindestens eine Stunde Abstand, maximal zwei Versuche pro Container in 24 Stunden.'}</p>
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <div className="min-w-0 flex-1"><Input placeholder="Container suchen" aria-label="Container suchen" value={filter} onChange={e=>setFilter(e.target.value)}/></div>
      <Button size="sm" disabled={busy} loading={q.isFetching} onClick={()=>void refresh()}>Aktualisieren</Button>
    </div>
    {q.isPending && <Loading/>}
    {q.isError && <ErrorBox error={q.error}/>}
    {q.data && !q.isError && !valid && <p>Verbindung geändert. Bitte aktualisieren.</p>}
    {valid && !visible.length && <p>Keine passenden Container.</p>}
    {visible.map(({id,name,state,status,own})=>{
      const target = {id,name};
      const enabled = allowed.some(t=>matches(t,target));
      const canRestart = state==='running' && !own;
      return <div key={id} className="flex flex-wrap items-center justify-between gap-3 border-t border-line py-3 text-sm">
        <div className="min-w-0"><strong className="break-all">{name}</strong> <Badge tone={state==='running'?'ok':'neutral'}>{state}</Badge>
          <div className="break-words text-xs text-fg-3">{own?'Eigener Bot · geschützt':status}</div></div>
        {edit ? <Toggle label={'Neustart für '+name} checked={enabled} disabled={busy || (!enabled && !canRestart)}
          onChange={allow=>grant.mutate({target,allow})}/> :
          enabled && canRestart ? selected===id ?
            <div className="flex flex-wrap gap-2">
              <Input value={confirm} onChange={e=>setConfirm(e.target.value)} placeholder={name+' zur Bestätigung eingeben'}/>
              <Button variant="danger" loading={restart.isPending} disabled={busy || confirm!==name} onClick={()=>restart.mutate(target)}>Neustart bestätigen</Button>
              <Button disabled={busy} onClick={()=>setSelected('')}>Abbrechen</Button>
            </div> : <Button size="sm" disabled={busy} onClick={()=>{setSelected(id);setConfirm('');}}>Neu starten</Button> :
          <span className="text-fg-3">Nur beobachten</span>}
      </div>;
    })}
    {edit && unavailable.map(target=><div key={target.id} className="flex flex-wrap justify-between gap-2 py-2">
      <span className="break-all">{target.name} · aktuell nicht zugeordnet</span>
      <Button disabled={busy} size="sm" onClick={()=>grant.mutate({target,allow:false})}>Freigabe entfernen</Button>
    </div>)}
  </Card>;
}
