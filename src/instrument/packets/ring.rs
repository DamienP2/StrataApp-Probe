//! La lecture des paquets en continu : une socket AF_PACKET avec un anneau PACKET_MMAP
//! (TPACKET_V3 : le noyau range les paquets par blocs, sans copie par appel système), un filtre
//! BPF (IPv4 / UDP vers les groupes suivis, longueur gardée par groupe : l'en-tête suffit pour la
//! vidéo ; les ports PTP en entier), l'horodatage du noyau, ou de la carte (SO_TIMESTAMPING
//! matériel) quand elle le donne déjà. Les groupes multicast sont rejoints (IGMP) sur l'interface
//! média de chaque chemin.
use crate::instrument::capture::Insn;
use std::net::Ipv4Addr;

/// La longueur gardée d'un paquet de PTP (ou d'un flux lu en entier).
pub const FULL: u32 = 9216;
const BLOCK: u32 = 1 << 20;
const BLOCKS: u32 = 64;
const PTP_PORTS: [u16; 2] = [319, 320];

/// Le filtre : (adresse de destination, longueur gardée) ; `ptp` : les ports 319 et 320 aussi.
pub fn filter(dsts: &[(Ipv4Addr, u32)], ptp: bool) -> Vec<Insn> {
    let dsts = &dsts[..dsts.len().min(120)];
    let mut lens: Vec<u32> = dsts.iter().map(|d| d.1).collect();
    if ptp {
        lens.push(FULL);
    }
    lens.sort_unstable();
    lens.dedup();
    let n = dsts.len();
    let body = 5 + n + if ptp { 5 } else { 0 };
    let reject = body;
    let acc = |l: u32| body + 1 + lens.iter().position(|&x| x == l).unwrap_or(0);
    let len = body + 1 + lens.len();
    let mut v: Vec<Insn> = Vec::with_capacity(len);
    let to = |v: &Vec<Insn>, t: usize| (t - v.len() - 1) as u8;
    let i = |code: u16, jt: u8, jf: u8, k: u32| Insn { code, jt, jf, k };
    v.push(i(0x28, 0, 0, 12));
    let j = to(&v, reject);
    v.push(i(0x15, 0, j, 0x0800));
    v.push(i(0x30, 0, 0, 23));
    let j = to(&v, reject);
    v.push(i(0x15, 0, j, 17));
    v.push(i(0x20, 0, 0, 30));
    for (ip, l) in dsts {
        let j = to(&v, acc(*l));
        v.push(i(0x15, j, 0, u32::from(*ip)));
    }
    if ptp {
        v.push(i(0xb1, 0, 0, 14));
        v.push(i(0x48, 0, 0, 16));
        let j = to(&v, acc(FULL));
        v.push(i(0x15, j, 0, PTP_PORTS[0] as u32));
        let j = to(&v, acc(FULL));
        v.push(i(0x15, j, 0, PTP_PORTS[1] as u32));
        v.push(i(0x05, 0, 0, 0));
    }
    debug_assert_eq!(v.len(), reject);
    v.push(i(0x06, 0, 0, 0));
    for l in &lens {
        v.push(i(0x06, 0, 0, *l));
    }
    v
}

/// Un paquet lu dans l'anneau.
pub struct Pkt<'a> {
    pub data: &'a [u8],
    pub len: u32,
    /// L'instant d'arrivée (ns) et s'il vient de la carte (horloge PHC) ou du noyau (REALTIME).
    pub ns: u64,
    pub hw: bool,
    pub ifindex: i32,
}

pub struct Ring {
    fd: i32,
    map: *mut u8,
    size: usize,
    block: u32,
    /// Les adhésions multicast : une socket UDP qui les tient.
    join: Option<i32>,
}

// L'anneau n'est lu que par le fil qui le possède.
unsafe impl Send for Ring {}

impl Drop for Ring {
    fn drop(&mut self) {
        unsafe {
            libc::munmap(self.map as *mut _, self.size);
            libc::close(self.fd);
            if let Some(j) = self.join {
                libc::close(j);
            }
        }
    }
}

