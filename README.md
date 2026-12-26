<p align="center">
  <img src="unraid/icon.png" alt="" width="96">
</p>

<h1 align="center">Media Agentcy</h1>

<p align="center">
  <b>WhatsApp-KI-Assistent für die Nutzer deines Jellyfin-/Plex-/Silo-Servers</b><br>
  Nimmt Wünsche an, meldet Fertiges, behebt kleine Medienfehler selbst und holt dich nur, wenn's wirklich brennt.
</p>

<p align="center">
  <a href="#installation-auf-unraid">Unraid-Installation</a> ·
  <a href="#web-oberfläche">Web-Oberfläche</a> ·
  <a href="#docker-run--docker-compose">docker run / compose</a> ·
  <a href="#entwicklung">Entwicklung</a>
</p>

![Übersicht der Web-Oberfläche](docs/screenshots/dashboard.png)

## Neu in 0.2.0

Unter **Aufgaben** findest du offene Freigaben, überfällige Anfragen, Versandprobleme, Medienprüfung, Zeitplan, KI-Test und Sicherungen. Die [Betriebsanleitung](docs/betrieb.md) erklärt die optionalen Funktionen, das Wiederherstellen der Datenbank und den Wechsel auf eine frühere Version.

## Was der Bot kann

| | |
|---|---|
| 🎬 **Medienwünsche** | „Kannst du Dune 2 besorgen?“ → Suche über Jellyseerr/Overseerr oder Ombi, der Bot schickt Cover, Titel und Erscheinungsdatum und fragt erst nach einem „Ja“ an (keine Anfragen für den falschen Film), Anfrage im Namen des Nutzers, Tageslimit pro Nutzer |
| 🔍 **Anfragen nachverfolgen** | „Was ist mit meiner Anfrage?“ → der Bot prüft Jellyseerr, Radarr/Sonarr und die Mediathek, erklärt in einfachen Worten, wo es hängt, und hilft gleich: neu suchen, Mediathek neu einlesen, Anfrage wiederholen oder den Admin erinnern (mit Sperrfrist gegen Dauerschleifen) |
| 🔔 **Benachrichtigungen** | Sobald eine Anfrage verfügbar ist, bekommt der Nutzer eine persönliche WhatsApp, auch für Anfragen von der Jellyseerr-Webseite. Die Nachricht sagt nur „jetzt verfügbar“, ohne Jellyfin und Plex zu unterscheiden. Mehrere Ereignisse für denselben Nutzer werden gebündelt, und der Bot fasst doppelte Ereignisse zusammen – auch wenn Anfrage, Webseite und Auto-Fix gleichzeitig fertig werden |
| ⏳ **Hängende Anfragen** | Liegt eine Anfrage länger als 3 Tage, prüft der Bot sie selbst und stößt an, was er kann (neu suchen, Mediathek einlesen, Anfrage wiederholen). Du bekommst eine Sammelnachricht: was er angestoßen hat und was dich braucht |
| 🧹 **Aufräumen** | Hat ein Nutzer einen Film oder eine beendete Serie selbst angefragt und komplett geschaut und hat sie sonst niemand offen, fragt der Bot ihn (höchstens einmal pro Woche), ob sie gelöscht werden kann. Bei Ja bekommst du eine Freigabe-Nachricht und gibst per Chat „löschen“ oder „behalten“. Erst dann entfernt der Bot den Titel samt Dateien aus Radarr/Sonarr und Jellyseerr. Gefragt wird frühestens `CLEANUP_AFTER_DAYS` Tage (Standard 7) nach dem letzten Schauen. Beides lässt sich in der Web-Oberfläche unter Einstellungen → Aufräumen ändern, abschalten mit `CLEANUP_OFFERS=false` |
| 🌐 **Webanfragen zuordnen** | Für Webanfragen zählt nur die eindeutig verknüpfte Jellyseerr-ID oder der eindeutig verknüpfte Ombi-Anmeldename. Bei unklarer Zuordnung bleibt der Versand gesperrt. |
| 🎟️ **Zugang einrichten** | Beim Freischalten legt der Bot auf Wunsch ein Jellyfin-Konto an, übernimmt es nach Jellyseerr und schickt dem Nutzer Benutzername, Passwort und App-Anleitung per WhatsApp. Für Silo genauso: Fehlt die E-Mail-Adresse, die Silo verlangt, fragt der Bot den Nutzer im Chat danach. Das Passwort geht nie durch die KI |
| 🚧 **Störungen & Wartung** | Ist Jellyfin, Plex oder Silo nicht erreichbar, merkt der Bot das, sagt dir Bescheid und beantwortet Nutzer mit einem festen Hinweis statt Tickets und Diagnosen. Wartung kündigst du per Klick oder im Admin-Chat an. Danach bekommen alle Betroffenen eine Entwarnung |
| 📬 **Wochenrückblick** | Einmal pro Woche „Neu auf dem Server“: neue Filme und Folgen als feste Nachricht ohne KI-Kosten. Nutzer bestellen ihn mit „Wochenrückblick aus“ ab |
| 🎙️ **Sprachnachrichten** | Sprachnachrichten werden über einen Whisper-Endpoint (Groq, OpenAI oder lokal) in Text umgewandelt, der Bot antwortet ganz normal |
| 🛡️ **Missbrauchsschutz** | Der Bot bleibt beim Thema Mediaserver. Hausaufgaben, Texte, Code und Co. lehnt er ab, nach 3 Versuchen pausiert er für die Person bis zu 24 h und sagt dir Bescheid. Dazu Tageslimits für Nachrichten und Tokens und eine Längenbegrenzung für eingefügte Texte |
| 🛠️ **Problemmeldungen** | Ticket → Diagnose über Radarr/Sonarr/Jellyfin/Plex/Silo → kleine Fehler selbst beheben (Datei ersetzen, fehlende Folgen suchen, Rescan, Metadaten) → Nutzer informieren, wenn die neue Datei da ist |
| 🚨 **Eskalation** | Größere Probleme gehen per WhatsApp an dich. Du sprichst im selben Chat mit dem Agenten, er richtet den Nutzern deine Antworten aus |
| **Unraid und Docker** | Host-Auslastung, Datenträger, Fehleranalyse und Dienstprüfung. Neustarts nur mit Host-Freigabe. [Einrichtung](unraid/monitor.md) |
| 🧠 **Gedächtnis pro Nutzer** | Fakten (Geräte, Vorlieben …), laufende Zusammenfassung früherer Gespräche, Ticket- und Anfrageverlauf |
| 👥 **Nutzer-Import** | Konten aus Jellyfin, Plex, Silo und Jellyseerr auf einen Blick, zusammengeführt pro Person. WhatsApp-Nummer eintragen, importieren, fertig verknüpft |
| 🖥️ **Web-Oberfläche** | Nutzer freischalten, Chats mitlesen und übernehmen, Tickets, Token-Verbrauch, alle Einstellungen live, am Handy und am Desktop |
| 🔌 **KI frei wählbar** | OpenRouter, OpenAI, Anthropic Claude, dein ChatGPT-, Grok- oder OpenCode-Go-Abo oder jeder OpenAI-kompatible Endpoint (Ollama, LM Studio, LiteLLM …) |

