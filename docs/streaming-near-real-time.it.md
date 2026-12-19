# Streaming near real time in RemotePocket

Per rendere più fluido il controllo di Android dal browser manterrei
**WebRTC**. Oggi invio schermate JPEG su un canale dati. Per lo streaming
video userei una traccia WebRTC dedicata allo schermo e lascerei i comandi
sul canale dati.

Il primo limite si trova già sul telefono. Su Android 12 e successivi
acquisisco una schermata ogni 350 ms, al massimo **2,86 immagini al secondo**.
Anche con una rete ideale, durante uno scorrimento di mezzo secondo la
console potrebbe mostrare appena una o due posizioni intermedie.

| Aspetto | Implementazione attuale · Android 0.3.6 | Evoluzione proposta · Live HD |
|---|---|---|
| Acquisizione | Screenshot tramite accessibilità | Flusso continuo con MediaProjection |
| Compressione | JPEG indipendenti, qualità 60 | H.264 hardware se disponibile, VP8 come alternativa |
| Trasporto dello schermo | WebRTC DataChannel, SCTP su DTLS | Traccia video WebRTC, SRTP |
| Comandi | DataChannel affidabile e ordinato | Stesso tipo di canale, separato dal video |
| Frequenza | Fino a 0,95 FPS su Android 11 e 2,86 FPS da Android 12 | Obiettivo iniziale di 30 FPS, profili da 15 e 60 FPS da valutare |
| Avvio della cattura | Con accessibilità abilitata e sessione autorizzata | Consenso locale per ogni nuova proiezione |

**Live HD è una proposta di sviluppo.** I valori indicati per il video sono
obiettivi da verificare su dispositivi fisici. Per il funzionamento di HTTPS,
WSS, ICE e TURN rimando alla [panoramica delle connessioni](architettura-connessioni.it.md).

## Come misuro la reattività

Per valutare il controllo remoto distinguo quattro grandezze.

| Metrica | Cosa misuro |
|---|---|
| Tempo di apertura | Dal clic su «Apri sessione» alla prima schermata visibile |
| Fluidità | Quanti fotogrammi distinti il browser mostra ogni secondo (FPS) e quanto varia l'intervallo tra loro |
| Latenza visiva | Dal cambiamento sul display Android alla sua comparsa nel browser |
| Latenza del comando | Dal gesto nella console al primo effetto visibile di quel gesto nella console stessa |

Nelle [prove su Pixel 5 in Wi-Fi](e2ee-validation.it.md), in una serie di
cinque riaperture, il primo fotogramma è arrivato dopo 631, 627, 642, 789
e 628 ms. Uso questi valori per descrivere l'avvio. Per valutare la
reattività di un telefono già connesso serve una prova durante la sessione.

## Come arriva oggi una schermata al browser

