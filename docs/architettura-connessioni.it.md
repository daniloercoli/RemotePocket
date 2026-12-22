# Come RemotePocket collega Android al browser

Per il controllo remoto di un dispositivo Android dal browser ho separato
la **gestione della sessione** dal **trasporto di schermate e comandi**.
Uso HTTPS per il portale e le API, WSS per coordinare i due client e WebRTC
per scambiare i contenuti della sessione con cifratura end-to-end (E2EE).

Lo schema mostra la modalità **Standard**, predefinita e compatibile con
la release 0.3.6. Dalla versione 0.4.0 posso scegliere anche **Live HD** in
**Modalità di trasmissione** sul telefono, a sessione chiusa. In Live HD uso
il DataChannel per i comandi e una traccia video cifrata per lo schermo.
Entrambi passano sulla stessa connessione WebRTC.

```text
                         Server RemotePocket
                    Portale e API tramite HTTPS
                     /                        \
            WSS /device/ws             WSS /console/ws
                   /                            \
          Agente Android                    Console web
                |                                |
                |────── schermate JPEG ─────────>|
                |<──── comandi e conferme ───────|
                |                                |
                └──── WebRTC DataChannel E2EE ───┘
                      diretto o tramite TURN
```

Il server applicativo decide chi può aprire una sessione e per quanto tempo
può mantenerla attiva. Android e browser verificano reciprocamente le proprie
identità. Solo dopo questa verifica iniziano a scambiarsi schermate e comandi.

## Come si svolge una sessione

1. **Accesso e presenza.** L'operatore accede alla console tramite HTTPS.
   Il browser apre una connessione WSS a `/console/ws`. Quando l'agente Android
   si connette, si autentica su `/device/ws` e il server aggiorna la console
   sullo stato del dispositivo.
2. **Autorizzazione.** Alla richiesta di apertura, il server invia al browser
   una sfida monouso. Il browser calcola la risposta con la password del
   dispositivo. La password resta nel browser.
3. **Negoziazione.** Il browser prepara un'offerta e Android risponde. I due
   client firmano le descrizioni della connessione (SDP) e le scambiano
   attraverso il server via WSS. Questo scambio prende il nome di *signaling*.
   Al primo accesso di un nuovo browser l'operatore confronta le impronte delle
   identità e approva il browser sul telefono.
4. **Controllo remoto.** In Standard, Android invia JPEG sul DataChannel e
   il browser conferma la ricezione con `frame_ack`. In Live HD, dopo il
   consenso locale a MediaProjection per quella sessione, Android invia
   video tramite SRTP. Abilito i comandi nella console dopo aver decodificato
   il primo fotogramma. In entrambi i casi il browser invia sul DataChannel
   autenticato tocchi, scorrimenti, testo e comandi di navigazione.
5. **Rinnovo e chiusura.** Mantengo aperte entrambe le connessioni WSS.
   Durante la negoziazione e la sessione, ogni client invia un segnale di
   presenza (*heartbeat*) ogni 5 secondi. L'autorizzazione scade dopo 15
   secondi senza rinnovo. La perdita di WSS, il logout, la pausa sul telefono
   o la revoca dell'accesso chiudono anche il canale WebRTC.

**Lo stato «online» indica che il telefono è connesso al server.** Per
visualizzarne lo schermo servono anche l'autorizzazione della sessione,
la verifica delle identità e un percorso WebRTC funzionante.

Se il telefono è online ma la sessione non si apre, usa la
[guida al debug della connessione](debug-connessione.it.md) per individuare
l’ultimo passaggio riuscito in Chrome o Edge.

## WSS e aggiornamenti in tempo reale

**WSS** significa *WebSocket Secure*. È una connessione WebSocket protetta
da TLS. Una volta aperta, permette al client e al server di inviare messaggi
in entrambe le direzioni, ciascuno quando ha dati da comunicare.

| Schema | Modello di comunicazione | Protezione TLS | Porta predefinita |
|---|---|---|---:|
| `http://` | Richiesta e risposta | No | 80 |
| `https://` | Richiesta e risposta | Sì | 443 |
| `ws://` | Messaggi bidirezionali su una connessione persistente | No | 80 |
| `wss://` | Messaggi bidirezionali su una connessione persistente | Sì | 443 |

Per la lista dei dispositivi ho scelto WSS. Con il *polling* periodico via
HTTPS, la console dovrebbe chiedere ripetutamente al server se lo stato è
cambiato. Con WSS la console si iscrive agli aggiornamenti una volta per
connessione e il server comunica ogni variazione appena la rileva.

```text
Polling HTTPS                         Connessione WSS

Console                Server         Console                Server
   |── richiesta stato ──>|              |── iscrizione ───────>|
   |<──── offline ────────|              |<──── offline ────────|
   |── richiesta stato ──>|              |                      |
   |<──── offline ────────|              |                      |
   |── richiesta stato ──>|              |<──── online ─────────|
   |<──── online ─────────|              |                      |
```

In produzione uso HTTPS e WSS. In sviluppo locale la console e l'app Android
di debug possono usare HTTP e WS. Per aprire una sessione la console richiede
le API Web Crypto disponibili su HTTPS o su `localhost`.

