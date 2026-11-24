# Kompatibilität vorhandener freigegebener Skripte

Der Worker führt die unveränderten Beispielskripte Versiegelungsgrad-nach-RNK,
Corona Anzahl-kumuliert und Corona Anzahl-kumuliert_Alterskohorten über die
bestehende Digestbindung und persönliche DM-Lesebrücke aus.

## Unveränderte RNK-Bytes

Der ungenutzte Import von fs im RNK-Skript löst im Worker ausschließlich auf ein
inertes Objekt auf. Dieses stellt keine Dateisystemmethoden bereit. Jeder
Eigenschaftszugriff wirft einen Fehler und invalidiert zusätzlich die private
Herkunftserfassung im Elternprozess. Auch ein abgefangener Zugriffsfehler erlaubt
damit keine private Persistierung. fs und node:fs bezeichnen dasselbe inerte
Objekt. Andere Dateisystemmodule bleiben unzulässig.

Die Skriptdateien werden weder bereinigt noch vor der Ausführung umgeschrieben.
Bereits hochgeladene unveränderte Bytes benötigen deshalb keinen neuen Upload und
keinen neuen Digest. Ihr tatsächlicher SHA256 muss weiterhin unter derselben
Skript-ID in PE_ALLOWED_SCRIPT_DIGESTS ausdrücklich freigegeben sein. Private
Zielbindungen behalten ihre zusätzliche Skript-ID- und Digestprüfung. Eine
Byteänderung erfordert weiterhin eine neue ausdrückliche Freigabe. Die folgenden
Hashes beschreiben die mit diesem Stand getesteten Repositorydateien, sie sind
keine automatische Freigabe hochgeladener Inhalte.

- RNK 0c84ef3bc4a522a55951b78b55ec5a240f15bc21d66e3dc52189b4c672f5cc0d
- Anzahl-kumuliert a167b60d9e8b5e32cf0a9b23aa88f42328276424e2ea05906a823bdfd87cfa47
- Alterskohorten 90915172ea60c5fb107b73ed440ed50a0bb695ccb78b62dd08a901fd2161cc98

## Persönlicher unbefristeter Georessourcenabruf

Die axios-Lesebrücke akzeptiert zusätzlich genau den Pfad
/georesources/(resourceId)/allFeatures an der konfigurierten GET-Quelle.
Der vom Corona-Bestand verwendete Variablenname KOMMONITOR_DATA_MANAGEMENT_URL
wird im Worker auf dieselbe KOMMONITOR_DATA_MANAGEMENT_URL_GET-Quelle gesetzt.
Die Parent-CRUD-Adresse wird dabei nicht übernommen. Der Worker erhält keine
Zugangswerte. Der Elternprozess liest mit dem aktuellen persönlichen Bearer über
den vorhandenen DM-Read, einschließlich bestehender URL-, Query-, Herkunfts- und
Weiterleitungsgrenzen. Exportpfade und beliebige Folgerouten werden nicht erlaubt.

Die Antwort wird als FeatureCollection erfasst. Alle an das Skript gelieferten
Features einschließlich ihrer tatsächlichen Record-IDs und Gültigkeitsgrenzen
gehen in die bestehende Herkunftserfassung ein. Diese konservative Erfassung
umfasst auch später im Skript herausgefilterte Features. Mehrere Gültigkeitsrecords
derselben Feature-ID bleiben eigenständige Beiträge. Der bestehende Modus UNDATED
verwendet date null, geometryDate null und bei Georessourcen leere valueTimes.
Unbegrenzte Gültigkeitsgrenzen bleiben null. Es wird kein künstliches Datum erzeugt.

Die vorhandene Revalidierung läuft vor Persistierung und erneut bei Jobabruf mit
dem aktuellen persönlichen Kontext. Entzogene Rechte, entfernte Features und
ersetzte Records oder Gültigkeitsgrenzen sperren das Ergebnis. Zusätzliche
Freigaben lassen die ursprünglich verwendeten Beiträge bestehen.

## Prüfgrenze

Die Tests laden die drei tatsächlichen Maintainer-Beispieldateien unverändert in
den vorhandenen Worker. Synthetische RNK-Polygone ergeben 30 Prozent, synthetische
Corona-Punkte ergeben zwei kumulierte Fälle und einen Fall in der Alterskohorte.
Die private PUT-Herkunft wird gegen die vorhandenen gemeinsamen Schemas geprüft.
Weitere Tests prüfen Rechte- und Recordentzug, mehrere Gültigkeitsrecords,
Akteurgrenzen, Digestbindung, zusätzliche Freigaben, unzulässige URL-Folgerouten
und abgefangene Dateisystemversuche.
