import type { BotRequest, CleanupOffer, Repo, User, UserPatch } from './repo.js';
import type { Services } from '../integrations/index.js';
import type { SeerrRequest } from '../integrations/seerr.js';

export function seerrKey(id?: number | null) {
  return id && Number.isSafeInteger(id) && id > 0 ? 'seerr:' + id : undefined;
}

export function ombiKey(name?: string | null) {
  const login = name?.trim().toLowerCase();
  return login ? 'ombi:' + login : undefined;
}

/** A disabled or pending account still reserves its link. Never guess from another service's login. */
export function linkedOwner(repo: Repo, key: string | undefined, users?: User[]): User | undefined {
  if (!key) return;
  const matches = (users ?? repo.listUsers()).filter(u => seerrKey(u.seerr_user_id) === key || ombiKey(u.ombi_username) === key);
  if (matches.length === 1 && matches[0].status === 'active') return matches[0];
}

export function linkConflict(repo: Repo, userId: number, patch: UserPatch) {
  const seerr = seerrKey(patch.seerr_user_id);
  const ombi = ombiKey(patch.ombi_username);
  if (!seerr && !ombi) return;
  for (const other of repo.listUsers()) {
    if (other.id === userId) continue;
    if (seerr && seerrKey(other.seerr_user_id) === seerr) return 'Diese Jellyseerr-ID ist bereits einem anderen Nutzer zugeordnet.';
    if (ombi && ombiKey(other.ombi_username) === ombi) return 'Dieser Ombi-Name ist bereits einem anderen Nutzer zugeordnet.';
  }
}

export type RequestRef = Pick<BotRequest, 'source' | 'external_id' | 'media_type' | 'tmdb_id'>;
type Submission = Omit<RequestRef, 'external_id'>;
const submitting = new WeakMap<Repo, Set<Submission>>();

/** The service may list an order before the POST has returned its id to the bot. */
export async function submitOrder<T>(repo: Repo, ref: Submission, submit: () => Promise<T>) {
  const pending = submitting.get(repo) ?? new Set<Submission>();
  submitting.set(repo, pending);
  pending.add(ref);
  try { return await submit(); }
  finally { pending.delete(ref); }
}

export function seerrRef(req: SeerrRequest): RequestRef {
  return { source: 'seerr', external_id: String(req.id), media_type: req.media.mediaType, tmdb_id: req.media.tmdbId };
}

export function sameMedia(a: Pick<RequestRef, 'media_type' | 'tmdb_id'>, b: Pick<RequestRef, 'media_type' | 'tmdb_id'>) {
  return a.media_type === b.media_type && a.tmdb_id === b.tmdb_id;
}

/** A TV submission can identify the parent rather than a single child request. */
export function ombiParentOrder(repo: Repo, parentId: number, tmdb?: number) {
  return repo.requestsByExternalId('ombi', String(parentId)).some(b =>
    b.owner_key === 'bot' && b.media_type === 'tv' && (!tmdb || b.tmdb_id === tmdb));
}

/** Ombi returns bare numbers on submission, while imports prefix the child/movie id with its type. */
function botOrders(repo: Repo, ref: RequestRef) {
  if (ref.source === 'seerr') {
    if (!ref.external_id) return [];
    return repo.requestsByExternalId('seerr', ref.external_id).filter(r => r.owner_key === 'bot');
  }
  const id = ref.external_id?.split(':').at(-1) ?? null;
  return repo.db.prepare(`SELECT * FROM bot_requests WHERE source='ombi' AND owner_key='bot' AND media_type=?
    AND (external_id IN (?,?) OR ((external_id IS NULL OR ? IS NULL) AND tmdb_id=?))`)
    .all(ref.media_type, id, id && ref.media_type + ':' + id, id, ref.tmdb_id) as unknown as BotRequest[];
}

