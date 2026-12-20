// Dolby ED2 (R19, R21) : décalage entre sous-flux (intra et inter-image), horloge PTP locale, état
// PTP, position idéale et plage admise (en µs et en lignes SDI), genlock ; pour chaque sous-flux :
// position de la trame, ligne SDI, compteur de trames, configuration, cadences, erreurs CRC ;
// puis la présentation choisie (lit, objets dynamiques) et la vue des objets. Fiches d'aide (i).
// Les positions ED2 sont lues y = 0 au fond (relevé sur R19 : objet 9 (0, 1) au premier plan).
import { useState, type ReactNode } from 'react';
import { Empty, Segmented } from '@strata/ui';
import { AudioLines } from 'lucide-react';
import { incidentsUntil, type Service } from '../demo';
import { T0, clock, h32, sim as clockSim, useNow } from '../sim';
import { ptpAt, ptpIsLive } from '../demo-net';
import { Card, InfoTip } from './InfoCard';
import { Grid, KvTable, type Row } from './Kv';
import { cutNow, ed2Of, type Ed2Info } from './demo-audio';
import { Objects3d } from './Objects3d';

const NB = '\u202f';
/** Aucune présentation lue (LIVE : format Dolby non publié) : les mêmes cases, « – ». */
const NO_PRES = { id: 0, description: '–', bed: { id: 0, chans: '–', config: '–', gain: 0 }, objects: [] as number[] };
const sim = () => clockSim.now();
const LO = 450;
const HI = 1860;

interface Sub {
  pos: number | null;
  count: number | null;
  crc: number | null;
}

const NONE: Sub = { pos: null, count: null, crc: null };
function subs(svc: Service, e: Ed2Info, now: number): Sub[] {
  if (svc.live) {
    const l = svc.live.ed2?.()?.subs ?? [];
    return [0, 1].map((k) => (l[k] ? { ...l[k], pos: l[k].pos !== null && Number.isFinite(l[k].pos) ? l[k].pos : null } : NONE));
  }
  const cut = cutNow(svc, now);
  const frame = Math.floor((now - T0) / (1000 / e.fps));
  // Les pertes audio non rattrapées depuis le départ : chacune abîme une trame du sous-flux 2.
  const crc = incidentsUntil(now).filter((i) => i.svc === svc.id && i.essences.includes('audio') && (i.roles.length > 1 || !svc.redundant)).length;
  return e.pos.map((p, k) => ({
    pos: cut ? null : p + (h32(svc.key, Math.floor(now / 1000), k) - 0.5) * 0.4,
    count: cut ? null : (frame - k + 41000) % 65536,
    crc: k === 1 && svc.id === 'mcr' ? 87 + crc : 0,
  }));
}

/** La ligne SDI (1080p25 : 1125 lignes en 40 ms) d'une position en µs. */
const lineOf = (us: number, fps: number) => Math.ceil(us / (1e6 / fps / 1125));
const fmtUs = (v: number) => `${v.toFixed(1)}${NB}µs`;