Nel profilo [`rp-e2ee-v1`](../protocol/e2ee-v1.md) uso un unico
[WebRTC DataChannel](https://www.rfc-editor.org/rfc/rfc8831.html)
affidabile e ordinato. La sessione è autenticata e cifrata da un estremo
all'altro, anche quando il traffico passa attraverso TURN.

1. Nel [servizio di accessibilità](../Android/app/src/main/java/com/ercoliconsulting/mydesk/accessibility/MyDeskAccessibilityService.kt)
   acquisisco lo schermo con `takeScreenshot()`, copio l'immagine in una
   bitmap e comprimo l'intera schermata in JPEG con qualità 60.
2. Aggiungo un'intestazione con identificativo, dimensioni e metadati.
   Divido il pacchetto in frammenti di massimo 16 KiB, inclusi i 16 byte
   di intestazione di ciascun frammento.
3. La [console](../Server/app/static/e2ee.js) ricompone e verifica il
   pacchetto, lo passa al visualizzatore e restituisce `frame_ack`.
   **La conferma attesta la ricezione.** Il browser può dover ancora
   decodificare e mostrare il JPEG.
4. Su Android avvio l'invio successivo quando ricevo la conferma per
   l'immagine in corso e il buffer locale del canale è vuoto. Nel frattempo
   continuo ad acquisire lo schermo e conservo solo l'ultima cattura in attesa.

Ogni JPEG è autonomo. Posso quindi scartare immagini in attesa senza perdere
le informazioni necessarie per decodificare la successiva. Anche se
cambia soltanto l'orologio nella barra di stato,
il telefono copia, comprime e trasmette di nuovo l'intera schermata.

## Dove si accumula il ritardo

### 1. L'intervallo tra le catture

In [ScreenshotTiming.kt](../Android/app/src/main/java/com/ercoliconsulting/mydesk/accessibility/ScreenshotTiming.kt)
imposto l'intervallo tra l'avvio di una cattura e quello della successiva.
Nel calcolo dell'attesa tengo conto del tempo già trascorso per acquisire
e comprimere lo screenshot.

| Versione | Intervallo previsto | Limite teorico | Attesa media fino alla prossima cattura |
|---|---:|---:|---:|
| Android 11 | 1.050 ms | 0,95 FPS | 525 ms |
| Android 12 e successivi | 350 ms | 2,86 FPS | 175 ms |

Per la media assumo catture regolari e cambiamenti dello schermo distribuiti
uniformemente fra due catture. Un cambio appena successivo a uno screenshot
può attendere quasi l'intero intervallo. A questa attesa si aggiungono
compressione, eventuale coda, trasferimento, decodifica e visualizzazione.

Abbassare il timer a 33 ms per puntare a 30 FPS non basta. Android può
rifiutare richieste troppo ravvicinate con
[`ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT`](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService#ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT).
In caso di errore nell'app attendo almeno un secondo prima di riprovare.

### 2. La rete e la conferma per ogni JPEG

Nella [coda delle schermate](../Android/app/src/main/java/com/ercoliconsulting/mydesk/network/ScreenFrameQueue.kt)
permetto l'invio di una sola immagine alla volta.
Questa regola applicativa evita di accumulare secondi di immagini vecchie
su una rete lenta. Un'immagine già affidata a SCTP rimane però in transito
e una ritrasmissione può ritardare anche l'invio successivo.

Nel [test della coda su rete lenta](../Android/app/src/test/java/com/ercoliconsulting/mydesk/network/ScreenFrameQueueTest.kt)
simulo un pacchetto da 100.000 byte ogni 350 ms, un upload da 1,3 Mbit/s
e un tempo di andata e ritorno (RTT) di 105 ms.

```text
   0 ms   Invio la schermata 1.
 350 ms   Acquisisco la 2 e la tengo in attesa.
 700 ms   Acquisisco la 3, che sostituisce la 2 in attesa.
 722 ms   Ricevo la conferma della 1 e invio la 3.
```

I sette frammenti aggiungono 112 byte. Il modello arrotonda per eccesso
il tempo di trasferimento a 617 ms e somma 105 ms di RTT. Con una conferma
ogni 722 ms, il limite scende a **circa 1,39 FPS**. Il test simula la coda
e trascura altri costi di rete e di elaborazione. I 722 ms descrivono il
ciclo di invio e conferma, distinto dalla latenza visiva.

### 3. Il momento in cui parte uno scorrimento

Nella [console desktop](../Server/app/static/console.js) e nel
[visualizzatore mobile](../Server/app/static/mobile-player.js) invio
`input_swipe` al rilascio del puntatore (`pointerup`). Android riceve
il punto iniziale, quello finale e la durata, poi riproduce il gesto.

Se trascino il dito per 500 ms nella console, il comando parte al termine
di quei 500 ms. Quando lo riceve, Android esegue a sua volta uno scorrimento
di circa 500 ms. Il primo effetto può apparire nel browser mentre Android
sta ancora eseguendo il gesto, se nel frattempo arriva una nuova schermata.

Anche con video a 60 FPS resterebbe l'attesa iniziale. Per far seguire
lo scorrimento al dito valuterei separatamente l'invio progressivo dei
movimenti, verificando continuità e annullamento dei gesti con le API
di accessibilità Android.

## Come aggiungerei il video a RemotePocket

Manterrei due modalità selezionabili. Nella modalità **Standard** conserverei
gli screenshot e l'attuale percorso di autorizzazione. Per la modalità
**Live HD** userei la stessa connessione WebRTC per una traccia video
da Android al browser e un DataChannel dedicato ai comandi.

```text
Android                                                 Browser

MediaProjection
      │
      ▼
Encoder H.264 o VP8 ─── traccia video WebRTC / SRTP ──> <video>
      ▲                                                     │
      └──────────── feedback di ricezione RTCP ─────────────┘

Accessibilità <──────── DataChannel / SCTP su DTLS ──── comandi
```

### Standard · ottimizzare gli screenshot

Misurerei prima l'effetto di tre interventi sulla banda, sul consumo di
energia e sulla leggibilità del testo.

- Evitare l'invio di schermate invariate, misurando anche il costo del confronto.
- Adattare la qualità JPEG alla dimensione dei pacchetti e ai tempi di conferma.
- Ridurre la risoluzione sulle reti lente, mantenendo la corrispondenza tra
  le coordinate del browser e quelle del display Android.

Questi interventi possono ridurre il traffico e le attese sulla rete. Il
limite di acquisizione del servizio di accessibilità rimarrebbe invariato.

### Live HD · acquisire e trasmettere video

Con [MediaProjection](https://developer.android.com/media/grow/media-projection)
acquisirei lo schermo in continuo. Proverei prima la codifica hardware H.264
sui dispositivi che la supportano, con VP8 come alternativa. Entrambi i
[codec previsti da WebRTC](https://www.rfc-editor.org/rfc/rfc7742.html#section-5)
possono sfruttare le somiglianze fra fotogrammi successivi. Se cambia solo
l'orologio, l'encoder può riutilizzare gran parte dell'immagine precedente.

Per il video userei RTP protetto da SRTP, con chiavi negoziate tramite
DTLS-SRTP. Il feedback RTCP permette al mittente di adattare la trasmissione
alle condizioni di rete. Il [trasporto multimediale WebRTC](https://www.rfc-editor.org/rfc/rfc8834.html)
consente il recupero selettivo dei pacchetti persi e l'invio di più
fotogrammi senza attendere un `frame_ack` per ciascuno.

| Profilo da valutare | Intervallo a regime | Uso previsto |
|---|---:|---|
| 15 FPS | 66,7 ms | Reti con banda limitata |
| 30 FPS | 33,3 ms | Controllo interattivo e scorrimento |
| 60 FPS | 16,7 ms | Movimento rapido, se dispositivo e rete lo consentono |

A 30 FPS la frequenza sarebbe 10,5 volte quella massima attuale su Android
12 e successivi. A 60 FPS sarebbe 21 volte superiore. La latenza dipende
anche dai tempi di codifica, dalla rete e dal buffer di riproduzione.

### Consenso sul telefono e compatibilità

**Android richiede il consenso locale per ogni nuova sessione di proiezione.**
Da Android 14 il sistema impedisce di riutilizzare il token per creare una
seconda proiezione. Con il livello API di destinazione dell'app (35) dovrei
anche dichiarare e avviare un servizio in primo piano di tipo
[`mediaProjection`](https://developer.android.com/media/grow/media-projection#user-consent).

L'[attivazione tramite SMS o Telegram](../Server/docs/wake-activation.md)
potrebbe continuare a connettere l'agente al server. Per avviare Live HD
servirebbe comunque la conferma sul telefono. Conserverei Standard per le
sessioni già autorizzate in cui manca una persona sul posto per concederla.

Anche il protocollo richiede un'estensione. Oggi i controlli SDP in
[Android](../Android/app/src/main/java/com/ercoliconsulting/mydesk/network/E2eeProtocol.kt)
e nel [browser](../Server/app/static/e2ee.js) accettano una sola sezione
`m=application`. Il profilo v1 non prevede rinegoziazioni. Introdurrei un
profilo versionato che autorizzi esplicitamente anche `m=video` nella
negoziazione iniziale, con video solo da Android verso il browser.
Manterrei le firme delle descrizioni, la verifica delle identità e la
chiusura di entrambi i flussi alla perdita dell'autorizzazione.

## Perché continuerei a usare WebRTC

Per RemotePocket valuto le alternative in base a tre esigenze. Voglio
controllo interattivo dal browser, un percorso diretto quando disponibile
e protezione end-to-end anche quando il traffico passa da un relay.

| Alternativa | Impatto sul progetto |
|---|---|
| [WebTransport](https://www.w3.org/TR/webtransport/) su QUIC | Offre flussi e datagrammi verso un server. Dovrei progettare il trasporto video, la gestione dei tempi di riproduzione e la protezione dei contenuti fra i client. |
| RTP su UDP personalizzato | Richiederebbe un'integrazione dedicata nel browser e la gestione dell'attraversamento delle reti NAT. |
| H.264 via WebSocket | Il server dovrebbe inoltrare tutto il video. Una perdita su TCP può ritardare i dati successivi. |
| [RTSP](https://www.rfc-editor.org/rfc/rfc7826.html) o [SRT](https://github.com/Haivision/srt) | Per portarli nella console web dovrei integrare un ricevitore o un gateway e mantenere un canale per i comandi. |
| [HLS](https://www.rfc-editor.org/rfc/rfc8216.html) o DASH | La distribuzione a segmenti è utile per molti spettatori. Per il controllo di un singolo telefono preferisco ridurre le attese di riproduzione. |

Con WebRTC posso riutilizzare il collegamento tra i client, la gestione
di ICE e TURN e il sistema di identità già integrato in RemotePocket.

## Come verificherei il risultato

Per il primo prototipo punterei a **30 FPS durante lo scorrimento** e a
una **latenza visiva sotto i 150 ms su una buona rete locale**, con
50 ms come obiettivo più ambizioso. Per
verificare questi obiettivi confronterei Standard e Live HD a parità di
telefono, risoluzione e contenuto.

1. Ripeterei tre scene sullo stesso telefono fisico, con una schermata
   statica, uno scorrimento continuo e un tocco che cambia il colore di
   un'area dello schermo.
2. Riprenderei insieme display Android e browser con una videocamera ad
   alta frequenza. Contando i fotogrammi tra le due variazioni visibili
   misurerei il ritardo senza sincronizzare gli orologi dei due dispositivi.
3. Separerei i risultati per Wi-Fi diretto, rete mobile e TURN forzato,
   annotando il percorso ICE effettivo, la banda e le perdite di pacchetti.
4. Riporterei mediana e 95º percentile delle latenze, FPS visualizzati,
   traffico, consumo di batteria e temperatura. Verificherei anche la
   leggibilità del testo durante e dopo lo scorrimento.

Il log Android [`Enqueued FPS`](../Android/app/src/main/java/com/ercoliconsulting/mydesk/network/E2eeRemoteSession.kt)
conta i fotogrammi affidati al trasporto. Per valutare l'esperienza
dell'operatore misurerei sempre anche ciò che appare nel browser.
