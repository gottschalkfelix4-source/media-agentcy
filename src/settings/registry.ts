import type { EnvKey } from '../config.js';

export type SettingType = 'text' | 'textarea' | 'secret' | 'url' | 'bool' | 'int' | 'float' | 'select' | 'list';

export interface SettingDef {
  key: EnvKey;
  group: string;
  label: string;
  help?: string;
  type: SettingType;
  options?: { value: string; label: string }[];
  placeholder?: string;
  /** Default shown in the UI when neither env nor UI set a value. */
  default?: string;
  /** Only effective after a container restart. */
  restart?: boolean;
  /** Shown, but can only be changed via environment variable. */
  readOnly?: boolean;
}

export interface SettingGroup {
  id: string;
  label: string;
  description?: string;
  /** Service whose connection can be tested from this group. */
  test?: 'llm' | 'jellyfin' | 'plex' | 'silo' | 'seerr' | 'ombi' | 'sonarr' | 'radarr';
}

export const GROUPS: SettingGroup[] = [
  { id: 'general', label: 'Allgemein', description: 'Wie sich der Bot nennt und wen er als Admin kennt.' },
  { id: 'access', label: 'Zugang', description: 'Wer mit dem Bot schreiben darf.' },
  { id: 'onboarding', label: 'Neue Nutzer', description: 'Was passiert, wenn du jemanden freischaltest.' },
  { id: 'abuse', label: 'Missbrauchsschutz', description: 'Damit niemand den Bot als kostenlose KI für alles Mögliche nutzt. Gilt nicht für Admins. 0 = kein Limit.' },
  { id: 'llm', label: 'KI-Anbieter', description: 'Modell und Anbieter, mit denen der Bot denkt.', test: 'llm' },
  {
    id: 'voice',
    label: 'Sprachnachrichten',
    description:
      'Sprachnachrichten werden in Text umgewandelt (OpenAI-kompatibler Whisper-Endpoint). OpenRouter kann das nicht – nimm z. B. Groq (https://api.groq.com/openai/v1, Modell whisper-large-v3-turbo, günstig und schnell), OpenAI (whisper-1) oder einen eigenen faster-whisper-Server.',
  },
  { id: 'prompt', label: 'Persönlichkeit', description: 'Wie selbstständig der Bot arbeitet und welche Anweisungen er zusätzlich befolgt.' },
  { id: 'jellyfin', label: 'Jellyfin', test: 'jellyfin' },
  { id: 'plex', label: 'Plex', test: 'plex' },
  {
    id: 'silo',
    label: 'Silo',
    test: 'silo',
    description: 'Silo über seine eigene API (Port 8080 im Container, nicht der Jellyfin-kompatible Port 8096). Der API-Key muss einem Admin gehören.',
  },
  { id: 'seerr', label: 'Jellyseerr / Overseerr', test: 'seerr' },
  { id: 'ombi', label: 'Ombi', test: 'ombi' },
  { id: 'sonarr', label: 'Sonarr', test: 'sonarr' },
  { id: 'radarr', label: 'Radarr', test: 'radarr' },
  { id: 'autofix', label: 'Anfragen & Auto-Fix', description: 'Limits und was der Bot selbstständig reparieren darf.' },
  {
    id: 'cleanup',
    label: 'Aufräumen',
    description:
      'Hat ein Nutzer einen Film oder eine beendete Serie selbst angefragt und komplett gesehen, und hat sie sonst niemand mehr offen, fragt der Bot, ob sie gelöscht werden kann. Höchstens eine Frage pro Nutzer und Woche, nur zwischen 9 und 21 Uhr. Gelöscht wird erst, wenn der Nutzer Ja sagt und du es freigibst.',
  },
  { id: 'notify', label: 'Benachrichtigungen' },
  { id: 'digest', label: 'Wochenrückblick', description: '„Neu auf dem Server“: einmal pro Woche eine feste Nachricht (ohne KI) mit den neuen Filmen und Folgen. Nutzer können ihn mit „Wochenrückblick aus“ abbestellen.' },
  { id: 'disruption', label: 'Störungen & Wartung', description: 'Bekannte Störungen beantwortet der Bot mit einem festen Hinweis, statt jeden einzeln zu diagnostizieren. Den Wartungshinweis setzt du auf der Übersicht oder per Chat.' },
  {
    id: 'hermes',
    label: 'Hermes Agent',
    description:
      'Ernste Probleme (z. B. „Streaming geht nicht mehr“) gibt der Bot an deinen Hermes Agent weiter. Hermes sucht die Ursache, repariert sie und meldet sich beim Bot zurück – der gibt dem Nutzer Bescheid, du bekommst jeden Zwischenstand per WhatsApp. Einrichtung in Hermes: siehe README.',
  },
  { id: 'tuning', label: 'Feintuning', description: 'Gedächtnis und Verarbeitung. Normalerweise nicht nötig.' },
  { id: 'system', label: 'System', description: 'Server und Sicherheit.' },
];