export function Ed2View({ svc }: { svc: Service }) {
  const now = useNow(250);
  const e = ed2Of(svc);
  const [pres, setPres] = useState(0);
  if (!e) return <Empty icon={AudioLines} text="No Dolby ED2" />;
  const s = subs(svc, e, now);
  const live = !!svc.live;
  const ptp0 = ptpAt(now);
  const sdi = svc.video ? `${svc.video.h}${svc.video.scan}${svc.video.fps}` : null;
  const inRange = (p: number | null) => p !== null && p >= LO && p <= HI;
  const intraUs = s[0].pos !== null && s[1].pos !== null ? s[1].pos - s[0].pos : null;
  const words = intraUs === null ? null : Math.round((intraUs / 1e6) * 48000);
  const inter = s[0].count !== null && s[1].count !== null ? s[1].count - s[0].count : null;
  const misTone = words === null ? undefined : words !== 0 || inter !== 0 ? 'bad' : 'ok';
  const fmtMs = (w: number) => `${w >= 0 ? '+' : '−'}${Math.abs(w / 48).toFixed(0)}${NB}ms`;
  const misalign = words === null || inter === null ? null : `${fmtMs(words)} (${inter >= 0 && inter !== 0 ? '+' : inter < 0 ? '−' : ''}${Math.abs(inter)} frame${Math.abs(inter) === 1 ? '' : 's'})`;
  const c = clock(now);
  const ptp = `${c.date} ${String(c.h).padStart(2, '0')}:${String(c.m).padStart(2, '0')}:${String(c.s).padStart(2, '0')}.${String(c.ms).padStart(3, '0')}`;
  const misCard = () => {
    const x = subs(svc, e, sim()).map((v) => v);
    const w = x[0].pos !== null && x[1].pos !== null ? Math.round(((x[1].pos - x[0].pos) / 1e6) * 48000) : null;
    const it = x[0].count !== null && x[1].count !== null ? x[1].count - x[0].count : null;
    return (
      <Card
        lead="Dolby ED2 substreams must be sample word aligned to preserve audio integrity and lipsync. Two related values:"
        parts={[
          {
            title: 'Intraframe misalignment',
            text: ['Sample words between the start of the ST 337 data bursts of substream 2 and substream 1. Positive: substream 2 starts later. Zero: common frame boundary.'],
            fact: { tone: w ? 'bad' : 'ok', current: w === null ? '–' : `${w >= 0 ? '+' : '−'}${Math.abs(w)} words (${fmtMs(w)})`, expected: '0 words (0 ms)', range: `(at ${e.fps} fps): ±${Math.round(48000 / e.fps) - 1} words (${1000 / e.fps} ms)` },
          },
          {
            title: 'Interframe misalignment',
            text: ['Frames separating related frames of the two substreams. Positive: substream 1 is delayed. Zero: less than one frame.'],
            fact: { tone: it ? 'bad' : 'ok', current: it === null ? '–' : `${it > 0 ? '+' : it < 0 ? '−' : ''}${Math.abs(it)} frame${Math.abs(it) === 1 ? '' : 's'}`, expected: '0 frames', range: '−32768 to +32767 frames' },
          },
        ]}
      />
    );
  };
  const posCard = (k: number) => () => {
    const p = subs(svc, e, sim())[k].pos;
    return (
      <Card
        lead={`Start of the ED2 frame of substream ${k + 1}, from the start of the video frame.`}
        parts={[{ fact: { tone: p === null ? undefined : inRange(p) ? 'ok' : 'bad', current: p === null ? '–' : `${fmtUs(p)}${inRange(p) ? '' : ' (outside valid range)'}`, expected: `${LO}${NB}µs – ${HI}${NB}µs`, range: `0 – ${(1e6 / e.fps).toFixed(0)}${NB}µs` } }]}
      />
    );
  };
  const simple = (lead: string, cur: () => string, exp?: string, rng?: string, bad?: () => boolean) => () => <Card lead={lead} parts={[{ fact: { tone: bad?.() ? 'bad' : 'ok', current: cur(), expected: exp, range: rng } }]} />;
  const top: Row[] = [
    { label: 'Metadata ID', value: e.metadataId === null ? null : String(e.metadataId) },
    { label: 'Substream misalignment', value: misalign, tone: misTone, info: { label: 'Substream misalignment', render: misCard } },
    { label: 'Local PTP clock', value: ptp },
    { label: 'PTP state', value: !live ? 'Locked' : ptp0.state === 'Follow' ? 'Locked' : ptp0.state === '–' ? null : ptp0.state, tone: !live || ptp0.state === 'Follow' ? 'ok' : ptp0.tone },
    { label: 'Traceable', value: live && ptpIsLive() ? null : 'Yes' },
  ];
  const ideal = 729;
  const right: Row[] = [
    { label: 'Ideal position', value: `${ideal}${NB}µs` },
    { label: `In SDI (${sdi ?? '–'})`, sub: true, value: sdi ? `Line ${lineOf(ideal, e.fps)} ± 2` : null },
    { label: 'Valid range', value: `${LO}${NB}µs – ${HI}${NB}µs`, info: { label: 'Valid range', render: simple('Positions of the ED2 frame that keep it clear of the video switching point.', () => `${LO}–${HI} µs`, undefined, `0 – ${(1e6 / e.fps).toFixed(0)} µs`) } },
    { label: `In SDI (${sdi ?? '–'})`, sub: true, value: sdi ? `Lines ${lineOf(LO, e.fps)} – ${lineOf(HI, e.fps)}` : null },
    { label: 'Genlock', value: live && ptp0.state !== 'Follow' ? null : 'PTP (ST 2110)', tone: live && ptp0.state !== 'Follow' ? undefined : 'ok', info: { label: 'Genlock', render: simple('Reference aligning audio frames to video frames.', () => 'PTP (ST 2110)', 'PTP or black burst') } },
    { label: 'Two-frame alignment', value: null, info: { label: 'Two-frame alignment', render: simple('Above 30 fps one ED2 frame spans two video frames: the first must start on the first of the pair.', () => (e.fps > 30 ? 'Aligned' : '– (not applicable at 25 fps)'), 'Aligned') } },
  ];
  type SubRow = { label: string; sub?: boolean; v: (x: Sub, k: number) => string | null; tone?: (x: Sub) => 'ok' | 'bad' | undefined; info?: (k: number) => () => ReactNode };
  const rows: SubRow[] = [
    { label: 'Frame position', v: (x) => (x.pos === null ? null : `${fmtUs(x.pos)}${inRange(x.pos) ? '' : ' (outside valid range)'}`), tone: (x) => (x.pos === null ? undefined : inRange(x.pos) ? 'ok' : 'bad'), info: posCard },
    { label: `In SDI (${sdi ?? '–'})`, sub: true, v: (x) => (x.pos === null || !sdi ? null : `Line ${lineOf(x.pos, e.fps)}`) },
    { label: 'Frame count', v: (x) => (x.count === null ? null : String(x.count)), info: (k) => simple(`ED2 frame counter of substream ${k + 1} (16 bits).`, () => String(subs(svc, e, sim())[k].count ?? '–'), undefined, '0 – 65535') },
    { label: 'Program configuration', v: () => e.config, info: () => simple('Programs × channels carried in the substream.', () => e.config) },
    { label: 'Frame rate', v: () => `${e.fps} fps`, info: () => simple('Frame rate of the ED2 bitstream.', () => `${e.fps} fps`, svc.video ? `${svc.video.fps} fps (video)` : undefined) },
    { label: 'Original frame rate', v: () => `${e.fps} fps`, info: () => simple('Frame rate at encoding.', () => `${e.fps} fps`) },
    { label: 'CRC errors', v: (x) => (x.crc === null ? null : String(x.crc)), tone: (x) => (x.crc ? 'bad' : undefined), info: (k) => simple('Frames whose CRC check failed since the probe started.', () => String(subs(svc, e, sim())[k]?.crc ?? '–'), '0', undefined, () => (subs(svc, e, sim())[k]?.crc ?? 0) > 0) },
  ];
  const p = e.presentations[Math.min(pres, e.presentations.length - 1)] ?? NO_PRES;
  return (
    <div className="au-meta">
      <div className="au-cols2">
        <KvTable rows={top} />
        <KvTable rows={right} />
      </div>
      <div className="au-ed2-subs">
        <div className="au-ed2-h">
          <span />
          <span>ED2 Substream 1</span>
          <span>ED2 Substream 2</span>
        </div>
        {rows.map((r) => (
          <div key={r.label} className={`au-ed2-r${r.sub ? ' sub' : ''}`}>
            <span className="l">
              {r.sub && <i className="au-sub" />}
              {r.label}
            </span>
            {s.map((x, k) => {
              const t = r.tone?.(x);
              return (
                <span key={k} className="v">
                  {t && <i className={`dot ${t}`} />}
                  <span>{r.v(x, k) ?? '–'}</span>
                  {r.info && <InfoTip label={`${r.label} · substream ${k + 1}`} render={r.info(k)} />}
                </span>
              );
            })}
          </div>
        ))}
      </div>
      <div className="au-cols2 au-pres">
        <section>
          <h4>Object visualization</h4>
          <Objects3d label="Dolby ED2 objects" objects={e.objects.map((o) => ({ label: String(o.ch), x: o.x, y: 1 - o.y, z: o.z, on: p.objects.includes(o.id) }))} />
        </section>
        <section>
          <div className="au-pres-sel">
            <Segmented<string> value={String(p.id)} onChange={(v) => setPres(Number(v))} options={e.presentations.map((x) => ({ value: String(x.id), label: `Presentation ${x.id}` }))} />
          </div>
          <KvTable
            title={`Presentation ID ${p.id}`}
            rows={[{ label: 'Description', value: p.description, info: { label: 'Description', render: simple('Name given to the presentation by the encoder.', () => p.description) } }]}
          />
          <Grid
            cols="minmax(0,1fr) auto auto"
            head={['Bed ID and source chan IDs', 'Channel config', 'Gain']}
            rows={[{ key: 'bed', cells: [`${p.bed.id}   ${p.bed.chans}`, p.bed.config, `${p.bed.gain}${NB}dB`] }]}
          />
          <Grid
            cols="minmax(0,1fr) auto 3.2em 3.2em 3.2em auto"
            head={['Dynamic object and source chan ID', 'Category', 'X', 'Y', 'Z', 'Gain']}
            rows={e.objects.map((o) => ({
              key: String(o.id),
              dim: !p.objects.includes(o.id),
              cells: p.objects.includes(o.id) ? [`${o.id}   Ch ${o.ch}`, o.category, o.x.toFixed(2), o.y.toFixed(2), o.z.toFixed(2), `${o.gain}${NB}dB`] : [`${o.id}   Ch ${o.ch}`],
              span: p.objects.includes(o.id) ? undefined : 'Unused in presentation',
            }))}
          />
        </section>
      </div>
    </div>
  );
}

