# MapVoteNext — Design

Stand: 2026-12-14. Grundlage: PoC [BudMuecke/POCMapvoteNEXT](https://github.com/BudMuecke/POCMapvoteNEXT),
SquadJS `master` (Commit `ff425fd`, liegt als Referenz in `SquadJS-master/`), Layer-Quelle wie im
Layer-Voter-Bot (`squad-layer-voter-discord-bot-master/`).

## 1. Absicht

Squad bietet am Rundenende einen Vote über die nächste Map an. Welche Layer zur Wahl stehen, steht in
`LayerVoting.cfg` (Server läuft mit `MapRotationMode=LayerVote`). Der PoC hat gezeigt: Man kann diese
Datei **mitten in der Runde** neu schreiben, `AdminReloadServerConfig` per RCON schicken, und der Vote am
Rundenende zeigt die neuen Layer — ohne Server-Neustart und ohne an die Einschränkungen der
`VoteConfig.cfg` gebunden zu sein.

Dieses Plugin bringt den PoC als SquadJS-Plugin in den Betrieb:

- Admins legen **in einem Discord-Kanal** fest, welche Layer beim **nächsten** Vote zur Wahl stehen.
  Gesetzt wird während der laufenden Runde, vor ihrem Ende.
- Eine Admin-Liste gilt **genau für einen Vote**. Danach setzt das Plugin die vorher aktive
  `LayerVoting.cfg` wieder ein, damit das Voting wie zuvor weiterläuft.
- Der Zustand liegt in der **Datenbank**. Nach einem Absturz (SquadJS oder Gameserver) findet das Plugin
  den alten Zustand wieder und stellt die passende Datei auf dem Server wieder her.
- Die Layer kommen aus einer **zentralen Quelle**: SquadLayerList-`layers.json`, URLs konfigurierbar wie
  `LAYERS_JSON_URL` im Layer-Voter-Bot.

## 2. Ziele, Nicht-Ziele, Anti-Ziele

**Ziele**

1. Slash-Befehl `/nextvote set` mit `layerCount` Feldern (Standard 6), Autovervollständigung aus der
   Layer-Quelle, auch für Fraktionsausschlüsse (`Layer|F1|F2`).
2. Prüfung jeder Eingabe gegen die Layer-Quelle, bevor irgendetwas geschrieben wird.
3. Schreiben von `LayerVoting.cfg` auf dem Weg, auf dem SquadJS die Logs liest (lokal, SFTP, FTP), danach
   `AdminReloadServerConfig`.
4. Sicherung der aktiven `LayerVoting.cfg` und Wiederherstellung nach dem Vote.
5. Persistenter Zustand, Wiederherstellung nach Neustart von SquadJS oder Gameserver.
6. `/nextvote status` und `/nextvote reset`.

**Nicht-Ziele (bewusst später)**

- Die gesicherte Standardliste per Discord ändern. Für jetzt wird sie nur gesichert und zurückgesetzt.
- Befehle im Spiel-Chat.
- Mehrere Runden im Voraus planen (Warteschlange).
- Verlauf/Statistik vergangener Votes, Sperren kürzlich gespielter Layer.
- Auswahlmenüs wie im Layer-Voter-Bot.
- Befehl zum Neuladen der Layer-Quelle (sie wird beim Start geladen).
- Eigene Transport-Einstellung getrennt vom `logReaderMode`.

**Anti-Ziele (wäre ein Fehlschlag, auch wenn es technisch läuft)**

- Zugangsdaten in den Plugin-Optionen. SquadJS schickt alle 5 Minuten die komplette Plugin-Config an die
  SquadJS-API (`squad-server/index.js:797`, README „SquadJS API“).
- Ein Server mit leerer, kaputter oder ungültiger `LayerVoting.cfg`. Nichts wird geschrieben, was nicht
  vorher geprüft wurde; Wiederherstellung schreibt die gesicherten Bytes unverändert zurück.
- Eine Sicherung, die in Wahrheit eine Admin-Liste ist. Dann wäre die ursprüngliche Datei für immer weg.
- Ein Fehler im Plugin, der SquadJS beendet. `mount()` läuft in `Promise.all` ohne Fehlerbehandlung
  (`SquadJS-master/index.js`); ein Wurf dort beendet den Prozess.

## 3. Rahmenbedingungen (aus SquadJS und PoC)

- **Plugin-Vertrag:** ES-Modul mit `export default class MapVoteNext`, liegt in
  `squad-server/plugins/`, statische Getter `description`, `defaultEnabled`, `optionsSpecification`.
  Name in der Config = Klassenname. Optionen kommen ausschließlich über `optionsSpecification`.
- **Startreihenfolge** (`SquadJS-master/index.js`): Konstruktor → `prepareToMount()` → `server.watch()`
  (RCON verbunden, `server.currentLayer` gesetzt, Log-Parser läuft) → `mount()`. In `prepareToMount()`
  gibt es noch kein RCON.
- **Discord:** discord.js v14, Connector mit den Intents Guilds, GuildMessages, MessageContent,
  GuildMembers (`squad-server/factory.js`). Kein mitgeliefertes Plugin nutzt Slash-Befehle; das bauen wir
  selbst. Der Bot muss mit dem Scope `applications.commands` eingeladen sein.
- **Events:** Es gibt **kein** Event für Vote-Start, Vote-Ende oder Vote-Ergebnis. Verfügbar:
  `ROUND_ENDED` (Log-Zeile „Match State Changed from InProgress to WaitingPostMatch“) und `NEW_GAME`
  (neue Map geladen, Staging beginnt). `server.nextLayerToBeVoted` (aus `ShowNextMap`, alle 30 s) sagt,
  ob der nächste Layer per Vote bestimmt wird.
- **Datenbank:** `sequelize`-Connector von SquadJS (sqlite/mysql/postgres), Muster wie `db-log.js`.
- **Dateizugriff:** `server.options.logReaderMode` (`tail` | `sftp` | `ftp`) mit `server.options.sftp`
  bzw. `server.options.ftp`. Diese liegen im Server-Block der Config und werden nicht an die API
  geschickt. `basic-ftp` ist direkte Abhängigkeit von `squad-server`; `ssh2-sftp-client` kommt nur
  transitiv über `ftp-tail` (wird durch Yarn-Workspaces ins Wurzel-`node_modules` gehoben).
- **LayerVoting.cfg** (Kommentar-Header aus dem PoC): ein Layer pro Zeile, Layer-ID (`rawName`), nicht
  Anzeigename. Ausschluss `AlBasrah_AAS_v1|CAF|RGF` = CAF nicht für Team 1, RGF nicht für Team 2.
  Kommentare nur als eigene Zeile mit `//`.
- **Voraussetzungen auf dem Server** (aus dem PoC-README): `MapRotationMode=LayerVote` in `Server.cfg`;
  eine `VoteConfig.cfg` ohne Einschränkungen, die den gesetzten Layern widersprechen könnten.

## 4. Ansätze (entschieden)

**Eingabe in Discord**

| Ansatz | Abwägung | Entscheidung |
|---|---|---|
| Slash-Befehl mit Autovervollständigung | Keine Tippfehler, Layer-IDs müssen nicht bekannt sein; wie im PoC (`/change-vote` mit 6 Feldern). Mehr Code: Registrierung, Interaktions-Handling, Scope `applications.commands`. | **Gewählt** (vom Nutzer) |
| Textbefehl `!nextvote …` im Kanal | Wenig Code, SquadJS-üblich; Admins müssen exakte IDs kennen. | verworfen |
| Auswahlmenüs (Karte → Modus → Fraktion) | Dutzende Klicks pro Vote, Discord-Limit 25 Einträge pro Menü. | verworfen |

**Standardliste nach dem Vote**

| Ansatz | Abwägung | Entscheidung |
|---|---|---|
| A) Gesicherte, aktive LayerVoting.cfg zurückschreiben | Admin-Liste gilt für einen Vote, danach läuft alles wie vorher. | **Gewählt** (vom Nutzer) |
| B) Liste bleibt stehen | Wenig Code; ohne Admin wiederholt sich der Vote samt gerade gespieltem Layer. | verworfen |
| C) Warteschlange über mehrere Runden | Mehr Zustand und Bedienung; nur sinnvoll bei echter Vorplanung. | verworfen |

