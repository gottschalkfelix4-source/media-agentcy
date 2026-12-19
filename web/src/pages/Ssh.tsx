import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, queryClient } from '../api';
import { Badge, Button, Card, ErrorBox, Field, Input, Loading, Select, toast, toastError } from '../components/ui';

type Saved = { revision:string; host?:string; port?:number; username?:string; method?:'password'|'key'; fingerprint?:string };
type Host = {hostname:string; uptimeSeconds:number; load1:number; ramPercent:number};
const queryKey = ['ssh'];

export function SshConnection() {
  const q = useQuery({queryKey,queryFn:()=>api<Saved>('/ssh')});
  if (q.isError) return <ErrorBox error={q.error}/>;
  if (!q.data) return <Loading/>;
  return <SshForm key={q.data.revision} saved={q.data}/>;
}

function SshForm({saved}:{saved:Saved}) {
  const [host,setHost] = useState(saved.host ?? '');
  const [port,setPort] = useState(String(saved.port ?? 22));
  const [username,setUsername] = useState(saved.username ?? '');
  const [method,setMethod] = useState(saved.method ?? 'password');
  const [secret,setSecret] = useState('');
  const [passphrase,setPassphrase] = useState('');
  const [fingerprint,setFingerprint] = useState(saved.fingerprint ?? '');
  const [trusted,setTrusted] = useState(!!saved.fingerprint);
  const [remove,setRemove] = useState(false);
  const [report,setReport] = useState<Host>();
  const address = {host:host.trim(),port:Number(port)};
  const reuse = saved.host===address.host && saved.port===address.port && saved.username===username.trim()
    && saved.method===method && saved.fingerprint===fingerprint && !!saved.revision;
  const clearLogin = () => {setReport(undefined);setSecret('');setPassphrase('');};
  const resetHost = () => {clearLogin();setFingerprint('');setTrusted(false);};
  const lookup = useMutation({
    mutationFn:()=>api<{fingerprint:string}>('/ssh/fingerprint',{body:address}),
    onMutate:resetHost,
    onSuccess:data=>setFingerprint(data.fingerprint),
    onError:toastError,
  });
  const connect = useMutation({
    mutationFn:(save:boolean)=>api<{result:Host;connection:Saved}>('/ssh/connect',{body:{
      ...address,username:username.trim(),method,secret,passphrase:passphrase||undefined,
      fingerprint,revision:saved.revision,save,
    }}),
    onMutate:()=>setReport(undefined),
    onSuccess:({result,connection},save)=>{
      if (!save) return setReport(result);
      clearLogin();
      queryClient.setQueryData(queryKey,connection);
      toast('SSH-Verbindung zu '+result.hostname+' geprüft und gespeichert');
    },
    onError:toastError,
  });
  const disconnect = useMutation({
    mutationFn:()=>api<Saved>('/ssh/disconnect',{body:{revision:saved.revision}}),
    onSuccess:data=>{queryClient.setQueryData(queryKey,data);toast('SSH-Verbindung entfernt');},
    onError:toastError,
  });
  const busy = lookup.isPending || connect.isPending || disconnect.isPending;
  const ready = trusted && fingerprint && username.trim() && (secret || reuse);
  return <Card title="SSH-Zugang" actions={<Badge tone={saved.revision?'ok':'neutral'}>{saved.revision?'Gespeichert':'Optional'}</Badge>}>
    <p className="mb-3 text-sm text-fg-2">Der Admin-Bot kann Linux-Systemwerte und Docker-Status lesen sowie Fehler im Syslog und in Containerlogs auswerten. SSH erlaubt hier keine Neustarts.</p>
    {!window.isSecureContext && <p className="mb-3 text-sm text-warn">Diese Seite nutzt HTTP. Öffne die Weboberfläche über HTTPS, damit deine Zugangsdaten verschlüsselt zum Bot gelangen.</p>}
    <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_5rem] gap-3">
        <Field label="SSH-Host"><Input placeholder="tower.local" autoComplete="off" value={host} onChange={e=>{resetHost();setHost(e.target.value);}}/></Field>
        <Field label="Port"><Input type="number" min={1} max={65535} value={port} onChange={e=>{resetHost();setPort(e.target.value);}}/></Field>
      </div>
      <Field label="Benutzername"><Input autoComplete="off" value={username} placeholder="SSH-Benutzer" onChange={e=>{clearLogin();setUsername(e.target.value);}}/></Field>
      <div className="min-w-0 space-y-2 text-[13px] sm:col-span-2">
        <Button disabled={busy || !address.host || !address.port} loading={lookup.isPending} onClick={()=>lookup.mutate()}>Fingerabdruck abrufen</Button>
        {fingerprint && <>
          <code className="block break-all rounded bg-surface-2 p-2">{fingerprint}</code>
          {saved.fingerprint && saved.fingerprint!==fingerprint && <p className="text-warn">Anderer Hostschlüssel als bisher. Prüfe die Änderung direkt am Server.</p>}
          <label className="flex items-start gap-2"><input className="mt-1" type="checkbox" checked={trusted} onChange={e=>{setTrusted(e.target.checked);clearLogin();}}/>
            Fingerabdruck am Server geprüft und bestätigt</label>
        </>}
        {!trusted && <p className="text-fg-3">Vergleiche den SHA256-Wert im Unraid-Terminal mit der Ausgabe von <code className="break-all">for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done</code></p>}
      </div>
      <Field label="Anmeldung"><Select value={method} onChange={e=>{clearLogin();setMethod(e.target.value==='key'?'key':'password');}}>
        <option value="password">Passwort</option><option value="key">Privater SSH-Schlüssel</option>
      </Select></Field>
      {method==='password' ? <Field label="SSH-Passwort">
        <Input disabled={!trusted} type="password" autoComplete="new-password" value={secret} placeholder={reuse?'Passwort hinterlegt':'Nach Bestätigung eingeben'} onChange={e=>{setReport(undefined);setSecret(e.target.value);}}/>
      </Field> : <>
        <Field label="Schlüsseldatei" help={reuse?'Ohne Auswahl bleibt der bisherige Schlüssel erhalten.':'Private Schlüsseldatei im OpenSSH- oder PEM-Format.'}>
          <Input key={host+':'+port+':'+username+':'+fingerprint+trusted} type="file" disabled={!trusted}
            onChange={async e=>{
              const input=e.currentTarget, file=input.files?.[0];
              clearLogin();
              if (!file) return;
              if (file.size>65536) {input.value='';toast('Schlüsseldatei darf höchstens 64 KiB groß sein.');return;}
              try { const text=await file.text(); if (input.isConnected && input.files?.[0]===file) setSecret(text); }
              catch {input.value='';toast('Schlüsseldatei konnte nicht gelesen werden.');}
            }}/>
        </Field>
        <Field label="Passphrase (optional)"><Input type="password" autoComplete="new-password" disabled={!secret} value={passphrase} onChange={e=>{setReport(undefined);setPassphrase(e.target.value);}}/></Field>
      </>}
      <div className="space-y-2 text-[13px] text-fg-2 sm:col-span-2">
        <p>Verwende einen eigenen Zugang mit Leserechten. Der Bot speichert die Zugangsdaten verschlüsselt. Schütze das Datenverzeichnis mit dem zugehörigen Schlüssel.</p>
        {report && <p className="break-all text-ok" role="status">Verbunden mit {report.hostname} · RAM {report.ramPercent} % · Last (1 min) {report.load1}</p>}
      </div>
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        <Button disabled={busy || !ready} loading={connect.isPending && !connect.variables} onClick={()=>connect.mutate(false)}>SSH testen</Button>
        <Button variant="primary" disabled={busy || !ready} loading={connect.isPending && !!connect.variables} onClick={()=>connect.mutate(true)}>Prüfen und speichern</Button>
        {saved.revision && <Button variant="danger-ghost" onClick={()=>setRemove(!remove)}>{remove?'Abbrechen':'SSH entfernen'}</Button>}
        {remove && <Button variant="danger" loading={disconnect.isPending} onClick={()=>disconnect.mutate()}>Zugang löschen</Button>}
      </div>
    </fieldset>
    {saved.revision && <SshChecks host={saved.host!}/>}
  </Card>;
}

