# Unraid und Docker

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
- Bei wiederholten Auffälligkeiten oder ausbleibender Messung erhalten aktive Admins eine Meldung. Die automatische Wiederherstellung ist auf den freigegebenen Containerneustart beschränkt. Keine Shell-Befehle aus dem Chat, kein Löschen, kein Ändern von Netzwerken oder Freigaben.
