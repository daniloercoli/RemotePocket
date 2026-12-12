# Verifica E2EE

**12 dicembre 2026 · profilo `rp-e2ee-v1`**

L'implementazione è verificata in laboratorio. Il collaudo su dispositivi fisici
e reti mobili resta aperto; il requisito PQC è rinviato. Queste evidenze non
costituiscono una certificazione o una revisione crittografica indipendente.

## Esiti

| Verifica | Risultato |
| --- | --- |
| Backend Linux, SQLite + Redis | 397 passati; 5 casi nginx eseguiti separatamente |
| Backend Linux, PostgreSQL + Redis | 397 passati; 5 casi nginx eseguiti separatamente |
| E2EE finale su PostgreSQL, codice corrente | 70 passati: signaling, isolamento, lease, capability, formati, revoca e log |
| Proxy nginx reale | 5 passati |
| Console e moduli JavaScript | 139 passati |
| Android JVM | 38 passati; APK e test APK compilati |
| Android API 35, x86_64 | Keystore, DTLS/SCTP bidirezionale, consenso obsoleto e revoca: 4 test nativi effettivi passati |
| Chrome 158.0.8127.108, due contesti | 5 verifiche passate: persistenza, dati reali, SDP alterata, pin errato e lease |
| Chrome con TURN obbligatorio | 6 verifiche passate; candidati relay confermati con getStats su entrambi gli estremi |
| Chrome–Android, client del prodotto | Identità e firme verificate, schermata reale, comando HOME eseguito, nessun contenuto su WSS, chiusura del canale su perdita WSS |
| Stack HTTPS di produzione isolato | Header, segreti, autenticazione, signaling, rifiuto plaintext, limiti, backup e ripristino superati |
| Codice e dipendenze Python | Ruff F, Bandit e pip-audit superati; nessuna vulnerabilità nota segnalata nello snapshot delle dipendenze |

La prova Chrome–Android ha ricevuto una schermata **1080×2400**. In quella
singola esecuzione il canale si è autenticato in **2,71 s** e il primo frame
è arrivato in **3,65 s**. Sono misure di laboratorio, non percentili o garanzie
prestazionali. Il consenso iniziale era predisposto dalla fixture di test.

## Limiti delle prove

- Android è un emulatore API 35 x86_64; telefoni fisici, ARM64 e versioni Android
  differenti non sono qualificati da questi risultati.
- Il laboratorio browser–emulatore usa candidati host espliciti, disabilitando
  solo nel test l'occultamento mDNS di Chrome per attraversare il NAT
  dell'emulatore. Il prodotto mantiene le impostazioni del browser.
- TURN è stato verificato su localhost con coturn 4.19.2 e credenziali REST
  temporanee. Non attesta firewall, certificati o raggiungibilità del futuro hosting.
- I test di integrazione usano identità, account, certificati HTTPS e dati
  temporanei. Queste prove non comprendono un deploy del backend in produzione.
- La distribuzione della console JavaScript rimane fidata, come descritto
  nella [guida E2EE](../Server/docs/e2ee.md#trust-boundary).

## Gate prima del rilascio del servizio

Eseguire un pilota con un telefono fisico e una rete mobile, usando il flusso
reale di confronto delle impronte e approvazione locale. Verificare anche nuovo
browser, revoca durante controllo, pausa, perdita rete, riconnessione, gesti,
testi Unicode e recupero dopo cancellazione delle chiavi. Provare una sessione
`relay` sul TURN destinato al servizio e registrare versioni, tempi e problemi.

I target ripetibili sono nella [guida operativa](../Server/docs/e2ee.md#verification).
Le evidenze locali complete sono conservate nella cartella ignorata `.e2ee-lab/`.
Il sito pubblico presenta le funzionalità con un taglio marketing. Esiti,
limiti delle prove e attività di qualifica restano nella documentazione per
sviluppatori. La pubblicazione del sito è distinta dal rilascio del servizio
e non chiude il requisito di qualifica sul campo.
