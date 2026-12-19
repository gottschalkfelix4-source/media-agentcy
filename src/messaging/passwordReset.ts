import { randomInt } from 'node:crypto';
import type { AppContext } from '../agent/context.js';
import { password } from '../agent/onboarding.js';
import type { User } from '../db/repo.js';

type Service = 'jellyfin' | 'silo';
interface Request {
  service: Service;
  binding: string;
  command: string;
  expires: number;
}

const unavailable = 'Für dieses Konto ist kein automatischer Reset möglich. Bitte wende dich an den Admin.';
const normalize = (id: string | null) => id?.replaceAll('-', '').toLowerCase();

function binding(u: User, service: Service) {
  return JSON.stringify([u.wa_id, u.wa_jid, ...(service === 'jellyfin'
    ? [u.jellyfin_user_id, u.jellyfin_username] : [u.silo_username])]);
}

/** Only explicit private chat commands can reach this flow. No secrets in agent history or the outbox. */
export class PasswordReset {
  private requests = new Map<number, Request>();
  private choosingUntil = new Map<number, number>();

  command(user: User, text: string) {
    const cmd = text.trim().toLowerCase();
    if (/^\/passwort(?:\s|$)/.test(cmd)) return cmd;
    if ((this.choosingUntil.get(user.id) ?? 0) > Date.now() && /^(jellyfin|silo|abbrechen)$/.test(cmd)) {
      return '/passwort ' + cmd;
    }
    // A natural-language request can start the flow, never confirm it.
    const intent = /^(?:ich hab(?:e)? |kannst du (?:bitte )?)?(?:mein )?(?:(jellyfin|silo)[ -])?passwort(?: (?:für|bei|von) (jellyfin|silo))? (?:vergessen|zurücksetzen|zuruecksetzen|resetten)[.!?]*$/.exec(cmd);
    if (intent) {
      const [, prefix, suffix] = intent;
      if (prefix && suffix && prefix !== suffix) return '/passwort';
      return prefix || suffix ? '/passwort ' + (prefix || suffix) : '/passwort';
    }
  }

  async handle(ctx: AppContext, user: User, cmd: string) {
    const { repo, services, messenger } = ctx;
    const send = (text: string) => messenger.sendText(user, text);
    const pending = this.requests.get(user.id);
    this.requests.delete(user.id);
    this.choosingUntil.delete(user.id);
    if (cmd === '/passwort abbrechen') return send('Passwort-Reset abgebrochen.');

    if (cmd === '/passwort') {
      const jellyfin = user.jellyfin_user_id || user.jellyfin_username;
      if (jellyfin && user.silo_username) {
        this.choosingUntil.set(user.id, Date.now() + 300_000);
        return send('Für welches Konto möchtest du dein Passwort zurücksetzen? Antworte mit „Silo“ oder „Jellyfin“. Nur das gewählte Konto ist betroffen.');
      }
      if (!jellyfin && !user.silo_username) return send('Ich finde kein verknüpftes Jellyfin- oder Silo-Konto. Bitte wende dich an den Admin.');
      cmd = jellyfin ? '/passwort jellyfin' : '/passwort silo';
    }

    const match = /^\/passwort (jellyfin|silo)$/.exec(cmd);
    if (match) {
      const service = match[1] as Service;
      if (service === 'jellyfin'
        ? !services.jellyfin || !user.jellyfin_user_id || !user.jellyfin_username
        : !services.silo || !user.silo_username) return send(unavailable);
      const command = '/passwort ' + service + ' ' + randomInt(100000, 1000000);
      this.requests.set(user.id, { service, command, binding: binding(user, service), expires: Date.now() + 300_000 });
      const effect = service === 'jellyfin'
        ? 'Dein bisheriges Jellyfin-Passwort wird ungültig. Das neue erhältst du hier im Chat.'
        : 'Silo schickt einen Reset-Link an die im Konto hinterlegte E-Mail-Adresse.';
      return send(effect + '\nZum Bestätigen innerhalb von 5 Minuten diese Zeile senden:\n' + command + '\nZum Abbrechen: /passwort abbrechen');
    }
    if (!pending || pending.command !== cmd || pending.expires <= Date.now()) {
      return send('Bitte starte mit /passwort neu. Schick mir niemals dein Passwort.');
    }

    const { service } = pending;
    const valid = () => {
      const current = repo.getUser(user.id);
      return current?.status === 'active' && !current.bot_paused && binding(current, service) === pending.binding
        && !repo.listUsers().some((other) => other.id !== user.id && (service === 'jellyfin'
          ? normalize(other.jellyfin_user_id) === normalize(user.jellyfin_user_id)
          : other.silo_username?.toLowerCase() === user.silo_username?.toLowerCase()));
    };
    if (!valid()) return send(unavailable);
    const key = 'password_reset:' + service + ':' + user.id;
    if (Number(repo.getKv(key)) > Date.now()) return send('Bitte warte nach einem Reset-Versuch 10 Minuten.');
    repo.setKv(key, String(Date.now() + 600_000));
    const audit = (result: string) => repo.logAction(user.id, null, 'password_reset', { service, result });
    let changed = false;
    let reply: string;
    try {
      if (service === 'silo') {
        const silo = services.silo!;
        const id = await silo.passwordResetTarget(user.silo_username!);
        if (!id || !valid() || silo !== services.silo) return send(unavailable);
        const sent = await silo.sendPasswordReset(id);
        audit(sent ? 'email_sent' : 'email_unconfirmed');
        reply = sent ? 'Silo hat den Reset-Link per E-Mail verschickt. Prüfe auch den Spam-Ordner.'
          : 'Silo konnte den Versand nicht bestätigen. Prüfe dein Postfach und melde dich bei Bedarf beim Admin.';
      } else {
        const jf = services.jellyfin!;
        const id = user.jellyfin_user_id!;
        if (!await jf.canResetPassword(id, user.jellyfin_username!) || !valid() || jf !== services.jellyfin) return send(unavailable);
        const pw = password();
        await jf.setPassword(id, pw);
        changed = true;
        if (!valid()) {
          audit('delivery_cancelled');
          return send(unavailable);
        }
        await send('Dein neues Jellyfin-Passwort: ' + pw + '\nBitte ändere es nach der Anmeldung unter Einstellungen → Profil.');
        audit('delivered');
        return;
      }
    } catch {
      // Service and transport errors may include the request body.
      audit(changed ? 'delivery_failed' : 'unconfirmed');
      reply = changed ? 'Das Jellyfin-Passwort wurde geändert, aber die Zustellung ist unklar. Bitte kontaktiere den Admin.'
        : 'Ich konnte den Reset nicht bestätigen. Bitte wende dich an den Admin.';
    }
    await send(reply);
  }
}
