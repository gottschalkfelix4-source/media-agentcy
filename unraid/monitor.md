# Unraid und Docker

## SSH-Zugang

SSH, die Unraid-API und der lokale Host-Monitor können unabhängig voneinander genutzt werden. Der SSH-Zugang ist für einen Linux-Host vorgesehen. Der Bot braucht Netzwerkzugriff auf dessen SSH-Port.

1. Öffne **Einstellungen → Unraid & Docker → SSH-Zugang** über eine vertrauenswürdige HTTPS-Verbindung. Der SSH-Tunnel beginnt erst am Bot. Bei HTTP werden Zugangsdaten vom Browser zum Bot im Klartext übertragen.
2. Gib IP oder DNS-Namen ohne Protokoll, Port (üblicherweise 22) und Benutzer ein. Wähle **Fingerabdruck abrufen**. Dieser Schritt sendet keine Anmeldedaten.
3. Vergleiche den SHA256-Fingerabdruck mit der Ausgabe des folgenden Befehls direkt am Server. Bestätige nur eine Übereinstimmung. Bei einem geänderten Hostschlüssel verweigert der Bot die Anmeldung, bis du ihn erneut geprüft hast.

```sh
for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done
```

4. Wähle Passwort oder eine private OpenSSH- oder PEM-Schlüsseldatei, bei Bedarf mit Passphrase. Verwende möglichst einen eigenen, eingeschränkten SSH-Zugang. Der Bot benötigt für den Verbindungstest `hostname`, `/proc/uptime`, `/proc/loadavg` und `/proc/meminfo`. Systemlogs brauchen Leserechte auf `/var/log/syslog`, Docker-Diagnosen Zugriff auf `docker ps` und `docker logs`. Beschränke die Berechtigungen auch serverseitig. Ein vollwertiger Docker-Zugang erlaubt weitreichende Änderungen am Host.
5. **SSH testen** prüft Linux-Systemwerte ohne Speicherung. **Prüfen und speichern** aktiviert den Zugang für Web-Admins und den Admin-Chat. Prüfe Docker und Syslog separat. Änderungen am Host, Port, Benutzer, Schlüsseltyp oder Fingerabdruck erfordern eine erneute Eingabe der Zugangsdaten.

Im Admin-Chat kannst du beispielsweise fragen „Prüfe per SSH die letzten Fehler von Jellyfin und das Syslog“. Der Bot liest auf Anfrage maximal 300 Syslog-Zeilen oder 300 Docker-Logzeilen aus den letzten 15 Minuten. Er übergibt nur Trefferzahlen je Fehlerart an den Chat. Treffer können sich überschneiden. Der Docker-Überblick zeigt bis zu 80 Container. SSH führt ausschließlich die eingebauten Leseabfragen aus. Freie Shell-Befehle, Neustarts und Änderungen am System sind darüber ausgeschlossen.

Die Zugangsdaten werden verschlüsselt in SQLite gespeichert. Der Schlüssel liegt separat in `DATA_DIR/ssh.key`. Schütze das gesamte Datenverzeichnis und dessen Sicherungen. Für eine Wiederherstellung aus einem Datenbank-Backup benötigst du die passende Schlüsseldatei oder musst den Zugang neu eingeben. **SSH entfernen** löscht den aktiven Eintrag. Widerrufe den Zugang bei Bedarf auch auf dem Host.

## Direkte API-Verbindung

Für die Containerliste und manuelle Neustarts reicht die Unraid-API. Der lokale Monitor ergänzt Messwerte, Logauswertung und automatische Reparaturen. Beide Verbindungen können getrennt betrieben werden.