Herkunft der Standardliste: **die LayerVoting.cfg, die aktuell auf dem Server liegt** (vom Nutzer).
Ändern der Standardliste per Discord ist ausdrücklich später.

**Ohne Alternative** (je ein sinnvoller Weg, mein Vorschlag, vom Nutzer nicht beanstandet): Speichern
über den `sequelize`-Connector; Dateizugriff wie das Log-Lesen von SquadJS; eigener Abruf der
`layers.json`-URLs (die in SquadJS eingebaute `Layers`-Liste hat eine feste URL und kennt keine
Mod-Quellen).

## 5. Verhalten

### 5.1 Begriffe

- **Sicherung:** exakte Bytes der zuletzt gelesenen `LayerVoting.cfg`, die **nicht** vom Plugin stammt.
- **Markierung:** Jede vom Plugin geschriebene Datei beginnt mit einer eigenen Kommentarzeile, z. B.
  `// MapVoteNext: written by SquadJS plugin, restored after the next vote`. Daran erkennt das Plugin
  seine eigenen Dateien.
- **Admin-Liste:** die per `/nextvote set` gesetzten Einträge samt Metadaten (siehe 5.5).
- **Angewendet:** Datei mit der Admin-Liste geschrieben **und** `AdminReloadServerConfig` erfolgreich.
  Erst dann gilt eine Admin-Liste als beim Server angekommen.
