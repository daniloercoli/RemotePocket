# Verifica E2EE

**12 dicembre 2026 · profilo `rp-e2ee-v1`**

Verificati il laboratorio e un Pixel 5 fisico su Wi-Fi. Restano da provare
rete mobile e TURN nell'ambiente di destinazione. La PQC è rinviata.
Queste prove non costituiscono una certificazione o una revisione indipendente.

## Esiti

| Verifica | Risultato |
| --- | --- |
| Backend Linux, SQLite + Redis | 397 passati; 5 casi nginx eseguiti separatamente |
| Backend Linux, PostgreSQL + Redis | 397 passati; 5 casi nginx eseguiti separatamente |
| E2EE finale su PostgreSQL, codice corrente | 70 passati: signaling, isolamento, lease, capability, formati, revoca e log |
| Proxy nginx reale | 5 passati |
| Console e moduli JavaScript | 140 passati, compresa la verifica dell'impronta in attesa di consenso |
| Android JVM | 38 passati; APK e test APK compilati |
| Android API 35, x86_64 | Superati 9 test su Keystore, DTLS/SCTP, consenso, revoca, associazione e finestre di conferma. Il decimo caso avvia la prova con Chrome solo con parametri espliciti. |
| Chrome 158.0.8127.108, due contesti | 5 verifiche passate: persistenza, dati reali, SDP alterata, pin errato e lease |
| Chrome con TURN obbligatorio | 6 verifiche passate; candidati relay confermati con getStats su entrambi gli estremi |
| Chrome–emulatore, client del prodotto | Identità e firme verificate, schermata reale, comando HOME eseguito, chiusura del canale su perdita del WebSocket |
| Stack HTTPS di produzione isolato | Header, segreti, autenticazione, signaling, rifiuto plaintext, limiti, backup e ripristino superati |
| Codice e dipendenze Python | Ruff F, Bandit e pip-audit superati; nessuna vulnerabilità nota segnalata nello snapshot delle dipendenze |

La prova Chrome–emulatore ha ricevuto una schermata **1080×2400**. In quella
singola esecuzione il canale si è autenticato in **2,71 s** e il primo frame
è arrivato in **3,65 s**. Sono misure di laboratorio, non percentili o garanzie
prestazionali. Il consenso iniziale era predisposto dalla fixture di test.

## Pixel 5 fisico · Android 14, API 34, ARM64

APK debug, Chrome 158.0.8127.108 e backend locale con SQLite. L'app ha usato
HTTP e WebSocket su loopback tramite USB (`adb reverse`). Schermo e comandi
sono passati sul canale WebRTC diretto in Wi-Fi, con DTLS connesso e candidati
`host` su entrambi i lati. Nessun frame o comando rilevato sul WebSocket
della console.

- Associazione con codice monouso, impronta letta dall'app e approvazione
  manuale sul telefono. La console ora mostra l'impronta anche durante l'attesa.
- In alcune aperture Android firmava una risposta senza candidati ICE.
  Ora attende sia il completamento della raccolta sia almeno un candidato
  nella descrizione locale, ricontrollandola anche all'arrivo dei candidati.
- Dopo la correzione, **5 aperture consecutive su 5** dal browser approvato
  hanno mostrato lo schermo a **1080×2340**. Dal clic al primo frame sono
  trascorsi 1.269, 626, 741, 659 e 658 ms. La terza apertura è seguita alla
  chiusura forzata del WebSocket della console e alla sua riconnessione.
- Verificati tocco, testo Unicode, Indietro, scorrimento e pausa locale.
  Alla ripresa è servita una nuova sessione. La revoca ha chiuso il canale.
  Il tentativo successivo è rimasto senza immagini fino alla scadenza della
  richiesta di consenso dopo 90 secondi (`console_not_approved`).

### Nuova app Android

Sul Pixel 5 l’app `com.ercoliconsulting.mydesk` è stata associata con un
nuovo codice. Verificati tocco e scorrimento nella sezione **Attivazione e
batteria**. Cinque riaperture consecutive hanno restituito il primo frame
in 631, 627, 642, 789 e 628 ms, inclusa una riconnessione del WebSocket.
L’aggiornamento delle finestre ha conservato l’associazione e i permessi.
Sul Pixel, **Non ora** ha lasciato il dispositivo offline. Con un nuovo
profilo Chrome la sessione si è aperta dopo l’approvazione sul telefono.
Una richiesta successiva da un altro profilo è scaduta dopo 90 secondi
senza ricevere immagini (`console_not_approved`). Il browser già approvato
ha poi riaperto una sessione cifrata.

## Limiti delle prove

- La prova fisica copre un solo modello e una rete locale. La perdita del
  WebSocket non simula il passaggio fra Wi-Fi e rete mobile.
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

Ripetere il flusso con HTTPS/WSS, reti separate e telefono su rete mobile.
Forzare `relay` sul TURN destinato al servizio e verificare la coppia ICE
selezionata. Provare cambio rete, nuovo browser, rifiuto esplicito e recupero
dopo cancellazione delle chiavi. Registrare versioni, tempi e problemi.

I target ripetibili sono nella [guida operativa](../Server/docs/e2ee.md#verification).
Le evidenze locali complete sono conservate nella cartella ignorata `.e2ee-lab/`.
Il sito pubblico presenta le funzionalità con un taglio marketing. Esiti,
limiti delle prove e attività di qualifica restano nella documentazione per
sviluppatori. La pubblicazione del sito è distinta dal rilascio del servizio
e non chiude il requisito di qualifica sul campo.
