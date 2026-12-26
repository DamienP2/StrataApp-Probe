//! La sonde en temps réel : l'image et le son d'une source, encodés par Probe en H.264 + AAC
//! basse latence (MP4 fragmenté, un fragment par image) et lus par le navigateur dans une
//! balise vidéo (MediaSource), comme LiveCut. L'image et le son arrivent ensemble : ils restent
//! calés.
//!
//! - Un encodeur par (source, largeur, avec ou sans son), partagé par ceux qui regardent ; arrêté
//!   5 s après le dernier.
//! - Le son : tous les canaux de la source, mixés en stéréo par le Core (impairs à gauche, pairs à
//!   droite), ou seulement ceux en solo (un seul : aux deux oreilles). Le solo change en direct,
//!   sans relancer l'encodeur.
//! - Sans image (son seul) : un flux de son seul.
use std::{
    collections::{HashMap, VecDeque},
    io::Write,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

use strata_mxl::{Mxl, Uuid, Video};

use super::{listen_mix, Source};
use crate::media::{
    ffmpeg,
    fmp4::{Channel, Hubs},
};

/// Les solos de chaque source (1 = le premier canal) : réglés par celui qui écoute.
pub type Solos = Arc<Mutex<HashMap<String, Vec<usize>>>>;

pub struct Monitor {
    pub channel: Arc<Channel>,
    viewers: AtomicUsize,
    idle_since: Mutex<Option<Instant>>,
    stop: AtomicBool,
    done: AtomicBool,
    source: Source,
    /// L'horloge du flux envoyé : (temps dans le flux, en s ; index MXL à 48 kHz du son à cet
    /// instant). Le navigateur en tire l'index du son qu'il joue, pour caler les vumètres.
    clock: Mutex<VecDeque<(f64, u64)>>,
    /// Le son est dans le flux.
    with_audio: bool,
    /// Depuis le départ : images répétées (parties avant d'être lues, ou laissées vides par
    /// l'écrivain), images envoyées sans leur son (silence), sauts de la lecture.
    counts: [std::sync::atomic::AtomicU64; 3],
}

impl Monitor {
    /// L'horloge du flux envoyé, ses derniers points.
    pub fn clock(&self) -> Vec<(f64, u64)> {
        let q = self.clock.lock().unwrap();
        q.iter().skip(q.len().saturating_sub(8)).copied().collect()
    }
}

/// Quelqu'un regarde : l'encodeur tourne tant qu'il en reste un.
pub struct Viewer(pub Arc<Monitor>);

impl Drop for Viewer {
    fn drop(&mut self) {
        if self.0.viewers.fetch_sub(1, Ordering::Relaxed) == 1 {
            *self.0.idle_since.lock().unwrap() = Some(Instant::now());
        }
    }
}

#[derive(Default)]
pub struct Monitors {
    map: Mutex<HashMap<String, Arc<Monitor>>>,
    hubs: Hubs,
}

impl Monitors {
    /// L'encodeur de cette source à cette largeur (lancé au besoin), et un regard de plus.
    pub fn watch(
        &self,
        src: Source,
        width: u32,
        audio: bool,
        mxl: Arc<Mxl>,
        solos: Solos,
    ) -> Viewer {
        let key = format!("{}|{width}|{}", src.key, audio as u8);
        let mut map = self.map.lock().unwrap();
        map.retain(|_, m| !m.done.load(Ordering::Relaxed));
        if let Some(m) = map
            .get(&key)
            .filter(|m| m.source == src && !m.stop.load(Ordering::Relaxed))
        {
            m.viewers.fetch_add(1, Ordering::Relaxed);
            return Viewer(m.clone());
        }
        if let Some(old) = map.remove(&key) {
            old.stop.store(true, Ordering::Relaxed);
        }
        let m = Arc::new(Monitor {
            channel: self.hubs.channel(&key),
            viewers: AtomicUsize::new(1),
            idle_since: Mutex::new(None),
            stop: AtomicBool::new(false),
            done: AtomicBool::new(false),
            source: src,
            clock: Mutex::new(VecDeque::new()),
            with_audio: audio,
            counts: Default::default(),
        });
        let m2 = m.clone();
        let _ = std::thread::Builder::new()
            .name(format!("probe-{key}"))
            .spawn(move || {
                run(&m2, width, audio, &mxl, &solos);
                m2.channel.reset();
                m2.done.store(true, Ordering::Relaxed);
            });
        map.insert(key, m.clone());
        Viewer(m)
    }

    /// L'horloge du flux de cette source qu'on écoute (avec le son), ses derniers points.
    pub fn clock_of(&self, source: &str) -> Vec<(f64, u64)> {
        let map = self.map.lock().unwrap();
        map.values()
            .filter(|m| m.source.key == source && m.with_audio && !m.done.load(Ordering::Relaxed))
            .map(|m| m.clock())
            .find(|c| !c.is_empty())
            .unwrap_or_default()
    }

    /// Ce que les lecteurs de l'image en direct de cette source ont compté ; None : personne ne
    /// la regarde.
    pub fn fluidity_of(&self, source: &str) -> Option<serde_json::Value> {
        let map = self.map.lock().unwrap();
        let mut sum = [0u64; 3];
        let mut any = false;
        for m in map
            .values()
            .filter(|m| m.source.key == source && !m.done.load(Ordering::Relaxed))
        {
            any = true;
            for (s, c) in sum.iter_mut().zip(&m.counts) {
                *s += c.load(Ordering::Relaxed);
            }
        }
        any.then(
            || serde_json::json!({ "repeated": sum[0], "underruns": sum[1], "skipped": sum[2] }),
        )
    }

    pub fn stop_all(&self) {
        for m in self.map.lock().unwrap().drain().map(|(_, m)| m) {
            m.stop.store(true, Ordering::Relaxed);
        }
    }
}

impl Monitor {
    /// Plus personne depuis 5 s, ou arrêtée.
    fn finished(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
            || (self.viewers.load(Ordering::Relaxed) == 0
                && self
                    .idle_since
                    .lock()
                    .unwrap()
                    .is_some_and(|t| t.elapsed() > Duration::from_secs(5)))
    }
}

/// Une vignette (640 px au plus) d'une source au moins une fois et demie plus large : l'image
/// est réduite ici avant d'aller à l'encodeur (`media::shrink_v210`), à la taille rendue. En
/// entrelacé, pas plus haute qu'une trame (la seule lue) : ffmpeg l'étire ensuite.
pub fn small_of(v: &Video, width: u32) -> Option<(u32, u32)> {
    let w = (width.max(160) / 2) * 2;
    let h = ((w as u64 * v.height as u64 / v.width.max(1) as u64) / 2 * 2).max(2) as u32;
    let lines = if v.interlaced { v.height / 2 } else { v.height };
    (width <= 640 && v.width * 2 >= w * 3).then_some((w, h.min(lines / 2 * 2)))
}

/// Une vignette d'une source à 50 images par seconde ou plus : une image sur deux suffit (le son,
/// lui, reste entier).
pub fn halved(v: &Video, small: Option<(u32, u32)>) -> bool {
    small.is_some() && v.rate.0 >= 48 * v.rate.1.max(1)
}

/// Les options de ffmpeg : l'image v210 (si elle est là) et le son stéréo float32 en entrée, du
/// H.264 sans images B et de l'AAC en MP4 fragmenté (un fragment par image) en sortie. `small` :
/// l'image arrive déjà réduite, en UYVY, à cette taille.
pub fn monitor_args(
    video: Option<&Video>,
    width: u32,
    audio: bool,
    small: Option<(u32, u32)>,
) -> Vec<String> {
    let mut a: Vec<String> = Vec::new();
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    if let Some(v) = video {
        match small {
            Some((w, h)) => {
                a.extend(s(&["-f", "rawvideo", "-pix_fmt", "uyvy422", "-video_size"]));
                a.push(format!("{w}x{h}"));
            }
            None => {
                a.extend(s(&["-f", "v210", "-video_size"]));
                a.push(format!("{}x{}", v.width, v.height));
            }
        }
        a.push("-framerate".into());
        let half = if halved(v, small) { 2 } else { 1 };
        a.push(format!("{}/{}", v.rate.0, v.rate.1.max(1) * half));
        a.extend(s(&[
            "-probesize",
            "32",
            "-analyzeduration",
            "0",
            "-thread_queue_size",
            "8",
            "-i",
            "pipe:0",
        ]));
    }
    if audio {
        a.extend(s(&[
            "-f",
            "f32le",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-probesize",
            "32",
            "-analyzeduration",
            "0",
            "-thread_queue_size",
            "64",
            "-i",
            "pipe:3",
        ]));
    }
    if let Some(v) = video {
        a.extend(s(&["-map", "0:v"]));
        if audio {
            a.extend(s(&["-map", "1:a"]));
        }
        let w = (width.min(v.width).max(160) / 2) * 2;
        let mut vf = Vec::new();
        if small.is_some() {
            // Déjà réduite, d'une seule trame en entrelacé : rien à désentrelacer.
        } else if v.interlaced && w * 2 <= v.width {
            // Petite image (mosaïque) : une seule trame suffit, sans désentrelacer toute l'image.
            vf.push("field=top".to_string());
        } else if v.interlaced {
            vf.push("setfield=tff".into());
            vf.push("bwdif=mode=send_frame".into());
        }
        // La hauteur d'après le format de la source (une trame seule n'a que la moitié des
        // lignes : la garder telle quelle écraserait l'image).
        let h = ((w as u64 * v.height as u64 / v.width.max(1) as u64) / 2 * 2).max(2);
        if small != Some((w, h as u32)) {
            vf.push(format!("scale={w}:{h}:flags=fast_bilinear"));
        }
        vf.push("setsar=1".into());
        vf.push("format=yuv420p".into());
        a.extend(["-vf".into(), vf.join(",")]);
        let half = if halved(v, small) { 2 } else { 1 };
        let fps = (v.rate.0 / (v.rate.1.max(1) * half)).max(1);
        let kbps = (w as u64 * 4).clamp(800, 6000);
        // Peu de fils : une sonde en ouvre beaucoup (mosaïque), chacun ne doit pas prendre
        // toute la machine.
        a.extend(s(&["-filter_threads", "1", "-threads", "2"]));
        a.extend(s(&[
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-tune",
            "zerolatency",
            "-profile:v",
            "baseline",
            "-sc_threshold",
            "0",
        ]));
        a.extend([
            "-g".into(),
            fps.to_string(),
            "-keyint_min".into(),
            fps.to_string(),
        ]);
        a.extend([
            "-b:v".into(),
            format!("{kbps}k"),
            "-maxrate".into(),
            format!("{kbps}k"),
            "-bufsize".into(),
            format!("{}k", kbps / 2),
        ]);
    } else if audio {
        a.extend(s(&["-map", "0:a"]));
    }
    if audio {
        a.extend(s(&[
            "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
        ]));
    }
    a.extend(s(&[
        "-f",
        "mp4",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-frag_duration",
        "40000",
        "-flush_packets",
        "1",
        "pipe:1",
    ]));
    a
}

/// Les lecteurs de la source, rouverts quand un flux apparaît, disparaît ou est recréé.
struct Readers {
    vid: Option<Uuid>,
    aids: Vec<Uuid>,
    video: Option<strata_mxl::VideoReader>,
    audio: Vec<Option<strata_mxl::AudioReader>>,
}

impl Readers {
    fn new(src: &Source) -> Readers {
        let aids: Vec<Uuid> = src.audio.iter().map(|a| super::flow_of(a)).collect();
        Readers {
            vid: src.video.as_deref().map(super::flow_of),
            audio: aids.iter().map(|_| None).collect(),
            aids,
            video: None,
        }
    }

    fn refresh(&mut self, mxl: &Mxl) {
        if let Some(id) = self.vid {
            if !mxl.is_active(id) {
                self.video = None;
            } else if self.video.as_ref().is_none_or(|r| mxl.stale(id, r.stamp)) {
                drop(self.video.take());
                self.video = mxl.video_reader(id).ok();
            }
        }
        for (i, id) in self.aids.iter().enumerate() {
            if !mxl.is_active(*id) {
                self.audio[i] = None;
            } else if self.audio[i]
                .as_ref()
                .is_none_or(|r| mxl.stale(*id, r.stamp))
            {
                drop(self.audio[i].take());
                self.audio[i] = mxl.audio_reader(*id).ok();
            }
        }
    }

    fn channels(&self) -> usize {
        self.audio.iter().flatten().map(|r| r.channels).sum()
    }

    /// Les `n` échantillons à partir de `at`, tous les flux de son côte à côte, mixés en stéréo
    /// selon les solos. None : pas (encore) là.
    fn stereo(&self, at: u64, n: usize, solo: &[usize], buf: &mut Vec<f32>) -> Option<Vec<f32>> {
        let total = self.channels();
        if total == 0 {
            return None;
        }
        let mut frame = vec![0f32; n * total];
        let mut base = 0;
        for r in self.audio.iter().flatten() {
            if !r.read_at(at, n, buf) {
                return None;
            }
            for k in 0..n {
                frame[k * total + base..k * total + base + r.channels]
                    .copy_from_slice(&buf[k * r.channels..(k + 1) * r.channels]);
            }
            base += r.channels;
        }
        let solo: Vec<usize> = solo
            .iter()
            .filter(|c| **c >= 1 && **c <= total)
            .map(|c| c - 1)
            .collect();
        let mut out = Vec::with_capacity(n * 2);
        for f in frame.chunks_exact(total) {
            let (l, r) = listen_mix(f, &solo);
            out.push(l);
            out.push(r);
        }
        Some(out)
    }

    /// Le dernier échantillon écrit par tous les flux de son.
    fn written(&self) -> Option<u64> {
        self.audio
            .iter()
            .flatten()
            .filter_map(|r| r.written())
            .min()
    }
}

/// Le son d'une source, brut, au plus près de l'écrivain : la page l'entend sans l'attente d'un
/// lecteur vidéo. Blocs de 10 ms : l'index MXL du premier échantillon (u64 LE), puis la stéréo
/// (i16 LE entrelacés). Un trou (rien d'écrit, une page trop lente) se voit à l'index. Le fil
/// s'arrête quand plus personne ne lit.
pub fn sound(
    src: Source,
    mxl: Arc<Mxl>,
    solos: Solos,
) -> tokio::sync::mpsc::Receiver<axum::body::Bytes> {
    const STEP: u64 = 480;
    let (tx, rx) = tokio::sync::mpsc::channel(50);
    let _ = std::thread::Builder::new()
        .name(format!("sound-{}", src.key))
        .spawn(move || {
            let mut readers = Readers::new(&src);
            readers.refresh(&mxl);
            let mut checked = Instant::now();
            let mut at: Option<u64> = None;
            let mut buf = Vec::new();
            while !tx.is_closed() {
                if checked.elapsed() >= Duration::from_millis(500) {
                    checked = Instant::now();
                    readers.refresh(&mxl);
                }
                let Some(w) = readers.written() else {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                };
                // Au départ, ou loin de l'écrivain (il a sauté, il est recréé) : au plus près.
                let a = at
                    .filter(|a| w.abs_diff(*a) <= 9_600)
                    .unwrap_or(w.saturating_sub(STEP));
                at = Some(a);
                if w < a + STEP {
                    std::thread::sleep(Duration::from_millis(2));
                    continue;
                }
                at = Some(a + STEP);
                let solo = solos
                    .lock()
                    .unwrap()
                    .get(&src.key)
                    .cloned()
                    .unwrap_or_default();
                if let Some(pcm) = readers.stereo(a, STEP as usize, &solo, &mut buf) {
                    let _ = tx.try_send(sound_block(a, &pcm).into());
                }
            }
        });
    rx
}

fn sound_block(at: u64, pcm: &[f32]) -> Vec<u8> {
    let mut b = Vec::with_capacity(8 + pcm.len() * 2);
    b.extend_from_slice(&at.to_le_bytes());
    for x in pcm {
        b.extend_from_slice(&((x.clamp(-1.0, 1.0) * 32_767.0).round() as i16).to_le_bytes());
    }
    b
}

fn run(m: &Monitor, width: u32, audio: bool, mxl: &Mxl, solos: &Solos) {
    let mut readers = Readers::new(&m.source);
    let mut failures = 0u32;
    while !m.finished() {
        readers.refresh(mxl);
        let video = readers.video.as_ref().map(|r| r.video);
        // Une image attendue mais absente : on attend qu'elle vienne.
        if readers.vid.is_some() && video.is_none() {
            std::thread::sleep(Duration::from_millis(300));
            continue;
        }
        let with_audio = audio && !readers.aids.is_empty();
        if video.is_none() && !with_audio {
            std::thread::sleep(Duration::from_millis(300));
            continue;
        }
        let started = Instant::now();
        let r = encode(m, width, with_audio, video, &mut readers, mxl, solos);
        if m.finished() {
            break;
        }
        if let Err(e) = r {
            failures += 1;
            if started.elapsed() > Duration::from_secs(10) {
                failures = 1;
            }
            tracing::warn!("analyzer {}: live picture: {e}", m.source.label);
            std::thread::sleep(Duration::from_millis(500 * failures.min(10) as u64));
        }
    }
}

fn encode(
    m: &Monitor,
    width: u32,
    audio: bool,
    video: Option<Video>,
    readers: &mut Readers,
    mxl: &Mxl,
    solos: &Solos,
) -> Result<(), String> {
    let small = video.as_ref().and_then(|v| small_of(v, width));
    let args = monitor_args(video.as_ref(), width, audio, small);
    let halve = video.as_ref().is_some_and(|v| halved(v, small));
    let mut p = ffmpeg::spawn(
        &args,
        video.is_some(),
        true,
        if audio {
            ffmpeg::Fd3::Write
        } else {
            ffmpeg::Fd3::None
        },
    )?;
    let stdout = p.child.stdout.take().ok_or("no encoder output")?;
    let channel = m.channel.clone();
    let reader_thread = std::thread::spawn(move || channel.feed(stdout));
    // L'image et le son, écrits par deux fils : ffmpeg lit ses deux entrées à son rythme.
    let (vtx, vrx) = mpsc::sync_channel::<Arc<Vec<u8>>>(4);
    let (atx, arx) = mpsc::sync_channel::<Vec<u8>>(64);
    let vwriter = p.child.stdin.take().map(|mut w| {
        std::thread::spawn(move || {
            while let Ok(f) = vrx.recv() {
                if w.write_all(&f).is_err() {
                    break;
                }
            }
        })
    });
    let awriter = p.fd3.take().map(|mut w| {
        std::thread::spawn(move || {
            while let Ok(b) = arx.recv() {
                if w.write_all(&b).is_err() {
                    break;
                }
            }
        })
    });
    let rate = video.map_or((50, 1), |v| {
        (v.rate.0.max(1) as u64, v.rate.1.max(1) as u64)
    });
    let mut pool: Vec<Arc<Vec<u8>>> = (0..6).map(|_| Arc::new(Vec::new())).collect();
    let mut last: Option<Arc<Vec<u8>>> = None;
    let mut buf = Vec::new();
    let mut checked = Instant::now();
    // Le son envoyé depuis le début de ce flux (en échantillons) : le temps du flux.
    let mut sent = 0u64;
    let mut ticks = 0u32;
    // Son seul : la prochaine période, sur notre horloge, et l'endroit lu.
    let mut next = Instant::now();
    let mut acc = 0u64;
    let mut audio_at: Option<u64> = None;
    // Image : le prochain grain à envoyer. Le flux avance grain après grain, au pas de
    // l'écrivain du Core : chaque grain donne une image et le son de son instant, jamais l'un
    // sans l'autre, jamais un instant sauté ni compté deux fois.
    let mut next_grain: Option<u64> = None;
    let (mut filled, mut silent, mut resynced) = (0u64, 0u64, 0u64);
    // La tête de l'écrivain et quand elle a avancé pour la dernière fois (notre horloge) ; la
    // prochaine image d'attente quand il s'est arrêté. Aucune heure absolue : les index de MXL
    // et l'heure TAI du système peuvent différer (37 s de secondes intercalaires comptées d'un
    // côté et pas de l'autre).
    let mut last_head: Option<u64> = None;
    let mut advanced = Instant::now();
    let mut next_held: Option<Instant> = None;
    let mut last_report = Instant::now();
    let mut gone: Option<Instant> = None;
    let mut held = 0u64;
    m.clock.lock().unwrap().clear();
    let stopped = |p: &ffmpeg::Proc| {
        p.log
            .lock()
            .unwrap()
            .last_error()
            .unwrap_or_else(|| "the encoder stopped".into())
    };
    let result: Result<(), String>;
    'run: loop {
        if m.finished() {
            result = Ok(());
            break;
        }
        if checked.elapsed() >= Duration::from_millis(500) {
            checked = Instant::now();
            readers.refresh(mxl);
            // L'image a changé de forme, ou est partie pour de bon : on relance l'encodeur. Partie
            // un instant (son flux recréé), l'image d'avant continue et rien ne coupe.
            let now = readers.video.as_ref().map(|r| r.video);
            if now.is_some() || video.is_none() {
                gone = None;
            }
            let away = gone_for(now, video, &mut gone);
            if away.is_none_or(|d| d > HOLD_GONE) {
                result = Ok(());
                break;
            }
            if !p.running() {
                result = Err(stopped(&p));
                break;
            }
            if last_report.elapsed() >= Duration::from_secs(60) {
                last_report = Instant::now();
                if filled + silent + resynced > 0 {
                    tracing::info!(
                        "analyzer {}: the last minute, {filled} picture(s) gone before they were read (the one before shown), {silent} without their sound in time (silence), {resynced} jump(s) back onto the source",
                        m.source.label
                    );
                }
                (filled, silent, resynced) = (0, 0, 0);
            }
        }
        if let (None, Some(v), Some(frame)) = (
            readers.video.as_ref().and_then(|r| r.head()),
            video.as_ref(),
            last.clone(),
        ) {
            // Le flux n'est plus là : l'image d'avant et du silence, à la cadence.
            let frame_dur = Duration::from_secs_f64(rate.1 as f64 / rate.0 as f64);
            let due = *next_held.get_or_insert_with(Instant::now);
            let now = Instant::now();
            if now < due {
                std::thread::sleep((due - now).min(Duration::from_millis(5)));
                continue;
            }
            next_held = Some(due + frame_dur);
            held += 1;
            let n = (at(held + 1, v.rate.0 as u64, rate.1) - at(held, v.rate.0 as u64, rate.1))
                as usize;
            let ok = ((halve && held % 2 == 1) || send(&vtx, frame, m))
                && (!audio || send(&atx, vec![0u8; n * 8], m));
            sent += n as u64;
            if !ok {
                result = if m.finished() {
                    Ok(())
                } else {
                    Err(stopped(&p))
                };
                break;
            }
            continue;
        }
        if let (None, Some(_)) = (readers.video.as_ref(), video.as_ref()) {
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        if let (Some(r), Some(v)) = (readers.video.as_ref(), video.as_ref()) {
            let (gn, gd) = r.grain_rate();
            let per = if v.interlaced { 2 } else { 1 };
            let Some(head) = r.head() else {
                std::thread::sleep(Duration::from_millis(2));
                continue;
            };
            let lead = |h: u64| h.saturating_sub(per * LAG_FRAMES) / per * per;
            let frame_dur = Duration::from_secs_f64(per as f64 * gd as f64 / gn.max(1) as f64);
            if last_head != Some(head) {
                last_head = Some(head);
                advanced = Instant::now();
            }
            // L'écrivain écrit (sa tête avance), ou il s'est arrêté (source coupée) depuis plus
            // de 3 images : alors l'image d'avant continue, à la cadence, jamais plus vite.
            let alive = advanced.elapsed() < frame_dur * (LAG_FRAMES as u32 + 3);
            // Le retard toléré derrière l'écrivain : le son que MXL garde (400 ms). Au-delà, ce
            // qu'on rattraperait ne serait qu'image figée et silence, envoyés en rafale (le flux
            // prendrait de l'avance sur le temps réel) : on repart au direct.
            let behind_max = (gn * 4 / (gd.max(1) * 10)).max(per * (LAG_FRAMES + 2));
            // Et jamais plus loin que ce que l'anneau du flux garde lisible (lu dans le flux :
            // 500 ms, 200 pour un flux d'avant), une image de marge.
            let floor = r.oldest(head).map_or(0, |o| o + per);
            let g = match next_grain {
                Some(g) if g + behind_max < head || g < floor => {
                    resynced += 1;
                    m.counts[2].fetch_add(1, Ordering::Relaxed);
                    lead(head)
                }
                // Devant un écrivain qui écrit : ses index sont repartis plus bas (flux recréé).
                Some(g) if alive && g > head + per * 2 * LAG_FRAMES => {
                    resynced += 1;
                    m.counts[2].fetch_add(1, Ordering::Relaxed);
                    lead(head)
                }
                Some(g) => g,
                None => lead(head),
            };
            next_grain = Some(g);
            // Le grain et les suivants écrits (son son est posé juste après lui) ; ou l'écrivain
            // arrêté : l'image d'avant continue, une par période de notre horloge, pour que le
            // temps du flux reste celui de la source.
            let written = head >= g + per * LAG_FRAMES;
            let stalled = if written || alive {
                next_held = None;
                false
            } else {
                let due = *next_held.get_or_insert_with(Instant::now);
                if Instant::now() >= due {
                    next_held = Some(due + frame_dur);
                    true
                } else {
                    false
                }
            };
            if !written && !stalled {
                // Le grain suivant n'est pas encore écrit : attendu par petits pas, à la mesure
                // de l'image (un huitième de sa durée, 1 à 5 ms) plutôt que mille fois par seconde.
                std::thread::sleep(
                    (frame_dur / 8).clamp(Duration::from_millis(1), Duration::from_millis(5)),
                );
                continue;
            }
            let (a0, a1) = (at(g, gn, gd), at(g + per, gn, gd));
            // Le son de ce grain : attendu jusqu'à 4 images de plus (un son qui arrive par
            // paquets) plutôt que remplacé par du silence.
            if written
                && audio
                && readers.written().is_some_and(|w| w + 1 < a1)
                && head < g + per * (LAG_FRAMES + 4)
            {
                std::thread::sleep(Duration::from_millis(1));
                continue;
            }
            // Une vignette d'une source à 50 images par seconde : une image sur deux (les grains
            // pairs), le son de chacune.
            let show = !halve || (g / per).is_multiple_of(2);
            let mut got = false;
            if written && show {
                if let Some(b) = pool.iter_mut().find(|b| {
                    Arc::strong_count(b) == 1 && !last.as_ref().is_some_and(|l| Arc::ptr_eq(b, l))
                }) {
                    let buf = Arc::get_mut(b).expect("only owner");
                    let read = match small {
                        // Une vignette : quelques points de l'image, lus en place dans MXL.
                        Some((w, h)) => r
                            .with_grain(g, |a, _| crate::media::shrink_v210(a, v, w, h, buf))
                            .unwrap_or(false),
                        None => r.grain_into(g, buf),
                    };
                    if read {
                        last = Some(b.clone());
                        got = true;
                    }
                }
                if !got {
                    filled += 1;
                    m.counts[0].fetch_add(1, Ordering::Relaxed);
                }
            }
            let frame = last.clone().unwrap_or_else(|| {
                Arc::new(match small {
                    Some((w, h)) => [128u8, 16].repeat((w * h) as usize),
                    None => black(v),
                })
            });
            if show && !send(&vtx, frame, m) {
                result = if m.finished() {
                    Ok(())
                } else {
                    Err(stopped(&p))
                };
                break;
            }
            if audio {
                let n = (a1 - a0) as usize;
                let solo = solos
                    .lock()
                    .unwrap()
                    .get(&m.source.key)
                    .cloned()
                    .unwrap_or_default();
                let pcm = if written {
                    readers.stereo(a0, n, &solo, &mut buf)
                } else {
                    None
                };
                if pcm.is_some() {
                    // Un point de l'horloge du flux, cinq fois par seconde (vumètres).
                    ticks += 1;
                    if ticks % 10 == 1 {
                        let mut c = m.clock.lock().unwrap();
                        c.push_back((sent as f64 / 48_000.0, a0));
                        while c.len() > 64 {
                            c.pop_front();
                        }
                    }
                } else if written {
                    silent += 1;
                    m.counts[1].fetch_add(1, Ordering::Relaxed);
                }
                let pcm = pcm.unwrap_or_else(|| vec![0f32; n * 2]);
                sent += n as u64;
                let bytes: Vec<u8> = pcm.iter().flat_map(|x| x.to_le_bytes()).collect();
                if !send(&atx, bytes, m) {
                    result = if m.finished() {
                        Ok(())
                    } else {
                        Err(stopped(&p))
                    };
                    break 'run;
                }
            }
            next_grain = Some(g + per);
            continue;
        }
        // Son seul : une période de 20 ms à la fois, 100 ms derrière ce qui est écrit.
        acc += 48_000 * rate.1;
        let n = (acc / rate.0) as usize;
        acc %= rate.0;
        if let Some(w) = readers.written() {
            if audio_at.is_none_or(|a| w.abs_diff(a) > 9_600) {
                audio_at = Some(w.saturating_sub(4_800));
            }
        }
        let solo = solos
            .lock()
            .unwrap()
            .get(&m.source.key)
            .cloned()
            .unwrap_or_default();
        let pcm = audio_at.and_then(|at| readers.stereo(at, n, &solo, &mut buf));
        if let (Some(at), true) = (audio_at, pcm.is_some()) {
            ticks += 1;
            if ticks % 10 == 1 {
                let mut c = m.clock.lock().unwrap();
                c.push_back((sent as f64 / 48_000.0, at));
                while c.len() > 64 {
                    c.pop_front();
                }
            }
        }
        if let Some(a) = audio_at.as_mut() {
            *a += n as u64;
        }
        sent += n as u64;
        let pcm = pcm.unwrap_or_else(|| vec![0f32; n * 2]);
        let bytes: Vec<u8> = pcm.iter().flat_map(|x| x.to_le_bytes()).collect();
        if !send(&atx, bytes, m) {
            result = if m.finished() {
                Ok(())
            } else {
                Err(stopped(&p))
            };
            break;
        }
        next += Duration::from_millis(20);
        let now = Instant::now();
        if next > now {
            std::thread::sleep(next - now);
        } else if now - next > Duration::from_secs(1) {
            next = now;
        }
    }
    drop(vtx);
    drop(atx);
    p.stop();
    if let Some(t) = vwriter {
        let _ = t.join();
    }
    if let Some(t) = awriter {
        let _ = t.join();
    }
    let _ = reader_thread.join();
    result
}

/// Les images de retard de la sonde sur l'écrivain : de quoi ne jamais lire une image pas
/// encore écrite (son son est posé juste après elle). MXL garde 500 ms d'image (200 pour un flux
/// d'avant le Core 0.5.153) : la marge d'un encodeur qui prend du retard se lit dans le flux
/// (`VideoReader::oldest`), pas ici.
const LAG_FRAMES: u64 = 2;

/// L'image partie moins longtemps que ça : l'encodeur continue sur la dernière.
const HOLD_GONE: Duration = Duration::from_secs(3);

/// Depuis quand l'image de l'encodeur est partie (zéro : elle est là) ; None : elle a changé de
/// forme.
fn gone_for(
    now: Option<Video>,
    was: Option<Video>,
    since: &mut Option<Instant>,
) -> Option<Duration> {
    match (now, was) {
        (a, b) if a == b => Some(Duration::ZERO),
        (None, Some(_)) => Some(since.get_or_insert_with(Instant::now).elapsed()),
        _ => None,
    }
}

/// L'instant d'un grain, en échantillons à 48 kHz (là où le Core a posé son son).
fn at(g: u64, gn: u64, gd: u64) -> u64 {
    (g as u128 * 48_000 * gd as u128 / gn.max(1) as u128) as u64
}

/// Envoie à un fil d'écriture de l'encodeur, en attendant qu'il ait de la place (rien n'est
/// jeté : l'image et son son partent ensemble ou pas du tout). Faux : l'encodeur s'est arrêté ou
/// plus personne ne regarde.
fn send<T>(tx: &mpsc::SyncSender<T>, mut item: T, m: &Monitor) -> bool {
    loop {
        match tx.try_send(item) {
            Ok(()) => return true,
            Err(mpsc::TrySendError::Disconnected(_)) => return false,
            Err(mpsc::TrySendError::Full(back)) => {
                if m.finished() {
                    return false;
                }
                item = back;
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }
}

/// Une image noire v210.
fn black(v: &Video) -> Vec<u8> {
    let stride = strata_mxl::v210_stride(v.width);
    let uyvy: Vec<u8> = (0..v.width as usize * 2)
        .map(|i| if i % 2 == 0 { 128 } else { 16 })
        .collect();
    let mut line = vec![0u8; stride];
    strata_mxl::uyvy_to_v210(&uyvy, &mut line, v.width as usize);
    line.repeat(v.height as usize)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_raw_block_says_where_it_starts() {
        let b = sound_block(258, &[0.0, 1.0, -1.0, 2.0]);
        assert_eq!(b[..8], 258u64.to_le_bytes());
        let v: Vec<i16> = b[8..]
            .chunks(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(v, [0, 32_767, -32_767, 32_767]);
    }

    #[test]
    fn arguments_follow_the_source() {
        let v = Video {
            width: 1920,
            height: 1080,
            rate: (25, 1),
            interlaced: true,
        };
        let a = monitor_args(Some(&v), 960, true, None).join(" ");
        assert!(
            a.contains("-f v210 -video_size 1920x1080 -framerate 25/1"),
            "{a}"
        );
        assert!(
            a.contains("field=top") && !a.contains("bwdif") && a.contains("scale=960:540"),
            "{a}"
        );
        let big = monitor_args(Some(&v), 1280, true, None).join(" ");
        assert!(
            big.contains("bwdif=mode=send_frame") && big.contains("scale=1280:720"),
            "{big}"
        );
        assert!(
            a.contains("-map 0:v -map 1:a") && a.contains("-g 25") && a.contains("-c:a aac"),
            "{a}"
        );
        assert!(
            a.ends_with("-frag_duration 40000 -flush_packets 1 pipe:1"),
            "{a}"
        );
        let s = monitor_args(None, 960, true, None).join(" ");
        assert!(
            s.contains("-map 0:a") && !s.contains("v210") && !s.contains("libx264"),
            "{s}"
        );
        let p = monitor_args(
            Some(&Video {
                width: 1280,
                height: 720,
                rate: (50, 1),
                interlaced: false,
            }),
            480,
            false,
            None,
        )
        .join(" ");
        assert!(
            !p.contains("aac") && !p.contains("bwdif") && p.contains("scale=480:270"),
            "{p}"
        );
    }

    #[test]
    fn a_tile_of_a_50p_source_shows_one_picture_in_two() {
        let p50 = Video {
            width: 1280,
            height: 720,
            rate: (50, 1),
            interlaced: false,
        };
        let i50 = Video {
            width: 1920,
            height: 1080,
            rate: (25, 1),
            interlaced: true,
        };
        assert!(
            halved(&p50, Some((480, 270)))
                && !halved(&p50, None)
                && !halved(&i50, Some((480, 270)))
        );
        let a = monitor_args(Some(&p50), 480, true, Some((480, 270))).join(" ");
        assert!(
            a.contains("-framerate 50/2") && a.contains("-g 25 -keyint_min 25"),
            "{a}"
        );
        // L'image de la sonde garde sa cadence.
        let b = monitor_args(Some(&p50), 1280, true, None).join(" ");
        assert!(
            b.contains("-framerate 50/1") && b.contains("-g 50 -keyint_min 50"),
            "{b}"
        );
    }

    #[test]
    fn a_tile_gets_its_picture_already_small() {
        let hd = Video {
            width: 1920,
            height: 1080,
            rate: (25, 1),
            interlaced: true,
        };
        // Une vignette de 480 px d'une source 1080 : réduite ici, plus rien à réduire ni à
        // désentrelacer pour ffmpeg.
        assert_eq!(small_of(&hd, 480), Some((480, 270)));
        let a = monitor_args(Some(&hd), 480, true, Some((480, 270))).join(" ");
        assert!(
            a.starts_with("-f rawvideo -pix_fmt uyvy422 -video_size 480x270 -framerate 25/1"),
            "{a}"
        );
        assert!(
            !a.contains("scale=")
                && !a.contains("field=")
                && !a.contains("bwdif")
                && a.contains("-vf setsar=1,format=yuv420p"),
            "{a}"
        );
        // Une source 720 : à la même taille (pas de facteur entier exigé).
        let p720 = Video {
            width: 1280,
            height: 720,
            rate: (50, 1),
            interlaced: false,
        };
        assert_eq!(small_of(&p720, 480), Some((480, 270)));
        // L'image de la sonde (960 px et plus) et une source déjà petite : l'image entière.
        assert_eq!(small_of(&hd, 960), None);
        assert_eq!(small_of(&hd, 1280), None);
        let sd = Video {
            width: 720,
            height: 576,
            rate: (25, 1),
            interlaced: true,
        };
        // Une source SD entrelacée : une trame (288 lignes), que ffmpeg étire à la hauteur voulue.
        assert_eq!(small_of(&sd, 480), Some((480, 288)));
        let c = monitor_args(Some(&sd), 480, false, Some((480, 288))).join(" ");
        assert!(
            c.contains("-video_size 480x288")
                && c.contains("scale=480:384")
                && !c.contains("bwdif"),
            "{c}"
        );
        // Trop proche de la taille demandée : l'image entière.
        assert_eq!(small_of(&sd, 640), None);
    }

    #[test]
    fn a_picture_gone_for_a_moment_does_not_stop_the_encoder() {
        let hd = Video {
            width: 1920,
            height: 1080,
            rate: (25, 1),
            interlaced: true,
        };
        let mut since = None;
        assert_eq!(
            gone_for(Some(hd), Some(hd), &mut since),
            Some(Duration::ZERO)
        );
        assert!(gone_for(None, Some(hd), &mut since).is_some_and(|d| d < HOLD_GONE));
        since = Instant::now().checked_sub(Duration::from_secs(4));
        assert!(gone_for(None, Some(hd), &mut since).is_some_and(|d| d > HOLD_GONE));
        // Un autre format, ou une image qui apparaît : un autre encodeur.
        let p = Video {
            interlaced: false,
            ..hd
        };
        assert_eq!(gone_for(Some(p), Some(hd), &mut since), None);
        assert_eq!(gone_for(Some(hd), None, &mut since), None);
        assert_eq!(gone_for(None, None, &mut since), Some(Duration::ZERO));
    }
}
