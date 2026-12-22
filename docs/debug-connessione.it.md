# Debug della connessione E2EE in RemotePocket

Il telefono risulta **Online**, ma dopo **Apri sessione** lo schermo non compare?
Online indica che Android ha raggiunto il server. Per vedere lo schermo, il browser
deve anche autenticarsi, verificare l’identità del telefono e aprire il canale
dati WebRTC. Questa guida ti aiuta a trovare **l’ultimo passaggio riuscito**.

**Chrome ed Edge su PC · Android 0.3.6 · Protocollo `rp-e2ee-v1`**

[Scarica il PDF con la scheda compilabile](debug-connessione.it.pdf?raw=true) ·
[Vai alla scheda di diagnosi](#scheda-di-diagnosi) ·
[Come funziona la connessione](architettura-connessioni.it.md)

## Da dove partire

| Cosa vedi | Primo controllo |
|---|---|
| Telefono in Panoramica ma assente in Dispositivi | Svuota la ricerca, anche se contiene l’email inserita dal browser. Seleziona **Tutti gli stati**. |
| **Apri sessione** disattivato | Controlla se il telefono è **Offline** o **In sessione**. In modalità su richiesta, se disponibile, tocca **Connetti** nell’app. È consentita una sessione alla volta per telefono. |
| Funziona da un altro PC | Ogni profilo del browser ha una propria identità. Verifica l’autorizzazione del profilo attuale al [passo 1](#1-prepara-un-tentativo). |
| Compare **Verifica del collegamento** | Segui i [messaggi WebSocket](#2-segui-i-messaggi-websocket) e cerca l’offerta e la risposta. |
| Il canale risulta verificato ma manca l’immagine | Controlla [il canale dati e la cattura dello schermo](#3-leggi-gli-stati-webrtc). |

> **Proteggi i dati.** Esegui la prova solo su dispositivi che puoi gestire.
> Non pubblicare registrazioni, dump WebRTC, file HAR, intestazioni o messaggi
> completi. Possono contenere token di accesso, credenziali TURN temporanee,
> descrizioni di sessione (SDP) e indirizzi di rete. Trascrivi solo i campi
> indicati nella scheda finale. Non incollare comandi nella console.

## 1. Prepara un tentativo

1. Accedi alla console HTTPS con il profilo che presenta il problema. Tieni
   il telefono sbloccato e l’app Android in primo piano. Verifica che il
   controllo sia attivo e che nessuno stia già usando il telefono da remoto.
2. Nella scheda esistente, **Autorizza questo browser** indica che devi ancora
   salvare l’impronta del telefono. Usa solo quella letta direttamente in
   **Identità e console autorizzate** nell’app. **Gestisci questo browser**
   indica che hai già salvato l’impronta in questo profilo. Android potrebbe
   ancora chiederti conferma. Evita una nuova associazione e conserva i dati
   del sito, che includono l’identità locale.
3. **Prima di avviare la sessione**, apri un’altra scheda nello stesso browser.
   Digita `chrome://webrtc-internals/` in Chrome o `edge://webrtc-internals/`
   in Edge. Lasciala aperta. Non serve attivare registrazioni.
4. Torna al portale. Premi **F12** o **Ctrl+Maiusc+I** e apri **Rete / Network**.
   Seleziona **WS** o **Socket**, poi ricarica la pagina prima della prova.
   Apri la richiesta che termina in `/console/ws` e scegli **Messaggi / Messages**.
   Se l’azienda limita questi strumenti, fermati e coinvolgi l’IT.
5. Annota l’ora. Inserisci la **password del dispositivo**, distinta da quella
   dell’account, e premi **Apri sessione** una volta. Se Android chiede conferma,
   confronta per intero le due impronte, quella del browser e quella del telefono,
   sui rispettivi schermi. **Approva solo se entrambe coincidono.** Se una
   differisce, interrompi la prova senza sostituire l’impronta salvata.

## 2. Segui i messaggi WebSocket

Il WebSocket sicuro (WSS) coordina la sessione. Cerca i campi `type` e, per
`e2ee_signal`, `kind`. Le direzioni sono viste dal PC. Ignora gli aggiornamenti
dell’elenco e i rinnovi periodici quando cerchi l’ultimo passaggio riuscito.

| Direzione | Messaggio | Cosa conferma |
|---|---|---|
| Ricevuto | `device_list` | La console riceve dati via WSS. L’elenco visibile da solo è insufficiente, perché viene caricato anche via HTTPS. |
| Inviato | `session_challenge_request` | Il browser ha iniziato l’autenticazione del dispositivo. |
| Ricevuto | `session_challenge` | Il server ha inviato la sfida monouso. |
| Inviato | `session_start_request` | Il browser ha inviato la prova calcolata con la password. |
| Ricevuto | `session_started` | Il server ha autorizzato la sessione. La verifica E2EE deve ancora concludersi. |
| Inviato | `e2ee_signal` con `kind` uguale a `offer` | Il browser ha raccolto i percorsi candidati e inviato l’offerta. |
| Ricevuto | `e2ee_signal` con `kind` uguale a `answer` | È arrivata la risposta Android. Il browser ne verifica identità e firma. |
| Inviato | `e2ee_ready` | Il browser ha verificato la risposta e aperto il canale dati. |
| Ricevuto | `e2ee_ready` | Il server ha ricevuto la conferma da entrambi i lati. |

**Se la sequenza si interrompe**

- **Manca WSS.** Verifica se in alto compare **console connessa**. Se la
  richiesta fallisce o si riconnette in continuazione, annota l’eventuale
  stato HTTP o codice di chiusura. In caso di avviso sul certificato, fermati.
- **Non parte la sfida.** Leggi l’avviso sulla scheda del telefono. Un errore
  relativo all’archivio E2EE può indicare che il profilo non riesce a usare
  l’archivio locale IndexedDB. Controlla anche se manca l’impronta.
- **Arriva `session_started` ma manca `offer`.** Il browser aspetta che
  finisca la raccolta ICE prima di inviare l’offerta. Controlla il passo 3.
  In questa fase è normale che Android non abbia ancora chiesto conferma.
- **Parte `offer` ma manca `answer`.** Verifica che l’app sia connessa e
  osserva l’eventuale richiesta di approvazione. Un browser già autorizzato
  può non ricevere alcun avviso. Anche Android deve raccogliere i suoi percorsi.
- **Arriva `answer` ma manca `e2ee_ready`.** Leggi prima l’eventuale errore
  di identità o firma. Se non c’è, verifica ICE, DTLS e DataChannel al passo 3.

Se compare `session_error` o `error_event`, annota `code`. Per `session_end`
annota `reason`. Conserva anche l’avviso della console, spesso più preciso di
`e2ee_failed`.

| Codice o motivo | Cosa verificare |
|---|---|
| `DEVICE_OFFLINE` / `SESSION_ALREADY_ACTIVE` | Connessione del telefono o sessione già aperta. |
| `AUTH_FAILED` | Password del dispositivo ed eventuale scadenza della sfida. Evita tentativi ripetuti. |
| `E2EE_REQUIRED` | Compatibilità dell’app Android con il protocollo del server. |
| `console_not_approved` | App in primo piano e approvazione locale del browser. |
| `e2ee_peer_unavailable` | Il server non è riuscito a inoltrare un messaggio all’altro lato. |
| `e2ee_authorization_expired` / `e2ee_handshake_timeout` | Verifica i [tempi di attesa](#tempi-di-attesa) e l’ultimo messaggio riuscito. |

## 3. Leggi gli stati WebRTC

Torna a **webrtc-internals**. Cerca la connessione del portale relativa
all’ora della prova. Se ne trovi più di una, usa la più recente del tentativo
che stai studiando. Guarda la sequenza **prima di** `closed`, che può essere
la conseguenza della chiusura. I nomi delle voci cambiano tra versioni.

| Dove guardare | Come interpretare il risultato |
|---|---|
| Nessuna `PeerConnection` del portale | Controlla se è arrivato `session_started` e se il browser ha mostrato un errore locale. L’avvio di WebRTC potrebbe non essere avvenuto. |
| `iceGatheringState` | Da `gathering` a `complete` il browser finisce di raccogliere i percorsi candidati. Deve ancora trovarne uno utilizzabile. |
| `signalingState` | Dopo `have-local-offer`, il ritorno a `stable` indica che la risposta è stata applicata. Anche lo stato iniziale è `stable`. |
| `iceConnectionState` | Da `checking` a `connected` o `completed` esiste un percorso. Se passa a `failed` durante l’avvio, controlla i candidati e la rete dei due dispositivi. |
| `dtlsState` sotto `transport` | Con ICE connesso, `connected` indica che il trasporto cifrato è stabilito. Se appare `failed`, annota lo stato precedente e l’errore della console. |
| `connectionState` e `data-channel` | Cerca `connected` per la connessione e `open` per il canale `rp-e2ee-v1`. Conferma poi i messaggi `e2ee_ready`. |

**Se la verifica riesce ma manca lo schermo**, controlla se `bytesReceived`
del DataChannel cresce. Se resta a zero, verifica sull’Android che il telefono
sia sbloccato, che il controllo non sia in pausa e che il servizio di
accessibilità sia attivo. La cattura richiede Android 11 o successivo. Se i
byte aumentano, annota eventuali errori di ricezione o visualizzazione dei
fotogrammi. La negoziazione iniziale è già riuscita.

### Percorso diretto o tramite TURN

ICE confronta percorsi possibili, chiamati *candidati*. Nei record
`local-candidate` e `remote-candidate` leggi solo il campo `candidateType`.

- `host` indica un’interfaccia locale.
- `srflx` indica un indirizzo visibile dall’esterno, tipicamente rilevato con STUN.
- `prflx` indica un indirizzo scoperto durante le prove di connettività.
- `relay` indica un indirizzo assegnato da un server di inoltro TURN.

Un candidato `relay` disponibile non dimostra che venga usato. Quando la
sessione è pronta, leggi **P2P diretto** o **Relay TURN** nella console.
Nei dettagli tecnici, segui `transport.selectedCandidatePairId` fino alla
coppia selezionata e verifica i tipi dei due candidati. Basta un lato
`relay` per indicare il passaggio da TURN. Se manca la coppia selezionata,
scrivi «percorso sconosciuto».

**Errore `701`** in `icecandidateerror` indica che il browser non ha potuto
raggiungere uno specifico servizio STUN o TURN durante la raccolta. Controlla
se un altro percorso è riuscito. Un singolo `701` può comparire anche in una
sessione funzionante.

### Reti aziendali e proxy

La presenza di un certificato aziendale, da sola, non identifica la causa
del blocco. Il portale e WSS usano TLS. Il canale dati WebRTC negozia
separatamente il trasporto cifrato DTLS. Un proxy può consentire l’accesso
alla pagina mentre le regole della rete limitano altri collegamenti.

Se consentito, apri `chrome://policy` o `edge://policy` e cerca `WebRTC`.
Tra le voci possibili ci sono `WebRtcIPHandling`, `WebRtcLocalhostIpHandling`
e `WebRtcIPHandlingUrl`. Il valore `disable_non_proxied_udp` limita l’uso
di UDP fuori dal proxy. La sua presenza è un indizio da confrontare con ICE.

Lascia invariate le policy, il proxy, i certificati e il firewall. Chiedi
all’IT di verificare, per l’ora del tentativo, la persistenza di WSS e la
raggiungibilità dei servizi STUN/TURN configurati per l’installazione.
Porte e protocolli variano. Un esempio comune è TURN su 3478/UDP o 3478/TCP.
Se hai già una prova riuscita in un contesto autorizzato, confronta l’ultimo
passaggio completato tenendo conto che ogni profilo usa un’identità diversa.

> **Esempio.** Arrivano `session_started` e `answer`, i rinnovi proseguono,
> ICE passa da `checking` a `failed` e non viene selezionata alcuna coppia.
> Concentrati sui percorsi tra i due dispositivi e su TURN. La password è già
> stata accettata. Questi dati da soli non individuano quale rete sia responsabile.

## Tempi di attesa

I tempi si sovrappongono. Leggi ogni intervallo dal suo punto di partenza.

| Intervallo | Da quando si misura | Cosa controllare |
|---|---|---|
| 5 s / 15 s | Durante negoziazione e sessione | Ogni lato invia `heartbeat` ogni 5 s. Dopo 15 s senza rinnovo l’autorizzazione scade. Cerca `heartbeat_ack` lato PC. Il telefono ha un rinnovo indipendente. |
| 30 s | Dall’attesa della raccolta ICE nel browser | «Ricerca del percorso di rete scaduta» prima dell’offerta. |
| 60 s | Dall’avvio dell’autenticazione nel browser | «Autenticazione scaduta» prima di `session_started`. |
| 60 s | Dalla creazione della connessione WebRTC Android dopo l’accettazione dell’offerta | `peer_timeout` se il canale dati non si apre. |
| 120 s | Dall’avvio della negoziazione E2EE | Limite complessivo, inclusa l’eventuale approvazione sul telefono. |

## Scheda di diagnosi

Copia il modello oppure compila l’ultima pagina del [PDF](debug-connessione.it.pdf?raw=true)
in locale. Usa «non osservato» per i passaggi che non hai potuto verificare.
Riporta un solo tentativo per scheda. Se condividi l’esito, ometti dati
personali, nomi aziendali, IP, URL interni, ID di sessione o dispositivo,
impronte, credenziali e contenuti dei messaggi. Per un problema di sicurezza
segui la [procedura di segnalazione privata](../SECURITY.md).

```text
Data, ora e fuso orario
Browser e versione / Android e versione app
Rete generica (casa, ufficio, mobile) / browser gestito
Telefono online / console connessa
Richiesta Android (già autorizzato, comparsa, assente, rifiutata)
Ultimo messaggio utile e direzione
session_started / offer / answer / e2ee_ready inviato e ricevuto
Codice o motivo di chiusura / avviso anonimizzato
Tempo trascorso e passaggio da cui lo hai misurato
iceGatheringState / signalingState
iceConnectionState / connectionState / dtlsState
DataChannel (stato, byte ricevuti in aumento o fermi)
Candidati locali e remoti (solo tipi) / coppia selezionata (solo tipi)
Eventuale errore ICE / restrizione WebRTC rilevata
```

## Riferimenti

- [Chrome DevTools, messaggi WebSocket](https://developer.chrome.com/docs/devtools/network/reference/#websocket) e [Microsoft, diagnostica WebRTC in Edge e Chrome](https://learn.microsoft.com/it-it/microsoftteams/browser-logs-and-tracing-for-teams).
- MDN spiega gli [stati ICE](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/iceConnectionState), i [tipi di candidato](https://developer.mozilla.org/en-US/docs/Web/API/RTCIceCandidate/type) e l’[errore 701](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/icecandidateerror_event). Il W3C definisce le [statistiche WebRTC](https://www.w3.org/TR/webrtc-stats/).
- [Policy di Chrome Enterprise](https://chromeenterprise.google/policies/#WebRtcIPHandling) e [policy WebRTC di Edge](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/WebRtcLocalhostIpHandling).
- RemotePocket documenta il [protocollo](../protocol/e2ee-v1.md) e la [configurazione di rete](../Server/docs/e2ee.md#network-configuration). I tempi sono implementati nella [console](../Server/app/static/console.js), nel [client WebRTC](../Server/app/static/e2ee.js), nel [server](../Server/app/e2ee.py) e nel [trasporto Android](../Android/app/src/main/java/com/ercoliconsulting/mydesk/network/WebRtcDataTransport.kt).
