import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, type BotRequest, type Ticket, type UserListItem } from '../api';
import { Link, navigate } from '../router';
import { cx, IconButton } from './ui';

type Destination = { to: string; label: string };
const normalize = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu,'').replace(/ß/g,'ss').trim();

export function QuickSearch({ pages }: { pages: readonly Destination[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState('');
  const [index, setIndex] = useState(0);

  const show = () => {
    setOpen(true);
    setTerm('');
    setIndex(0);
    dialog.current?.showModal();
    input.current?.focus();
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (document.querySelector('[role="dialog"]') && !dialog.current?.open) return;
        if (dialog.current?.open) dialog.current.close();
        else show();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  const q = normalize(term);
  const enabled = open && !!q;
  const users = useQuery({ queryKey:['users'], queryFn:()=>api<UserListItem[]>('/users'), enabled });
  const tickets = useQuery({ queryKey:['tickets','all'], queryFn:()=>api<Ticket[]>('/tickets'), enabled });
  const media = useQuery({ queryKey:['requests'], queryFn:()=>api<BotRequest[]>('/requests'), enabled });
  const results: (Destination & { kind: string })[] = [];
  const group = (kind:string, list:readonly Destination[]) => {
    const matches = list.filter(item => normalize(item.label).includes(q));
    for (const item of matches.slice(0, q ? 6 : 14)) results.push({ ...item, kind });
  };
  group('Seite', pages);
  if (q) {
    group('Nutzer', (users.data ?? []).map(u => ({ label:(u.display_name ?? u.push_name ?? 'Nutzer') + ' · ' + u.wa_id, to:'/users/'+u.id })));
    group('Ticket', (tickets.data ?? []).map(t => ({ label:'#'+t.id+' · '+t.title, to:'/tickets?filter=all&id='+t.id })));
    group('Anfrage', (media.data ?? []).map(m => ({ label:m.title + (m.user_name ? ' · '+m.user_name : ''), to:'/requests?q='+encodeURIComponent(m.title) })));
  }
  const active = Math.max(0, Math.min(index, results.length - 1));
  const sources = [users, tickets, media];
  useEffect(() => {
    if (open) document.getElementById('shortcut-'+active)?.scrollIntoView({block:'nearest'});
  },[active,open,term]);

  return <>
    <button className="flex items-center gap-2 rounded-lg py-2 text-[13px] text-fg-3 hover:text-fg sm:flex-1 sm:max-w-sm sm:border sm:border-line sm:bg-bg sm:px-3" onClick={show} aria-label="Suche öffnen">
      <Search className="size-4"/><span className="hidden sm:inline">Suchen …</span>
      <kbd className="ml-auto hidden text-xs md:inline">Strg K</kbd>
    </button>
    <dialog aria-label="Schnellsuche" ref={dialog} onClose={()=>setOpen(false)} onClick={e=>{if(e.target===dialog.current) dialog.current.close()}}
      className="mx-auto mt-[12dvh] w-[min(94vw,560px)] rounded-xl border border-line bg-surface text-fg">
      <div>
        <div className="flex items-center gap-3 border-b border-line px-4 py-3">
          <Search className="size-5 text-fg-3"/>
          <input ref={input} value={term} aria-label="Suchen" placeholder="Nutzer, Tickets, Anfragen oder Seiten" className="min-w-0 flex-1 outline-none"
            onChange={e=>{ setTerm(e.target.value); setIndex(0); }}
            onKeyDown={e=>{
              if (!results.length) return;
              if (e.key==='ArrowDown' || e.key==='ArrowUp') {
                e.preventDefault();
                setIndex((active + (e.key==='ArrowDown' ? 1 : -1) + results.length) % results.length);
              }
              if (e.key==='Enter' && !e.nativeEvent.isComposing) {
                dialog.current?.close();
                navigate(results[active].to);
              }
            }}/>
          <IconButton label="Schließen" onClick={()=>dialog.current?.close()}><X className="size-4"/></IconButton>
        </div>
        <div className="max-h-[55dvh] overflow-y-auto p-2">
          {results.map((r,i)=><Link key={i} id={'shortcut-'+i} to={r.to} onClick={()=>dialog.current?.close()}
            className={cx('flex items-center gap-3 rounded-md px-3 py-2.5 hover:bg-surface-2', active===i && 'bg-accent-soft text-accent-text')}>
            <span className="w-14 shrink-0 text-xs text-fg-3">{r.kind}</span>
            <span className="flex-1 truncate">{r.label}</span>
            {active===i && <ArrowUpRight className="size-4"/>}
          </Link>)}
          {!results.length && <p className="p-5 text-fg-3">{sources.some(s=>s.isFetching) ? 'Suche läuft …' : 'Keine Treffer'}</p>}
          {enabled && sources.some(s=>s.isError) && <p className="p-3 text-danger">Einige Ergebnisse konnten nicht geladen werden.</p>}
        </div>
      </div>
    </dialog>
  </>;
}
