import { QuickSearch } from './QuickSearch';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  ListChecks,
  Bot,
  Inbox,
  LayoutDashboard,
  LifeBuoy,
  LogOut,
  Maximize2,
  MessageCircle,
  Menu,
  Moon,
  ScrollText,
  Settings,
  Smartphone,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { api, queryClient, type Overview } from '../api';
import { Link, useLocation } from '../router';
import { AgentChat } from './AgentChat';
import { Dot, IconButton, cx, type Tone } from './ui';

const NAV = [
  { to: '/', label: 'Übersicht', icon: LayoutDashboard },
  { to: '/operations', label: 'Aufgaben', icon: ListChecks },
  { to: '/users', label: 'Nutzer', icon: Users },
  { to: '/tickets', label: 'Tickets', icon: LifeBuoy },
  { to: '/requests', label: 'Anfragen', icon: Inbox },
  { to: '/console', label: 'Admin-Agent', icon: Bot },
  { to: '/activity', label: 'Aktivität', icon: Activity },
  { to: '/whatsapp', label: 'WhatsApp', icon: Smartphone },
  { to: '/logs', label: 'Logs', icon: ScrollText },
  { to: '/settings', label: 'Einstellungen', icon: Settings },
] as const;

export const WA_STATE: Record<string, { label: string; tone: Tone }> = {
  open: { label: 'Verbunden', tone: 'ok' },
  qr: { label: 'QR-Code scannen', tone: 'warn' },
  starting: { label: 'Verbindet …', tone: 'info' },
  closed: { label: 'Getrennt', tone: 'danger' },
  logged_out: { label: 'Abgemeldet', tone: 'danger' },
  disabled: { label: 'Deaktiviert', tone: 'neutral' },
};

type Theme = 'light' | 'dark';
function currentTheme(): Theme {
  const t = document.documentElement.dataset.theme;
  if (t === 'light' || t === 'dark') return t;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const toggle = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('theme', next);
    } catch {
      // storage unavailable – theme just won't persist
    }
    setTheme(next);
  };
  return (
    <IconButton label={theme === 'dark' ? 'Helles Design' : 'Dunkles Design'} onClick={toggle}>
      {theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </IconButton>
  );
}

/** Chat with the admin agent from any page (e.g. "change this setting" while looking at the settings). */
function ChatPanel({ botName }: { botName: string }) {
  const [open, setOpen] = useState(() => sessionStorage.getItem('chatPanel') === 'open');
  const toggle = (next: boolean) => {
    setOpen(next);
    try {
      sessionStorage.setItem('chatPanel', next ? 'open' : 'closed');
    } catch {
      // storage unavailable – panel state just won't persist
    }
  };
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => toggle(true)}
        aria-label={`Mit ${botName} chatten`}
        title={`Mit ${botName} chatten`}
        className="flex h-9 shrink-0 items-center justify-center gap-2 rounded-lg bg-accent px-2.5 text-[13px] font-semibold text-on-accent hover:bg-accent-hover"
      >
        <MessageCircle className="size-4" /><span className="hidden lg:inline">Chat öffnen</span>
      </button>
    );
  }
  return (
    <div className="fixed inset-x-0 bottom-0 z-40 flex h-[85vh] flex-col overflow-hidden border border-line bg-surface shadow-md sm:inset-x-auto sm:right-5 sm:bottom-5 sm:h-[min(640px,calc(100vh-6rem))] sm:w-[420px] sm:rounded-xl">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="flex size-7 items-center justify-center rounded-lg bg-accent text-on-accent">
          <Bot className="size-4" />
        </span>
        <span className="flex-1 text-[13px] font-semibold text-fg">{botName}</span>
        <Link to="/console" onClick={() => toggle(false)} className="rounded-lg p-1.5 text-fg-3 hover:bg-surface-2 hover:text-fg" title="Groß öffnen">
          <Maximize2 className="size-4" />
        </Link>
        <IconButton label="Chat schließen" onClick={() => toggle(false)}>
          <X className="size-4" />
        </IconButton>
      </div>
      <AgentChat compact className="flex-1" />
    </div>
  );
}

