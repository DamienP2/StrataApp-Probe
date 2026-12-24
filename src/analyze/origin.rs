//! D'où vient un son coupé d'un flux réseau : Probe écoute quelques secondes le flux d'origine (ou
//! son relais) à côté du Core. Un son y est : c'est le Core qui le perd ; il n'y en a pas : la
//! source n'en envoie plus.
use crate::media::ffmpeg::program;
use std::{
    io::Read,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

/// Sous ce niveau, un canal est muet (dBFS) : le seuil de l'analyse.
const MUTE: f64 = -60.0;

/// `source`, `core`, ou None (le flux n'a pas pu être lu).
pub fn listen(addr: &str) -> Option<&'static str> {
    let mut child = Command::new(program())
        .args(["-hide_banner", "-nostdin", "-nostats", "-loglevel", "info"])
        .args([
            "-analyzeduration",
            "3000000",
            "-i",
            addr,
            "-map",
            "0:a",
            "-vn",
        ])
        .args(["-t", "4", "-af", "volumedetect", "-f", "null", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let mut err = child.stderr.take()?;
    let log = std::thread::spawn(move || {
        let mut v = Vec::new();
        let _ = err.read_to_end(&mut v);
        String::from_utf8_lossy(&v).into_owned()
    });
    let t0 = Instant::now();
    while !matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
        if t0.elapsed() > Duration::from_secs(15) {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    verdict(&log.join().ok()?)
}

/// Ce que dit le journal de ffmpeg.
fn verdict(log: &str) -> Option<&'static str> {
    if !log.contains("Input #0") {
        return None;
    }
    let peaks: Vec<f64> = log
        .lines()
        .filter_map(|l| {
            l.split_once("max_volume:")?
                .1
                .trim()
                .strip_suffix(" dB")?
                .parse()
                .ok()
        })
        .collect();
    if peaks.iter().any(|p| *p > MUTE) {
        return Some("core");
    }
    // Aucune piste son, ou des pistes toutes muettes.
    (!peaks.is_empty() || !log.contains(": Audio:")).then_some("source")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_tells_who_lost_the_sound() {
        let i = "Input #0, mpegts, from 'x':\n  Stream #0:0: Video: h264\n";
        let a = format!("{i}  Stream #0:1: Audio: eac3\n");
        assert_eq!(verdict("Connection refused"), None);
        assert_eq!(verdict(i), Some("source"));
        assert_eq!(verdict(&a), None);
        assert_eq!(
            verdict(&format!("{a}[x] max_volume: -91.0 dB\n")),
            Some("source")
        );
        assert_eq!(
            verdict(&format!(
                "{a}[x] max_volume: -91.0 dB\n[y] max_volume: -8.2 dB"
            )),
            Some("core")
        );
    }
}
