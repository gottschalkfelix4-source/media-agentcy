# Media Agentcy 0.2.0 im Betrieb

## Nachrichten und Aufgaben

Unter **Aufgaben → Versand** zeigt die Weboberfläche die letzten 100 Benachrichtigungen mit Vorrang für Probleme. Ein erfolgreicher Versand bedeutet, dass WhatsApp den Sendeaufruf angenommen hat. Er bestätigt kein Lesen. Nach einem Verbindungsfehler versucht der Bot es nach 30 Sekunden, dann nach 1, 2, 4 und 8 Minuten erneut. Die Warteschlange prüft alle 15 Sekunden, was fällig ist. Nach sechs Fehlversuchen bleibt die Nachricht für den manuellen Versand liegen.

Die Warteschlange erfasst die zentralen Nutzerhinweise, Admin-Meldungen, Wochenrückblicke und Entwarnungen. Direkte Gesprächsantworten, Bilder und Zugangsdaten werden weiterhin direkt verschickt. Bei einem Absturz zwischen WhatsApp-Annahme und Datenbankbestätigung kann eine Nachricht doppelt ankommen. Pro Datenverzeichnis immer nur eine Instanz betreiben.

**Zeitplan** zeigt die letzten zehn Läufe jeder Aufgabe seit dem Start. Manuelles Starten führt echte Aufgaben aus. Freigaben für Löschungen erfolgen wie bisher im Admin-Chat mit Angebotsnummer. Die Aktivitätsansicht aktualisiert sich live. Aktivitätseinträge werden nach 90 Tagen, abgeschlossene Versanddaten nach 30 Tagen bereinigt.

**Einstellungen → Zugang** bietet den optionalen Kontenabgleich alle sechs Stunden. Er ergänzt fehlende Zuordnungen aktiver Nutzer nach den Regeln des Imports. Vorher prüfen, ob Kontonamen und E-Mails eindeutig sind.

## Medien und Reparaturen

- „Setze diese Serie auf meine Merkliste“ beobachtet Veröffentlichungsdatum, Verfügbarkeit und verfügbare Staffeln über Jellyseerr oder Overseerr. Der Bot bestellt dabei nichts. „Zeige meine Merkliste“ und „Entferne den Film von der Merkliste“ verwalten die Einträge.
- Trailer und Bewertungen erscheinen, wenn der Dienst sie liefert. Verknüpfte Jellyfin-Nutzer können nach Versionen, Sprachen und Filmempfehlungen fragen. Mit `/verlauf an` werden bereits gesehene Filme bei Empfehlungen ausgeblendet. `/verlauf aus` widerruft das. Die separate Wiedergabeprüfung für Löschvorschläge ist davon unabhängig.
- Alle sechs Stunden prüft der Bot Radarr und Sonarr auf Speicherknappheit, Download- und Importprobleme, fehlende Episoden und auffällige Filmdateien. Er vergleicht pro Lauf bis zu 20 Filme mit Jellyfin. Hinweise allein lösen keine Löschung aus.
- Optional das Filmverzeichnis **schreibgeschützt** mit demselben Pfad wie in Radarr einbinden, etwa `-v /mnt/user/Filme:/movies:ro -e MEDIA_CHECK_ROOT=/movies`. FFmpeg prüft die ersten zehn Sekunden unterstützter Filmdateien. Die Stichprobe erkennt keine Fehler außerhalb dieses Ausschnitts. Bei lokalen Installationen muss FFmpeg im Suchpfad liegen.
- Bei überwachten Reparaturen wartet der Bot nach einer Hermes-Erfolgsmeldung auf den Dateinachweis. Ohne prüfbare Datei bleibt die Rückmeldung von Hermes maßgeblich. Läuft eine Überwachung nach 72 Stunden aus, greift die konfigurierte Hermes-Schweregrenze.
- Unter **Aufräumen** schützt `CLEANUP_PROTECTED=movie:123,tv:456` einzelne TMDB-IDs. `CLEANUP_GRACE=true` sperrt die Freigabe für 24 Stunden ab Nutzerzustimmung. Danach muss der Admin erneut freigeben. `CLEANUP_REQUIRE_BIN=true` verlangt einen in Radarr bzw. Sonarr eingerichteten Papierkorb. Beide Schalter sind anfangs aus.

## KI-Test und Ersatzanbieter

Im **KI-Test** eine Rolle, einen Anbieter und optional ein Modell wählen. Wiederholte Tests werden zum Vergleich untereinander angezeigt. Der ausgewählte Dienst erhält die Testnachricht und den Systemprompt mit fiktiver Identität. Werkzeugaufrufe werden nur angezeigt. Der Test endet nach der ersten Modellantwort. Keine Zugangsdaten in die Eingabe schreiben.

Ein Ersatzanbieter ist standardmäßig deaktiviert. Wenn aktiviert, erhält er bei technischen Ausfällen auch Gesprächskontext und gegebenenfalls Anhänge. Seine Konfiguration bestimmt das Modell. Die Einrichtung erfolgt über die bestehenden Anbieterprofile.

## Sicherung und Wiederherstellung

Die Anwendung legt täglich eine geprüfte SQLite-Kopie unter `DATA_DIR/backups` ab und behält sieben Tagesstände. Der Dateiname verwendet UTC. Die Kopien enthalten personenbezogene Daten und können Zugangsdaten enthalten. Das Verzeichnis entsprechend schützen. WhatsApp-Sitzungsdateien, externe OAuth-Dateien, Medien und Umgebungsvariablen separat sichern. Für einen Systemwechsel das gesamte Datenverzeichnis bei gestopptem Container zusätzlich extern kopieren.

Unter **Aufgaben → Sicherungen** lassen sich ausgewählte Betriebsoptionen als JSON übertragen. Das ist kein vollständiges Datenbank-Backup. Der Import überschreibt nur enthaltene Schlüssel.

Mit der Compose-Datei dieses Projekts einen Tagesstand wie folgt wiederherstellen. Den Beispieldateinamen durch einen tatsächlich aufgelisteten Namen ersetzen.

```sh
docker compose stop media-agentcy
docker compose run --rm --no-deps media-agentcy node dist/cli/restore.js daily-2026-12-13.db --offline
docker compose start media-agentcy
```

Ohne Compose im gebauten Projekt bei gestopptem Bot `node dist/cli/restore.js daily-2026-12-13.db --offline` mit demselben `DATA_DIR` ausführen. Die Wiederherstellung ersetzt die aktuelle Datenbank. Wenn sie vorhanden und lesbar ist, wird sie zuvor als `before-restore-*.db` gesichert. Diese Kopien werden nicht automatisch entfernt. Anschließend neu anmelden und offene Versandaufträge vor einem manuellen Neuversand prüfen.

## Frühere Version unter Unraid

Vor Updates den Container stoppen und das gesamte Datenverzeichnis separat sichern. Für neue Veröffentlichungen ist der genaue Image-Stand unter `ghcr.io/gottschalkfelix4-source/media-agentcy:sha-<vollständiger Git-Commit>` verfügbar. Im Unraid-Template das Repository auf diesen Stand ändern. Bei inkompatiblen Datenbankänderungen vor dem Start das zum alten Image gehörige Datenverzeichnis wiederherstellen. Änderungen seit diesem Sicherungszeitpunkt fehlen dann.
