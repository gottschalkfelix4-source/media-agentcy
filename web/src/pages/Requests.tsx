import { useMutation, useQuery } from '@tanstack/react-query';
import { Bot, Globe, Inbox, RefreshCw, Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api, queryClient, type BotRequest } from '../api';
import { Badge, Button, Card, EmptyState, ErrorBox, Input, Loading, PageHeader, RelTime, Segmented, Select, toast, toastError } from '../components/ui';
import { Link, setQuery, useLocation } from '../router';

type Filter = 'all' | 'waiting' | 'done' | 'unverified';

const state = (r: BotRequest) => !r.owner_verified ? 'unverified' : r.notified_at ? 'done' : 'waiting';

export function RequestsPage() {
  const q = useQuery({ queryKey: ['requests'], queryFn: () => api<BotRequest[]>('/requests') });
  const { query } = useLocation();
  const requested = query.get('filter');
  const filter: Filter = requested === 'waiting' || requested === 'done' || requested === 'unverified' ? requested : 'all';
  const term = query.get('q') ?? '';
  const [search, setSearch] = useState(term);
  useEffect(() => setSearch(term), [term]);
  const items = useMemo(() => {
    const s = search.trim().toLowerCase();
    return (q.data ?? [])
      .filter((r) => filter === 'all' || state(r) === filter)
      .filter((r) => !s || `${r.title} ${r.user_name ?? ''}`.toLowerCase().includes(s));
  }, [q.data, filter, search]);
  const waiting = (q.data ?? []).filter(r => state(r) === 'waiting').length;
  const unverified = (q.data ?? []).filter(r => state(r) === 'unverified').length;
  const filters = [
    { value: 'all', label: `Alle ${q.data?.length ?? ''}` },
    { value: 'waiting', label: `Wartet ${waiting}` },
    { value: 'done', label: 'Verfügbar' },
    { value: 'unverified', label: `Ungeklärt ${unverified}` },
  ] satisfies { value: Filter; label: string }[];
  const changeFilter = (value: string) => setQuery({ filter: value === 'all' ? null : value });
  const sync = useMutation({
    mutationFn: () => api<{ imported: number; unmatched: number; removed: number; errors: string[] }>('/requests/sync', { body: {} }),
    onSuccess: (r) => {
      const parts = [
        r.imported && `${r.imported} Anfrage${r.imported === 1 ? '' : 'n'} übernommen`,
        r.removed && `${r.removed} in Ombi gelöschte entfernt`,
      ].filter(Boolean);
      toast(
        `${parts.join(' · ') || 'Nichts Neues'}${r.unmatched ? ` · ${r.unmatched} ohne eindeutige Zuordnung` : ''}`,
        r.errors.length ? 'info' : 'ok',
      );
      for (const e of r.errors) toastError(new Error(e));
      void queryClient.invalidateQueries({ queryKey: ['requests'] });
    },
    onError: toastError,
  });

  return (
    <>
      <PageHeader
        title="Anfragen"
        subtitle="Webanfragen benötigen eine eindeutige Jellyseerr-ID oder einen eigenen Ombi-Benutzernamen. Bei ungeklärter Zuordnung bleibt der Versand gesperrt."
        actions={
          <Button variant="secondary" icon={<RefreshCw className="size-3.5" />} loading={sync.isPending} onClick={() => sync.mutate()}>
            Jetzt abgleichen
          </Button>
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="hidden sm:block">
          <Segmented<Filter> value={filter} onChange={changeFilter} options={filters} />
        </div>
        <Select aria-label="Anfragen filtern" className="sm:hidden" value={filter} onChange={e => changeFilter(e.target.value)}>
          {filters.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
        </Select>
        <div className="relative ml-auto w-full sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-fg-3" />
          <Input placeholder="Titel oder Nutzer …" className="pl-9" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
      </div>
      {q.isError && <ErrorBox error={q.error} />}
      <Card padded={false}>
        {q.isPending ? (
          <Loading />
        ) : items.length === 0 ? (
          <EmptyState icon={<Inbox className="size-6" />} title="Keine Anfragen" />
        ) : (
          <>
          <ul className="divide-y divide-line md:hidden">
            {items.map(r=><li key={r.id} className="space-y-1 px-4 py-3">
              <div className="flex items-start justify-between gap-2">
                {r.tmdb_id ? <a href={'https://www.themoviedb.org/'+r.media_type+'/'+r.tmdb_id} rel="noreferrer" target="_blank" className="break-words font-medium">{r.title}</a>
                  : <strong>{r.title}</strong>}
                <span className={'text-xs ' + (state(r) === 'done' ? 'text-ok' : 'text-warn')}>{!r.owner_verified ? 'Ungeklärt' : r.notified_at ? 'Verfügbar' : 'Wartet'}</span>
              </div>
              <p className="text-xs text-fg-3">{r.media_type==='movie'?'Film':'Serie'} · {r.source==='seerr'?'Jellyseerr':'Ombi'} · {r.via==='web'?'Webseite':'Bot'}</p>
              <div className="flex items-center justify-between gap-2 text-[13px]">
                <Link to={'/users/'+r.user_id} className="truncate text-accent-text">{r.user_name ?? '#'+r.user_id}</Link>
                <RelTime value={r.created_at} className="shrink-0 text-fg-3"/>
              </div>
            </li>)}
          </ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[600px] text-[13px]">
              <thead className="border-b border-line text-left text-xs text-fg-3">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Titel</th>
                  <th className="px-2 py-2.5 font-medium">Typ</th>
                  <th className="px-2 py-2.5 font-medium">Nutzer</th>
                  <th className="px-2 py-2.5 font-medium">Über</th>
                  <th className="px-2 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 text-right font-medium">Angefragt</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {items.map((r) => (
                  <tr key={r.id}>
                    <td className="max-w-xs truncate px-4 py-2.5 font-medium">
                      {r.tmdb_id ? (
                        <a href={`https://www.themoviedb.org/${r.media_type}/${r.tmdb_id}`} target="_blank" rel="noreferrer" className="hover:underline">
                          {r.title}
                        </a>
                      ) : (
                        r.title
                      )}
                    </td>
                    <td className="px-2 py-2.5">
                      <Badge tone={r.media_type === 'movie' ? 'info' : 'violet'}>{r.media_type === 'movie' ? 'Film' : 'Serie'}</Badge>
                    </td>
                    <td className="px-2 py-2.5">
                      <Link to={`/users/${r.user_id}`} className="text-accent-text hover:underline">
                        {r.user_name ?? `#${r.user_id}`}
                      </Link>
                    </td>
                    <td className="px-2 py-2.5 text-fg-3">
                      <span className="inline-flex items-center gap-1.5" title={r.via === 'web' ? 'Auf der Webseite angefragt' : 'Über den Bot angefragt'}>
                        {r.via === 'web' ? <Globe className="size-3.5" /> : <Bot className="size-3.5" />}
                        {r.source === 'seerr' ? 'Jellyseerr' : 'Ombi'}
                        {r.via === 'web' ? ' (Webseite)' : ' (Bot)'}
                      </span>
                    </td>
                    <td className="px-2 py-2.5">
                      {!r.owner_verified ? <Badge tone="warn" title="Zuordnung ungeklärt, kein Versand">Ungeklärt</Badge> : r.notified_at ? (
                        <Badge tone="ok">
                          Verfügbar
                        </Badge>
                      ) : (
                        <Badge tone="warn">Wartet</Badge>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right text-xs text-fg-3">
                      <RelTime value={r.created_at} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        )}
      </Card>
    </>
  );
}
