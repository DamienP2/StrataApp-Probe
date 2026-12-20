//! L'écriture d'un fichier pcap (horodatage à la nanoseconde, Ethernet), lisible par Wireshark et
//! tcpdump, et sa relecture (tests, extraits).
use std::io::{self, Write};

/// L'en-tête d'un pcap aux nanosecondes (magie a1b23c4d).
pub const MAGIC_NS: u32 = 0xa1b2_3c4d;
pub const LINKTYPE_ETHERNET: u32 = 1;

pub fn write_header(w: &mut impl Write, snaplen: u32) -> io::Result<()> {
    w.write_all(&MAGIC_NS.to_le_bytes())?;
    w.write_all(&2u16.to_le_bytes())?;
    w.write_all(&4u16.to_le_bytes())?;
    w.write_all(&0i32.to_le_bytes())?;
    w.write_all(&0u32.to_le_bytes())?;
    w.write_all(&snaplen.to_le_bytes())?;
    w.write_all(&LINKTYPE_ETHERNET.to_le_bytes())
}

/// Un paquet : son instant (ns depuis l'époque Unix), ses octets gardés, sa longueur d'origine.
pub fn write_packet(w: &mut impl Write, ts_ns: u64, data: &[u8], orig_len: u32) -> io::Result<()> {
    w.write_all(&((ts_ns / 1_000_000_000) as u32).to_le_bytes())?;
    w.write_all(&((ts_ns % 1_000_000_000) as u32).to_le_bytes())?;
    w.write_all(&(data.len() as u32).to_le_bytes())?;
    w.write_all(&orig_len.to_le_bytes())?;
    w.write_all(data)
}

#[cfg(test)]
/// Les paquets d'un pcap aux nanosecondes : (instant ns, octets, longueur d'origine).
pub fn read(buf: &[u8]) -> Result<Vec<(u64, Vec<u8>, u32)>, String> {
    let u32le = |o: usize| -> Result<u32, String> {
        buf.get(o..o + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .ok_or_else(|| "truncated".to_string())
    };
    if u32le(0)? != MAGIC_NS {
        return Err("not a nanosecond pcap".into());
    }
    if u32le(20)? != LINKTYPE_ETHERNET {
        return Err("not Ethernet".into());
    }
    let mut out = Vec::new();
    let mut o = 24;
    while o < buf.len() {
        let (s, ns, incl, orig) = (
            u32le(o)?,
            u32le(o + 4)?,
            u32le(o + 8)? as usize,
            u32le(o + 12)?,
        );
        let data = buf
            .get(o + 16..o + 16 + incl)
            .ok_or_else(|| "truncated".to_string())?;
        out.push((s as u64 * 1_000_000_000 + ns as u64, data.to_vec(), orig));
        o += 16 + incl;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let mut b = Vec::new();
        write_header(&mut b, 65535).unwrap();
        write_packet(&mut b, 1_766_000_000_123_456_789, &[1, 2, 3], 3).unwrap();
        write_packet(&mut b, 1_766_000_001_000_000_001, &[4; 10], 1500).unwrap();
        assert_eq!(&b[..4], &[0x4d, 0x3c, 0xb2, 0xa1]);
        let p = read(&b).unwrap();
        assert_eq!(p.len(), 2);
        assert_eq!(p[0], (1_766_000_000_123_456_789, vec![1, 2, 3], 3));
        assert_eq!((p[1].0, p[1].2), (1_766_000_001_000_000_001, 1500));
        assert!(read(&b[..30]).is_err());
    }
}