- **Sperre:** Zeitraum zwischen `ROUND_ENDED` und dem nächsten `NEW_GAME`. Der Vote läuft; `set` wird
  abgelehnt. `reset` bleibt erlaubt (Notausgang). Die Sperre lebt nur im Speicher und fällt spätestens
  10 Minuten nach `ROUND_ENDED` von selbst, falls `NEW_GAME` verpasst wurde (z. B. hängender
  Log-Reader).

### 5.2 Grundregel der Sicherung

**Jede gelesene Datei ohne Markierung wird zur neuen Sicherung.** Daraus folgt:

- Erster Start ohne Sicherung: Datei lesen; ohne Markierung → Sicherung.
- `/nextvote set` ohne aktive Admin-Liste: Datei **unmittelbar vor dem Schreiben** lesen; ohne
  Markierung → Sicherung erneuern. So greift das Plugin immer die gerade aktive Datei ab, auch wenn der
  Server-Betreiber sie zwischendurch von Hand geändert hat.
- Datei mit Markierung, aber keine Sicherung in der DB (z. B. DB gelöscht): **nicht** sichern, im Log und
  in Discord warnen, `set` ablehnen, bis eine unmarkierte Datei auf dem Server liegt.
- Keine Datei vorhanden: wie oben, `set` ablehnen und melden.

Bekannte Folge (dokumentieren): Ändert der Betreiber die Datei von Hand, **während** eine Admin-Liste
aktiv ist, schreibt das Plugin beim Abgleich die Admin-Liste zurück — außer die Datei ist unmarkiert;
dann wird sie zur Sicherung und anschließend die Admin-Liste geschrieben. Nach dem Vote kommt also der
neueste Stand des Betreibers zurück.

### 5.3 Abgleich („ensure“)

Eine idempotente Funktion bringt die Datei auf den Sollstand:

| Zustand | Sollstand der Datei |
|---|---|
| Keine Admin-Liste | Datei wird **nicht angefasst** |
| Admin-Liste aktiv (nicht verbraucht) | Markierung + Einträge der Admin-Liste |
| Admin-Liste verbraucht und neue Runde läuft | Sicherung (danach Admin-Liste löschen) |
| Admin-Liste verbraucht, Vote läuft noch | Datei nicht anfassen, auf `NEW_GAME` warten |

Ablauf: Datei lesen → unmarkiert? dann Sicherung erneuern → mit Sollstand vergleichen → bei Abweichung
schreiben → `AdminReloadServerConfig` schicken, wenn geschrieben wurde **oder** die Admin-Liste noch
nicht als angewendet gilt (sonst bliebe nach geschriebener Datei, aber fehlgeschlagenem Reload ein
Retry wirkungslos). `applied` wird erst nach erfolgreichem Reload gespeichert.