export function Layout({ botName, live, children }: { botName: string; live: boolean; children: ReactNode }) {
  const { path } = useLocation();
  const [open, setOpen] = useState(false);
  const overview = useQuery({ queryKey: ['overview'], queryFn: () => api<Overview>('/overview'), refetchInterval: 60_000 });
  const o = overview.data;

  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [open]);

  const isActive = (to: string) => (to === '/' ? path === '/' : path === to || path.startsWith(`${to}/`));
  const badge = (to: string) => {
    if (!o) return undefined;
    if (to === '/users' && o.users.pending) return { n: o.users.pending, tone: 'warn' as const };
    if (to === '/tickets' && o.tickets.escalated) return { n: o.tickets.escalated, tone: 'danger' as const };
    if (to === '/tickets' && o.tickets.active) return { n: o.tickets.active, tone: 'neutral' as const };
    return undefined;
  };
  const wa = WA_STATE[o?.bot.whatsapp.state ?? 'starting'] ?? WA_STATE.starting;

  const logout = async () => {
    await api('/auth/logout', { method: 'POST', body: {} }).catch(() => undefined);
    queryClient.clear();
    location.href = '/';
  };

  const nav = (
    <nav aria-label="Hauptnavigation" className="flex flex-col gap-1 px-3 py-5">
      {NAV.map(({ to, label, icon: Icon }) => {
        const b = badge(to);
        return (
          <Fragment key={to}>
            {(to === '/users' || to === '/activity') && <div className="nav-divider" />}
            <Link
              aria-current={isActive(to) ? 'page' : undefined}
              onClick={() => setOpen(false)}
              to={to}
              className={cx(
                'flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors',
                isActive(to) ? 'font-semibold' : 'text-fg-2 hover:bg-surface-2 hover:text-fg',
              )}
            >
              <Icon className="size-4 shrink-0" />
              <span className="flex-1">{label}</span>
              {b && (
                <span className={cx('rounded px-1.5 text-[11px] font-semibold tabular-nums', b.tone === 'danger' ? 'bg-danger text-white' : b.tone === 'warn' ? 'bg-surface-3 text-fg' : 'bg-surface-3 text-fg-2')}>
                  {b.n}
                </span>
              )}
            </Link>
          </Fragment>
        );
      })}
    </nav>
  );

  const brand = (
    <Link to="/" className="flex h-17 items-center gap-3 border-b border-line px-5">
      <img alt="" src="/favicon.svg" width="35" height="35" />
      <span className="min-w-0">
        <span className="block truncate text-base font-semibold tracking-tight text-fg">{botName}</span>
        <span className="block text-[11px] text-fg-3">Media Agentcy{o ? ` · v${o.bot.version}` : ''}</span>
      </span>
    </Link>
  );

  return (
    <div className="flex min-h-full">
      {/* desktop sidebar */}
      <aside className="rail sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-line lg:flex">
        {brand}
        <div className="flex-1 overflow-y-auto">{nav}</div>
        <div className="border-t border-line p-3">
          <button type="button" onClick={logout} className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-fg-3 hover:bg-surface-2 hover:text-fg">
            <LogOut className="size-4" /> Abmelden
          </button>
        </div>
      </aside>

      {/* mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setOpen(false)} />
          <aside className="rail absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col border-r border-line bg-surface">
            <div className="flex items-center justify-between pr-3">
              {brand}
              <IconButton label="Menü schließen" onClick={() => setOpen(false)}>
                <X className="size-4" />
              </IconButton>
            </div>
            <div className="flex-1 overflow-y-auto">{nav}</div>
            <div className="border-t border-line p-3">
              <button type="button" onClick={logout} className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-fg-3 hover:bg-surface-2">
                <LogOut className="size-4" /> Abmelden
              </button>
            </div>
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-15 items-center gap-2 sm:gap-3 border-b border-line bg-surface px-4 lg:h-17 lg:px-8">
          <IconButton label="Menü" className="lg:hidden" onClick={() => setOpen(true)}>
            <Menu className="size-5" />
          </IconButton>
          <span className="min-w-0 flex-1 truncate font-semibold sm:hidden">{botName}</span>
          <QuickSearch pages={NAV} />
          <div className="hidden flex-auto sm:block" />
          <Link to="/whatsapp" className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-fg-2 hover:bg-surface-2" title="WhatsApp-Verbindung">
            <Dot tone={wa.tone} pulse={o?.bot.whatsapp.state === 'starting'} />
            <span className="hidden sm:inline">WhatsApp</span>
            {wa.label}
          </Link>
          {o && o.busy.length > 0 && (
            <Link to="/users?filter=busy" className="hidden items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-fg-2 hover:bg-surface-2 sm:flex">
              <Dot tone="accent" pulse /> {o.busy.length} aktiv
            </Link>
          )}
          <span className="hidden items-center gap-1.5 px-2 text-xs text-fg-3 md:flex" title={live ? 'Live-Updates verbunden' : 'Live-Updates getrennt – Daten werden regelmäßig neu geladen'}>
            <Dot tone={live ? 'ok' : 'neutral'} />
            <span className="hidden md:inline">{live ? 'Live' : 'Offline'}</span>
          </span>
          <ThemeToggle />
          {path !== '/console' && <ChatPanel botName={botName} />}
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 lg:px-8">{children}</main>
      </div>
    </div>
  );
}
