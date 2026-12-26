import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { AppContext } from '../agent/context.js';
import { onboardOnApproval } from '../agent/onboarding.js';
import type { User } from '../db/repo.js';
import { requestView } from '../db/requestOwnership.js';

const inviteKey = (code: string) => 'invite:' + createHash('sha256').update(code).digest('hex');
const deviceHelp = 'Sende /geräte jellyfin oder /geräte silo. Danach kannst du ein Gerät oder alle abmelden.';
const minute = 60_000;

export function accounts(ctx: AppContext, u: User) {
  const { config } = ctx;
  return [
    u.jellyfin_username && ['Jellyfin', u.jellyfin_username, config.JELLYFIN_PUBLIC_URL],
    u.silo_username && ['Silo', u.silo_username, config.SILO_PUBLIC_URL],
    u.plex_username && ['Plex', u.plex_username, 'https://app.plex.tv'],
  ].filter(Boolean).map(row => (row as string[]).filter(Boolean).join(' · '));
}

function myRequestSummary({ repo, services }: AppContext, userId: number) {
  const view = requestView(repo, services);
  const pending = repo.pendingBotRequests(userId).flatMap(r => {
    const { hold_reason, partial } = view(r);
    return hold_reason ? [] : ['• ' + r.title + (partial ? ' · teilweise verfügbar' : '')];
  });
  const available = repo.recentAvailableRequests(userId).filter(r => !view(r).hold_reason).slice(0, 3);
  const sections: string[] = [];
  if (pending.length) {
    const lines = pending.slice(0, 5);
    if (pending.length > 5) lines.push('… und ' + (pending.length - 5) + ' weitere');
    sections.push(`*Offen (${pending.length})*\n` + lines.join('\n'));
  }
  if (available.length) sections.push('*Zuletzt verfügbar*\n' + available.map(r => '• ' + r.title).join('\n'));
  return sections.join('\n\n') || 'Beim letzten Abgleich gab es keine eindeutig zugeordneten Anfragen für dich.';
}

export function quietUntil(value: string | undefined, now = new Date()) {
  if (!value) return 0;
  const [start, end] = value.split('-').map(Number);
  const hour = now.getHours();
  if (!(start < end ? hour >= start && hour < end : hour >= start || hour < end)) return 0;
  const until = new Date(now);
  until.setHours(end + (hour >= end ? 24 : 0), 0, 0, 0);
  return until.getTime();
}

type Selection = {
  account: string; service: 'silo' | 'jellyfin'; ids: string[]; expires: number; waId: string;
  confirm?: string; target?: string;
};

export class SelfService {
  private devices = new Map<number, Selection>();

  async invite(ctx: AppContext, waId: string, jid: string, text: string, pushName?: string) {
    const { repo, messenger } = ctx;
    const existing = repo.getUserByWaId(waId);
    if (existing && (existing.status !== 'pending' || existing.role !== 'user')) return;
    const code = /^\/beitreten ([a-f0-9]{24})$/i.exec(text)?.[1]?.toLowerCase();
    if (!code) return;
    const key = inviteKey(code);
    // Redeem atomically before doing any asynchronous onboarding.
    if (!repo.db.prepare('DELETE FROM kv WHERE key=? AND CAST(value AS INTEGER)>?').run(key, Date.now()).changes) return;
    const id = existing?.id ?? repo.createUser(waId, { status: 'pending', push_name: pushName ?? null }).id;
    repo.updateUser(id, { status: 'active', wa_jid: jid });
    const user = repo.getUser(id)!;
    repo.logAction(id, null, 'invite_redeemed', {});
    const result = await onboardOnApproval(ctx, user);
    await messenger.sendText(user, 'Willkommen! Dein Zugang zum Bot ist aktiv. Mit /hilfe siehst du die Befehle.'
      + (result?.siloWaitingForEmail ? '\nFür dein Silo-Konto brauche ich noch deine E-Mail-Adresse.' : '')
      + (result?.errors.length ? '\nBitte melde dich wegen der Kontoeinrichtung beim Admin.' : ''));
  }