Alle Zustandsänderungen und Dateioperationen laufen **nacheinander** über eine einzige Warteschlange
(Promise-Kette), damit z. B. ein `set` nicht mit dem Zurückschreiben bei `NEW_GAME` kollidiert.

Fehler beim Abgleich (SFTP/FTP nicht erreichbar, RCON weg): Zustand in der DB bleibt, wie er ist; das
Plugin meldet den ersten Fehler in Discord und versucht es alle 60 s erneut, bis es klappt (dann
Erfolgsmeldung). Der Timer läuft nur, solange ein Abgleich offen ist, und wird in `unmount()` gestoppt.

### 5.4 Ablauf über eine Runde

| Auslöser | Verhalten |
|---|---|
| `/nextvote set` | Sperre aktiv → ablehnen. Keine Sicherung möglich → ablehnen. Eingaben prüfen (5.6). Fingerabdruck stempeln (5.9). **Erst** Admin-Liste in DB speichern (schlägt das fehl: ablehnen, nichts schreiben), **dann** Abgleich. Antwort im Kanal mit Liste und Ergebnis. Ist `server.nextLayerToBeVoted === false`, zusätzlich warnen: ein Admin hat den nächsten Layer fest gesetzt, der Vote findet dann womöglich nicht statt. Ein erneutes `set` ersetzt die aktive Admin-Liste. |
| `ROUND_ENDED` | Sperre setzen. Ist eine Admin-Liste aktiv: zuerst Fingerabdruck prüfen (5.9) — stammt sie aus einer früheren Runde, **verwerfen** (Sicherung sofort zurück, Setzer benachrichtigen). Sonst `roundEndedAt` speichern. War sie angewendet → **verbraucht**. War sie nicht angewendet (Schreiben/Reload hing noch im Retry) → **verpasst**; Retry stoppen. |
| `NEW_GAME` | Sperre aufheben. Verbraucht → Sicherung zurückschreiben, Admin-Liste löschen, melden („Vote gelaufen, Standardliste wieder aktiv, nächste Liste kann gesetzt werden“). Verpasst → ebenso zurückschreiben und löschen, aber melden: „Deine Liste ist **nicht** beim Server angekommen, der Vote lief mit der Standardliste. Bitte neu setzen.“ Weder verbraucht noch verpasst (neue Runde ohne Rundenende: Gameserver-Absturz, Admin-Mapwechsel) → **verwerfen**: Sicherung zurückschreiben, Admin-Liste löschen, Setzer benachrichtigen („… verworfen, weil eine neue Runde ohne Vote gestartet ist. Bitte neu setzen.“). Die Liste gehört zu einer Runde, die es nicht mehr gibt (5.9). |
| `/nextvote reset` | Auch während der Sperre erlaubt. Admin-Liste löschen, Sicherung zurückschreiben, melden. |
| `/nextvote status` | Phase (Runde läuft / Vote läuft), aktive Admin-Liste mit Setzer und Zeit, Sicherung vorhanden (Zeitpunkt), Ergebnis des letzten Abgleichs, Warnung bei `nextLayerToBeVoted === false`. |

### 5.5 Gespeicherter Zustand

Pflicht-Inhalt (Tabellenform bleibt dem Builder; Modelle mit Präfix `MapVoteNext_`, `sync()` in
`prepareToMount()`):

- **Sicherung:** Bytes (z. B. Base64 in TEXT), Zeitpunkt.
- **Admin-Liste:** Einträge (geordnet), Discord-ID und Anzeigename des Setzers, Zeitpunkt (`setAt`),
  `matchStartTime` der Runde beim Setzen (Fingerabdruck, 5.9), `applied` (bool), `roundEndedAt`
  (Zeitpunkt oder leer). Verbraucht = `roundEndedAt` gesetzt und `applied`; verpasst = `roundEndedAt`
  gesetzt und nicht `applied`.

Alle Zeilen tragen `server.options.id` als Schlüssel, damit mehrere SquadJS-Instanzen eine Datenbank
teilen können, ohne sich gegenseitig die Sicherung zu überschreiben.

