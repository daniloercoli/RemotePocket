# RemotePocket: roadmap post quantistica successiva all'E2EE

**Stato: requisito aperto, intervento rinviato · 12 dicembre 2026**

La decisione corrente è implementare la cifratura end-to-end, provarla su
browser e dispositivi Android reali e consolidarla con un pilota sul campo.
Solo dopo si riaprirà l'adozione della crittografia post quantistica. La
precedente proposta di rendere subito obbligatorio il TLS ibrido nel primo
rilascio è sostituita da questa sequenza.

Il requisito PQC **non è soddisfatto** e non sarà considerato chiuso dalla sola
introduzione dell'E2EE classica. Non sono stati implementati o qualificati
ML-KEM, ML-DSA o altri profili post quantistici per RemotePocket.

Per il lavoro corrente vedere il [piano E2EE](e2ee-plan.it.md). Per una
spiegazione della materia vedere l'[introduzione pubblica alla PQC](post-quantum-introduction.it.md).

## Priorità attuale

Il primo rilascio E2EE deve affrontare identità, associazione, autenticazione
degli estremi, contenuti cifrati, revoca, recupero e ciclo delle sessioni.
Librerie e protocollo classici saranno scelti in base a sicurezza, manutenzione,
interoperabilità e prove su reti e dispositivi reali. Nessun algoritmo PQC o
nuova PKI post quantistica è un prerequisito di questa fase.

HTTPS/WSS rimane necessario anche con E2EE. Le connessioni effettive e i loro
algoritmi saranno documentati senza attribuire loro proprietà non misurate.

Versionare il protocollo e i formati, separare le identità dalle chiavi di
sessione e mantenere test di interoperabilità prepara il lavoro successivo.
Queste scelte non garantiscono una futura migrazione PQC senza aggiornamenti.

## Quando riaprire il requisito

La valutazione PQC ripartirà dopo che:

1. Il protocollo E2EE e le dipendenze saranno identificati e revisionati.
2. Associazione, revoca, rinnovo e recupero saranno provati, compresi errori e replay.
3. Un pilota sul campo avrà dimostrato affidabilità, prestazioni e comportamento
   sulle reti previste, con problemi critici risolti.
4. La documentazione descriverà correttamente fiducia nel client web,
   metadati visibili e contenuti protetti.

Il completamento del pilota consente di riprendere l'analisi PQC; non ne chiude
automaticamente il requisito e non autorizza da solo un deploy.

## Ipotesi da rivalutare allora

| Superficie | Ipotesi futura | Prova necessaria |
| --- | --- | --- |
| Accordo delle chiavi E2EE | Profilo ibrido supportato dal protocollo e dalle librerie scelti | Autenticazione, interoperabilità, downgrade, replay e prestazioni su entrambi gli estremi |
| Trasporto verso il servizio | TLS 1.3 con `X25519MLKEM768`, ove supportato e qualificato | Negoziazione effettiva su browser e Android, comprese API e pairing |
| Identità e firme | ML-DSA per esigenze effettive del protocollo o dell'emissione | Catena di fiducia, supporto dei client, rotazione e revoca |
| Backup | Destinatari ibridi PQ degli strumenti mantenuti scelti | Formato, custodia delle chiavi e ripristino completo |
| Segreti persistenti | Parametri simmetrici e ciclo delle chiavi adeguati | Revisione distinta: AES-256 da solo non è un KEM post quantistico |

Il gruppo TLS citato è definito in [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html).
La sua adozione tra client e server non renderebbe automaticamente post
quantistico il canale E2EE tra browser e Android.

Per gli algoritmi di base, vedere [NIST FIPS 203: ML-KEM](https://csrc.nist.gov/pubs/fips/203/final),
[NIST FIPS 204: ML-DSA](https://csrc.nist.gov/pubs/fips/204/final) e
[NIST FIPS 205: SLH-DSA](https://doi.org/10.6028/NIST.FIPS.205).
Versioni, errata, protocolli e librerie mantenute saranno verificati nuovamente
quando riprenderà questa fase: le ipotesi non sono scelte di implementazione.

## Esperienza di riferimento

FactoryVPN separa scambio delle chiavi, identità e cifratura dei dati e documenta
laboratori PQC distinti dalla qualifica completa. Riprendiamo questa disciplina,
non l'idea che le prove di un altro prodotto dimostrino le proprietà di
RemotePocket. La sua gestione classica delle identità è esaminata nel
[piano E2EE](e2ee-plan.it.md#cosa-abbiamo-ripreso-da-factoryvpn).

La comunicazione pubblica rimane: **E2EE implementata con collaudo sul campo
ancora aperto; PQC rinviata e non implementata**. Ogni aggiornamento di stato richiederà evidenze riferite alla
versione effettivamente qualificata.