  async handle(ctx: AppContext, u: User, text: string) {
    const { repo, messenger } = ctx;
    const send = (s: string) => messenger.sendText(u, s);
    const cmd = text.toLowerCase().trim();
    if (cmd === '/anfragen') return send(myRequestSummary(ctx, u.id));
    if (cmd === '/zugang') return send(accounts(ctx, u).join('\n') || 'Kein Konto verknüpft. Bitte frag den Admin.');
    if (cmd.startsWith('/sehzeit')) {
      const key = 'sample_playback:' + u.id;
      if (cmd === '/sehzeit aus') {
        repo.deleteKv(key);
        repo.deleteKv('watch_time:' + u.id);
        return send('Sehzeit ausgeschaltet und gespeicherte Monatswerte gelöscht.');
      }
      if (cmd === '/sehzeit an') {
        if (!u.jellyfin_user_id || ctx.config.PLAYBACK_REVIEW === false) return send('Dafür brauchst du Jellyfin und eine aktive Wiedergabeprüfung.');
        repo.setKv(key,u.jellyfin_user_id);
      }
      return send('Sehzeit ' + (repo.getKv(key) === u.jellyfin_user_id ? 'aktiv' : 'aus') +
        '. Der Bot schätzt deine Jellyfin-Sehzeit alle zehn Minuten und speichert bis zu zwölf Monatssummen. /sehzeit an oder /sehzeit aus');
    }
    if (cmd === '/einladen' && u.role === 'admin') {
      repo.db.prepare("DELETE FROM kv WHERE key LIKE 'invite:%' AND CAST(value AS INTEGER)<=?").run(Date.now());
      const code = randomBytes(12).toString('hex');
      repo.setKv(inviteKey(code), String(Date.now() + 60 * minute));
      repo.logAction(u.id, null, 'invite_created', {});
      return send('Einmalige Einladung, 60 Minuten gültig. Nur an die gewünschte Person weitergeben. Sie sendet dem Bot:\n/beitreten ' + code);
    }
    if (cmd.startsWith('/ruhe')) {
      const match = /^\/ruhe ([01]?\d|2[0-3])-([01]?\d|2[0-3])$/.exec(cmd);
      const key = 'quiet:' + u.id;
      if (cmd === '/ruhe aus') repo.deleteKv(key);
      else if (match && +match[1] !== +match[2]) repo.setKv(key, match[1] + '-' + match[2]);
      else return send('Ruhezeit in Serverzeit, z. B. /ruhe 22-8 oder /ruhe aus.');
      repo.db.prepare("UPDATE outbox SET due=0 WHERE user_id=? AND status='retry' AND attempts=0").run(u.id);
      return send('Ruhezeit für automatische Nachrichten (Serverzeit): ' + (repo.getKv(key) ?? 'aus'));
    }
    if (cmd.startsWith('/filmabend')) return this.movieNight(ctx, u, text.trim());
    if (cmd.startsWith('/gelöst') || cmd.startsWith('/offen')) {
      const match = /^\/(gelöst|offen) (\d+)$/.exec(cmd);
      const ticket = match && repo.getTicket(+match[2]);
      if (!ticket || ticket.user_id !== u.id || ticket.status !== 'resolved') return send('Kein passendes gelöstes Ticket.');
      const ok = match![1] === 'gelöst';
      repo.updateTicket(ticket.id, { status: ok ? 'closed' : 'open' });
      repo.logAction(u.id, ticket.id, ok ? 'solution_confirmed' : 'solution_failed', {});
      if (!ok) for (const admin of repo.listAdmins()) {
        const message = 'Ticket #' + ticket.id + ' wurde erneut geöffnet. Das Problem besteht weiter.';
        ctx.notify.notify({ userId: admin.id, template: message, event: message, mode: 'template' });
      }
      return send(ok ? 'Danke für die Rückmeldung! Das Ticket ist abgeschlossen.' : 'Ich habe das Ticket wieder geöffnet und den Admin informiert.');
    }
    if (!/^\/(geräte|abmelden)\b/.test(cmd)) return send('Befehl nicht verfügbar.');
    try {
      await this.manageDevices(ctx, u, cmd);
    } catch {
      return send('Geräteverwaltung nicht vollständig möglich. Prüfe mit /geräte den aktuellen Stand oder frag den Admin.');
    }
  }

