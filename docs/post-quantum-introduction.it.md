# RemotePocket e la crittografia post quantistica

**Introduzione pubblica · 12 dicembre 2026**

RemotePocket permette di controllare dispositivi Android da un browser. Durante
una sessione transitano immagini dello schermo, comandi e informazioni di accesso:
dati che meritano protezione anche quando vengono conservati per molti anni.
Preparare oggi la crittografia del prodotto significa considerare anche gli
attacchi che potrebbero diventare praticabili in futuro.

Questo documento spiega il percorso proposto. **Alla data indicata, RemotePocket
non ha ancora implementato né qualificato la protezione post quantistica descritta
qui.** Il servizio server è nella fase precedente al primo rilascio in produzione.
La priorità attuale è [collaudare sul campo l'E2EE](e2ee-plan.it.md), cioè la
cifratura da estremo a estremo implementata nei client. La PQC sarà valutata dopo il consolidamento di
questa funzione sul campo, secondo la [roadmap successiva](post-quantum-plan.it.md).

## Che cosa cambia con i computer quantistici

Una parte della crittografia a chiave pubblica si basa su problemi matematici
difficili per i computer tradizionali. Un computer quantistico sufficientemente
grande e affidabile potrebbe risolvere quelli alla base di RSA e delle curve
ellittiche, mettendo a rischio scambi di chiavi e firme digitali. Non esiste una
data certa per l'arrivo di una macchina con queste capacità. La preparazione può
però iniziare già oggi. [NIST: migrazione alla PQC](https://pages.nist.gov/nccoe-migration-post-quantum-cryptography/FAQ/index.html)

La **crittografia post quantistica**, o **PQC** (*Post-Quantum Cryptography*),
utilizza algoritmi progettati per resistere agli attacchi quantistici conosciuti.
Funziona su computer, server e telefoni ordinari: non richiede un computer
quantistico o una rete speciale. La resistenza attesa dipende comunque dalla
ricerca, dalla correttezza delle implementazioni e dalla gestione delle chiavi.
[NIST: introduzione e primi standard](https://www.nist.gov/news-events/news/2024/08/nist-releases-first-3-finalized-post-quantum-encryption-standards)

## Perché pensarci prima del primo rilascio

Un aggressore può registrare oggi una comunicazione cifrata e conservarla,
sperando di decifrarla quando disporrà di strumenti migliori. Questo rischio è
chiamato **«registra ora, decifra dopo»** (*harvest now, decrypt later*).
Le informazioni possono continuare ad avere valore dopo la fine della sessione.
[NIST: minacce e migrazione](https://pages.nist.gov/nccoe-migration-post-quantum-cryptography/FAQ/index.html#what-is-the-harvest-now-decrypt-later-cybersecurity-threat)

In RemotePocket, per esempio, uno schermo potrebbe mostrare documenti riservati
o dati personali. La scelta del canale sicuro deve quindi considerare il tempo
per cui quelle informazioni resteranno sensibili.

Il progetto può ancora aggiornare insieme server, console e app Android. È il
momento adatto per definire requisiti crittografici comuni, senza dover mantenere
per il primo rilascio protocolli destinati a dispositivi già distribuiti.

## Tre funzioni diverse, tre domande

La parola «crittografia» comprende funzioni differenti:

| Funzione | Domanda a cui risponde | Esempio |
| --- | --- | --- |
| Stabilire un segreto condiviso | Come otteniamo chiavi di sessione senza trasmetterle in chiaro? | Uno scambio ibrido con ML-KEM |
| Autenticare un'identità | Con chi stiamo comunicando? | Certificati e firme digitali |
| Cifrare i dati | Come rendiamo il contenuto illeggibile e rileviamo alterazioni? | Cifratura autenticata, come AES-GCM |

La funzione di scambio prepara il materiale segreto usato per proteggere la
sessione. La firma permette di verificare che sia stata usata la chiave privata
corrispondente; certificati e associazioni fidate collegano la chiave a
un'identità. La cifratura dei dati protegge poi messaggi e contenuti. Un nuovo
algoritmo per una di queste funzioni non sostituisce automaticamente gli altri.

## ML-KEM e ML-DSA, spiegati senza formule

**ML-KEM** permette a due parti di ottenere un segreto condiviso attraverso un
canale pubblico. Un KEM è un *meccanismo di incapsulamento delle chiavi*: non è
l'algoritmo che cifra direttamente tutte le immagini di una sessione. NIST lo
ha standardizzato in **FIPS 203**, pubblicato il 13 agosto 2024.
[NIST FIPS 203](https://csrc.nist.gov/pubs/fips/203/final)

**ML-DSA** serve invece a generare e verificare firme digitali, per controllare
autenticità e integrità. È standardizzato in **FIPS 204**. **SLH-DSA**, definito
in **FIPS 205**, è un'altra famiglia di firme post quantistiche, basata su
funzioni hash. Sono strumenti con impieghi e costi diversi.
[NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final),
[NIST FIPS 205](https://doi.org/10.6028/NIST.FIPS.205)

Nomi storici come Kyber e Dilithium aiutano a riconoscerne le origini; nei
requisiti del prodotto useremo i nomi degli standard e dei profili effettivamente
implementati. Il supporto a una variante sperimentale precedente non sarà una
prova di compatibilità con il profilo scelto.

## Una possibilità futura: lo scambio ibrido

TLS è il protocollo che protegge le connessioni HTTPS. Una possibilità da
valutare nella fase PQC è **TLS 1.3 con il gruppo `X25519MLKEM768`** sia tra
browser e server sia tra Android e server. Il gruppo combina lo scambio
tradizionale X25519 con ML-KEM-768. Il protocollo combina i segreti delle due
componenti per mantenere la protezione dello scambio se almeno una resta sicura,
nelle ipotesi previste dalla costruzione. Questo profilo è definito in
**RFC 10024**, pubblicato nell'agosto 2026.
[IETF RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html)

Le richieste HTTPS e le connessioni WSS, cioè WebSocket su TLS, verso il
servizio resterebbero affidate a librerie TLS mantenute, con prove sulla
negoziazione effettiva. La scelta del canale E2EE tra gli estremi è distinta.

**Abilitare TLS 1.3 non dimostra l'uso della PQC.** Devono supportare e negoziare
il gruppo corretto entrambi i partecipanti a ciascuna connessione. Scelta dei
profili, compatibilità e politica sul fallback saranno definite nella fase
successiva. Non sono requisiti dell'attuale lavoro sull'E2EE classica.

## Che cosa protegge e quali aspetti restano aperti

Lo scambio ibrido mira a proteggere la riservatezza del traffico registrato oggi
rispetto a una futura rottura dello scambio classico. L'autenticazione del server
rimane una questione distinta: conservare certificati e firme tradizionali non
offre una protezione completa contro un futuro avversario quantistico attivo,
capace di falsificare quell'identità durante una nuova connessione.

Inoltre, **TLS termina sul server del servizio**. RemotePocket usa un canale
E2EE distinto tra browser e Android per immagini e comandi: proteggerne le chiavi
rispetto ad attacchi quantistici richiederà una qualifica specifica, oltre a
quella del trasporto verso il servizio.

```mermaid
flowchart LR
    B[Browser] <-->|"HTTPS / WSS: autorizzazione e signaling"| S[Server RemotePocket]
    A[App Android] <-->|"HTTPS / WSS: autorizzazione e signaling"| S
    B <-->|"WebRTC E2EE: immagini e comandi"| A
```

L'eventuale relay TURN inoltra i pacchetti senza terminare il canale degli
estremi. L'accordo delle chiavi E2EE e l'eventuale TLS ibrido verso il servizio
sono protezioni distinte: aggiornare il secondo non rende automaticamente post
quantistico il primo. La console JavaScript distribuita dal servizio resta una
parte fidata e il collaudo su dispositivi fisici è ancora un requisito di rilascio.

## Password, dati salvati e backup

ML-KEM non sostituisce password robuste, autenticazione a due fattori o controllo
degli accessi. Le password dell'account sono già protette con Argon2; l'accesso
alle sessioni usa una prova derivata dalla password del dispositivo. Queste
funzioni rimangono necessarie anche con un trasporto post quantistico.

La crittografia simmetrica ha un profilo di rischio quantistico diverso da RSA e
dalle curve ellittiche. Non va descritta come automaticamente invulnerabile.
NIST mantiene le indicazioni esistenti per AES. Anche parametri come AES-256
vanno valutati nel loro contesto: non equivalgono, da soli, all'adozione di un
meccanismo post quantistico per lo scambio delle chiavi.
[NIST: PQC e algoritmi simmetrici](https://csrc.nist.gov/projects/post-quantum-cryptography/faqs)

Anche i backup devono essere valutati: uno scambio di chiavi post quantistico
nelle connessioni non protegge retroattivamente un archivio cifrato con un
meccanismo differente. Il piano comprende perciò formato, destinatari, custodia
delle chiavi e prove di ripristino.

## Come renderemo verificabile il percorso

Quando riprenderà la fase PQC, la qualifica dovrà dimostrare i profili scelti
nel canale E2EE e nel trasporto verso il servizio,
il rifiuto delle connessioni incompatibili e il funzionamento su dispositivi
Android reali e reti mobili. Misureremo anche tempi, memoria e stabilità: le
nuove strutture crittografiche possono essere più grandi di quelle precedenti.

Le informazioni pubbliche distingueranno sempre **previsto**, **provato in
laboratorio** e **disponibile in una versione qualificata**. La conformità di un
algoritmo a uno standard non equivale alla certificazione di tutto il prodotto.
Per attribuire una proprietà a RemotePocket serviranno risultati riferiti alla
versione e alla configurazione effettivamente distribuite.

Per la priorità corrente vedere il [piano E2EE](e2ee-plan.it.md); per la
successiva valutazione PQC vedere la [roadmap post quantistica](post-quantum-plan.it.md).