fn os_err(what: &str) -> String {
    let e = std::io::Error::last_os_error();
    match e.raw_os_error() {
        Some(libc::EPERM) | Some(libc::EACCES) => crate::instrument::CAPTURE_REASON.into(),
        _ => format!("{what}: {e}"),
    }
}

fn setopt<T>(fd: i32, level: i32, name: i32, v: &T) -> i32 {
    unsafe {
        libc::setsockopt(
            fd,
            level,
            name,
            v as *const T as *const _,
            std::mem::size_of::<T>() as libc::socklen_t,
        )
    }
}

/// Les paquets que la machine envoie ne passent pas par cette écoute : sinon le noyau les y
/// présente un par un sur le fil qui les envoie, et retarde les sorties ST 2110 du Core.
pub fn ignore_outgoing(fd: i32) {
    const PACKET_IGNORE_OUTGOING: i32 = 23;
    let one: libc::c_int = 1;
    setopt(fd, libc::SOL_PACKET, PACKET_IGNORE_OUTGOING, &one);
}

#[repr(C)]
struct TpReq3 {
    block_size: u32,
    block_nr: u32,
    frame_size: u32,
    frame_nr: u32,
    retire_blk_tov: u32,
    sizeof_priv: u32,
    feature_req_word: u32,
}

const TPACKET_V3: i32 = 2;
const TP_STATUS_USER: u32 = 1;
const TP_STATUS_TS_RAW_HARDWARE: u32 = 1 << 31;
const SOF_TIMESTAMPING_RAW_HARDWARE: i32 = 1 << 6;
const SOF_TIMESTAMPING_SOFTWARE: i32 = 1 << 4;

/// Une interface par son nom.
pub fn ifindex(name: &str) -> Option<i32> {
    let c = std::ffi::CString::new(name).ok()?;
    let i = unsafe { libc::if_nametoindex(c.as_ptr()) };
    (i > 0).then_some(i as i32)
}

