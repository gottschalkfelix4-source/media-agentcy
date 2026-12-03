import { useMutation } from '@tanstack/react-query';
import { Megaphone } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api';
import { AgentChat, useConsole } from '../components/AgentChat';
import { Button, ConfirmDialog, Modal, PageHeader, Textarea, toast, toastError } from '../components/ui';

function BroadcastModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState('');
  const [confirm, setConfirm] = useState(false);
  const send = useMutation({
    mutationFn: () => api<{ recipients: number }>('/broadcast', { body: { text } }),
    onSuccess: (r) => {
      toast(`Wird an ${r.recipients} Nutzer verschickt`);
      setText('');
      setConfirm(false);
      onClose();
    },
    onError: toastError,
  });
  return (
    <>
      <Modal
        open={open && !confirm}
        onClose={onClose}
        title="Rundnachricht an alle Nutzer"
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              Abbrechen
            </Button>
            <Button variant="primary" disabled={!text.trim()} onClick={() => setConfirm(true)} icon={<Megaphone className="size-4" />}>
              Weiter
            </Button>
          </>
        }
      >
        <p className="mb-3 text-[13px] text-fg-2">Geht wortwörtlich an alle aktiven Nutzer (außer Admins), z. B. für Wartungsankündigungen.</p>
        <Textarea rows={6} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Hi! Der Server ist heute ab 22 Uhr kurz wegen Wartung offline …" />
        <p className="mt-1 text-xs text-fg-3">WhatsApp-Formatierung: *fett*, _kursiv_</p>
      </Modal>
      <ConfirmDialog open={confirm} title="Wirklich an alle senden?" confirmLabel="Jetzt senden" loading={send.isPending} onConfirm={() => send.mutate()} onClose={() => setConfirm(false)}>
        <p className="mb-2">Die Nachricht wird an alle aktiven Nutzer geschickt:</p>
        <blockquote className="rounded-lg bg-surface-2 p-3 whitespace-pre-wrap">{text}</blockquote>
      </ConfirmDialog>
    </>
  );
}

export function ConsolePage() {
  const q = useConsole();
  const [broadcast, setBroadcast] = useState(false);

  return (
    <>
      <PageHeader
        title="Admin-Agent"
        subtitle={
          q.data
            ? `Derselbe Agent wie per WhatsApp an deine Admin-Nummer – mit vollem Zugriff auf Server, Tickets, Nutzer und Einstellungen. Läuft als ${q.data.admin.label}.`
            : 'Frag den Bot mit Admin-Rechten'
        }
        actions={
          <Button icon={<Megaphone className="size-4" />} onClick={() => setBroadcast(true)}>
            Rundnachricht
          </Button>
        }
      />
      <div className="flex h-[calc(100vh-13rem)] min-h-[420px] flex-col overflow-hidden rounded-xl border border-line shadow-card">
        <AgentChat className="flex-1" />
      </div>
      <BroadcastModal open={broadcast} onClose={() => setBroadcast(false)} />
    </>
  );
}