Ein Verlauf ist nicht nötig (Nicht-Ziel).

### 5.6 Prüfung der Eingaben

- Eintrag = `rawName` oder `rawName|F1|F2`. Andere Formen ablehnen.
- `rawName` muss in der Layer-Quelle existieren. Groß-/Kleinschreibung tolerieren, in der Schreibweise
  der Quelle speichern.
- `F1` muss eine `factionId` dieses Layers mit Team 1 in `availableOnTeams` sein, `F2` entsprechend
  Team 2.
- Doppelte Einträge ablehnen.
- Bei Fehlern: alle fehlerhaften Einträge in einer Antwort nennen, nichts speichern, nichts schreiben.

### 5.7 Dateiinhalt

Markierungszeile, danach ein Eintrag pro Zeile in der eingegebenen Reihenfolge. Zeilenende wie in der
Sicherung (CRLF, wenn die Sicherung CRLF enthält, sonst LF). Wiederherstellung schreibt die Bytes der
Sicherung unverändert.

### 5.8 Start und Absturz

In `mount()` (RCON verbunden, `server.matchStartTime` schon aus `ShowServerInfo` gesetzt), komplett in
`try/catch`, darf nie werfen:

1. Zustand aus der DB laden.
2. Keine Admin-Liste → nichts tun (außer Erst-Sicherung, 5.2).
3. Admin-Liste verbraucht oder verpasst → `server.matchStartTime` mit `roundEndedAt` vergleichen: Match
   begann danach → neue Runde läuft schon → wie `NEW_GAME` behandeln. Sonst → Sperre setzen (mit
   10-Minuten-Ablauf), auf `NEW_GAME` warten.
4. Admin-Liste aktiv → Fingerabdruck prüfen (5.9). Gleiche Runde → Abgleich (5.3; erfasst auch den
   Absturz zwischen „in DB gespeichert“ und „Datei geschrieben“), im Kanal melden „Nach Neustart
   wiederhergestellt: …“. Andere Runde → verwerfen (Sicherung zurück, Setzer benachrichtigen).
   Fingerabdruck nicht prüfbar (`matchStartTime` unbekannt) → Altersgrenze aus 5.9.

Ergebnis: Stürzt **SquadJS** mitten in der Runde ab, setzt das Plugin die Admin-Liste wieder. Ist
dazwischen eine Runde zu Ende gegangen oder der **Gameserver** neu gestartet (neues Match), bekommt der
Server die gesicherte Standardliste zurück, und die Admins erfahren es.

Bewusst **nicht** über den Layer-Namen: `server.currentLayer` ist bei Mod-Layern `null`, und der Vote
kann denselben Layer noch einmal wählen.

### 5.9 Sicherheitsnetz beim Rundenwechsel (nach Vorbild TeamBalancer)

Vorbild ist `squadjs-team-balancer-legacy` (`plugins/team-balancer.js`: `_setScrambleArm`,
`onRoundEnded`, `onNewGame`, `mount`; `utils/tb-database.js`). Dort wird ein per `!scramble matchend`
scharf gestellter Scramble an genau die Runde gebunden, in der er gesetzt wurde. Übertragen auf die
Admin-Liste:

