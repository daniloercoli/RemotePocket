# RemotePocket: E2EE e piano di verifica

**Aggiornato il 12 dicembre 2026.** La priorità è completare e collaudare E2EE
classica. La PQC resta un requisito aperto, rinviato al consolidamento sul campo.

## Architettura scelta

Browser e Android usano un **WebRTC DataChannel** autenticato per schermate e
comandi. Il server gestisce login, prova della password dispositivo,
autorizzazioni, signaling e lease; rifiuta input e screenshot su WSS.
Le chiavi private degli estremi e i segreti del canale restano nei client.

Le identità applicative sono ECDSA P-256: Keystore su Android e CryptoKey non
esportabile in IndexedDB nel browser, separata per account/profilo. L'operatore
verifica l'impronta Android nel browser. Android richiede approvazione locale
per una nuova identità browser, dopo confronto dell'intera impronta. Il login
da un nuovo browser non gli attribuisce automaticamente fiducia E2EE.

La prima richiesta arriva nella sessione già autorizzata dalla password: non
esiste un secondo arruolamento pubblico. Offerta e risposta SDP complete sono
firmate e vincolate a ruoli, dispositivo, sessione, identità browser, nonce e
hash dell'offerta. DTLS/SCTP gestisce la cifratura e l'integrità dei contenuti.

Il [contratto rp-e2ee-v1](../protocol/e2ee-v1.md) definisce firme, formati,
limiti e ciclo di sessione. La [guida operativa](../Server/docs/e2ee.md) copre
associazione, reti, recupero e comandi di verifica.

## Cosa abbiamo ripreso da FactoryVPN

Abbiamo riutilizzato i concetti di identità individuale, prova di possesso,
revoca e recupero esplicito, adattandoli alla fiducia fra gli estremi. Non abbiamo
copiato la PKI VPN: il suo provisioning iniziale può generare le chiavi sul
server, mentre qui nascono localmente. Una CA online controllata dal relay
potrebbe inoltre certificare chiavi sostitutive.

Per la prima versione abbiamo quindi preferito **chiavi approvate direttamente**
a una CA completa. Una PKI applicativa separata rimane un'opzione per future
flotte predisposte da IT/fabbrica; non è un prerequisito dell'E2EE browser–Android.

WebRTC è stato scelto per usare lo stack del browser e una libreria Android
mantenuta, anziché costruire un protocollo di cifratura dei contenuti sopra WSS.
Libreria Android: `io.github.webrtc-sdk:android:150.7871.10`. Il suo supporto a
ulteriori algoritmi non costituisce una qualifica PQC di RemotePocket.

## Ciclo delle sessioni e limiti

- Nessun contenuto prima della verifica del peer e dell'apertura del DataChannel.
- Un'offerta e una risposta per sessione; riconnessione con nuova sessione.
- Negoziazione entro 120 secondi, incluso il consenso iniziale.
- Heartbeat ogni 5 secondi, lease di 15 secondi; perdita dell'autorizzazione,
  WSS chiuso, logout, pausa locale e revoca interrompono anche il canale dati.
- Screenshot frammentati e code limitate; sequenze, tipi, dimensioni e frequenza
  dei comandi verificati anche su Android. Nessun fallback in chiaro.
- Revoca locale dei browser e sostituzione delle identità tramite nuova
  associazione. Il recupero account via email non ripristina la fiducia E2EE.

Il backend vede identità pubbliche, SDP/ICE, stato e metadati delle sessioni;
non il contenuto del DataChannel. TURN può inoltrare i pacchetti cifrati. La
modalità `relay` richiede un servizio TURN qualificato; la configurazione senza
ICE esterni è destinata alle reti con candidati host raggiungibili.

La console JavaScript rimane una parte fidata: un'origine compromessa che ne
modifichi il codice può esporre plaintext o usare le chiavi del browser. E2EE
non elimina compromissioni degli estremi, indisponibilità o occultamento degli
aggiornamenti di revoca da parte del servizio. Le scadenze limitano lo stato
non aggiornato; non promettiamo revoca istantanea tramite un server ostile.

## Verifiche e completamento

La qualifica include quattro livelli distinti:

| Livello | Evidenza |
| --- | --- |
| Regressioni | Backend, console, firma/identità, limiti, proprietà, revoca e lease |
| Canale reale | Browser con DTLS/SCTP nativo, SDP alterata, pin errato, immagini e input |
| Android | Keystore e canale nativo; integrazione del client con browser e backend |
| Campo | Dispositivi fisici e reti reali, compreso TURN, con soglie concordate |

I test di laboratorio e in emulazione non sostituiscono il pilota fisico. Il
rapporto finale di questa implementazione indica le prove eseguite e quelle
ancora aperte: vedere gli [esiti della verifica](e2ee-validation.it.md).
Il sito presenta le funzionalità con un taglio marketing; risultati delle
prove e attività di qualifica restano nei documenti per sviluppatori.
La pubblicazione del sito non costituisce rilascio del servizio.

Per il pilota verificare almeno associazione e rifiuto di browser non approvati,
revoca durante controllo, pausa, perdita rete e riconnessione, recupero dopo
cancellazione browser/reinstallazione, testi Unicode, gesti, immagini grandi e
sessioni su Wi-Fi/rete mobile. Misurare latenza, memoria, batteria e stabilità
con versioni e dispositivi identificabili.

Solo dopo il consolidamento si riprenderà la [roadmap PQC](post-quantum-plan.it.md).
Una futura evoluzione richiederà qualifica del protocollo E2EE e dei trasporti:
versionare il profilo non garantisce un aggiornamento senza modifiche ai client.