1. Erstelle in Unraid unter **Settings → Management Access → API Keys** einen eigenen Schlüssel mit `DOCKER:READ_ANY`. Für Neustarts ist zusätzlich `DOCKER:UPDATE_ANY` erforderlich. [Unraid-API-Dokumentation](https://docs.unraid.net/API/how-to-use-the-api/)
2. Öffne in Media Agentcy **Einstellungen → Unraid & Docker**. Trage die Webadresse ein, beispielsweise `https://tower.example.com`, und füge den Schlüssel ein. Das Backend ergänzt `/graphql`. Verwende möglichst HTTPS für beide Weboberflächen. Ein Zertifikat muss für den Bot vertrauenswürdig sein. Weiterleitungen werden abgelehnt.
3. **Verbindung testen** liest die Containerliste ohne Speicherung. **Prüfen und speichern** speichert die Verbindung nach einem erfolgreichen Lesetest. Er bestätigt keine Schreibrechte. Nur ein API-Host ist gleichzeitig konfigurierbar. Der Schlüssel liegt wie die übrigen Dienstzugänge in der SQLite-Datenbank. Schütze Datenverzeichnis und Backups. Beim Entfernen der Verbindung den Schlüssel auch in Unraid widerrufen.
4. Standardmäßig ist kein Neustart freigegeben. Schalte bei Bedarf unter **Neustartfreigaben** einzelne laufende Container frei. Freigaben gelten für den exakten Namen und die ID. Nach Wechsel des Schlüssels oder Hosts werden sie zurückgesetzt. Nach Neuerstellung eines Containers ist eine neue Freigabe erforderlich.
5. Unter **Aufgaben und Betrieb → Unraid → Docker über Unraid-API** wählst du **Neu starten** und gibst den Namen zur Bestätigung ein. Der Bot nutzt die [GraphQL-Mutation docker.restart](https://github.com/unraid/api/blob/main/api/generated-schema.graphql) und prüft anschließend den Containerstatus. Der Status „running“ garantiert keine funktionierende Anwendung. Bei fehlender Mutation wird der Dienst nicht ersatzweise gestoppt.

Die direkte API ist nur für eingeloggte Web-Admins verfügbar. Die Neustartgrenzen der API gelten getrennt von denen des Host-Monitors. Pro Host und Container gilt eine Stunde Abstand und höchstens zwei Versuche innerhalb von 24 Stunden. Wer nur überwachen möchte, verwendet einen reinen Leseschlüssel und lässt beide Freigabelisten leer bzw. auf `observe`.

## Lokaler Host-Monitor

Der Monitor läuft einmal pro Minute auf dem Unraid-Host. In der Weboberfläche unter **Aufgaben und Betrieb → Unraid** erscheinen die Messwerte. Im Admin-Chat liefert „Wie geht es meinen Containern?“ einen lesenden Bericht. Der Bot braucht weder Docker-Socket noch SSH-Zugang.

## Installation

1. Kopiere `monitor.sh` und `monitor.json` mit Unix-Zeilenenden nach `/boot/config/plugins/media-agentcy/`. Nur der Host-Administrator darf diese Dateien ändern. Der Unraid-Host benötigt Bash, jq, curl, Docker, nsenter, flock und timeout.
2. Trage unter `bot` den Containernamen von Media Agentcy ein. Passe die Liste `targets` an. Jeder Eintrag enthält einen exakten Containernamen und eine HTTP- oder HTTPS-Adresse mit Port und Pfad. Verwende eine aus dem Netzwerk des Bots erreichbare Adresse ohne Zugangsdaten. Bevorzuge einen dedizierten Health-Endpunkt. Die mitgelieferten Adressen sind Beispiele für das lokale Netz und müssen zum jeweiligen Host passen.
3. Starte zum Test `bash /boot/config/plugins/media-agentcy/monitor.sh`. Prüfe die Ergebnisse in der Betriebsansicht. Der Monitor schreibt nur den aktuellen Bericht nach `/tmp/agentcy-monitor.json` im Bot-Container. Messungen älter als drei Minuten werden markiert.
4. Lege für den Dauerbetrieb auf Unraid eine eigene Datei `/boot/config/plugins/dynamix/ma-agentcy.cron` an und führe danach `/usr/local/sbin/update_cron` aus. Die Datei enthält genau diese Zeile.

```cron
* * * * * /bin/bash /boot/config/plugins/media-agentcy/monitor.sh >/dev/null 2>&1 || logger -t media-agentcy "Monitor failed"
```

Zum Abschalten die Datei aus dem Cron-Verzeichnis verschieben und erneut `update_cron` ausführen. Die übrigen Cron-Einträge unverändert lassen.

## Freigaben pro Dienst

| Wert für `mode` | Wirkung |
|---|---|
| `observe` | Nur beobachten. Auch direkte Neustartaufträge werden abgewiesen. |
| `manual` | Ein angemeldeter Admin kann nach Eingabe des Containernamens einen Neustart in der Betriebsansicht anfordern. |
| `auto` | Zusätzlich automatischer Neustart bei mehreren aufeinanderfolgenden Fehlprüfungen. |

Die Freigabe wird nur in der Hostdatei geändert und beim nächsten Durchlauf neu eingelesen. Der Bot darf seine eigene Freigabeliste nicht ändern. Ein einzelner manueller Auftrag verfällt nach 150 Sekunden. Die Hostprüfung berücksichtigt nur den exakt eingetragenen Namen. Der Monitor startet weder gestoppte noch fehlende Container und schließt den Bot selbst aus.

Standardmäßig gelten drei Fehlprüfungen, 60 Minuten Abstand und höchstens zwei Versuche in 24 Stunden pro Dienst. Zulässig sind 2 bis 30 Fehlprüfungen, 5 bis 1440 Minuten Abstand und 1 bis 5 Versuche pro Tag. Versuche werden auf dem Host unter `restarts-<Name>` protokolliert. Die Limits gelten auch für manuelle Aufträge. Nach dem Neustart prüft der Monitor bis zu fünfmal mit drei Sekunden Abstand. Er verlangt einen laufenden Container, HTTP 2xx oder 3xx und, sofern vorhanden, einen positiven Docker-Healthcheck. Bei langsamen Starts die nächste reguläre Messung prüfen.

## Auswertung

- Eine fehlende HTTP-Antwort, HTTP 5xx oder ein negativer Docker-Healthcheck zählt als Fehler. Weiterleitungen belegen Erreichbarkeit, keine funktionsfähige Anmeldung. Fehler aus Logs allein lösen keinen Neustart aus.
- Die Protokollprüfung zählt höchstens 300 Zeilen der letzten fünf Minuten pro Container nach Kategorie. Rohtexte, Zugangsdaten und Umgebungsvariablen werden nicht in den Bericht übernommen.
- CPU, RAM und GPU sind Stichproben. Intel nutzt `intel_gpu_top`, AMD den Kernelwert `gpu_busy_percent`, NVIDIA optional `nvidia-smi`. Ein Strich bedeutet fehlende Messwerte.
- Für lokale Datenträger zeigt der Monitor freien Platz, Unraid-Status, Temperatur und gemeldete Fehler. Remote-Freigaben werden nicht aktiv gelesen. Es werden keine Dateirechte verändert.
- Der Bot verschickt keine automatischen Unraid-Meldungen. Auch der tägliche Bericht enthält keine Unraid-Messwerte. Unter **Aufgaben und Betrieb → Unraid** und auf Nachfrage im Admin-Chat bleiben sie sichtbar. Neustartergebnisse stehen im Aktivitätsprotokoll. Die automatische Wiederherstellung beschränkt sich auf freigegebene Containerneustarts.