impl Ring {
    /// L'anneau, son filtre, et les groupes à rejoindre : (groupe, interface : index, adresse).
    pub fn open(filter: &[Insn], groups: &[(Ipv4Addr, i32)]) -> Result<Ring, String> {
        // Protocole 0 : rien n'arrive avant `bind`, une fois le filtre en place.
        let fd = unsafe { libc::socket(libc::AF_PACKET, libc::SOCK_RAW | libc::SOCK_CLOEXEC, 0) };
        if fd < 0 {
            return Err(os_err("socket"));
        }
        let fail = |what: &str| {
            let e = os_err(what);
            unsafe { libc::close(fd) };
            Err(e)
        };
        let prog: Vec<libc::sock_filter> = filter
            .iter()
            .map(|i| libc::sock_filter {
                code: i.code,
                jt: i.jt,
                jf: i.jf,
                k: i.k,
            })
            .collect();
        let fprog = libc::sock_fprog {
            len: prog.len() as u16,
            filter: prog.as_ptr() as *mut _,
        };
        if setopt(fd, libc::SOL_SOCKET, libc::SO_ATTACH_FILTER, &fprog) < 0 {
            return fail("filter");
        }
        ignore_outgoing(fd);
        if setopt(fd, libc::SOL_PACKET, libc::PACKET_VERSION, &TPACKET_V3) < 0 {
            return fail("TPACKET_V3");
        }
        // L'heure de la carte si elle horodate déjà les paquets reçus ; sinon celle du noyau.
        let ts = SOF_TIMESTAMPING_RAW_HARDWARE | SOF_TIMESTAMPING_SOFTWARE;
        setopt(fd, libc::SOL_PACKET, libc::PACKET_TIMESTAMP, &ts);
        let req = TpReq3 {
            block_size: BLOCK,
            block_nr: BLOCKS,
            frame_size: 2048,
            frame_nr: BLOCK / 2048 * BLOCKS,
            retire_blk_tov: 20,
            sizeof_priv: 0,
            feature_req_word: 0,
        };
        if setopt(fd, libc::SOL_PACKET, libc::PACKET_RX_RING, &req) < 0 {
            return fail("PACKET_RX_RING");
        }
        let size = (BLOCK * BLOCKS) as usize;
        let map = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                size,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                fd,
                0,
            )
        };
        if map == libc::MAP_FAILED {
            return fail("mmap");
        }
        let mut sll: libc::sockaddr_ll = unsafe { std::mem::zeroed() };
        sll.sll_family = libc::AF_PACKET as u16;
        sll.sll_protocol = (libc::ETH_P_ALL as u16).to_be();
        sll.sll_ifindex = 0;
        if unsafe {
            libc::bind(
                fd,
                &sll as *const _ as *const _,
                std::mem::size_of::<libc::sockaddr_ll>() as u32,
            )
        } < 0
        {
            unsafe { libc::munmap(map, size) };
            return fail("bind");
        }
        let mut r = Ring {
            fd,
            map: map as *mut u8,
            size,
            block: 0,
            join: None,
        };
        r.join(groups);
        r.drops();
        Ok(r)
    }

    /// Rejoint les groupes multicast (IGMP) : le réseau ne les envoie qu'aux abonnés.
    fn join(&mut self, groups: &[(Ipv4Addr, i32)]) {
        let mc: Vec<_> = groups.iter().filter(|(g, _)| g.is_multicast()).collect();
        if mc.is_empty() {
            return;
        }
        let s = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0) };
        if s < 0 {
            return;
        }
        for (g, idx) in mc {
            let m = libc::ip_mreqn {
                imr_multiaddr: libc::in_addr {
                    s_addr: u32::from(*g).to_be(),
                },
                imr_address: libc::in_addr { s_addr: 0 },
                imr_ifindex: *idx,
            };
            if setopt(s, libc::IPPROTO_IP, libc::IP_ADD_MEMBERSHIP, &m) < 0 {
                tracing::debug!("join {g} on {idx}: {}", std::io::Error::last_os_error());
            }
        }
        self.join = Some(s);
    }

    /// Attend des paquets, au plus `ms`, sans les lire.
    pub fn wait(&self, ms: i32) {
        let b = unsafe { self.map.add((self.block * BLOCK) as usize) };
        let status = unsafe { std::ptr::read_volatile(b.add(8) as *const u32) };
        if status & TP_STATUS_USER == 0 {
            let mut p = libc::pollfd {
                fd: self.fd,
                events: libc::POLLIN | libc::POLLERR,
                revents: 0,
            };
            // Une erreur se retrouve à la lecture.
            unsafe { libc::poll(&mut p, 1, ms) };
        }
    }

    /// Attend des paquets (au plus `ms`) et rend chacun à `f`. Rend le nombre de paquets lus.
    pub fn poll(&mut self, ms: i32, mut f: impl FnMut(Pkt)) -> Result<usize, String> {
        let mut n = 0;
        for _ in 0..BLOCKS {
            let b = unsafe { self.map.add((self.block * BLOCK) as usize) };
            let status = unsafe { std::ptr::read_volatile(b.add(8) as *const u32) };
            if status & TP_STATUS_USER == 0 {
                if n > 0 {
                    break;
                }
                let mut p = libc::pollfd {
                    fd: self.fd,
                    events: libc::POLLIN | libc::POLLERR,
                    revents: 0,
                };
                let r = unsafe { libc::poll(&mut p, 1, ms) };
                if r < 0 {
                    let e = std::io::Error::last_os_error();
                    if e.kind() == std::io::ErrorKind::Interrupted {
                        return Ok(n);
                    }
                    return Err(format!("poll: {e}"));
                }
                let status = unsafe { std::ptr::read_volatile(b.add(8) as *const u32) };
                if status & TP_STATUS_USER == 0 {
                    return Ok(n);
                }
            }
            std::sync::atomic::fence(std::sync::atomic::Ordering::Acquire);
            unsafe {
                let num = std::ptr::read_unaligned(b.add(12) as *const u32);
                let mut off = std::ptr::read_unaligned(b.add(16) as *const u32) as usize;
                for _ in 0..num {
                    let h = b.add(off);
                    let next = std::ptr::read_unaligned(h as *const u32) as usize;
                    let sec = std::ptr::read_unaligned(h.add(4) as *const u32) as u64;
                    let nsec = std::ptr::read_unaligned(h.add(8) as *const u32) as u64;
                    let snap = std::ptr::read_unaligned(h.add(12) as *const u32) as usize;
                    let len = std::ptr::read_unaligned(h.add(16) as *const u32);
                    let st = std::ptr::read_unaligned(h.add(20) as *const u32);
                    let mac = std::ptr::read_unaligned(h.add(24) as *const u16) as usize;
                    let sll = h.add(48);
                    let ifindex = std::ptr::read_unaligned(sll.add(4) as *const i32);
                    let pkttype = *sll.add(10);
                    // Ce que la machine envoie elle-même n'est pas lu (vu deux fois sur la boucle).
                    if pkttype != libc::PACKET_OUTGOING {
                        let data = std::slice::from_raw_parts(h.add(mac), snap);
                        f(Pkt {
                            data,
                            len,
                            ns: sec * 1_000_000_000 + nsec,
                            hw: st & TP_STATUS_TS_RAW_HARDWARE != 0,
                            ifindex,
                        });
                        n += 1;
                    }
                    if next == 0 {
                        break;
                    }
                    off += next;
                }
                std::sync::atomic::fence(std::sync::atomic::Ordering::Release);
                std::ptr::write_volatile(b.add(8) as *mut u32, 0);
            }
            self.block = (self.block + 1) % BLOCKS;
        }
        Ok(n)
    }

    /// Les paquets jetés par le noyau (anneau plein) depuis la lecture précédente.
    pub fn drops(&self) -> Option<u64> {
        let mut st = [0u32; 3];
        let mut len = 12 as libc::socklen_t;
        let r = unsafe {
            libc::getsockopt(
                self.fd,
                libc::SOL_PACKET,
                libc::PACKET_STATISTICS,
                st.as_mut_ptr() as *mut _,
                &mut len,
            )
        };
        (r == 0).then_some(st[1] as u64)
    }
}