| Baustein im TeamBalancer | Umsetzung hier |
|---|---|
| Arm wird mit `server.matchStartTime` gestempelt und in der DB gespeichert, beim Start wiederhergestellt | Admin-Liste speichert `matchStartTime` der Runde, in der sie gesetzt wurde. Vor dem Stempeln `server.updateServerInformation()` aufrufen, damit ein `set` kurz nach `NEW_GAME` nicht den Wert der Vorrunde erwischt (Abfrage läuft sonst nur alle 10 s). |
| Vergleich mit 5 Minuten Toleranz, nie exakte Gleichheit: `matchStartTime` = jetzt − `PLAYTIME` schwankt bei jeder Abfrage | gleich: Abweichung ≤ 5 min = dieselbe Runde |
| Stale-Guard bei `ROUND_ENDED`: Arm aus früherer Runde (Neustart über Rundengrenze) wird verworfen, nicht ausgeführt | bei `ROUND_ENDED` und beim Start: Liste aus früherer Runde → verwerfen, Sicherung zurück |
| `NEW_GAME` verwirft jeden Arm, den kein `ROUND_ENDED` verbraucht hat | `NEW_GAME` ohne vorheriges Rundenende → Liste verwerfen, Sicherung zurück (5.4) |
| Nichts still verwerfen: Admin per RCON-Warn und Discord benachrichtigen | Meldung im Kanal mit Erwähnung des Setzers (`<@discordId>`) und Grund |
| DB-Zustand älter als 2,5 h gilt beim Laden als veraltet | Rückfall, wenn beim Start `matchStartTime` unbekannt ist: Liste älter als 2,5 h → verwerfen; jünger → behalten und melden |
| Re-Entrancy-Guard gegen doppeltes `ROUND_ENDED` | Warteschlange (5.3) und idempotente Handler: ein zweites `ROUND_ENDED`/`NEW_GAME` ändert nichts mehr |
| DB-Zugriffe seriell, bis zu 5 Wiederholungen bei `SQLITE_BUSY`/Lock-Timeout mit 200 ms + Zufallsanteil | gleich; die SQLite-Datei teilen sich oft mehrere Plugins |
| `onNewGame` komplett in `try/catch` mit sicherem Rückfall | jeder Fehler beim Rundenwechsel → Rückfall ist immer: Sicherung zurückschreiben |

Rangfolge bei Fehlern: Beim **Setzen** gilt „erst DB, dann Datei“: Schlägt das Speichern fehl, wird
`set` abgelehnt und nichts geschrieben. Beim **Zurücksetzen** gilt „erst Datei, dann DB“: Die Sicherung
kommt auf den Server, auch wenn die DB gerade nicht schreibt. Der nächste Start räumt den DB-Zustand
über Fingerabdruck bzw. `roundEndedAt` auf; der Abgleich ist idempotent.

## 6. Bausteine

### 6.1 Plugin-Optionen

Erbt von `DiscordBasePlugin` (liefert `discordClient`-Connector, holt `this.channel` aus `channelID` in
`prepareToMount()`; eigenes `prepareToMount()` muss `super.prepareToMount()` aufrufen).

| Option | Pflicht | Standard | Zweck |
|---|---|---|---|
| `discordClient` | ja | `discord` | Connector (geerbt) |
| `database` | ja | `sqlite` | `sequelize`-Connector |
| `channelID` | ja | `''` | Kanal für Befehle und Meldungen; Interaktionen aus anderen Kanälen still ignorieren (6.3) |
| `adminRoleIDs` | ja | `[]` | Rollen, die die Befehle nutzen dürfen |
| `layerVotingPath` | ja | `''` | Pfad zur `LayerVoting.cfg`, wie ihn der Transport sieht (lokal bzw. auf dem SFTP/FTP-Server) |
| `layerSources` | nein | `['https://raw.githubusercontent.com/fantinodavide/SquadLayerList/main/layers.json']` | Layer-Quellen (wie `LAYERS_JSON_URL`) |
| `layerCount` | nein | `6` | Anzahl Felder in `/nextvote set` (alle Pflicht, max. 25) |

Keine Zugangsdaten in Optionen (Anti-Ziel). Hinweis: Bei Pflicht-Optionen wirft `BasePlugin`, wenn der
Config-Wert gleich dem Standard ist — deshalb leere Standards bei Pflichtfeldern.

### 6.2 Layer-Quelle

- Abruf aller `layerSources` mit globalem `fetch` (Node ≥ 20) beim Start.
- Index `rawName → { factions: [{ factionId, availableOnTeams }], gamemode, mapName }` aus `Maps[]`.
  Bei gleichem `rawName` in mehreren Quellen gewinnt die erste Quelle.
- Quelle fehlgeschlagen: protokollieren, überspringen. Alle fehlgeschlagen: `set` lehnt mit klarer
  Meldung ab, Autovervollständigung liefert nichts; erneuter Abrufversuch beim nächsten `set` bzw.
  der nächsten Autovervollständigung, höchstens einmal pro Minute. Wiederherstellung und Abgleich
  brauchen die Quelle nicht.