  private async manageDevices(ctx: AppContext, u: User, cmd: string) {
    const send = (s: string) => ctx.messenger.sendText(u, s);
    const { jellyfin, silo } = ctx.services;
    const prev = this.devices.get(u.id);
    this.devices.delete(u.id);
    const list = /^\/geräte (jellyfin|silo)$/.exec(cmd);
    const service = list ? list[1] as Selection['service'] : prev?.service;
    if (!service || (!list && (!prev || prev.expires < Date.now() || prev.waId !== u.wa_id))) return send(deviceHelp);
    const jf = service === 'jellyfin';
    let account: string | undefined;
    if (jf && u.jellyfin_user_id && u.jellyfin_username && await jellyfin?.canResetPassword(u.jellyfin_user_id, u.jellyfin_username))
      account = u.jellyfin_user_id;
    if (!jf && u.silo_username) account = await silo?.passwordResetTarget(u.silo_username, false);
    const valid = () => {
      const current = ctx.repo.getUser(u.id);
      return current?.status === 'active' && !current.bot_paused && current.wa_id === u.wa_id
        && current.jellyfin_user_id === u.jellyfin_user_id && current.silo_username === u.silo_username
        && current.jellyfin_username === u.jellyfin_username && current.wa_jid === u.wa_jid
        && jellyfin === ctx.services.jellyfin && silo === ctx.services.silo
        && !ctx.repo.listUsers().some(other => other.id !== u.id && (jf
          ? other.jellyfin_user_id?.replaceAll('-', '').toLowerCase() === u.jellyfin_user_id?.replaceAll('-', '').toLowerCase()
          : other.silo_username?.toLowerCase() === u.silo_username?.toLowerCase()));
    };
    if (!account || !valid()) return send('Kein eindeutiges freigegebenes Konto für diesen Dienst.');
    const devices = jf ? await jellyfin!.devices(account) : await silo!.devices(account);
    if (!valid()) return;
    if (list) {
      if (!devices.length) return send('Keine Geräte gefunden.');
      this.devices.set(u.id, { service, account, waId: u.wa_id, ids: devices.map(d => d.id), expires: Date.now() + 5 * minute });
      return send(service + '\n' + devices.slice(0, 40).map((d,i) => (i+1) + '. ' + String(d.label).replace(/[\r\n]/g,' ').slice(0,60)).join('\n')
        + '\n/abmelden 1 oder /abmelden alle (auch nicht angezeigte Geräte).');
    }
    if (!prev || prev.account !== account || prev.expires < Date.now()) return send(deviceHelp);
    if (!prev.confirm) {
      const selection = /^\/abmelden (alle|\d+)$/.exec(cmd)?.[1];
      if (!selection || (selection !== 'alle' && !prev.ids[+selection - 1])) return send(deviceHelp);
      const confirm = '/abmelden ja ' + randomInt(100000, 1000000);
      this.devices.set(u.id, { ...prev, confirm, target: selection === 'alle' ? undefined : prev.ids[+selection - 1] });
      return send(service + ' · ' + (selection === 'alle' ? 'Alle Geräte' : 'Gerät ' + selection) + ' abmelden? '
        + (jf ? 'Jellyfin beendet dabei alle Sitzungen der jeweiligen Geräte-ID, auch auf gemeinsam genutzten Geräten. ' : '')
        + 'Bestätige mit:\n' + confirm);
    }
    if (cmd !== prev.confirm || (prev.target && !devices.some(d => d.id === prev.target))) return send(deviceHelp);
    if (jf) {
      for (const d of devices) {
        if (!valid()) return;
        if (!prev.target || d.id === prev.target) await jellyfin!.logout(d.id);
      }
    } else await silo!.logout(account, prev.target);
    ctx.repo.logAction(u.id, null, 'device_logout', { service, all: !prev.target });
    return send('Abmeldung bei ' + service + ' angefordert.');
  }

