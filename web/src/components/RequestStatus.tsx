import type { BotRequest } from '../api';
import { Badge } from './ui';

export function requestState(r: BotRequest) {
  if (r.hold_reason || !r.owner_verified) return 'unverified';
  return r.notified_at ? 'done' : 'waiting';
}

export function RequestStatus({ request }: { request: BotRequest }) {
  const state = requestState(request);
  if (state === 'unverified') return <Badge tone="warn" title="Kein Versand">{request.hold_reason || 'Verknüpfung prüfen'}</Badge>;
  if (state === 'done') return <Badge tone="ok">Verfügbar</Badge>;
  if (request.partial) return <Badge tone="info">Teilweise verfügbar</Badge>;
  return <Badge>Offen</Badge>;
}