/** A chat submission owns the external request even after completion. The API account is not a second requester. */
export function webOwner(repo: Repo, ref: RequestRef, key: string | undefined, users?: User[], archivedId?: number) {
  if (!ref.external_id || !key?.startsWith(ref.source + ':')) return;
  for (const pending of submitting.get(repo) ?? []) {
    if (pending.source === ref.source && pending.media_type === ref.media_type &&
        (ref.tmdb_id === null || sameMedia(pending, ref))) return;
  }
  const expected = ref.source === 'seerr' ? /^[1-9]\d*$/ : /^(movie|tv):[1-9]\d*$/;
  if (!expected.test(ref.external_id) || botOrders(repo, ref).length) return;
  const user = linkedOwner(repo, key, users);
  if (!user) return;
  // Changing a link must not transfer an existing request to another phone.
  const existing = repo.requestsByExternalId(ref.source, ref.external_id).filter(r => r.via === 'web');
  // Only a deletion receipt may reference its own just-archived row.
  if (existing.some(r => (r.archived_at && r.id !== archivedId) || !sameMedia(r, ref) ||
      (r.owner_key && (r.owner_key !== key || r.user_id !== user.id)))) return;
  if (existing.length && !existing.some(r => r.user_id === user.id)) return;
  return user;
}

/** For rechecking a held order only. Delivery requires ownsRequest as well. */
export function hasRequestOwner(repo: Repo, r: BotRequest, users?: User[]): boolean {
  if (r.via === 'web') return webOwner(repo, r, r.owner_key ?? undefined, users)?.id === r.user_id;
  const user = users ? users.find(u => u.id === r.user_id) : repo.getUser(r.user_id);
  if (r.owner_key !== 'bot' || user?.status !== 'active') return false;
  const orders = botOrders(repo, r);
  return orders.length > 0 && orders.every(o => o.user_id === r.user_id && sameMedia(o, r));
}

export function ownsRequest(repo: Repo, r: BotRequest, users?: User[]) {
  return !r.archived_at && !r.source_issue && hasRequestOwner(repo, r, users);
}

/** Re-read both records for every decision, including after asynchronous checks. */
export function validCleanup(repo: Repo, offer: CleanupOffer, expected: 'asked' | 'agreed' | 'deleted') {
  const current = repo.getCleanupOffer(offer.id);
  if (!current?.request_id || current.status !== expected || current.user_id !== offer.user_id ||
      current.recipient !== repo.getUser(current.user_id)?.wa_id) return false;
  const r = repo.getBotRequest(current.request_id);
  if (!r?.notified_at || r.user_id !== current.user_id || !sameMedia(r, current) || r.source_issue) return false;
  if (expected !== 'deleted') return ownsRequest(repo, r);
  if (!r.archived_at) return false;
  return r.via === 'web' ? webOwner(repo, r, r.owner_key ?? undefined, undefined, r.id)?.id === r.user_id
    : hasRequestOwner(repo, r);
}

/** Reuse the account list for one synchronous view only. Delivery always checks fresh links. */
export function requestView(repo: Repo, services: Services) {
  const users = repo.listUsers();
  return (r: BotRequest) => {
    const owner_verified = ownsRequest(repo, r, users);
    let hold_reason: string | undefined;
    if (r.source_issue === 'declined') hold_reason = 'Abgelehnt';
    else if (r.source_issue === 'missing') hold_reason = 'Nicht mehr gefunden';
    else if (r.source_issue === 'mismatch') hold_reason = 'Zuordnung geändert';
    else if (!services[r.source] && (!owner_verified || !r.notified_at))
      hold_reason = r.source === 'ombi' ? 'Ombi inaktiv' : 'Jellyseerr inaktiv';
    else if (!owner_verified) {
      if (r.via === 'web' && botOrders(repo, r).length) hold_reason = 'Bereits über den Bot erfasst';
      else if (users.find(u => u.id === r.user_id)?.status !== 'active') hold_reason = 'Nutzer inaktiv';
      else hold_reason = r.owner_key ? 'Verknüpfung prüfen' : 'Anfrage nicht bestätigt';
    }
    const partial = !hold_reason && !r.notified_at && r.media_type === 'tv' && repo.wasNotified('partial', String(r.id), r.user_id);
    return { owner_verified, hold_reason, partial };
  };
}