/// L'écart TAI − UTC (s) que connaît le noyau (réglé par ptp4l / phc2sys), sinon 37.
pub fn tai_offset_s() -> i64 {
    let mut t: libc::timex = unsafe { std::mem::zeroed() };
    let r = unsafe { libc::adjtimex(&mut t) };
    if r >= 0 && t.tai > 0 {
        t.tai as i64
    } else {
        37
    }
}

/// Le temps CPU de ce fil (ns).
pub fn thread_cpu_ns() -> u64 {
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut t) };
    t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64
}

/// Ce que le noyau voit d'une interface média : None s'il voit ses paquets ; sinon le motif.
pub fn kernel_blind(iface: &str) -> Option<String> {
    if iface.is_empty() {
        return None;
    }
    if !std::path::Path::new(&format!("/sys/class/net/{iface}")).exists() {
        return Some(format!(
            "{iface} is driven by DPDK: the kernel does not see its packets (hardware missing for per-packet timing)"
        ));
    }
    // Un programme XDP attaché (AF_XDP) détourne les paquets avant la pile du noyau.
    let out = std::process::Command::new("ip")
        .args(["-d", "link", "show", "dev", iface])
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    (s.contains(" xdp") || s.contains("prog/xdp")).then(|| {
        format!("{iface} is in AF_XDP: its packets bypass the kernel (hardware missing for per-packet timing)")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Le noyau ne présente pas à l'écoute ce que la machine envoie.
    #[test]
    fn sent_packets_are_left_alone() {
        let r = match Ring::open(&filter(&[], true), &[]) {
            Ok(r) => r,
            Err(e) => return eprintln!("AF_PACKET not allowed here ({e}): skipped"),
        };
        let mut on: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        let ok = unsafe {
            libc::getsockopt(
                r.fd,
                libc::SOL_PACKET,
                23,
                &mut on as *mut _ as *mut _,
                &mut len,
            )
        };
        assert_eq!((ok, on), (0, 1));
    }
}
