import { useMutation, useQuery } from '@tanstack/react-query';
import { Bot, Eraser, Send } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { api, queryClient, type Message, type Runtime } from '../api';
import { Link } from '../router';
import { ChatTranscript } from './Chat';
import { Button, ConfirmDialog, EmptyState, ErrorBox, IconButton, Loading, Textarea, cx, toastError } from './ui';

export interface ConsoleData {
  admin: { id: number; label: string };
  runtime: Runtime;
  messages: Message[];
}

const EXAMPLES = [
  'Welche Tickets sind gerade offen?',
  'Gibt es Warnungen in Sonarr oder Radarr?',
  'Stell den Wochenrückblick auf Sonntag 19 Uhr',
  'Erhöhe das Anfragelimit auf 15 pro Tag',
  'Welches KI-Modell nutzt du gerade?',
  'Merk dir: Antworte mir immer kurz und knapp',
];

export const useConsole = () => useQuery({ queryKey: ['console'], queryFn: () => api<ConsoleData>('/console') });

/** Chat with the admin agent. Used on the console page and in the chat panel available on every page. */
export function AgentChat({ compact, className }: { compact?: boolean; className?: string }) {
  const q = useConsole();
  const [text, setText] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const ask = useMutation({
    mutationFn: (t: string) => api<{ reply: string }>('/console', { body: { text: t } }),
    onMutate: (t) => {
      setPending(t);
      setText('');
    },
    onSettled: () => {
      setPending(null);
      void queryClient.invalidateQueries({ queryKey: ['console'] });
    },
    onError: (err, t) => {
      setText(t);
      toastError(err);
    },
  });

  const clear = useMutation({
    mutationFn: () => api('/console', { method: 'DELETE' }),
    onSuccess: () => {
      setConfirmClear(false);
      void queryClient.invalidateQueries({ queryKey: ['console'] });
    },
    onError: toastError,
  });

  const submit = (t = text) => {
    if (t.trim() && !ask.isPending) ask.mutate(t.trim());
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  if (q.isPending) return <Loading />;
  if (q.isError) {
    return (
      <div className="space-y-3 p-4">
        <ErrorBox error={q.error} />
        <Link to="/settings?group=general" className="text-[13px] text-accent-text underline">
          Zu den Einstellungen
        </Link>
      </div>
    );
  }

  const messages: Message[] = [
    ...q.data.messages,
    ...(pending ? [{ id: Number.MAX_SAFE_INTEGER, user_id: 0, role: 'user' as const, content: pending, summarized: 0, via: null, created_at: new Date().toISOString() }] : []),
  ];

  return (
    <div className={cx('flex min-h-0 flex-col', className)}>
      <ChatTranscript
        className="flex-1"
        messages={messages}
        incomingLabel="Du"
        typing={ask.isPending ? 'Agent arbeitet …' : undefined}
        empty={
          <EmptyState icon={<Bot className="size-7" />} title="Was soll ich tun?">
            <p className="mx-auto mt-1 max-w-sm text-[13px] text-fg-3">Frag mich etwas, lass mich Probleme untersuchen oder sag mir, welche Einstellung ich ändern soll.</p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {(compact ? EXAMPLES.slice(1, 5) : EXAMPLES).map((e) => (
                <button key={e} type="button" onClick={() => submit(e)} className="rounded-full border border-line bg-surface px-3 py-1 text-xs text-fg-2 hover:border-accent hover:text-fg">
                  {e}
                </button>
              ))}
            </div>
          </EmptyState>
        }
      />
      <div className="flex items-end gap-2 border-t border-line bg-surface p-3">
        <IconButton label="Verlauf leeren" disabled={!q.data.messages.length || ask.isPending} onClick={() => setConfirmClear(true)} className="mb-1">
          <Eraser className="size-4" />
        </IconButton>
        <Textarea
          rows={compact ? 1 : 2}
          className="max-h-40 min-h-11 resize-y"
          placeholder="Schreib dem Bot … (Enter sendet)"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
        />
        <Button variant="primary" className="h-11" loading={ask.isPending} disabled={!text.trim()} onClick={() => submit()} icon={<Send className="size-4" />}>
          {!compact && <span className="hidden sm:inline">Senden</span>}
        </Button>
      </div>
      <ConfirmDialog open={confirmClear} title="Verlauf leeren?" confirmLabel="Leeren" loading={clear.isPending} onConfirm={() => clear.mutate()} onClose={() => setConfirmClear(false)}>
        <p>Der Bot vergisst den bisherigen Chatverlauf. Was er sich dauerhaft gemerkt hat (Gedächtnis, eigene Anweisungen), bleibt erhalten.</p>
      </ConfirmDialog>
    </div>
  );
}
