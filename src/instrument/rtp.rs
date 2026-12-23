//! L'analyse des en-têtes RTP d'un flux (paquets capturés) : numéros de séquence sur 16 bits
//! étendus (bouclage 65535 → 0), pertes, paquets en retard ou en double, changement de SSRC.
//! Les règles sont celles de la RFC 3550 (A.1) : un saut de plus de `MAX_DROPOUT` en avant, ou de
//! plus de `MAX_MISORDER` en arrière, est une reprise (émetteur relancé), pas des milliers de
//! pertes.

/// Un en-tête RTP (RFC 3550 §5.1), lu sur la charge utile UDP.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Header {
    pub marker: bool,
    pub pt: u8,
    pub seq: u16,
    pub timestamp: u32,
    pub ssrc: u32,
}

/// L'en-tête RTP d'une charge utile UDP (version 2), ou None.
pub fn header(p: &[u8]) -> Option<Header> {
    if p.len() < 12 || p[0] >> 6 != 2 {
        return None;
    }
    Some(Header {
        marker: p[1] & 0x80 != 0,
        pt: p[1] & 0x7f,
        seq: u16::from_be_bytes([p[2], p[3]]),
        timestamp: u32::from_be_bytes([p[4], p[5], p[6], p[7]]),
        ssrc: u32::from_be_bytes([p[8], p[9], p[10], p[11]]),
    })
}

pub const MAX_DROPOUT: u16 = 3000;
pub const MAX_MISORDER: u16 = 100;

/// Ce qu'un paquet dit de la suite.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Seq {
    /// Le premier paquet (ou le premier d'un nouveau SSRC).
    First,
    InOrder,
    /// `n` paquets manquent avant celui-ci.
    Gap(u16),
    /// Un paquet arrivé après un plus récent (une perte comptée plus tôt n'en était pas une).
    Late,
    /// Un paquet déjà reçu.
    Duplicate,
    /// Le SSRC a changé : la suite repart de ce paquet.
    NewSsrc,
    /// Un saut trop grand : la suite repart de ce paquet (pas compté en pertes).
    Restart,
}

impl Seq {
    /// Le paquet est une anomalie (ce que garde une capture des seuls paquets en erreur).
    pub fn is_error(self) -> bool {
        !matches!(self, Seq::First | Seq::InOrder)
    }
}

/// Le suivi de la suite d'un flux.
#[derive(Clone, Debug, Default)]
pub struct SeqTrack {
    ssrc: Option<u32>,
    /// Le plus grand numéro vu, étendu (cycles × 65536 + seq).
    max: Option<u64>,
    /// Les 128 derniers numéros : le bit i dit si `max - i` a été reçu.
    seen: u128,
    pub received: u64,
    pub lost: u64,
    pub late: u64,
    pub duplicates: u64,
    pub ssrc_changes: u64,
    pub restarts: u64,
}

impl SeqTrack {
    /// La lecture a été interrompue : la suite repart du prochain paquet.
    pub fn resume(&mut self) {
        self.max = None;
    }

    pub fn push(&mut self, ssrc: u32, seq: u16) -> Seq {
        self.received += 1;
        if self.ssrc.is_some_and(|s| s != ssrc) {
            self.ssrc = Some(ssrc);
            self.max = Some(seq as u64);
            self.seen = 1;
            self.ssrc_changes += 1;
            return Seq::NewSsrc;
        }
        self.ssrc = Some(ssrc);
        let Some(max) = self.max else {
            self.max = Some(seq as u64);
            self.seen = 1;
            return Seq::First;
        };
        let delta = seq.wrapping_sub(max as u16);
        if delta == 0 {
            self.duplicates += 1;
            return Seq::Duplicate;
        }
        if delta < MAX_DROPOUT {
            // En avant (avec bouclage) : le numéro étendu suit.
            self.max = Some(max + delta as u64);
            self.seen = if delta >= 128 {
                1
            } else {
                (self.seen << delta) | 1
            };
            if delta == 1 {
                Seq::InOrder
            } else {
                self.lost += (delta - 1) as u64;
                Seq::Gap(delta - 1)
            }
        } else if delta > u16::MAX - MAX_MISORDER {
            // Un peu en arrière : en retard, ou en double.
            let back = (u16::MAX - delta) as u32 + 1;
            let bit = 1u128 << back.min(127);
            if back < 128 && self.seen & bit != 0 {
                self.duplicates += 1;
                return Seq::Duplicate;
            }
            if back < 128 {
                self.seen |= bit;
            }
            self.late += 1;
            self.lost = self.lost.saturating_sub(1);
            Seq::Late
        } else {
            self.restarts += 1;
            self.max = Some(seq as u64);
            self.seen = 1;
            Seq::Restart
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    /// Le numéro étendu le plus grand vu.
    pub fn highest(&self) -> Option<u64> {
        self.max
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(seqs: &[u16]) -> (SeqTrack, Vec<Seq>) {
        let mut t = SeqTrack::default();
        let v = seqs.iter().map(|s| t.push(7, *s)).collect();
        (t, v)
    }

    #[test]
    fn the_sequence_wraps_without_loss() {
        let (t, v) = run(&[65533, 65534, 65535, 0, 1, 2]);
        assert_eq!(t.lost, 0);
        assert_eq!(v[3], Seq::InOrder);
        assert_eq!(t.highest(), Some(65536 + 2));
        assert_eq!(t.received, 6);
    }

    #[test]
    fn a_gap_across_the_wrap_is_counted() {
        let (t, v) = run(&[65534, 1]);
        assert_eq!(v[1], Seq::Gap(2));
        assert_eq!(t.lost, 2);
    }

    #[test]
    fn late_and_duplicate_packets() {
        let (t, v) = run(&[10, 12, 11, 12, 10, 11]);
        assert_eq!(v[1], Seq::Gap(1));
        assert_eq!(v[2], Seq::Late);
        assert_eq!(&v[3..], &[Seq::Duplicate; 3]);
        // Le 11 arrivé en retard n'était pas perdu ; les doubles ne changent pas les pertes.
        assert_eq!((t.lost, t.late, t.duplicates), (0, 1, 3));
    }

    #[test]
    fn a_new_ssrc_restarts_the_sequence() {
        let mut t = SeqTrack::default();
        t.push(1, 100);
        t.push(1, 101);
        assert_eq!(t.push(2, 40_000), Seq::NewSsrc);
        assert_eq!(t.push(2, 40_001), Seq::InOrder);
        assert_eq!((t.lost, t.ssrc_changes), (0, 1));
    }

    #[test]
    fn a_big_jump_is_a_restart_not_thousands_of_losses() {
        let (t, v) = run(&[100, 30_000, 30_001]);
        assert_eq!(v[1], Seq::Restart);
        assert_eq!(v[2], Seq::InOrder);
        assert_eq!(t.lost, 0);
        assert!(v[1].is_error() && !v[2].is_error());
    }

    #[test]
    fn header_is_read() {
        let p = [
            0x80, 0xE0, 0x12, 0x34, 0, 0, 0, 9, 0xde, 0xad, 0xbe, 0xef, 0xff,
        ];
        let h = header(&p).unwrap();
        assert!(h.marker);
        assert_eq!(
            (h.pt, h.seq, h.timestamp, h.ssrc),
            (96, 0x1234, 9, 0xdead_beef)
        );
        assert!(header(&p[..11]).is_none());
        assert!(header(&[0x40; 12]).is_none());
    }
}