## Come WebRTC trova il percorso tra i client

Per collegare reti diverse uso **ICE** (*Interactive Connectivity
Establishment*). I client raccolgono e verificano i possibili percorsi di
rete. Due servizi possono aiutarli quando un router traduce gli indirizzi
di rete (NAT) o un firewall limita il traffico.

- **STUN** permette a un client di scoprire l'indirizzo e la porta con cui
  appare all'esterno della propria rete. ICE può usare queste informazioni
  per provare una connessione diretta.
- **TURN** mette a disposizione un punto di inoltro (*relay*). Quando il
  percorso diretto è impraticabile o la configurazione impone l'uso del
  relay, il traffico WebRTC passa attraverso TURN.

```text
Percorso diretto     Android <────── WebRTC cifrato ──────> Browser
Percorso con relay   Android <──────> Server TURN <───────> Browser
                             └─── cifratura end-to-end ───┘
```

Nel secondo caso il server TURN consuma banda per ricevere e ritrasmettere
i pacchetti. La cifratura resta attiva tra Android e browser. TURN inoltra
i pacchetti senza poter leggere le schermate o i comandi.

## Perché uso sia WSS sia WebRTC

| Aspetto | WSS | WebRTC in RemotePocket |
|---|---|---|
| Estremi della connessione | Ciascun client e il server applicativo | Android e browser |
| Trasporto | TCP con TLS | SCTP su DTLS per il DataChannel, SRTP per il video |
| Comunicazione | Persistente e bidirezionale | Persistente e bidirezionale |
| Consegna | Affidabile e ordinata | Affidabile e ordinata sul DataChannel, adattiva per il video |
| Percorso | Attraverso il server applicativo | Diretto o tramite TURN, selezionato da ICE |
| Dati trasmessi | Presenza, autorizzazioni, signaling e rinnovi | Schermate, comandi e conferme di ricezione |
| Streaming video | Richiede una gestione applicativa del flusso | Live HD usa una traccia video dedicata |

Trasportare anche le schermate via WSS richiederebbe al server applicativo
di ricevere e ritrasmettere ogni immagine. Il consumo di banda e il carico
del server crescerebbero con il numero di sessioni. In caso di perdita di
pacchetti, TCP può inoltre ritardare la consegna dei dati successivi in attesa
della ritrasmissione. Anche sul DataChannel ho scelto la consegna affidabile
e ordinata, quindi una perdita può ritardare le immagini successive.

La differenza decisiva riguarda **chi può leggere i contenuti**. Su WSS,
la protezione TLS termina lato server. Per impedire al server di leggere le
schermate servirebbe un ulteriore livello di cifratura applicativa.
Sul DataChannel uso DTLS per proteggere i comandi e i JPEG. Per il video
uso SRTP con chiavi negoziate tramite DTLS tra Android e browser.
Il server applicativo vede i messaggi di negoziazione e i metadati
di rete e rifiuta schermate e comandi inviati via WebSocket.

Questo modello presuppone che il codice JavaScript distribuito dal portale
sia affidabile. La console è uno dei due estremi della comunicazione e ha
accesso ai contenuti decifrati.

Nella [guida allo streaming near real time](streaming-near-real-time.it.md)
analizzo i limiti di frequenza e latenza degli screenshot e descrivo come
affianco al DataChannel una traccia video WebRTC.

## Punti di ingresso nel codice

| Componente | File di riferimento |
|---|---|
| Connessione della console e aggiornamenti dei dispositivi | [console.js](../Server/app/static/console.js) |
| Endpoint WSS e autorizzazione delle sessioni | [websocket.py](../Server/app/routes/websocket.py) |
| Connessione dell'agente Android al server | [DeviceWebSocketClient.kt](../Android/app/src/main/java/com/ercoliconsulting/mydesk/network/DeviceWebSocketClient.kt) |
| Negoziazione e DataChannel nel browser | [e2ee.js](../Server/app/static/e2ee.js) |
| Connessione WebRTC e gestione ICE su Android | [WebRtcDataTransport.kt](../Android/app/src/main/java/com/ercoliconsulting/mydesk/network/WebRtcDataTransport.kt) |
| Cattura degli screenshot in Standard | [JpegScreenCapture.kt](../Android/app/src/main/java/com/ercoliconsulting/mydesk/accessibility/JpegScreenCapture.kt) |
| Avvio e arresto della proiezione Live HD | [ProjectionService.kt](../Android/app/src/main/java/com/ercoliconsulting/mydesk/projection/ProjectionService.kt) |
| Traccia video, dimensioni e rotazione | [ScreenVideo.kt](../Android/app/src/main/java/com/ercoliconsulting/mydesk/projection/ScreenVideo.kt) |
| Fasi di connessione nella console | [connection-diagnostics.js](../Server/app/static/connection-diagnostics.js) |

Nei profili [`rp-e2ee-v1`](../protocol/e2ee-v1.md) e
[`rp-e2ee-v2`](../protocol/e2ee-v2.md) ho raccolto i formati
dei messaggi, le verifiche di identità e le regole della sessione. La
[guida operativa E2EE](../Server/docs/e2ee.md) descrive l'associazione dei
dispositivi, la configurazione di STUN e TURN e le prove di connessione.
