# MapVoteNext – SquadJS-Plugin

Admins legen in einem Discord-Kanal fest, welche Layer beim **nächsten** Map-Vote zur Wahl stehen. Das Plugin
schreibt dafür `LayerVoting.cfg` auf den Gameserver, schickt `AdminReloadServerConfig` per RCON und setzt nach dem
Vote die vorher aktive `LayerVoting.cfg` wieder ein. Der Zustand liegt in der Datenbank. Nach einem Absturz von
SquadJS oder des Gameservers stellt das Plugin den passenden Stand wieder her.

Grundlage: der Proof of Concept [BudMuecke/POCMapvoteNEXT](https://github.com/BudMuecke/POCMapvoteNEXT).
Design: `docs/superpowers/specs/2026-12-14-map-vote-next-design.md`.

## Voraussetzungen

- **Gameserver:** `MapRotationMode=LayerVote` in `Server.cfg`. Eine `VoteConfig.cfg` ohne Einschränkungen, die den
  gesetzten Layern widersprechen könnten.
- **Eine normale `LayerVoting.cfg`** auf dem Server. Sie wird beim ersten Start gesichert und ist die Standardliste.
- **Discord-Bot** mit dem Scope `applications.commands` (zusätzlich zu `bot`) eingeladen. Ohne diesen Scope erscheint
  `/nextvote` nicht.
- **SquadJS** (aktueller `master`, Node ≥ 20, discord.js ≥ 14.17) mit einem `sequelize`-Connector (z. B. `sqlite`)
  und dem `discord`-Connector. Mit älterem discord.js wären Fehlerantworten für den ganzen Kanal sichtbar.
- **Dateizugriff:** Das Plugin schreibt auf demselben Weg, auf dem SquadJS die Logs liest: `logReaderMode` `tail`
  (lokal), `sftp` oder `ftp` im **Server-Block** der SquadJS-Config. Die Zugangsdaten stehen nur dort, nie in den
  Plugin-Optionen: SquadJS schickt die Plugin-Optionen regelmäßig an die SquadJS-API.

## Installation

`map-vote-next.js` nach `squad-server/plugins/` kopieren und in der `config.json` eintragen:

```json
{
  "plugin": "MapVoteNext",
  "enabled": true,
  "discordClient": "discord",
  "database": "sqlite",
  "channelID": "123456789012345678",
  "adminRoleIDs": ["123456789012345678"],
  "layerVotingPath": "/SquadGame/ServerConfig/LayerVoting.cfg",
  "layerSources": ["https://raw.githubusercontent.com/fantinodavide/SquadLayerList/main/layers.json"],
  "layerCount": 6
}
```

| Option | Pflicht | Standard | Bedeutung |
|---|---|---|---|
| `discordClient` | ja | `discord` | Discord-Connector |
| `database` | ja | `sqlite` | Sequelize-Connector für den Zustand (Tabelle `MapVoteNext_State`) |
| `channelID` | ja | – | Kanal für `/nextvote` und alle Meldungen |
| `adminRoleIDs` | ja | – | Rollen, die `/nextvote` nutzen dürfen |
| `layerVotingPath` | ja | – | Pfad zur `LayerVoting.cfg`, wie ihn der Transport sieht: lokal bei `tail`, auf dem SFTP/FTP-Server sonst |
| `layerSources` | nein | SquadLayerList `main` | `layers.json`-URLs; bei gleichem `rawName` gewinnt die erste Quelle (z. B. zusätzlich `…/SquadLayerList/main/mods/supermod/layers.json`) |
| `layerCount` | nein | `6` | Anzahl der Pflichtfelder in `/nextvote set` (1–25) |

Layer-Quellen müssen im Format der SquadLayerList sein: `Maps[]` mit `rawName` und `factions[]` mit `factionId` und
`availableOnTeams`. Einträge ohne diese Angaben überspringt das Plugin, Fraktionen ohne Teamangabe gelten für kein
Team.

## Befehle

- `/nextvote set layer1 … layerN` – setzt die Liste für den nächsten Vote. Jedes Feld hat eine Autovervollständigung
  aus der Layer-Quelle. Ein Eintrag ist eine Layer-ID (`Gorodok_RAAS_v1`) oder Layer-ID mit Fraktionsausschluss
  `Layer|F1|F2` (`AlBasrah_AAS_v1|CAF|RGF` = CAF nicht für Team 1, RGF nicht für Team 2). Nach dem ersten `|`
  schlägt die Autovervollständigung die Fraktionen für Team 1 vor, nach dem zweiten die für Team 2. Ungültige
  Einträge werden alle auf einmal gemeldet, dann wird nichts gesetzt. Ein erneutes `set` ersetzt die Liste.
- `/nextvote status` – Phase, aktive Liste, Sicherung, letzter Abgleich.
- `/nextvote reset` – verwirft die Liste und setzt die Standardliste zurück. Geht auch während des Votes.

Fehler sieht nur der Aufrufer. Erfolgsmeldungen und Status sieht der ganze Kanal.

## Verhalten

- **Eine Liste gilt für genau einen Vote.** Danach (beim Start der nächsten Runde) schreibt das Plugin die gesicherte
  `LayerVoting.cfg` byte-genau zurück.
- **Sicherung:** Jede `LayerVoting.cfg`, die das Plugin liest und die nicht von ihm stammt, wird zur neuen Sicherung,
  also beim ersten Start und direkt vor jedem `set`. Vom Plugin geschriebene Dateien beginnen mit der Zeile
  `// MapVoteNext: written by SquadJS plugin, restored after the next vote`. Eine leere Datei oder eine
  abgeschnittene Kopie (abgebrochener Schreibvorgang) wird nie zur Sicherung, sondern neu geschrieben.
- **Jeder Schreibvorgang wird geprüft:** Das Plugin liest die Datei danach zurück und vergleicht sie. Bei SFTP kann
  das Hochladen „erfolgreich“ enden, obwohl der Server mittendrin abgelehnt hat (Quota, volle Platte). Weicht die
  Datei ab, schreibt das Plugin die vorherige Fassung zurück, schickt keinen Reload und versucht es alle 60 s erneut.
- **Ändert der Betreiber die Datei von Hand, während eine Liste aktiv ist,** wird seine Fassung zur Sicherung. Nach
  dem Vote kommt also sein neuester Stand zurück.
- **Ohne aktive Liste fasst das Plugin die Datei nicht an.**
- **Sperre:** Zwischen Rundenende und dem Start der nächsten Runde läuft der Vote, `set` ist dann gesperrt. Die
  Sperre fällt spätestens 10 Minuten nach Rundenende von selbst. Hat SquadJS den Rundenstart verpasst, die nächste
  Runde läuft aber schon, kommt dann die Standardliste zurück.
- **Datenbank beim Start nicht lesbar:** Das Plugin meldet das im Kanal, sperrt `set` und `reset` und versucht es
  alle 60 s erneut. So überschreibt es nie die gespeicherte Sicherung mit einem leeren Zustand.
- **Liste nicht angekommen:** Konnte die Datei bis zum Rundenende nicht geschrieben oder neu geladen werden (SFTP/RCON
  weg), versucht das Plugin es alle 60 s erneut. Klappt es bis Rundenende nicht, wird die Liste gelöscht und der
  Setzer im Kanal erwähnt.
- **Rundenwechsel ohne Vote** (Gameserver-Neustart, Mapwechsel durch einen Admin): Die Liste gehört zu einer Runde,
  die es nicht mehr gibt. Sie wird verworfen, die Standardliste kommt zurück, der Setzer wird erwähnt.
- **Neustart von SquadJS:** In derselben Runde setzt das Plugin die Liste wieder. Ist inzwischen eine neue Runde
  gestartet, kommt die Standardliste zurück. Die Runde erkennt das Plugin an der Match-Startzeit (5 Minuten
  Toleranz); ist sie unbekannt, gilt eine Liste nach 2,5 Stunden als veraltet.
- **Warnung:** Hat ein Admin den nächsten Layer fest gesetzt, findet der Vote womöglich nicht statt. `set` und
  `status` weisen darauf hin.

## Mehrere Server

Jeder Squad-Server bekommt seinen eigenen Kanal und seine eigene `channelID`. Teilen sich mehrere
SquadJS-Instanzen einen Bot, antwortet nur die Instanz, deren Kanal passt. `layerCount` muss dann auf allen
Instanzen gleich sein, sonst gewinnt die zuletzt registrierte Form des Befehls. Der Zustand liegt pro
Server-`id` getrennt, auch in einer gemeinsamen Datenbank.

## Prüfschritte auf einem Testserver

Diese Punkte kann nur ein echter Server beantworten:

1. Liest `AdminReloadServerConfig` die `LayerVoting.cfg` mitten in der Runde neu ein, und nutzt der Vote am
   Rundenende sie? (Laut PoC: ja.)
2. Wie viele Optionen zeigt der Vote, und zieht Squad bei längeren Listen eine Auswahl? → `layerCount` anpassen.
3. Gibt es außer `Layer|F1|F2` weitere Ausschlussformen? Das Plugin lässt nur diese zu.
4. Löst ein Mapwechsel per `AdminChangeLayer` ein Rundenende (`ROUND_ENDED`) aus? Dann gilt die Liste als
   verbraucht statt verworfen.
5. Liegt der Vote nach dem Rundenende (Endbildschirm, nach `TimeBeforeVote`)? Davon hängt die Sperre ab.
6. Beginnt die Spielzeit aus `ShowServerInfo` (SquadJS `matchStartTime`) mit jedem Match neu, beim Laden der Map?
   Davon hängt die Rundenerkennung ab.

## Test

```bash
node --test test/map-vote-next.test.mjs
```

Der Test braucht keine SquadJS-Installation. Er lädt das Plugin mit Platzhaltern für SquadJS, Discord, Datenbank und
RCON und prüft Eingaben, Dateiinhalt, Rundenwechsel, Neustart und den Discord-Befehl.
