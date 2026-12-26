import type { ToolContext } from './tool.js';

export interface MediaChoice {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  year?: string;
  seasons?: number[];
}

interface Pending {
  messageId: number;
  expires: number;
  account: string;
  quiet: boolean;
  choices: MediaChoice[];
}

const key = (id: number) => 'media_confirm:' + id;
const account = ({ services, user }: ToolContext) => JSON.stringify([
  user.wa_id, services.seerr ? 'seerr' : 'ombi', services.seerr ? user.seerr_user_id : user.ombi_username,
]);

function label(c: MediaChoice) {
  const kind = c.mediaType === 'movie' ? 'Film' : c.seasons?.length
    ? 'Staffel ' + c.seasons.join(', ') : 'Serie, alle Staffeln';
  return `„${c.title}“ (${[kind, c.year].filter(Boolean).join(', ')})`;
}

export function question(choices: MediaChoice[]) {
  if (choices.length === 1) return 'Soll ich ' + label(choices[0]) + ' anfragen?';
  return ['Welchen Titel soll ich anfragen? Antworte mit der Nummer.',
    ...choices.map((c, i) => (i + 1) + '. ' + label(c))].join('\n');
}

export function rememberChoices(ctx: ToolContext, messageId: number) {
  const { choices, expires } = ctx.turn;
  if (!choices?.length || !ctx.config.REQUEST_CONFIRM) return;
  const pending: Pending = { messageId, choices, expires: expires ?? Date.now() + 2 * 3_600_000,
    account: account(ctx), quiet: !!ctx.turn.quiet };
  ctx.repo.setKv(key(ctx.user.id), JSON.stringify(pending));
}

// Only an answer to the last question in this conversation may authorize a request.
// Consume it synchronously, before any provider or network call.
export function takeChoices(ctx: ToolContext) {
  const { repo, user, turn } = ctx;
  const raw = repo.getKv(key(user.id));
  if (!raw) return;
  repo.deleteKv(key(user.id));
  let pending: Pending;
  try { pending = JSON.parse(raw); } catch { return; }
  const last = repo.recentMessages(user.id, 1)[0];
  if (!pending?.choices?.length || !last || last.role !== 'assistant' || last.id !== pending.messageId ||
      pending.account !== account(ctx) || pending.quiet !== !!turn.quiet || !(pending.expires > Date.now())) return;
  return pending;
}

/** Match whole answers only. A qualification like "ja, aber die andere Version" is not consent. */
export function pickChoice(text: string, choices: MediaChoice[]) {
  const answer = text.replace(/^\[Sprachnachricht\]\s*/i, '').toLowerCase().trim()
    .replace(/(?:👍[🏻-🏿]?|✅)\uFE0F?$/u, ' ja').replace(/[.,!\s]+/g,' ').trim();
  if (/^(nein|nee|nö|ne|abbrechen|stopp|doch nicht|nicht anfragen)( bitte| danke)?$/.test(answer)) return 'cancel';
  const yes = /^(?:ja+|jap|jo|jup|jawohl|genau|richtig|passt|klar|gerne|bitte|ok(?:ay)?|mach das|anfragen|bestätigen|(?:den|die|das) meine? ich|das ist (?:er|sie)|(?:der|die|das) ist (?:es|richtig))\b/;
  const additions = /^(?: (?:ja|bitte|genau|gerne|danke|richtig|richtige|passt|anfragen|mach das|meine? ich|den|die|das|der|ist|es|er|sie|stimmt|film|serie))*$/;
  if (yes.test(answer) && additions.test(answer.replace(yes,''))) {
    if (choices.length === 1 && /\b(film|serie)\b/.test(answer) &&
        answer.includes(choices[0].mediaType === 'movie' ? 'serie' : 'film')) return;
    return choices.length === 1 ? choices[0] : 'choose';
  }
  if (choices.length === 1) return;
  const number = /^(?:(?:nummer|nr) )?([1-3])(?: bitte)?$/.exec(answer);
  if (number) return choices[Number(number[1]) - 1] ?? 'choose';
  const ordinal = /^(?:den|die|das|der) (erste|zweite|dritte)n?(?: bitte)?$/.exec(answer);
  if (ordinal) return choices[['erste','zweite','dritte'].indexOf(ordinal[1])] ?? 'choose';
  const matches = choices.filter(c => c.title.toLowerCase() === answer || c.year === answer);
  if (matches.length === 1) return matches[0];
}