### 6.3 Discord

- Registrierung des Guild-Befehls `/nextvote` (Unterbefehle `set`, `status`, `reset`) für die Guild von
  `this.channel` — sofort, wenn der Client bereit ist, sonst beim `ClientReady`-Event. Guild-Befehle
  sind sofort sichtbar (globale bis zu 1 h).
- Ein `interactionCreate`-Listener, in `unmount()` wieder entfernt. Ignoriert alles außer `/nextvote`.
- **Mehrere Server:** Jeder Squad-Server hat seinen eigenen Kanal (vom Nutzer). Teilen sich mehrere
  SquadJS-Instanzen denselben Bot und dieselbe Guild, registrieren alle denselben Befehl, und jede
  bekommt jede Interaktion. Deshalb: Interaktionen (auch Autovervollständigung) aus fremden Kanälen
  **still ignorieren**, nicht beantworten — die zuständige Instanz antwortet. `layerCount` muss auf
  allen Instanzen mit gemeinsamem Bot gleich sein (sonst gewinnt die zuletzt registrierte Form);
  steht im README.
- Prüfung: mindestens eine Rolle aus `adminRoleIDs`.
- Autovervollständigung: Wert ohne `|` → Layer-IDs, die den Text enthalten (max. 25, Discord-Limit). Mit
  `|` → Fraktionen dieses Layers für das passende Team, als vollständige Einträge
  (`Gorodok_RAAS_v1|CAF`).
- Antworten: Erfolg und Status sichtbar im Kanal (andere Admins sollen es sehen), Fehler nur für den
  Aufrufer (ephemeral). Bei Abgleich über SFTP die Antwort zurückstellen (`deferReply`), Discord gibt nur
  3 s.
- Texte auf Deutsch (wie im PoC). Meine Entscheidung, leicht änderbar.

### 6.4 Transport

- `tail` → `fs.promises`; `sftp` → `ssh2-sftp-client` mit `server.options.sftp`; `ftp` → `basic-ftp`
  (`access({ host, port, user, password })`) mit `server.options.ftp`.
- Bibliotheken per dynamischem `import()` nur für den aktiven Modus laden.
- Pro Vorgang verbinden und wieder schließen (Ein Vorgang pro Runde, kein Dauer-Connect nötig).
- Kein atomares Schreiben nötig: Der Server liest die Datei erst nach `AdminReloadServerConfig`, das erst
  nach vollständigem Schreiben kommt.
- Zugangsdaten nie loggen.

### 6.5 RCON

`this.server.rcon.execute('AdminReloadServerConfig')`. Antwort auf `verbose` Stufe 2 protokollieren.
`AdminClearNextLayer` aus dem alten Entwurf entfällt (nicht als Squad-Befehl belegt).

### 6.6 Lebenszyklus

- Konstruktor: Handler binden, Modelle definieren.
- `prepareToMount()`: `super.prepareToMount()`, Modelle `sync()`, Layer-Quelle laden, Discord-Befehl
  registrieren.
- `mount()`: `ROUND_ENDED`/`NEW_GAME` auf dem Server, `interactionCreate` auf dem Discord-Client
  registrieren, Start-Wiederherstellung (5.8).
- `unmount()`: genau diese Listener mit `removeListener` entfernen, Retry-Timer stoppen.

## 7. Repository

- `map-vote-next.js` — das Plugin (ersetzt `map-vote-next-plugin.js`; Dateiname nach SquadJS-Konvention).
  Installation: Datei nach `squad-server/plugins/` kopieren.
- `README.md` — Voraussetzungen (Server.cfg, VoteConfig.cfg, Bot-Scope, DB-Connector,
  `logReaderMode`/Zugangsdaten im Server-Block), Config-Beispiel, Befehle, Verhalten nach Vote und
  Absturz, Prüfschritte auf einem Testserver (Abschnitt 8).
- Ein Test mit `node --test`, der ohne SquadJS-Installation läuft (z. B. Plugin samt Stubs für
  `base-plugin.js`/`discord-base-plugin.js` in ein Temp-Verzeichnis kopieren). Abgedeckt: Prüfung der
  Eingaben, Dateiinhalt und Markierungserkennung, Zustandsübergänge mit Fakes für Server, RCON,
  Transport und DB. Wie genau, entscheidet der Builder.