  private async movieNight(ctx: AppContext, u: User, text: string) {
    const send = (s: string) => ctx.messenger.sendText(u, s);
    const { repo } = ctx;
    const jf = ctx.services.jellyfin;
    if (!jf || !u.jellyfin_user_id) return send('Für den Filmabend brauchst du Jellyfin.');
    const [, arg, prefs] = /^\/filmabend(?:\s+(\S+))?(?:\s+(.+))?$/i.exec(text) ?? [];
    const key = 'night:' + u.id;
    if (arg === 'aus') { repo.deleteKv(key); return send('Teilnahme beendet.'); }
    const code = arg === 'neu' ? randomBytes(6).toString('hex') : arg?.toLowerCase();
    if (!code || !/^[a-f0-9]{12}$/.test(code)) return send('Starte mit /filmabend neu Action,Komödie. Geteilt wird nur die gemeinsame Filmauswahl.');
    const members = () => repo.listUsers('active').flatMap(user => {
      const entry = JSON.parse(repo.getKv('night:' + user.id) ?? 'null');
      if (entry && entry.until <= Date.now()) repo.deleteKv('night:' + user.id);
      return user.jellyfin_user_id && entry?.code === code && entry.until > Date.now() && entry.wa === user.wa_id
        ? [{ id: user.id, jf: user.jellyfin_user_id, genres: entry.genres as string[], until: entry.until as number }] : [];
    });
    const group = members();
    if (arg !== 'neu' && (!group.length || group.length >= 8 && !group.some(m => m.id === u.id))) return send('Filmabend ungültig, abgelaufen oder voll.');
    if (prefs || arg === 'neu') {
      const genres = (prefs ?? '').toLowerCase().split(',').map(p => p.trim()).filter(Boolean).slice(0,5);
      repo.setKv(key, JSON.stringify({ code, genres, wa: u.wa_id, until: group[0]?.until ?? Date.now() + 120 * minute }));
    }
    const people = members();
    if (!people.some(p => p.id === u.id)) return send('Zum Beitreten sende /filmabend ' + code + ' Action,Drama mit deinen Genres.');
    if (people.length < 2) return send('Für zwei Stunden einladen mit /filmabend ' + code + ' Action,Drama (eigene Genres einsetzen). Auswahl abrufen mit /filmabend ' + code + ' · Austreten mit /filmabend aus.');
    const catalogs = await Promise.all(people.map(p => jf.suggestions(p.jf, false))).catch(() => undefined);
    if (!catalogs) return send('Die gemeinsame Auswahl ist gerade nicht erreichbar. Bitte später erneut versuchen.');
    if (JSON.stringify(people) !== JSON.stringify(members())) return send('Teilnahme geändert. Bitte erneut abrufen.');
    const ranked = catalogs[0].filter(m => m.tmdb && catalogs.every(c => c.some(x => x.tmdb === m.tmdb)))
      .map(m => ({ title: m.title, points: people.filter(p => p.genres.some(g => m.genres?.some(v => v.toLowerCase().includes(g)))).length }))
      .sort((a,b) => b.points - a.points);
    return send('Gemeinsame Filmideen: ' + (ranked.slice(0,5).map(m => m.title).join(', ') || 'Keine Überschneidung in der aktuellen Auswahl.'));
  }
}