Die **Unraid-API** richtest du unter **Einstellungen → Unraid & Docker** ein. Mit Serveradresse und API-Schlüssel kannst du Container unter **Aufgaben und Betrieb → Unraid** anzeigen und nach individueller Freigabe manuell neu starten. [Verbindung und Rechte einrichten](unraid/monitor.md)

Unter **Einstellungen → Unraid & Docker → SSH-Zugang** kannst du den Bot unabhängig davon per Passwort oder privatem Schlüssel mit einem Linux-Host verbinden. Danach stehen im Admin-Chat und in der Weboberfläche lesende Diagnosen für Systemlast, Docker, Syslog und Containerlogs bereit. [SSH einrichten und Hostschlüssel prüfen](unraid/monitor.md#ssh-zugang)

## Persönlicher Streaming-Assistent

Im privaten WhatsApp-Chat zeigt `/hilfe` die wichtigsten Befehle. Die folgenden Aktionen benötigen keinen KI-Aufruf.

| Nachricht | Ergebnis |
|---|---|
| `/anfragen` | Im privaten WhatsApp-Chat bis zu fünf eigene offene Wünsche und drei zuletzt als verfügbar erfasste Titel. Der Bot verwendet den letzten Abgleich und lässt gesperrte oder unklare Zuordnungen aus. |
| `/zugang` | Eigene verknüpfte Benutzernamen und öffentliche Serveradressen |
| `/passwort` | Dienst wählen und den Reset bestätigen |
| `/geräte jellyfin` oder `/geräte silo` | Geräte bzw. Anmeldungen anzeigen. Mit `/abmelden 1` oder `/abmelden alle` auswählen und die Bestätigungszeile innerhalb von fünf Minuten senden. Jellyfin beendet alle Sitzungen der jeweiligen Geräte-ID, was auch gemeinsam genutzte Geräte betrifft. Silo verwaltet Anmeldungen des gesamten Kontos, einschließlich der Haushaltsprofile. |
| `/ruhe 22-8`, `/ruhe aus` | Automatische Benachrichtigungen in der Versandwarteschlange bis zum Ende der Ruhezeit zurückstellen. Serverzeit, nur volle Stunden. Direkte Antworten und feste Admin-Nachrichten bleiben möglich. |
| `/sehzeit an`, `/sehzeit aus` | Ab Zustimmung alle zehn Minuten auf aktive Jellyfin-Wiedergabe prüfen. Bis zu zwölf Monatssummen speichern. Ausschalten löscht die Werte. Kurze Sitzungen können fehlen. |
| `/filmabend neu Action,Drama` | Zwei Stunden gültige Gruppe für bis zu acht Personen starten. Andere senden `/filmabend CODE Komödie,Krimi` mit eigenen Genres. Mit `/filmabend CODE` abfragen und mit `/filmabend aus` austreten. Nur die Schnittmenge der jeweiligen 80 Jellyfin-Vorschläge mit TMDB-ID wird bewertet. |
| `/gelöst 42` oder `/offen 42` | Eigenes gelöstes Ticket abschließen oder erneut öffnen und Admin benachrichtigen |
| `/einladen` | Nur für Admins. Erzeugt eine einmalige Einladung für 60 Minuten. Der Empfänger sendet die Zeile mit `/beitreten` an den Bot. Der Code schaltet den Bot-Zugang frei, auch bei unbekannten Nummern. Nur an die gewünschte Person weitergeben. Gesperrte Nutzer bleiben gesperrt. `ONBOARD_JELLYFIN` und `ONBOARD_SILO` steuern die Kontoerstellung. |

### Fragen im Chat

Bei aktivierter Titelbestätigung zeigt der Bot pro Treffer einmal das Cover oder die Textvorschau. Auf die anschließende Frage reicht ein „Ja“, „Ja genau“ oder 👍 als Nachricht. Bei mehreren Treffern wählst du die angezeigte Nummer. Der Bot übernimmt die angezeigten Staffeln. Ein „Nein“ verwirft die Auswahl. Eine Antwort gilt nur für die letzte Bestätigungsfrage und höchstens zwei Stunden.

- „Wie richte ich meinen Fire TV ein?“ Der Bot führt durch die Einrichtung. Bei Fehlern hilft ein Screenshot ohne private Daten. Dafür muss das gewählte Modell Bilder verarbeiten können und `LLM_VISION` aktiviert sein.
- „Mein Film ruckelt“ prüft laufende Sitzungen und die verfügbaren technischen Daten. Bei ähnlichen Problemen kann der Bot eigene bestätigte Ticketlösungen und anonymisierte Häufigkeiten erfolgreicher Reparaturen abrufen.
- „Wo war ich stehen geblieben?“ und „Was habe ich im November gesehen?“ nutzen Jellyfin. Der Rückblick berücksichtigt bis zu 500 zuletzt gesehene Einträge nach letztem Wiedergabedatum in UTC. Die summierte Laufzeit und eine optional geschätzte aktive Sehzeit sind getrennte Werte.
- „Setz die Serie auf meine Merkliste“ nutzt Seerr für Filme und Staffeln, Sonarr für neu importierte Folgen mit passender TMDB-ID. Ein Import kann vor dem Bibliotheksscan liegen. „Was erscheint demnächst?“ prüft bis zu 40 Merklisteinträge und nennt die nächsten 30 Termine. „Was ist ähnlich?“ sucht weitere Vorschläge über Seerr. Für Bestellungen gilt die bestehende Titelbestätigung.
- „Wo kann ich den Film ansehen?“ sucht in den Bibliotheken. Jellyfin benötigt `JELLYFIN_PUBLIC_URL` für Titellinks. Plex öffnet Plex Web. Für Silo optional den öffentlichen Titellink aus dem eigenen Webplayer mit `{id}` als Platzhalter in `SILO_ITEM_URL` eintragen. Ohne Vorlage nennt der Bot die öffentliche Serveradresse. Keine Tokens in Links eintragen.
- „Gibt es deutschen Ton?“ prüft verfügbare Sprachdaten. Die alternative Suche erfolgt über Radarr oder Sonarr mit den eingerichteten Profilen. Eine bestimmte Sprache ist dadurch nicht garantiert. „Suche deutsche Untertitel“ benötigt `BAZARR_URL` und `BAZARR_API_KEY` sowie eine in Radarr oder Sonarr zugeordnete Datei. Bazarr übernimmt Suche und Download. Der Bot bestätigt den Suchauftrag.

### Betrieb und Datenschutz

Der Admin kann im Chat nach inaktiven Jellyfin- und Silo-Konten, Speicherplatz, Qualitätsprüfung und Tagesbericht fragen. Standard für Inaktivität sind 90 Tage seit bekannter Kontoaktivität. Die Speicherübersicht enthält die zwölf größten Einträge und mögliche Dubletten. Bei bis zu 30 aktiven Jellyfin-Konten prüft sie zusätzlich auf Filme ohne bekannte Wiedergabe. Die Prüfung umfasst keine Wiedergaben anderer Dienste. Die neuen Berichte löschen keine Dateien und sperren keine Nutzer.

Im Bereich Benachrichtigungen sind die folgenden Einstellungen verfügbar.

- `MORNING_HOUR=8` sendet den Tagesbericht mit Status, offenen Tickets, Downloads und letzter Speicherprüfung in der eingestellten Serverstunde. `-1` deaktiviert ihn.
- `SUPPORT_FOLLOWUP=true` fragt bei gelösten Tickets nach sechs Stunden einmal nach. Offene Meldungen von mindestens zwei Nutzern zum gleichen Thema innerhalb von zwei Stunden lösen einen Admin-Hinweis aus.
- `PLAYBACK_REVIEW=true` prüft alle zehn Minuten. Drei parallele Streams oder fünf unterschiedliche Gerätenamen pro Konto und Dienst innerhalb von 24 Stunden lösen einen Prüfhinweis aus. Der Bot hält dafür Kontonamen und gekürzte Hashes der Gerätenamen vor. Zwei gemeldete Jellyfin-Wiedergabefehler innerhalb einer Stunde lösen ein Hilfsangebot aus. Die Auswertung hängt von den verfügbaren Serverprotokollen ab.
- Die Medienprüfung untersucht auch Sonarr-Folgendateien in Gruppen von vier Serien. Für kurze Dekodierproben der ersten fünf Dateien je Serie sind ein korrekt eingebundenes `MEDIA_CHECK_ROOT` und FFmpeg erforderlich.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/users.png" alt="Nutzerliste"><br><sub><b>Nutzer:</b> Status, verknüpfte Konten, Live-Status jedes Bots</sub></td>
    <td width="50%"><img src="docs/screenshots/user-import.png" alt="Nutzer aus den Medienservern importieren"><br><sub><b>Import:</b> Konten aus Jellyfin, Plex und Jellyseerr übernehmen, Handynummer dazu</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/user-chat.png" alt="Chatverlauf eines Nutzers"><br><sub><b>Chat:</b> Verlauf wie in WhatsApp, Bot pausieren und selbst schreiben</sub></td>
    <td><img src="docs/screenshots/user-memory.png" alt="Gedächtnis eines Nutzers"><br><sub><b>Gedächtnis:</b> Zusammenfassung und Fakten pro Nutzer, bearbeitbar</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/ticket.png" alt="Ticket-Detail"><br><sub><b>Tickets:</b> Diagnose, was der Bot schon versucht hat, Lösung setzen</sub></td>
    <td><img src="docs/screenshots/settings.png" alt="Einstellungen"><br><sub><b>Einstellungen:</b> alles ohne Neustart, mit Verbindungstest und Modell-Liste</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/dashboard-light.png" alt="Übersicht im hellen Design" width="50%"><br><sub><b>Hell oder dunkel:</b> folgt dem System, umschaltbar</sub></td>
  </tr>
</table>

<p align="center">
  <img src="docs/screenshots/mobile.png" alt="Nutzer-Detail auf dem Handy" width="300"><br>
  <sub>Funktioniert auch auf dem Handy</sub>
</p>

## Installation auf Unraid

### Was du brauchst

- **Eine eigene WhatsApp-Nummer für den Bot** (Zweit-SIM oder eSIM, WhatsApp Business geht auch). Die Nummer wird wie WhatsApp Web als „verknüpftes Gerät“ angemeldet.
- **Einen KI-Anbieter mit Tool-Calling**, z. B. einen [OpenRouter-API-Key](https://openrouter.ai/keys) oder ein lokales Ollama mit einem passenden Modell.
- Optional die API-Keys deiner Dienste: Jellyfin, Plex, Silo, Jellyseerr/Overseerr, Ombi, Sonarr, Radarr ([wo du sie findest](#api-keys)).

### 1. Template herunterladen

Im Unraid-Webinterface oben rechts das Terminal öffnen (`>_`) und ausführen:

```bash
wget -O /boot/config/plugins/dockerMan/templates-user/my-media-agentcy.xml https://raw.githubusercontent.com/gottschalkfelix4-source/media-agentcy/master/unraid/media-agentcy.xml
```

### 2. Container anlegen

**Docker** → **Add Container** → oben bei **Template** unter *User templates* `media-agentcy` auswählen.

| Feld | Wert | Hinweis |
|---|---|---|
| Web-Oberfläche (Port) | `8085` | Host-Port für Oberfläche, QR-Code und Webhook |
| Daten | `/mnt/user/appdata/media-agentcy` | Datenbank, WhatsApp-Login, Einstellungen. Gehört ins Backup |
| Admin-Nummer(n) | `4917612345678` | Deine Nummer, mit Ländervorwahl, ohne `+` |
| Web-Passwort | *(leer oder eigenes)* | Leer = zufälliges Passwort im Log |
| KI-Anbieter / API-Key / Modell | `openrouter` / `sk-or-…` / `openai/gpt-4.1-mini` | Geht auch später in der Oberfläche |

Unter **Show more settings** gibt es noch Endpoint-URL (für Ollama & Co.), Zeitzone, HTTP-Token und Log-Level.

Alle Felder außer Port und Datenordner sind optional: Der Container startet auch leer, den Rest stellst du in der Oberfläche ein. **Apply** klicken.

### 3. Web-Oberfläche öffnen

Im Docker-Tab auf das Icon → **WebUI**, oder direkt `http://<unraid-ip>:8085`.

Hast du kein Web-Passwort gesetzt, steht das erste Passwort im Log:

```bash
docker logs media-agentcy 2>&1 | grep "Erstes Passwort"
```

Ändern kannst du es danach unter **Einstellungen → System**.

### 4. WhatsApp verbinden

In der Oberfläche auf **WhatsApp** gehen und den QR-Code mit dem **Bot-Handy** scannen: WhatsApp → *Verknüpfte Geräte* → *Gerät hinzufügen*. Der Login bleibt im Datenordner gespeichert, auch über Updates hinweg.

### 5. Dienste einrichten

Unter **Einstellungen** KI-Anbieter (mit *Verbindung testen*), Jellyfin/Plex/Silo, Jellyseerr/Overseerr, Ombi, Sonarr und Radarr eintragen. Werte gelten sofort, ohne Neustart. Nicht eingetragene Dienste ignoriert der Bot einfach.

Als URLs funktionieren die internen Adressen, z. B. `http://192.168.1.10:8096` für Jellyfin. Läuft alles im selben Docker-Netz, gehen auch Containernamen.

### 6. Loslegen

1. Schreib dem Bot von deiner Admin-Nummer „Hi“. Du wirst automatisch als Admin angelegt.
2. Schreibt eine neue Nummer, bekommst du „🆕 Neue Nummer …“ per WhatsApp, und sie erscheint in der Oberfläche unter **Nutzer**.
3. Freischalten per Klick oder im Admin-Chat, z. B. *„Schalte #2 frei, das ist Max, Jellyfin-User max“*. Ein bestehendes Jellyseerr-Konto verknüpfst du über seine Benutzer-ID.
4. Hat die Person noch kein Konto: *„Schalte #3 frei und leg ihr ein Jellyfin-Konto an“* oder im Nutzer-Detail **Jellyfin-Konto anlegen**. Der Bot erstellt das Konto, übernimmt es nach Jellyseerr und schickt die Zugangsdaten samt App-Anleitung per WhatsApp. Mit **Einstellungen → Neue Nutzer → Jellyfin-Konto automatisch anlegen** passiert das bei jeder Freischaltung. Legst du jemanden selbst unter **Nutzer → Nutzer hinzufügen** an, gibt es dafür einen Schalter im Dialog (standardmäßig an): Konto, Zugangsdaten und Begrüßung gehen dann sofort raus.

**Oder alle auf einmal importieren:** **Nutzer** → **Aus Medienserver importieren**. Die Seite listet alle Konten aus Jellyfin, Plex, Silo und Jellyseerr. Konten derselben Person werden zusammengeführt (über Jellyseerr, Benutzername oder E-Mail). Du trägst nur noch die WhatsApp-Nummern ein (mit Ländervorwahl, z. B. `+49 151 …`) und klickst **Importieren**. Optional schreibt der Bot jedem eine kurze Begrüßung. Ist eine Nummer schon angelegt, werden nur die Konten verknüpft. Plex-Nutzer kommen von plex.tv (dein Konto und die Freunde, mit denen du den Server teilst).

### Wer erhält eine Verfügbarkeitsmeldung?

Bei einer Bestellung im Chat bleibt die Anfrage an diesen Chat gebunden, auch wenn sie auf der Webseite unter dem API-Konto erscheint. Eine Statusfrage oder ein Reparaturversuch erzeugt kein Abo. Die persönliche Merkliste bleibt unabhängig davon.

Für Webanfragen wählst du unter **Nutzer** das Jellyseerr-Konto aus oder trägst den Ombi-Anmeldenamen ein. Gleiche Namen bei Jellyfin, Plex und Silo reichen dafür nicht aus. Prüfe beim Nutzerimport die vorgeschlagenen Konten vor dem Speichern. Der automatische Kontenabgleich ergänzt keine Jellyseerr-ID anhand ähnlicher Namen.

Unter **Anfragen → Kein Versand** steht der Grund direkt in der Liste. Bei **Verknüpfung prüfen** kontrollierst du das Konto unter **Nutzer** und wählst danach **Webanfragen abgleichen**. Bei **Bereits über den Bot erfasst** übernimmt die ursprüngliche Bot-Anfrage die Benachrichtigung. Abgelehnte Anfragen und offene Wünsche bei deaktivierten Diensten zählen nicht als überfällig. Serien mit ersten verfügbaren Folgen bleiben unter **Offen**.

Bereits zugeordnete Webanfragen wechseln beim Umhängen eines Kontos nicht zu einer anderen Nummer. Beim ersten Start nach dem Update werden alte Webeinträge erneut abgeglichen. Bot-Einträge ohne protokollierte Bestellung bleiben gesperrt. Noch ausstehende alte Verfügbarkeitsmeldungen ohne prüfbaren Bezug werden verworfen. Andere Hinweise in derselben Sammelnachricht bleiben erhalten.

### Updates

Im Docker-Tab **Check for Updates** → **apply update**. Oder im Terminal:

```bash
docker pull ghcr.io/gottschalkfelix4-source/media-agentcy:latest
```

…und den Container danach im Docker-Tab neu erstellen lassen (Container anklicken → *Edit* → *Apply*). Daten und WhatsApp-Login bleiben erhalten.

### Optional: Jellyseerr-Webhook

Ohne Webhook prüft der Bot alle 5 Minuten, ob Anfragen fertig sind. Mit Webhook kommt die Nachricht sofort:

Jellyseerr → *Einstellungen → Benachrichtigungen → Webhook* → URL `http://<unraid-ip>:8085/webhook/seerr` (mit `?token=…`, falls ein HTTP-Token gesetzt ist), Ereignis *Medien verfügbar*.

### API-Keys

| Dienst | Wo |
|---|---|
| Jellyfin | Dashboard → API-Schlüssel → `+` |
| Plex | [X-Plex-Token finden](https://support.plex.tv/articles/204059436) |
| Silo | Admin → Anmeldung & Sicherheit → API-Schlüssel → *Schlüssel erstellen* (Besitzer: ein Admin-Konto, ohne Bereichs-Einschränkung). Als URL die Web-Adresse (Port 8080 im Container), nicht den Jellyfin-kompatiblen Port |
| Jellyseerr / Overseerr | Einstellungen → Allgemein → API-Schlüssel |
| Ombi | Einstellungen → Ombi → API-Key |
| Sonarr / Radarr | Settings → General → API Key |
| OpenRouter | [openrouter.ai/keys](https://openrouter.ai/keys), Modelle mit Tool-Calling: [Liste](https://openrouter.ai/models?supported_parameters=tools) |
| Anthropic | API-Key von [platform.claude.com](https://platform.claude.com/) (ein Claude-Pro/Max-Abo lässt sich laut Anthropic nicht in fremden Apps nutzen). Standardmodell `claude-opus-5-5`, Prompt-Caching automatisch. |
| ChatGPT-Abo | Kein Key: Einstellungen → KI-Anbieter → **Continue with ChatGPT**. OpenAI erlaubt als Rücksprung nur `127.0.0.1` – nach der Zustimmung lädt die Seite deshalb nicht. Die Adresse aus der Adressleiste kopieren und in der Oberfläche einfügen. Verbrauch und Limits: [ChatGPT → Einstellungen → Nutzung](https://chatgpt.com/settings/usage). |
| Grok-Abo | Kein Key: Einstellungen → KI-Anbieter → Grok-Abo → **Mit Grok anmelden**. Die Oberfläche zeigt einen Code, den du auf der xAI-Seite bestätigst (geht von jedem Gerät, kein Kopieren von Adressen). Der Bot verbindet sich danach von selbst. Welche Abos die API nutzen dürfen, entscheidet xAI (SuperGrok, X Premium+); bei „HTTP 403“ einen eigenen Anbieter mit xAI-API-Key (`https://api.x.ai/v1`) anlegen. |
| OpenCode Go | Kein Key: Einstellungen → KI-Anbieter → OpenCode Go → **Mit OpenCode anmelden**. Die Oberfläche zeigt einen Code, den du im [OpenCode Console](https://opencode.ai/console/go) bestätigst und dabei die Organisation mit dem Go-Abo wählst. Der Bot nutzt danach das Go-Kontingent; unter **Kontingent** siehst du 5-Stunden-, Wochen- und Monatsverbrauch. |

Unter Einstellungen → KI-Anbieter hat jeder Anbieter seine eigene Seite mit eigenem Key, eigener URL und eigenen Modellen. Mit **+ Anbieter hinzufügen** legst du beliebig viele eigene Endpoints an; **Diesen Anbieter verwenden** schaltet den Bot sofort um.

## docker run / docker compose

Ohne Unraid-Template, auf jedem Docker-Host:

```bash
docker run -d --name media-agentcy --restart unless-stopped -p 8085:8080 -v /mnt/user/appdata/media-agentcy:/data -e TZ=Europe/Berlin ghcr.io/gottschalkfelix4-source/media-agentcy:latest
```

Oder als `docker-compose.yml`:

```yaml
services:
  media-agentcy:
    image: ghcr.io/gottschalkfelix4-source/media-agentcy:latest
    container_name: media-agentcy
    restart: unless-stopped
    ports:
      - "8085:8080"
    volumes:
      - /mnt/user/appdata/media-agentcy:/data
    environment:
      TZ: Europe/Berlin
      # ADMIN_NUMBERS: "4917612345678"
      # LLM_API_KEY: "sk-or-..."
```

Alle Optionen, die per Umgebungsvariable gehen, stehen in [`.env.example`](.env.example). Die `docker-compose.yml` im Repo baut das Image aus dem Quellcode und liest eine `.env`:

```bash
cp .env.example .env
docker compose up -d --build
```

## Web-Oberfläche

Mit **Strg + K** oder **⌘ + K** öffnest du die Schnellsuche für Seiten, Nutzer, Tickets und Medienanfragen. Mit den Pfeiltasten wählst du einen Treffer aus. Enter öffnet ihn, Esc schließt die Suche. Bei Tickets und Anfragen durchsucht sie jeweils die letzten 300 Einträge.

Die Übersicht zeigt den Nachrichtenverlauf für 7, 14 oder 30 Tage. Der Knopf **Anfragen prüfen** gleicht nur Medienanfragen ab. Fehler der letzten Sprachnachricht bleiben bis zur nächsten erfolgreichen Umwandlung oder bis zu 24 Stunden sichtbar.

Unter **Offene Aufgaben** siehst du fehlgeschlagene WhatsApp-Nachrichten getrennt von laufenden Wiederholungen und den Zeitpunkt der letzten geprüften Datenbanksicherung. Ein Klick öffnet den Versand oder die Sicherungen. Nach 36 Stunden ohne gültige Sicherung hebt die Übersicht den Zeitpunkt hervor.

Vor dem Löschen und Ersetzen muss in Radarr bzw. Sonarr ein Papierkorb eingerichtet sein. Beim Update verfallen alte Löschfreigaben ohne eindeutige Anfrage-ID. Gelöschte Titel verschwinden aus den verfügbaren Anfragen. Seit mindestens 30 Tagen abgelehnte oder ausdrücklich als fehlend gemeldete Anfragen werden beim vollständigen Abgleich archiviert. [Details zu Aufräumen und Wiederherstellung](docs/betrieb.md)

- **Übersicht**: WhatsApp-Status, aktive Bots, wartende Nutzer, eskalierte Tickets, Nachrichten- und Token-Verbrauch, Zustand der Dienste, was gerade läuft. Dazu die Karte *Störungen & Wartung*: erkannte Ausfälle sehen, Wartungshinweis mit Dauer setzen, aufheben und Entwarnung schicken
- **Nutzer**: alle Nummern mit Status (wartet / aktiv / gesperrt) und Live-Status des jeweiligen Bots (antwortet, sammelt Nachrichten, pausiert, Fehler). Freischalten, sperren, löschen, anlegen
- **Nutzer importieren**: Konten aus Jellyfin, Plex, Silo und Jellyseerr übernehmen, pro Person zusammengeführt, WhatsApp-Nummer eintragen. Bestehende Nutzer werden erkannt und nur verknüpft
- **Nutzer-Detail**: Chatverlauf wie in WhatsApp, Gedächtnis (Zusammenfassung und Fakten bearbeiten), verknüpfte Konten, Tickets, Anfragen, Token-Verbrauch, laufende Wiedergabe
- **Übernehmen**: Den Bot eines Nutzers pausieren und selbst schreiben (geht wörtlich vom Bot-Konto raus), oder den Bot deine Nachricht formulieren lassen. Eingehende Nachrichten werden weiter gespeichert, aber nicht beantwortet
- **Tickets**: Status, Dringlichkeit, Lösung setzen und den Nutzer optional per WhatsApp informieren
- **Anfragen** zeigt Wünsche aus dem Chat und von der Jellyseerr- oder Ombi-Webseite. Suche nach Titel, Nutzer, Dienst oder Grund für einen gesperrten Versand. *Webanfragen abgleichen* holt neue Einträge sofort. Die nächste Verfügbarkeitsprüfung läuft standardmäßig innerhalb von fünf Minuten.
- **Missbrauchsschutz**: Beim Nutzer unter *Nutzung* siehst du die Zähler der letzten 24 h. Ist der Bot für jemanden pausiert, steht das im Chat, und *Limits aufheben* gibt ihn wieder frei
- **Admin-Agent**: derselbe Admin-Chat wie per WhatsApp, plus Rundnachricht an alle. Über die Sprechblase in der Kopfzeile ist der Chat auf jeder Seite erreichbar.
- **WhatsApp**: QR-Code scannen, neu verbinden, abmelden
- **Aktivität & Logs**: Aktionsprotokoll des Bots und Live-Logs
- **Einstellungen**: alle Optionen aus `.env`, live übernommen

Ein in der Oberfläche gesetzter Wert hat Vorrang vor Umgebungsvariablen. „Zurücksetzen“ an einem Feld nimmt wieder den Wert aus der Umgebung bzw. den Standard. API-Keys gibt die Oberfläche nie zurück, sie zeigt nur die letzten vier Zeichen.

> [!IMPORTANT]
> Die Oberfläche ist fürs Heimnetz gedacht. Von außen nur über VPN oder einen Reverse Proxy mit HTTPS erreichbar machen. Hinter einem Proxy `TRUST_PROXY=true` setzen, damit Login-Sperre und sichere Cookies die echte Client-Adresse bzw. HTTPS erkennen.

### Beispiele im Admin-Chat

- „Was ist mit Ticket 4?“ / „Welche Tickets sind offen?“
- „Sag Max, dass ich das am Wochenende fixe“
- „Ticket 4 ist erledigt, Festplatte war voll“
- „Wie gesund ist das System?“
- „Was weißt du über Lisa?“ / „Merk dir bei Lisa: nutzt einen Fire TV Stick“
- „Schick allen: Heute 22 Uhr Wartung, ca. 30 min“
- „Limits von Max zurücksetzen“
- „Leg Lisa ein Jellyfin-Konto an“
- „Leg Lisa ein Silo-Konto an“ (ohne bekannte E-Mail-Adresse fragt der Bot sie danach)
- „Heute Abend Wartung bis ca. 23 Uhr, Festplattentausch“ / „Wartung ist vorbei“
- „Zeig mir den Wochenrückblick“ / „Schick den Wochenrückblick jetzt raus“
- „Prüfe die GPU-Auslastung und die Docker-Protokolle“

Mit `/passwort` oder „Ich habe mein Passwort vergessen“ starten aktive Nutzer den Reset im privaten WhatsApp-Chat. Bei zwei verknüpften Konten fragt der Bot nach. Antworte innerhalb von fünf Minuten mit „Silo“ oder „Jellyfin“. Bei nur einem Konto geht es direkt zur Bestätigung. Mit `/passwort jellyfin` oder `/passwort silo` wählst du den Dienst direkt. Die angezeigte Bestätigung gilt fünf Minuten. /passwort abbrechen verwirft sie. Pro Nutzer und Dienst ist alle zehn Minuten ein Versuch möglich. Jellyfin benötigt eine hinterlegte Benutzer-ID und den passenden Namen. Das Zufallspasswort kommt direkt per WhatsApp und sollte sofort geändert werden. Prüfe deshalb beim Import die Zuordnung zur Telefonnummer. Silo benötigt eine öffentliche URL und eingerichteten Mailversand für den Reset-Link. Admin- und deaktivierte Medienkonten sind ausgeschlossen.

Befehle ohne KI: `/hilfe`, `/reset` (Verlauf leeren), `/status` (Admin: Dienste prüfen).

## So funktioniert's

```
WhatsApp (Baileys) ──► Router ──► Agent (LLM + Tools) ──► Jellyfin · Plex · Silo · Jellyseerr · Ombi · Sonarr · Radarr
   ▲                    │  ├─ Zugangskontrolle (neue Nummern → Admin)      │
   │                    │  ├─ bündelt Nachrichten, 1 Warteschlange/Nutzer   ▼
   │                    │  └─ Nutzer-Agent  |  Admin-Agent           SQLite: Nutzer, Gedächtnis, Tickets,
   └──── Antworten ◄────┘                                            Anfragen, Auto-Fix-Watches
Poller (alle 5 min): Erreichbarkeit, fertige Anfragen, Auto-Fix-Ergebnisse, hängende Anfragen, Wochenrückblick
Web-Oberfläche ──► dieselbe Datenbank, Live-Events, Einstellungen (überlagern die Umgebung)
```

Der **Nutzer-Agent** darf nur für sich selbst handeln: suchen, anfragen (erst nach bestätigtem Cover, Tageslimit), Tickets anlegen, diagnostizieren, `fix_media` (Ersetzen höchstens einmal pro Ticket und mit Tageslimit, hängende Downloads neu holen), den Server prüfen (`check_server`), eskalieren, eigenes Gedächtnis pflegen.
Unter **Persönlichkeit → Arbeitsweise bei Problemen** stellst du ein, wie selbstständig er ist. *Selbstständig* (Standard): Er muss erst selbst untersuchen oder etwas versuchen, bevor er an dich eskalieren darf (außer bei Dingen, die nur ein Mensch lösen kann, z. B. Konto oder Passwort), und Fälle mit geringer Schwere landen nur als Ticket in der Oberfläche. *Vorsichtig*: das bisherige Verhalten.

Der **Admin-Agent** (deine Nummer) kann zusätzlich Nutzer freischalten, sperren und verknüpfen, Tickets verwalten, Nutzern Nachrichten ausrichten, Rundnachrichten schicken, den Systemzustand prüfen und das Gedächtnis aller Nutzer lesen. Außerdem:
- **Einstellungen per Chat**: „Stell den Wochenrückblick auf Sonntag 19 Uhr“, „Erhöhe das Anfragelimit auf 15“ – er liest und ändert alles, was auf der Einstellungsseite steht (`list_settings`, `update_settings`). Secrets zeigt er nie an. Beim Wechsel von KI-Anbieter oder Modell testet er die neue Verbindung, bevor er speichert.
- **Freier API-Zugriff** (`service_api`) auf Jellyfin, Plex, Silo, Seerr, Ombi, Sonarr und Radarr für alles ohne eigenes Werkzeug.
- **Keine Themengrenze** im Admin-Chat, und dauerhafte Wünsche („antworte mir kürzer“) speichert er unter *Eigene Anweisungen für den Admin-Chat*.

## Sicherheit und Grenzen

- Nutzer-Agent und Admin-Agent sind getrennt. Was ein Agent darf, hängt an der Absendernummer, nicht am Text der Nachricht. Prompt-Injection von Nutzern bekommt deshalb keinen Zugriff auf Admin-Tools.
- **Missbrauchsschutz** (Einstellungen → *Missbrauchsschutz*, gilt nicht für Admins, 0 = aus): themenfremde Anfragen bis zur Pause (`OFF_TOPIC_LIMIT`, Standard 3), Nachrichten pro Tag (`MESSAGES_PER_DAY`, 60), Tokens pro Tag (`TOKENS_PER_DAY`, 500.000) und Zeichen pro Nachricht (`MAX_MESSAGE_CHARS`, 1500). Während einer Pause kostet der Bot nichts: Nachrichten werden nur gespeichert, die Person bekommt einmal einen festen Hinweis.
- `replace_file` löscht die aktuelle Datei, bevor neu gesucht wird. Das ist abschaltbar (`AUTOFIX_REPLACE_FILE=false`), läuft höchstens einmal pro Ticket und unterliegt einem Tageslimit. Findet sich nach 72 h nichts, geht es automatisch an dich.
- Beim **Kontoanlegen** erzeugt der Bot ein zufälliges Passwort und schickt es direkt per WhatsApp. Es landet weder bei der KI noch in der Oberfläche, im Verlauf steht nur `••••••`. Der Nutzer sollte es in Jellyfin ändern.
- **Sprachnachrichten** gehen an den eingestellten Transkriptions-Dienst (Einstellungen → *Sprachnachrichten*), und zwar erst, nachdem die Nummer als freigeschalteter Nutzer erkannt wurde. Mit einem lokalen faster-whisper-Server verlassen sie dein Netz nicht.
- Für **Wochenrückblick** und Wartungs-Ablauf zählt die Zeitzone des Containers (`TZ`, z. B. `Europe/Berlin`).
- Baileys ist eine **inoffizielle** WhatsApp-Bibliothek. Der Bot verschickt nur Antworten und Benachrichtigungen, mit Abstand zwischen den Nachrichten. Für Massen-Broadcasts ist er nicht gedacht.
- Das **ChatGPT-Abo** läuft über OpenAIs „Sign in with ChatGPT“ für Open-Source-Apps. Das ist bei OpenAI noch eine Vorschau; Einschränkungen siehe [Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).
- Das **Grok-Abo** nutzt xAIs Anmeldung per Code (OAuth Device Flow) mit dem gemeinsamen Client, den xAI für Fremd-Apps wie OpenClaw und OpenCode bereitstellt – auf der Bestätigungsseite kann deshalb „Grok CLI“ stehen. Eine eigene Registrierung für Apps bietet xAI nicht an.
- **OpenCode Go** nutzt den öffentlichen Console-Device-Flow (`client_id: opencode-cli`), denselben Weg wie OpenCode und OpenClaw. Die Zugangstoken liegen nur in `<DATA_DIR>/opencode-go-auth.json`; ein Abmelden im Bot löscht sie lokal, die Sitzung im OpenCode Console kann separat entfernt werden. Go ist für Coding-Agenten gedacht – für einen Chat-Support-Bot gelten die normalen Go-Nutzungsbedingungen von OpenCode.
- Gegen echte Server noch nicht vollständig getestet: Ombi (deren API ist uneinheitlich), Plex-Details sowie die ChatGPT-, Grok- und OpenCode-Go-Anbieter. Die automatischen Tests decken Jellyseerr, Radarr, Jellyfin und Silo mit einem Fake-Server ab; der OpenCode-Device-Flow und die Go-Anfragen sind mit einem Fake-Server getestet, die echte Go-Inferenz braucht ein aktives Abo. Silo ist noch vor Version 1.0, seine API kann sich ändern. Bei Silo zählen alle Profile eines Kontos zusammen.

## Entwicklung

Node 24, TypeScript, SQLite (`node:sqlite`), Hono, React + Vite + Tailwind.

```bash
npm install
npm run dev        # Bot mit Auto-Reload
npm test           # End-to-End- und Web-API-Tests mit gescriptetem LLM und Fake-Media-Stack
npm run typecheck  # Server + Web-Oberfläche
npm run build      # Server nach dist/, Web-Oberfläche nach dist/web
```

**Ohne WhatsApp im Terminal chatten:** `npm run chat`. Mit `/as admin` wechselst du in den Admin-Chat, `/as 49151…` zu einem anderen Nutzer, `/poll` stößt die Benachrichtigungsprüfung an. Tipp: `DATA_DIR=./data-dev` setzen, damit Testdaten getrennt bleiben.

**Demo der Web-Oberfläche** mit Beispieldaten, temporärer Datenbank, ohne WhatsApp und ohne echte KI (Passwort `demo`):

```bash
npm run build:web && npm run demo
```

Läuft auf http://localhost:8090. Für Frontend-Arbeit mit Hot-Reload zusätzlich `API_URL=http://localhost:8090 npm run dev:web` (http://localhost:5173).

**Screenshots und Icon neu erzeugen** (braucht die laufende Demo und ein installiertes Chrome oder Edge):

```bash
npm run screenshots
```

**Image bauen und in die Registry schieben:**

Das passiert automatisch: Bei jedem Push auf `master` prüft der GitHub-Workflow Typen, Tests und Containerstart. Anschließend baut `.github/workflows/docker.yml` das Image und schiebt es als `latest` sowie mit Versionsnummer und `sha-<Commit>` nach ghcr.io. Unter Actions → Docker-Image → „Run workflow“ lässt er sich auch von Hand starten.

Von Hand geht es so:

```bash
gh auth refresh -s write:packages
gh auth token | docker login ghcr.io -u gottschalkfelix4-source --password-stdin
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --build-arg VERSION=0.2.0 --output type=registry,oci-mediatypes=false -t ghcr.io/gottschalkfelix4-source/media-agentcy:latest -t ghcr.io/gottschalkfelix4-source/media-agentcy:0.2.0 .
```

Der Login ist nur einmal nötig. Der Build-Befehl baut und pusht in einem Schritt. Die Optionen sind nötig:

- `--platform linux/amd64`: Unraid läuft auf x86. Ohne die Angabe entsteht auf einem Mac mit Apple-Chip ein arm64-Image, das dort nicht startet.
- `--provenance=false --sbom=false`: Keine Attestation-Manifeste. Sonst pusht Docker Desktop einen Manifest-Index statt eines einfachen Image-Manifests.
- `oci-mediatypes=false`: Pusht ein klassisches Docker-Manifest statt OCI. Der Update-Check von Unraid fragt nur nach Docker-Manifesten und zeigt bei OCI-Images „not available“.

Ein neues Paket auf ghcr.io ist zuerst privat. Damit Unraid es ohne Login ziehen kann, auf GitHub unter Packages → media-agentcy → Package settings die Sichtbarkeit auf „Public“ stellen.

### Struktur

```
src/
  agent/        Agent-Schleife, Prompts, Nutzer- & Admin-Tools
  db/           SQLite-Schema + Repository
  integrations/ Jellyfin, Plex, Silo, Jellyseerr/Overseerr, Ombi, Sonarr, Radarr
  llm/          OpenAI-kompatibel (OpenRouter/OpenAI/custom), Anthropic (Messages API), ChatGPT-Abo (Sign in with ChatGPT), Grok-Abo (xAI Device Flow), OpenCode Go (Console Device Flow)
  messaging/    Router: Onboarding, Zugriff, Debounce, Warteschlangen
  notifier/     Poller: fertige Anfragen, Auto-Fix-Follow-up
  whatsapp/     Baileys-Client (QR-Login, LID→Telefonnummer, Bilder)
  server/       Web-API (Login, Nutzer, Tickets, Einstellungen, Live-Events), /health, /qr, /webhook/seerr
  settings/     Einstellungs-Registry + Speicher (Web-Werte überlagern die Umgebung, live übernommen)
  cli/          lokaler Test-Chat
web/            Admin-Oberfläche (React, Vite, Tailwind)
scripts/        demo.ts (Demo-Server), screenshots.ts (README-Bilder + Unraid-Icon)
unraid/         Unraid-Template und Icon
docs/           Screenshots
```