const PROVIDERS = [
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'openai', label: 'OpenAI (API-Key)' },
  { value: 'anthropic', label: 'Anthropic Claude (API-Key)' },
  { value: 'chatgpt', label: 'ChatGPT-Abo (Sign in with ChatGPT)' },
  { value: 'grok', label: 'Grok-Abo (Anmeldung bei xAI)' },
  { value: 'opencode-go', label: 'OpenCode Go (Anmeldung)' },
  { value: 'custom', label: 'Eigener Endpoint (OpenAI-kompatibel)' },
];

export const SETTINGS: SettingDef[] = [
  { key: 'BOT_NAME', group: 'general', label: 'Name des Bots', type: 'text', default: 'MediaBot' },
  { key: 'SERVER_NAME', group: 'general', label: 'Name des Servers', type: 'text', default: 'unser Mediaserver', help: 'So nennt der Bot deinen Server gegenüber Nutzern.' },
  { key: 'ADMIN_NAME', group: 'general', label: 'Dein Name (Admin)', type: 'text', default: 'Admin' },
  {
    key: 'ADMIN_NUMBERS',
    group: 'general',
    label: 'Admin-Nummern',
    type: 'list',
    placeholder: '4917612345678',
    help: 'WhatsApp-Nummern mit Ländervorwahl, ohne +. Diese Nummern sprechen mit dem Admin-Agenten und bekommen Eskalationen.',
  },

  {
    key: 'UNKNOWN_USER_POLICY',
    group: 'access',
    label: 'Unbekannte Nummern',
    type: 'select',
    default: 'approval',
    options: [
      { value: 'approval', label: 'Freischaltung durch Admin' },
      { value: 'open', label: 'Jeder darf schreiben' },
      { value: 'ignore', label: 'Ignorieren' },
    ],
  },
  { key: 'REQUESTS_PER_DAY', group: 'access', label: 'Medienanfragen pro Nutzer und Tag', type: 'int', default: '10' },
  {
    key: 'REQUEST_CONFIRM',
    group: 'access',
    label: 'Vor dem Anfragen Cover zeigen und bestätigen lassen',
    type: 'bool',
    default: 'true',
    help: 'Der Bot schickt Cover, Titel und Erscheinungsdatum und fragt erst nach einem Ja an. Verhindert Anfragen für den falschen Titel.',
  },

  {
    key: 'ONBOARD_JELLYFIN',
    group: 'onboarding',
    label: 'Jellyfin-Konto automatisch anlegen',
    type: 'bool',
    default: 'false',
    help: 'Beim Freischalten legt der Bot ein Jellyfin-Konto mit Zufallspasswort an, verknüpft es (auch mit Jellyseerr) und schickt die Zugangsdaten per WhatsApp. Nur für Nutzer, die noch kein Jellyfin-Konto verknüpft haben.',
  },
  {
    key: 'ONBOARD_SILO',
    group: 'onboarding',
    label: 'Silo-Konto automatisch anlegen',
    type: 'bool',
    default: 'false',
    help: 'Beim Freischalten legt der Bot ein Silo-Konto mit vorläufigem Zufallspasswort an (Silo verlangt beim ersten Anmelden ein eigenes) und schickt die Zugangsdaten per WhatsApp. Silo braucht dafür eine E-Mail-Adresse: Ist keine hinterlegt, fragt der Bot den Nutzer im Chat danach. Nur für Nutzer ohne verknüpftes Silo-Konto.',
  },
  {
    key: 'ONBOARD_GUIDE',
    group: 'onboarding',
    label: 'Zusatz zur Anleitung',
    type: 'textarea',
    placeholder: 'z. B. „Auf dem Fernseher am besten die Jellyfin-App aus dem TV-Store nehmen. Bei Fragen einfach hier schreiben.“',
    help: 'Wird an die Nachricht mit den Zugangsdaten angehängt.',
  },

  {
    key: 'OFF_TOPIC_LIMIT',
    group: 'abuse',
    label: 'Themenfremde Anfragen bis zur Pause',
    type: 'int',
    default: '3',
    help: 'Hausaufgaben, Texte, Code usw. lehnt der Bot immer ab. Nach so vielen Versuchen in 24 h antwortet er der Person bis zu 24 h nicht mehr und sagt dir Bescheid.',
  },
  { key: 'MESSAGES_PER_DAY', group: 'abuse', label: 'Nachrichten pro Nutzer und Tag', type: 'int', default: '60', help: 'Kurz hintereinander geschickte Nachrichten zählen als eine.' },
  { key: 'TOKENS_PER_DAY', group: 'abuse', label: 'Tokens pro Nutzer und Tag', type: 'int', default: '500000', help: 'Deckelt die KI-Kosten pro Person. Eine normale Frage braucht etwa 10.000–30.000 Tokens.' },
  { key: 'MAX_MESSAGE_CHARS', group: 'abuse', label: 'Max. Zeichen pro Nachricht', type: 'int', default: '1500', help: 'Längere Nachrichten (eingefügte Texte, Code) werden gekürzt, bevor sie an die KI gehen.' },

  { key: 'LLM_PROVIDER', group: 'llm', label: 'Anbieter', type: 'select', options: PROVIDERS, default: 'openrouter' },
  { key: 'LLM_BASE_URL', group: 'llm', label: 'Endpoint-URL', type: 'url', placeholder: 'http://ollama:11434/v1', help: 'Nur für „Eigener Endpoint“ nötig (bei Anthropic höchstens ein Proxy, ohne /v1). Leer = Standard des Anbieters.' },
  { key: 'LLM_API_KEY', group: 'llm', label: 'API-Key', type: 'secret', help: 'Nicht nötig beim ChatGPT-, Grok- oder OpenCode-Go-Login. Anthropic: Key von platform.claude.com (ein Claude-Abo gilt hier nicht).' },
  { key: 'VOICE_ENABLED', group: 'voice', label: 'Sprachnachrichten verstehen', type: 'bool', default: 'false' },
  {
    key: 'STT_BASE_URL',
    group: 'voice',
    label: 'Endpoint',
    type: 'url',
    placeholder: 'https://api.groq.com/openai/v1',
    help: 'Basis-URL ohne /audio/transcriptions. Leer = KI-Anbieter von oben, falls das OpenAI ist.',
  },
  { key: 'STT_API_KEY', group: 'voice', label: 'API-Key', type: 'secret', help: 'Leer = API-Key des KI-Anbieters, falls das OpenAI ist.' },
  { key: 'STT_MODEL', group: 'voice', label: 'Modell', type: 'text', default: 'whisper-1', help: 'Groq: whisper-large-v3-turbo · OpenAI: whisper-1 oder gpt-4o-mini-transcribe' },
  { key: 'VOICE_MAX_SECONDS', group: 'voice', label: 'Maximale Länge (Sekunden)', type: 'int', default: '120', help: 'Längere Sprachnachrichten werden nicht umgewandelt, der Bot bittet um eine kürzere. 0 = kein Limit.' },

  { key: 'LLM_MODEL', group: 'llm', label: 'Modell', type: 'text', placeholder: 'Standard des Anbieters', help: 'Muss Tool-Calling können. Leer = openai/gpt-4.1-mini, bei Anthropic claude-opus-5-5, beim ChatGPT-Abo das erste Modell des Kontos, beim Grok-Abo grok-4.7, bei OpenCode Go deepseek-v4.1-flash.' },
  { key: 'LLM_MODEL_ADMIN', group: 'llm', label: 'Modell für den Admin-Chat', type: 'text', help: 'Optional, z. B. ein stärkeres Modell. Leer = wie oben.' },
  { key: 'LLM_TEMPERATURE', group: 'llm', label: 'Temperatur', type: 'float', placeholder: 'Standard des Modells', help: 'Wird bei Anthropic ignoriert (die aktuelle API nimmt keine Temperatur mehr an).' },
  { key: 'LLM_VISION', group: 'llm', label: 'Bilder an das Modell geben', type: 'bool', default: 'true', help: 'Für Screenshots von Fehlermeldungen. Das Modell muss Vision können.' },
  { key: 'CHATGPT_AUTH_FILE', group: 'llm', label: 'Datei für die ChatGPT-Anmeldung', type: 'text', placeholder: '/data/chatgpt-auth.json', help: 'Hier speichert der Bot die Anmeldung aus „Continue with ChatGPT“. Normalerweise leer lassen.' },
  { key: 'GROK_AUTH_FILE', group: 'llm', label: 'Datei für die Grok-Anmeldung', type: 'text', placeholder: '/data/grok-auth.json', help: 'Hier speichert der Bot die Anmeldung aus „Mit Grok anmelden“. Normalerweise leer lassen.' },
  { key: 'OPENCODE_GO_AUTH_FILE', group: 'llm', label: 'Datei für die OpenCode-Go-Anmeldung', type: 'text', placeholder: '/data/opencode-go-auth.json', help: 'Hier speichert der Bot die Anmeldung aus „Mit OpenCode anmelden“. Normalerweise leer lassen.' },

  {
    key: 'AUTONOMY',
    group: 'prompt',
    label: 'Arbeitsweise bei Problemen',
    type: 'select',
    default: 'autonomous',
    options: [
      { value: 'autonomous', label: 'Selbstständig' },
      { value: 'cautious', label: 'Vorsichtig' },
    ],
    help: 'Vorsichtig: Bei Unklarheit meldet der Bot schnell an dich bzw. Hermes. Selbstständig: Der Bot prüft Dienste, Downloads und Dateien, probiert mehrere Lösungen nacheinander und meldet sich nur, wenn wirklich ein Mensch gebraucht wird (Konto, Passwort, Server down, Speicher voll, alle Versuche gescheitert). Kleine Fälle landen dann nur als Ticket in der Oberfläche statt per WhatsApp.',
  },
  {
    key: 'PROMPT_EXTRA',
    group: 'prompt',
    label: 'Eigene Anweisungen',
    type: 'textarea',
    placeholder: 'z. B. „Keine Anfragen für 4K-Remuxe annehmen. Am Wochenende antworte ich erst abends.“',
    help: 'Gelten im Gespräch mit Nutzern.',
  },
  {
    key: 'ADMIN_PROMPT_EXTRA',
    group: 'prompt',
    label: 'Eigene Anweisungen für den Admin-Chat',
    type: 'textarea',
    placeholder: 'z. B. „Antworte mir kurz. Änderungen an Einstellungen ohne Rückfrage machen.“',
    help: 'Gelten nur im Chat mit dir. Der Bot kann sie auch selbst ergänzen, wenn du ihn bittest, sich etwas dauerhaft zu merken.',
  },

  { key: 'JELLYFIN_URL', group: 'jellyfin', label: 'URL (intern)', type: 'url', placeholder: 'http://192.168.1.10:8096' },
  { key: 'JELLYFIN_API_KEY', group: 'jellyfin', label: 'API-Key', type: 'secret', help: 'Dashboard → API-Schlüssel' },
  { key: 'JELLYFIN_PUBLIC_URL', group: 'jellyfin', label: 'Öffentliche Adresse', type: 'url', help: 'Wird Nutzern genannt, falls sie fragen.' },
  { key: 'PLEX_URL', group: 'plex', label: 'URL (intern)', type: 'url', placeholder: 'http://192.168.1.10:32400' },
  { key: 'PLEX_TOKEN', group: 'plex', label: 'X-Plex-Token', type: 'secret' },
  { key: 'SILO_URL', group: 'silo', label: 'URL (intern)', type: 'url', placeholder: 'http://192.168.1.10:8080' },
  { key: 'SILO_API_KEY', group: 'silo', label: 'API-Key', type: 'secret', help: 'Admin → Anmeldung & Sicherheit → API-Schlüssel → Schlüssel erstellen (beginnt mit sa_, Besitzer: ein Admin-Konto, ohne Einschränkung auf Bereiche).' },
  { key: 'SILO_PUBLIC_URL', group: 'silo', label: 'Öffentliche Adresse', type: 'url', help: 'Wird Nutzern genannt, falls sie fragen.' },
  { key: 'SEERR_URL', group: 'seerr', label: 'URL (intern)', type: 'url', placeholder: 'http://192.168.1.10:5055' },
  { key: 'SEERR_API_KEY', group: 'seerr', label: 'API-Key', type: 'secret', help: 'Einstellungen → Allgemein' },
  { key: 'SEERR_PUBLIC_URL', group: 'seerr', label: 'Öffentliche Adresse', type: 'url' },
  { key: 'OMBI_URL', group: 'ombi', label: 'URL (intern)', type: 'url' },
  { key: 'OMBI_API_KEY', group: 'ombi', label: 'API-Key', type: 'secret' },
  { key: 'SONARR_URL', group: 'sonarr', label: 'URL (intern)', type: 'url', placeholder: 'http://192.168.1.10:8989' },
  { key: 'SONARR_API_KEY', group: 'sonarr', label: 'API-Key', type: 'secret', help: 'Settings → General' },
  { key: 'RADARR_URL', group: 'radarr', label: 'URL (intern)', type: 'url', placeholder: 'http://192.168.1.10:7878' },
  { key: 'RADARR_API_KEY', group: 'radarr', label: 'API-Key', type: 'secret', help: 'Settings → General' },

  { key: 'AUTOFIX_REPLACE_FILE', group: 'autofix', label: 'Defekte Dateien selbst ersetzen', type: 'bool', default: 'true', help: 'Löscht die Datei und sucht eine neue. Höchstens einmal pro Ticket.' },
  { key: 'AUTOFIX_MAX_REPLACEMENTS_PER_DAY', group: 'autofix', label: 'Max. Ersetzungen pro Nutzer und Tag', type: 'int', default: '3' },
  { key: 'ADMIN_NOTIFY_AUTOFIX', group: 'autofix', label: 'Mich bei jedem Ersetzen informieren', type: 'bool', default: 'true', help: 'Gilt auch für Anfragen, die der Bot von sich aus wieder anstößt.' },
  {
    key: 'CLEANUP_PROTECTED', group: 'cleanup', type: 'text', label: 'Geschützte TMDB-IDs', help: 'Kommagetrennt, z. B. movie:123, tv:456',
  },
  { key: 'CLEANUP_GRACE', group: 'cleanup', type: 'bool', default: 'false', label: '24 Stunden nach Nutzerzustimmung warten' },
  { key: 'CLEANUP_REQUIRE_BIN', group: 'cleanup', type: 'bool', default: 'false', label: 'Nur mit eingerichtetem Radarr-/Sonarr-Papierkorb löschen' },
  {
    key: 'CLEANUP_OFFERS',
    group: 'cleanup',
    label: 'Nach komplett gesehenen Titeln fragen, ob sie gelöscht werden können',
    type: 'bool',
    default: 'true',
    help: 'Aus = der Bot fragt nie nach dem Löschen.',
  },
  {
    key: 'CLEANUP_AFTER_DAYS',
    group: 'cleanup',
    label: 'Nachfragen nach (Tagen seit dem letzten Schauen)',
    type: 'int',
    default: '7',
    help: 'So lange wartet der Bot nach der zuletzt geschauten Folge bzw. dem Film, bevor er fragt. 0 = sobald alles gesehen ist.',
  },
  {
    key: 'STUCK_REQUEST_DAYS',
    group: 'autofix',
    label: 'Hängende Anfragen selbst anstoßen nach (Tagen)',
    type: 'int',
    default: '3',
    help: 'Offene Anfragen, die so lange nicht fertig sind, prüft der Bot einmal am Tag von sich aus: neu suchen, Mediathek einlesen oder Anfrage wiederholen. Was er nicht lösen kann, bekommst du gesammelt. 0 = aus.',
  },

  { key: 'DIGEST_ENABLED', group: 'digest', label: 'Wochenrückblick verschicken', type: 'bool', default: 'false' },
  {
    key: 'DIGEST_DAY',
    group: 'digest',
    label: 'Wochentag',
    type: 'select',
    default: 'fr',
    options: [
      { value: 'mo', label: 'Montag' },
      { value: 'di', label: 'Dienstag' },
      { value: 'mi', label: 'Mittwoch' },
      { value: 'do', label: 'Donnerstag' },
      { value: 'fr', label: 'Freitag' },
      { value: 'sa', label: 'Samstag' },
      { value: 'so', label: 'Sonntag' },
    ],
  },
  { key: 'DIGEST_HOUR', group: 'digest', label: 'Uhrzeit (Stunde, 0–23)', type: 'int', default: '18', help: 'Zeitzone kommt aus der Umgebungsvariable TZ des Containers (z. B. Europe/Berlin).' },
  {
    key: 'OUTAGE_DETECTION',
    group: 'disruption',
    label: 'Ausfälle von Jellyfin/Plex/Silo automatisch erkennen',
    type: 'bool',
    default: 'true',
    help: 'Der Bot pingt die Mediaserver bei jeder Prüfrunde. Zweimal hintereinander nicht erreichbar = Störung: Du bekommst eine Nachricht, Nutzer einen festen Hinweis (ohne KI) und eine Entwarnung, sobald es wieder läuft.',
  },

  {
    key: 'HERMES_WEBHOOK_URL',
    group: 'hermes',
    label: 'Webhook-URL',
    type: 'url',
    placeholder: 'http://192.168.1.10:8644/webhooks/media-agentcy',
    help: 'http://<Hermes-IP>:8644/webhooks/<Routenname>. Die Route legst du in Hermes in ~/.hermes/config.yaml an (siehe README). Leer = keine Weitergabe.',
  },
  { key: 'HERMES_WEBHOOK_SECRET', group: 'hermes', label: 'Webhook-Secret', type: 'secret', help: 'Das Secret der Route. Jede Meldung wird damit signiert (HMAC-SHA256 mit Zeitstempel).' },
  {
    key: 'HERMES_CALLBACK_URL',
    group: 'hermes',
    label: 'Adresse dieses Bots für Hermes',
    type: 'url',
    placeholder: 'http://192.168.1.10:8085',
    help: 'Unter dieser Adresse erreicht Hermes den Bot, um sich zurückzumelden (…/webhook/hermes). Nimm den Host-Port aus Unraid (Standard 8085), nicht 8080. Jede Übergabe bekommt einen eigenen Schlüssel.',
  },
  {
    key: 'HERMES_MIN_SEVERITY',
    group: 'hermes',
    label: 'Automatisch weitergeben ab',
    type: 'select',
    default: 'high',
    options: [
      { value: 'critical', label: 'Kritisch (z. B. für alle kaputt)' },
      { value: 'high', label: 'Hoch (z. B. Streaming geht nicht mehr)' },
      { value: 'normal', label: 'Normal (alles, was eskaliert wird)' },
      { value: 'low', label: 'Immer' },
    ],
    help: 'Gilt für Probleme, die der Bot nicht selbst lösen kann und an dich eskaliert. Einzelne Tickets kannst du auch von Hand übergeben.',
  },
  { key: 'HERMES_OUTAGES', group: 'hermes', label: 'Erkannte Ausfälle von Jellyfin/Plex/Silo weitergeben', type: 'bool', default: 'true', help: 'Braucht „Ausfälle automatisch erkennen“ unter Störungen & Wartung.' },
  { key: 'HERMES_TIMEOUT_HOURS', group: 'hermes', label: 'Erinnern, wenn Hermes sich nicht meldet (Stunden)', type: 'int', default: '6', help: '0 = nie erinnern.' },

  { key: 'NOTIFY_POLL_MINUTES', group: 'notify', label: 'Prüfintervall (Minuten)', type: 'int', default: '5', help: 'Wie oft auf fertige Anfragen und Auto-Fixes geprüft wird.' },
  {
    key: 'NOTIFY_STYLE',
    group: 'notify',
    label: 'Stil der Benachrichtigungen',
    type: 'select',
    default: 'ai',
    options: [
      { value: 'ai', label: 'Persönlich (KI formuliert)' },
      { value: 'template', label: 'Feste Texte (spart Tokens)' },
    ],
  },
  {
    key: 'NOTIFY_COALESCE_MS',
    group: 'notify',
    label: 'Benachrichtigungen bündeln (ms)',
    type: 'int',
    default: '1500',
    help: 'Ereignisse für denselben Nutzer werden kurz gesammelt und als eine Nachricht geschickt. Verhindert Doppelmeldungen, wenn z. B. eine Anfrage und ein Auto-Fix gleichzeitig fertig werden. 0 = sofort einzeln.',
  },

  { key: 'DEBOUNCE_MS', group: 'tuning', label: 'Nachrichten bündeln (ms)', type: 'int', default: '2500', help: 'Wartezeit, um schnell hintereinander geschickte Nachrichten zusammenzufassen.' },
  { key: 'HISTORY_LIMIT', group: 'tuning', label: 'Kurzzeitgedächtnis (Nachrichten)', type: 'int', default: '20' },
  { key: 'SUMMARIZE_AFTER', group: 'tuning', label: 'Zusammenfassen ab (Nachrichten)', type: 'int', default: '40' },
  { key: 'MAX_TOOL_ROUNDS', group: 'tuning', label: 'Max. Tool-Runden pro Antwort', type: 'int', default: '12', help: 'Wie viele Prüf- und Reparaturschritte der Bot in einer Antwort machen darf.' },
  { key: 'MAX_TOOL_ROUNDS_ADMIN', group: 'tuning', label: 'Max. Tool-Runden im Admin-Chat', type: 'int', default: '25' },

  {
    key: 'LOG_LEVEL',
    group: 'system',
    label: 'Log-Level',
    type: 'select',
    default: 'info',
    options: ['debug', 'info', 'warn', 'error'].map((v) => ({ value: v, label: v })),
  },
  { key: 'HTTP_TOKEN', group: 'system', label: 'Token für /qr und Webhook', type: 'secret', help: 'Schützt die Webhook-URL (…/webhook/seerr?token=…). /qr geht ohne Token nur mit Web-Login.' },
  {
    key: 'TRUST_PROXY',
    group: 'system',
    label: 'Hinter Reverse-Proxy',
    type: 'bool',
    default: 'false',
    help: 'Nur einschalten, wenn die Oberfläche ausschließlich über einen Proxy (NPM, Traefik, SWAG …) erreichbar ist. Dann zählen X-Forwarded-For für die Login-Sperre und X-Forwarded-Proto für sichere Cookies.',
  },
  { key: 'HTTP_PORT', group: 'system', label: 'HTTP-Port', type: 'int', readOnly: true, restart: true, help: 'Nur per Umgebungsvariable änderbar.' },
  { key:'ACCOUNT_SYNC', group:'access', type:'bool', default:'false', label:'Fehlende Medienkonten alle sechs Stunden verknüpfen', help:'Ergänzt aktive Nutzer anhand der Zuordnung aus dem Nutzerimport. Erst einschalten, wenn die Kontonamen eindeutig sind.' },
  { key: 'MEDIA_CHECK_ROOT', group:'system', type:'text', label:'Verzeichnis für Dateiprüfung', readOnly:true, restart:true, help:'Nur über die Umgebung. Filmverzeichnis mit demselben Pfad wie in Radarr schreibgeschützt einbinden.' },
  { key: 'DATA_DIR', group: 'system', label: 'Datenverzeichnis', type: 'text', readOnly: true, restart: true, help: 'Nur per Umgebungsvariable änderbar.' },
];

export const SETTINGS_BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));

export const SERVICE_KEYS = new Set<string>(SETTINGS.filter((s) => ['jellyfin', 'plex', 'silo', 'seerr', 'ombi', 'sonarr', 'radarr'].includes(s.group)).map((s) => s.key));
export const LLM_KEYS = new Set<string>(SETTINGS.filter((s) => s.group === 'llm').map((s) => s.key));