const labels = {memory:'Speicher',disk:'Datenträger',network:'Netzwerk',permissions:'Berechtigungen',media:'Transcoding',other:'Allgemein'};
type Report = {lines:number;matches:Record<keyof typeof labels,number>} | {total:number;containers:{name:string;state:string}[]};

function SshChecks({host}:{host:string}) {
  const [container,setContainer] = useState('');
  const check = useMutation({
    mutationFn:(type:'docker'|'syslog'|'logs')=>api<Report>('/ssh/diagnose',{body:type==='logs'?{type,container}:{type}}),
    onError:toastError,
  });
  const result = check.data;
  return <div className="mt-4 space-y-3 border-t border-line pt-4 text-sm">
    <strong className="break-all">Diagnose auf {host}</strong>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={check.isPending} onClick={()=>check.mutate('syslog')}>Syslog prüfen</Button>
      <Button size="sm" disabled={check.isPending} onClick={()=>check.mutate('docker')}>Docker prüfen</Button>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-0 flex-1"><Input placeholder="Containername" aria-label="SSH-Containername" value={container} disabled={check.isPending} onChange={e=>{setContainer(e.target.value);check.reset();}}/></div>
      <Button size="sm" disabled={check.isPending || !container} onClick={()=>check.mutate('logs')}>Logs prüfen</Button>
    </div>
    {check.isPending && <Loading/>}
    {result && ('lines' in result ? <div className="break-words">
      <p>{check.variables==='logs'?container+' · letzte 15 Minuten':'Syslog'} · {result.lines} Zeilen geprüft</p>
      {Object.entries(labels).map(([k,label])=><span className="mr-3 inline-block" key={k}>{label} {result.matches[k as keyof typeof labels]}</span>)}
    </div> : <div className="max-h-56 overflow-y-auto">
      <p>{result.containers.length} von {result.total} Containern</p>
      {result.containers.map(item=><div key={item.name} className="flex justify-between gap-2 py-1"><span className="break-all">{item.name}</span><span>{item.state}</span></div>)}
    </div>)}
  </div>;
}
