# Feste Produceridentität und interner Authtransport

Private Ergebniswrites benötigen zusätzlich PRIVATE_RESULT_PRODUCER_ISSUER als festen serverseitigen erwarteten Issuer. Der Vergleich mit der authentisierten Introspektionsantwort bleibt exakt. Fehlende oder ungültige Konfiguration schließt mit 503 vor dem privaten PUT.

In einer Beispielkonfiguration ist der öffentliche Issuer http://localhost:28080/realms/kommonitor. Der interne HTTPtransport verwendet KEYCLOAK_AUTH_SERVER_URL=http://auth:8080/ und KEYCLOAK_REALM=kommonitor. Tokenbezug und Introspektion verwenden ausschließlich diese interne Transportkonfiguration. Die Issueradresse wird nicht für HTTPaufrufe verwendet.

PRIVATE_RESULT_PRODUCER_ISSUER muss eine kanonische absolute HTTP-/HTTPS-URL ohne Zugangsdaten, Query, Fragment oder abschließenden Schrägstrich sein. Ihr Pfad endet exakt mit /realms/ und der URLkodierten Kennung aus KEYCLOAK_REALM. Es erfolgt keine stillschweigende Issuernormalisierung. Ein gegebenenfalls vorhandener öffentlicher Pfadpräfix darf vom internen Transportpräfix abweichen. Die Konfiguration kommt niemals aus Request-, Job- oder Queuedaten.

Die bisherigen festen Client-/Subjekt-/Audience-/Rollen-/Zeitbindungen und die getrennte private Secretdatei bleiben erforderlich. Normale persönliche oder begrenzte technische Fachauthorization bleibt unverändert. Keine eigenen Schlüssel oder neuen Abhängigkeiten.
