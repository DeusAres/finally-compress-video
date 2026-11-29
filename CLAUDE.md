# CLAUDE.md — regole di lavoro (Finally Compress)

Rispondi in italiano, diretto e tecnico. Usa subagenti quando possibile, con prompt ingegnerizzati per **minimo consumo di token e massima efficienza**.

**Agente principale sempre disponibile per parlare con l'utente**: delega il lavoro (codice, test, ricerche, analisi di log lunghe) a subagenti **in background** e resta libero per la conversazione. Inline solo ritocchi di pochi secondi (1–2 comandi) o il coordinamento (commit/push dei risultati, risposte).

## Subagenti: scelta del modello
| Compito | Modello |
|---|---|
| Ricerca file/simboli, lettura pagine web, riassunti, modifiche meccaniche (testo, CSS piccolo) | `haiku` |
| UI/CSS, documentazione, ricerca web con sintesi, test Playwright, refactor piccoli | `sonnet` |
| Debug di pipeline (WebCodecs, seek/rVFC, mux MOV/MP4, Dolby Vision, rate control), architettura, bug di correttezza | `opus` |

Mai Opus per ciò che Sonnet/Haiku fanno bene. Mai più agenti per lo stesso tema: continua quello esistente con SendMessage.

## Subagenti: struttura del prompt (sempre)
1. **Obiettivo** in 1–2 righe + **criterio di fatto** verificabile.
2. **Fatti già noti inline** (misure, log rilevanti, decisioni): l'agente NON deve riscoprirli.
3. **File precisi** da leggere, con funzione o intervallo di righe (`file.js` `nomeFunzione`, `index.html` ~righe 400–460). Vietato leggere interi `docs/BIBBIA.md`/`docs/research/*` salvo la sezione indicata (§n).
4. **Vincoli**: file che può/non può toccare (agenti in parallelo → file disgiunti), niente commit se un altro agente lavora sugli stessi file.
5. **Verifica mirata**: prima solo i test toccati (`node app/lib/x.test.mjs`), `tools/run-tests.sh` **una volta** alla fine. Playwright/screenshot solo se la modifica è visiva o di ciclo di vita.
6. **Rilascio** (se richiesto): `tools/stamp-version.sh <ver>` → commit (messaggio italiano + righe di attribuzione) → push `main` e branch di sviluppo.
7. **Rapporto**: max ~15 righe, in italiano: cosa è cambiato (file:riga), risultati misurati, cosa verificare su iPhone. Niente ripetizione del prompt né dump di codice.

Niente esplorazione libera del repo, niente installazioni non richieste, niente rifacimento di misure già nel prompt.

## Pianificazione prima di agire (sempre: coordinatore e subagenti)
Come un viaggio da A a B: prima si sceglie mezzo e strada, poi si parte. Nessun comando/lettura/modifica prima del piano.
1. **Arrivo**: criterio di «fatto» verificabile (cosa deve essere vero alla fine).
2. **Partenza**: cosa è già noto (prompt, log, CLAUDE.md, misure) → da NON rileggere né rimisurare.
3. **Strade possibili** (2–3): per ciascuna stima costo (letture/righe, comandi, tempo macchina, token), rischio, cosa può bloccarla. Scegli la più economica che raggiunge l'arrivo; scarta le altre con una riga.
4. **Tappe**: passi numerati con l'output atteso di ognuno e il punto di controllo (test mirato / misura). Accorpa i comandi indipendenti in un solo giro; leggi solo i file/funzioni/intervalli necessari.
5. **Dove si spreca**: individua in anticipo i passi lenti o costosi (build, Playwright, VMAF, file grandi, suite completa) e riducili (campioni corti, un solo giro, cache).
6. **Uscite**: condizioni di stop (es. 2 tentativi falliti sulla stessa strada → cambia strada o riferisci; budget superato → riferisci con ciò che c'è).
- Il piano (max ~8 righe) va scritto come prima riga dello stato in `/tmp/claude-0/agent-status/<slug>.log` (subagenti) o in sintesi nel prompt (coordinatore, che pianifica anche quali subagenti lanciare, con che modello e in che ordine/parallelo). Se durante l'esecuzione il piano cambia, una riga «ripiano: …» nel log.
- Ogni prompt di subagente include: «Prima di agire scrivi il piano (arrivo, già noto, strada scelta e scartate con costo stimato, tappe, uscite) nel log di stato.»

## Stato dei subagenti (sempre)
- Ogni prompt di subagente include: «Scrivi lo stato in `/tmp/claude-0/agent-status/<slug>.log`: una riga `HH:MM · fase · % stimata · prossimo passo` all'inizio, a ogni cambio di fase e almeno ogni ~5 min nei lavori lunghi; ultima riga `FATTO` o `ERRORE: …`.» (slug breve e unico per compito).
- Il coordinatore controlla con `tools/agent-status.sh` (riepilogo con età dell'ultimo aggiornamento) o `tools/agent-status.sh <slug>`; uno stato fermo da >15 min senza processi attivi = agente bloccato → SendMessage o TaskStop.

## Versione stabile
- **Ultima stabile: v0.37.3**, commit `c58c12e` (tag locale `stable-v0.37.3`; il push dei tag è bloccato dal proxy: fa fede l'hash). Rollback: su un branch `git checkout c58c12e -- .`, poi `tools/stamp-version.sh` con un numero di versione NUOVO (mai riusarne uno: cache/service worker), commit e push su `main`. Aggiornare la versione stabile solo su decisione dell'utente.

## Fatti di progetto (non riscoprire)
- App: `index.html` (radice, GitHub Pages da `main`), `app/lib/*` pipeline, `app/ui/*` interfaccia, `sw.js` offline, `tools/` laboratorio/diag/script. Rilascio: `tools/stamp-version.sh` timbra `?v=` (JS e CSS), `BUILD_ID`, `version.txt`, precache.
- Safari iOS 27: frame 10-bit solo da `<video>` seek + rVFC richiesto prima del seek; `VideoDecoder` dà 8 bit; encoder HEVC VideoToolbox realtime (rate control legato al tempo reale → controllo bitrate a circuito chiuso); downscale a 10 bit impossibile (research/14); PiP su `<video>` separato tiene viva la pagina (solo scheda Safari).
- File privati dell'utente (video caricati in chat) mai nel repo né nei commit.
- Test: `tools/run-tests.sh` (Node). Laboratorio VMAF: `tools/lab/vmaf_score.sh`.
