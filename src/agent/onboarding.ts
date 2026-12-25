import { randomInt } from 'node:crypto';
import type { User } from '../db/repo.js';
import { linkConflict, seerrKey } from '../db/requestOwnership.js';
import type { AppContext } from './context.js';

/**
 * New users: create a Jellyfin account, link it (and a Jellyseerr account imported from it) and send the
 * login data with a short guide. The password goes straight to WhatsApp, never through the LLM, and the
 * stored chat history only keeps a redacted copy.
 */

// No look-alikes (l/I/1, O/0) and no * _ ~ ` – WhatsApp would read those as formatting.
const PASSWORD_GROUPS = ['abcdefghjkmnpqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '!#$%+-=?@'];
const PASSWORD_CHARS = PASSWORD_GROUPS.join('');

/** 12 random characters with at least one of each group, so strict policies (Silo wants a special character) accept it. */
export function password() {
  const chars = PASSWORD_GROUPS.map((group) => group[randomInt(group.length)]);
  while (chars.length < 12) chars.push(PASSWORD_CHARS[randomInt(PASSWORD_CHARS.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** "Jörg Müller" → "joerg.mueller" */
export function usernameFor(user: User) {
  const base = (user.display_name ?? user.push_name ?? '')
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .replace(/\s+/g, '.')
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 24);
  return base.length >= 2 ? base : `nutzer${user.id}`;
}

export interface OnboardResult {
  jellyfin?: { username: string; created: boolean };
  silo?: { username: string; created: boolean };
  /** Silo needs an e-mail address the bot has to ask the user for first. */
  siloWaitingForEmail?: boolean;
  seerrUserId?: number;
  /** Text for the welcome event, so the bot knows what the user already got. */
  note?: string;
  errors: string[];
}

export async function onboardUser(ctx: AppContext, user: User): Promise<OnboardResult> {
  const { services, repo, config, messenger, logger } = ctx;
  const result: OnboardResult = { errors: [] };
  const { jellyfin, seerr } = services;
  if (!jellyfin) return { errors: ['Jellyfin ist nicht konfiguriert'] };
  if (user.jellyfin_user_id || user.jellyfin_username) return { errors: ['Nutzer hat schon ein Jellyfin-Konto verknüpft'] };

  const taken = new Set((await jellyfin.users()).map((u) => u.name.toLowerCase()));
  const base = usernameFor(user);
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}${i}`;
  const pw = password();

  const created = await jellyfin.createUser(name, pw);
  repo.updateUser(user.id, { jellyfin_username: created.name, jellyfin_user_id: created.id });
  repo.logAction(user.id, null, 'jellyfin_account_created', { username: created.name });
  result.jellyfin = { username: created.name, created: true };

  if (seerr && !user.seerr_user_id) {
    try {
      const imported = await seerr.importFromJellyfin([created.id]);
      const matches = imported.filter(u => u.jellyfinUsername?.toLowerCase() === created.name.toLowerCase());
      const su = matches[0];
      if (matches.length === 1 && seerrKey(su.id) && !repo.getUser(user.id)?.seerr_user_id && !linkConflict(repo, user.id, { seerr_user_id: su.id })) {
        repo.updateUser(user.id, { seerr_user_id: su.id });
        result.seerrUserId = su.id;
      } else result.errors.push('Jellyseerr-Konto konnte nicht eindeutig zugeordnet werden. Bitte die Verknüpfung prüfen.');
    } catch (err) {
      result.errors.push(`Jellyseerr-Import: ${(err as Error).message}`);
    }
  }

  const server = config.JELLYFIN_PUBLIC_URL ?? jellyfin.publicUrl;
  const lines = [
    '🎟️ *Dein Zugang ist da!*',
    '',
    ...(server ? [`Server: ${server}`] : []),
    `Benutzer: ${created.name}`,
    `Passwort: ${pw}`,
    '',
    '📱 So geht’s: Lade die App *Jellyfin* (App Store, Play Store oder auf dem Fernseher), gib die Server-Adresse ein und melde dich an. Im Browser geht es auch direkt über die Adresse.',
    ...(result.seerrUserId && config.SEERR_PUBLIC_URL ? ['', `🎬 Filme und Serien wünschen kannst du dir hier bei mir oder auf ${config.SEERR_PUBLIC_URL} (gleiche Anmeldedaten).`] : []),
    '',
    'Bitte ändere das Passwort nach der ersten Anmeldung (Einstellungen → Profil).',
    ...(config.ONBOARD_GUIDE ? ['', config.ONBOARD_GUIDE] : []),
  ];
  const text = lines.join('\n');
  try {
    await messenger.sendText(user, text);
    repo.addMessage(user.id, 'assistant', text.replace(`Passwort: ${pw}`, 'Passwort: •••••• (nur per WhatsApp verschickt)'));
  } catch (err) {
    logger.warn({ err, user: user.id }, 'Zugangsdaten konnten nicht gesendet werden');
    result.errors.push(`Zugangsdaten nicht zugestellt (${(err as Error).message}). Passwort im Jellyfin-Dashboard neu setzen.`);
  }

  result.note = `Der Nutzer hat gerade automatisch ein Jellyfin-Konto (Benutzer "${created.name}") bekommen und die Zugangsdaten samt kurzer Anleitung schon per Nachricht erhalten. Wiederhole die Zugangsdaten nicht, biete aber Hilfe bei der Einrichtung der App an.`;
  return result;
}

// ---------------------------------------------------------------- Silo

const siloPendingKey = (userId: number) => `silo_onboard:${userId}`;
/** Failed attempts per user and day before the bot stops trying addresses and hands over to the admin. */
export const MAX_SILO_ATTEMPTS_PER_DAY = 5;

export const siloAccountPending = (ctx: Pick<AppContext, 'repo'>, userId: number) => !!ctx.repo.getKv(siloPendingKey(userId));

export function isEmail(s: string) {
  return /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[A-Za-z]{2,}$/.test(s) && s.length <= 320;
}

const SILO_ASK_NOTE =
  'Für den Nutzer soll ein Silo-Konto angelegt werden, dafür fehlt noch seine E-Mail-Adresse. Frag ihn freundlich danach (Silo braucht sie für die Anmeldung und zum Zurücksetzen des Passworts). Sobald er sie nennt, rufst du create_silo_account mit der Adresse auf.';

const SILO_RETRY_NOTE =
  'Für den Nutzer soll ein Silo-Konto angelegt werden, mit der hinterlegten E-Mail-Adresse hat das aber nicht geklappt (vielleicht ist sie in Silo schon vergeben). Frag ihn nach seiner E-Mail-Adresse und ruf dann create_silo_account damit auf.';

/**
 * Silo account for a bot user: user name from his name, random temporary password, linked right away, login data
 * straight to WhatsApp. Without an e-mail address the user is marked as waiting and the bot asks for it.
 */
export async function onboardSilo(ctx: AppContext, user: User, email?: string): Promise<OnboardResult> {
  const { services, repo, config, messenger, logger } = ctx;
  const { silo } = services;
  if (!silo) return { errors: ['Silo ist nicht konfiguriert'] };
  if (user.silo_username) return { errors: ['Nutzer hat schon ein Silo-Konto verknüpft'] };
  const address = (email ?? user.email ?? '').trim();
  if (!address) {
    repo.setKv(siloPendingKey(user.id), new Date().toISOString());
    return { siloWaitingForEmail: true, note: SILO_ASK_NOTE, errors: [] };
  }
  if (!isEmail(address)) return { errors: [`"${address.slice(0, 80)}" ist keine gültige E-Mail-Adresse`] };
  if (address !== user.email) repo.updateUser(user.id, { email: address });

  const taken = new Set((await silo.users()).map((u) => u.username.toLowerCase()));
  const base = usernameFor(user);
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}${i}`;
  const pw = password();

  let created: { id: string; username: string };
  try {
    created = await silo.createUser(name, address, pw);
  } catch (err) {
    repo.logAction(user.id, null, 'silo_account_failed', { error: (err as Error).message.slice(0, 200) });
    throw err;
  }
  repo.updateUser(user.id, { silo_username: created.username });
  repo.deleteKv(siloPendingKey(user.id));
  repo.logAction(user.id, null, 'silo_account_created', { username: created.username });

  const server = config.SILO_PUBLIC_URL ?? silo.publicUrl;
  const lines = [
    '🎟️ *Dein Silo-Zugang ist da!*',
    '',
    ...(server ? [`Adresse: ${server}`] : []),
    `Benutzer: ${created.username}`,
    `Vorläufiges Passwort: ${pw}`,
    '',
    `📱 So geht’s: Öffne ${server ? 'die Adresse' : 'Silo'} im Browser und melde dich an. Beim ersten Anmelden wählst du ein eigenes Passwort. Danach kannst du auch Apps wie Infuse, Findroid oder die Jellyfin-App verwenden.`,
    '',
    `Die E-Mail-Adresse ${address} brauchst du, falls du dein Passwort mal vergisst.`,
    ...(config.ONBOARD_GUIDE ? ['', config.ONBOARD_GUIDE] : []),
  ];
  const text = lines.join('\n');
  const result: OnboardResult = { silo: { username: created.username, created: true }, errors: [] };
  try {
    await messenger.sendText(user, text);
    repo.addMessage(user.id, 'assistant', text.replace(`Vorläufiges Passwort: ${pw}`, 'Vorläufiges Passwort: •••••• (nur per WhatsApp verschickt)'));
  } catch (err) {
    logger.warn({ err, user: user.id }, 'Silo-Zugangsdaten konnten nicht gesendet werden');
    result.errors.push(`Zugangsdaten nicht zugestellt (${(err as Error).message}). Passwort in Silo unter Admin → Benutzer zurücksetzen.`);
  }
  result.note = `Der Nutzer hat gerade ein Silo-Konto (Benutzer "${created.username}") bekommen und die Zugangsdaten samt kurzer Anleitung schon per Nachricht erhalten. Wiederhole die Zugangsdaten nicht, biete aber Hilfe bei der Einrichtung an.`;
  return result;
}

/** Combined result of several onboardings, notes in order. */
function merge(parts: (OnboardResult | undefined)[]): OnboardResult | undefined {
  const done = parts.filter((p): p is OnboardResult => !!p);
  if (!done.length) return undefined;
  return {
    jellyfin: done.find((p) => p.jellyfin)?.jellyfin,
    silo: done.find((p) => p.silo)?.silo,
    siloWaitingForEmail: done.some((p) => p.siloWaitingForEmail) || undefined,
    seerrUserId: done.find((p) => p.seerrUserId)?.seerrUserId,
    note: done.map((p) => p.note).filter(Boolean).join(' ') || undefined,
    errors: done.flatMap((p) => p.errors),
  };
}

/**
 * At approval: onboard where enabled, never fails the approval itself. `force` decides about the Jellyfin account
 * (admin's choice in chat or web); the Silo account follows its setting ONBOARD_SILO.
 */
export async function onboardOnApproval(ctx: AppContext, user: User, force?: boolean) {
  const parts: (OnboardResult | undefined)[] = [];
  const jellyfin = force ?? ctx.config.ONBOARD_JELLYFIN;
  if (jellyfin && ctx.services.jellyfin && !user.jellyfin_user_id && !user.jellyfin_username) {
    try {
      parts.push(await onboardUser(ctx, user));
    } catch (err) {
      ctx.logger.warn({ err, user: user.id }, 'Jellyfin-Konto konnte nicht angelegt werden');
      parts.push({ errors: [`Jellyfin-Konto: ${(err as Error).message}`] });
    }
  }
  if (ctx.config.ONBOARD_SILO && ctx.services.silo && !user.silo_username) {
    try {
      parts.push(await onboardSilo(ctx, ctx.repo.getUser(user.id) ?? user));
    } catch (err) {
      ctx.logger.warn({ err, user: user.id }, 'Silo-Konto konnte nicht angelegt werden');
      // e.g. the address is taken in Silo: ask the user for another one
      ctx.repo.setKv(siloPendingKey(user.id), new Date().toISOString());
      parts.push({ siloWaitingForEmail: true, note: SILO_RETRY_NOTE, errors: [`Silo-Konto: ${(err as Error).message}`] });
    }
  }
  return merge(parts);
}