- `.gitignore`: `SquadJS-master/`, `squad-layer-voter-discord-bot-master/`,
  `squadjs-team-balancer-legacy/`, `*.zip`, `.idea/` (nur Referenzmaterial, wird nicht eingecheckt).

## 8. Offen — nur auf einem Testserver klärbar

Diese Punkte kann weder Code noch PoC beantworten. Der Builder baut so, dass sie per Option oder ohne
Codeänderung abgedeckt sind, und listet sie im README als Prüfschritte:

1. Liest `AdminReloadServerConfig` die `LayerVoting.cfg` mitten in der Runde neu ein, und nutzt der Vote
   am Rundenende sie? (PoC: ja.)
2. Wie viele Optionen zeigt der Vote, und zieht Squad bei längeren Listen eine Auswahl? → `layerCount`.
3. Gibt es außer `Layer|F1|F2` weitere Ausschlussformen? (Wir lassen nur diese zu.)
4. Löst ein Admin-Mapwechsel (`AdminChangeLayer`) `ROUND_ENDED` aus? (Entscheidet, ob er die
   Admin-Liste verbraucht.)
5. Liegt der Vote tatsächlich nach `ROUND_ENDED` (Endbildschirm)? Davon hängt die Sperre ab. Hinweis
   aus dem TeamBalancer-README: Nach Rundenende zählt `TimeBeforeVote` herunter (dort ~45 s), dann
   beginnt der Map-Vote auf dem Scoreboard, danach der Fraktions-Vote.
6. Beginnt `PLAYTIME_I` aus `ShowServerInfo` (→ `server.matchStartTime`) mit jedem Match neu, und
   zwar beim Laden der Map (nicht erst bei Rundenstart nach dem Staging)? Davon hängt der
   Fingerabdruck in 5.9 ab. Der TeamBalancer verlässt sich im Betrieb auf dasselbe Verhalten, geprüft
   haben wir es nicht.

## 9. Dem Builder überlassen

Tabellenform der DB, interne Struktur des Codes (eine Datei), genaue Meldungstexte, Filter für
Trainings-/Tutorial-Layer in der Autovervollständigung, Form des Tests.

## 10. Meine Entscheidungen (zur Prüfung durch den Nutzer)

- Sicherung wird bei jedem Lesen einer unmarkierten Datei erneuert (5.2).
- Markierungszeile in jeder geschriebenen Datei (5.1).
- Datei wird ohne Admin-Liste nie angefasst (5.3).
- Sicherheitsnetz nach TeamBalancer-Vorbild (5.9): Admin-Liste gilt nur für die Runde, in der sie
  gesetzt wurde. Neue Runde ohne Vote (Gameserver-Neustart, Admin-Mapwechsel) oder Neustart von
  SquadJS über eine Rundengrenze → verwerfen, Standardliste zurück, Setzer benachrichtigen. Das
  ersetzt meine frühere Entscheidung „Admin-Liste nach Neustart behalten“.
- 5 Minuten Toleranz beim Fingerabdruck, 2,5 h Altersgrenze als Rückfall (Werte aus dem TeamBalancer).
- Interaktionen aus fremden Kanälen still ignorieren (mehrere Instanzen an einem Bot).
- `set` ist zwischen Rundenende und Rundenstart gesperrt, `reset` bleibt als Notausgang erlaubt; die
  Sperre fällt nach 10 Minuten von selbst.
- Eine Liste, die bis Rundenende nicht beim Server angekommen ist, wird nicht in den nächsten Vote
  übernommen, sondern gelöscht, mit ausdrücklicher Meldung (5.4).
- Erkennen einer neuen Runde nach Neustart über die Match-Startzeit statt über den Layer-Namen (5.8).
- Zustand pro `server.options.id` getrennt gespeichert (5.5).
- Warnung, wenn der nächste Layer fest gesetzt ist.
- Discord-Texte auf Deutsch; Erfolg sichtbar, Fehler ephemeral.
- Retry alle 60 s bei Schreibfehlern.
