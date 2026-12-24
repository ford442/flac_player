# Labelled loops for the rhythm and key analysis

40 loops from [Freesound](https://freesound.org), all published by their authors under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/), used by
`tests/native/dsp_features_test.cpp`. CC0 asks for no credit; it is given below all the same.
Tempo and key come from the expert annotations of the *Freesound Loop Dataset* (Ramires et al.,
"The Freesound Loop Dataset and Annotation Tool", ISMIR 2020,
[10.5281/zenodo.3967852](https://doi.org/10.5281/zenodo.3967852)).

`labels.tsv`: kind (`tempo` / `key`), file, length in frames, label. The files are mono IMA ADPCM
WAVE (tempo 22.05 kHz, key 11.025 kHz) to keep them small. The codec pads its last block: a loop is
`frames` long, not as long as the file. The test plays each loop for at least 40 s.

## How they were chosen

By rule, from the half of the dataset that was never used to fit anything (split by a hash of the
uploader's name), then in the order of a hash of the sound's id, at most three per uploader:

- tempo: percussive, two annotators agree on the tempo, 4/4, a whole number of bars, two bars or
  more, up to 8.8 s;
- key: two annotators agree on tonic and mode, 2 to 16 s.

Left out: a loop of the Amen break (whoever uploaded it could not release it). No loop was dropped
for its result.

## Accuracy

Tempo within 2 % of the label. "Octave" also accepts half and double. Key: MIREX weighted score
(1 exact, 0.5 fifth, 0.3 relative, 0.2 parallel).

| Held-out set | Tempo, strict | Tempo, octave | Key |
|---|---|---|---|
| These loops (24 tempo, 16 key) | 21 / 24 | 24 / 24 | 0.83 |
| All percussive CC0 loops of the test half (239) | 82 % | 99.6 % | |
| All CC0 loops of the test half, solo basses, pads and guitars too (364 / 155) | 79 % | 94 % | 0.59 |
| Key loops with two agreeing annotators (34) | | | 0.85 |
| GiantSteps electronic dance tracks, test half (118 / 123; not redistributable) | 84 % | 100 % | 0.73 |

What is left of the strict errors is nearly all half or double tempo: 80 or 160, 87 or 174. The
player shows the tempo as it finds it and lets a tap correct it; beat-sync crossfades match either.

## Fitting

The weights in `dsp_tempo.h` (`DSP_TEMPO_WEIGHTS`, `DSP_TEMPO_BAR_WEIGHTS`, the drift logistic) and
`dsp_key.h` (`DSP_KEY_PROFILE`) were fitted on the development halves of the Freesound Loop Dataset
(1029 loops with a tempo, 368 with a key) and of GiantSteps (312 / 302), and on 320 arrangements
layered from the development loops, whose beats and bar lines are known exactly. No audio other than
the files here is part of the repository. There is no licence-free set with downbeats: on the
arrangements the beat phase is right for 82 % (87 % when the grid's confidence is above 0.5) and the
bar line for 59 %.

## Loops

| File | Sound | Author | Label |
|---|---|---|---|
| `tempo-220540.wav` | [Var 2. LP 130bpm.wav](https://freesound.org/s/220540/) | --DeletedUser-- | 130 BPM |
| `tempo-220536.wav` | [Kick OHH Cabasa-LP 130bpm.wav](https://freesound.org/s/220536/) | --DeletedUser-- | 130 BPM |
| `tempo-240089.wav` | [Drumloop Lo-fi base 2 - 2 bar - 70 BPM (swing)](https://freesound.org/s/240089/) | Bronxio | 70 BPM |
| `tempo-213523.wav` | [120 bpm distorded drum loop](https://freesound.org/s/213523/) | Garzul | 120 BPM |
| `tempo-163661.wav` | [BR_elp3.wav](https://freesound.org/s/163661/) | blaerg | 185 BPM |
| `tempo-252040.wav` | [ReggaeLoop83bpm.wav](https://freesound.org/s/252040/) | gis_sweden | 83 BPM |
| `tempo-429539.wav` | [Indian Percussion Loop 121 bpm](https://freesound.org/s/429539/) | stevysound | 121 BPM |
| `tempo-268201.wav` | [Dubstep  Beat 2.wav](https://freesound.org/s/268201/) | jaffa1970 | 140 BPM |
| `tempo-372579.wav` | [120 Distorted Beat.wav](https://freesound.org/s/372579/) | Glitchedtones | 120 BPM |
| `tempo-21140.wav` | [(Energy) 002.aif](https://freesound.org/s/21140/) | ErrorCell | 120 BPM |
| `tempo-264428.wav` | [Disclosure Beat 2 130.wav](https://freesound.org/s/264428/) | jaffa1970 | 130 BPM |
| `tempo-416304.wav` | [Oldschool Techno Kick](https://freesound.org/s/416304/) | Teacoma | 126 BPM |
| `tempo-431435.wav` | [PsyLoopHorror.wav](https://freesound.org/s/431435/) | GenerationMachine | 140 BPM |
| `tempo-89608.wav` | [bongoes.wav](https://freesound.org/s/89608/) | MarleneAyni | 99 BPM |
| `tempo-157661.wav` | [On Road loop3.wav](https://freesound.org/s/157661/) | cheeseymofodude | 140 BPM |
| `tempo-188553.wav` | [120bpm drum loop.WAV](https://freesound.org/s/188553/) | mika55 | 120 BPM |
| `tempo-101264.wav` | [fast_hat_loop.wav](https://freesound.org/s/101264/) | wouter.hisschemoller | 125 BPM |
| `tempo-19071.wav` | [TechOddLoop3_LC_110bpm .wav](https://freesound.org/s/19071/) | aikighost | 110 BPM |
| `tempo-245099.wav` | [hiphop mpc-sp 3.wav](https://freesound.org/s/245099/) | Insidebeat | 92 BPM |
| `tempo-165085.wav` | [dubbrk2.wav](https://freesound.org/s/165085/) | mikobuntu | 140 BPM |
| `tempo-157660.wav` | [On Road loop4.wav](https://freesound.org/s/157660/) | cheeseymofodude | 140 BPM |
| `tempo-266179.wav` | [DubStep Beat_150.wav](https://freesound.org/s/266179/) | jaffa1970 | 150 BPM |
| `tempo-439993.wav` | [bREAKCORE MIXER 50BPM - Song jump_18.wav](https://freesound.org/s/439993/) | DirtyArchives | 200 BPM |
| `tempo-431195.wav` | [114-hippedihop-beat.wav](https://freesound.org/s/431195/) | chiptraxxx | 114 BPM |
| `key-45527.wav` | [ZEF-rastathing_120bpm.aif](https://freesound.org/s/45527/) | lezef | C minor |
| `key-209814.wav` | [Piano 4 bar 140bpm x4.wav](https://freesound.org/s/209814/) | shitefromaheight | E minor |
| `key-399325.wav` | [Chiptune Loop 100 BPM](https://freesound.org/s/399325/) | Komit. | F minor |
| `key-246083.wav` | [22_ca_dnb layers.wav](https://freesound.org/s/246083/) | lerwickdj | C# major |
| `key-163661.wav` | [BR_elp3.wav](https://freesound.org/s/163661/) | blaerg | D major |
| `key-476479.wav` | [tadadapa.WAV](https://freesound.org/s/476479/) | sandib | D minor |
| `key-362380.wav` | [Theatrical Loop 140 BPM](https://freesound.org/s/362380/) | SSS_Samples | D minor |
| `key-493117.wav` | [002 Example - bass riff loop 110 bpm.wav](https://freesound.org/s/493117/) | josefpres | C major |
| `key-365795.wav` | [loose-guitar-01-100.wav](https://freesound.org/s/365795/) | ollisuoranta | F# minor |
| `key-203977.wav` | [Matt's Beatbox Harmonies Loop (100 bpm)](https://freesound.org/s/203977/) | Mattc90 | G# minor |
| `key-320630.wav` | [165 bpm - Broken Beat - Guitar.wav](https://freesound.org/s/320630/) | MuSiCjUnK | C# minor |
| `key-38999.wav` | [basslinefiltermorphexample.wav](https://freesound.org/s/38999/) | nednednerb | C major |
| `key-220060.wav` | [quiz game music loop BPM 90.wav](https://freesound.org/s/220060/) | portwain | D major |
| `key-265152.wav` | [REESEY BASS 2, 90BPM, D](https://freesound.org/s/265152/) | dubbwebb | D minor |
| `key-483129.wav` | [Electric bass guitar loop 3 bpm 110.wav](https://freesound.org/s/483129/) | josefpres | F# minor |
| `key-349464.wav` | [Rave.wav](https://freesound.org/s/349464/) | T_Beau | F major |
