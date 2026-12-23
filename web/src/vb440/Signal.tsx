// Ce que l'ancienne sonde montrait et que la maquette n'avait pas, repris dans la vue instrument :
// - Status › Signal et Input : les mesures de l'image et du son (format, luma, gamut, gel, noir,
//   images vides, sonie, crête vraie, synchro AV) et de la réception (images/s, répétées, sautées,
//   réserve, décodeur, relances) ; Status › EPG pour un flux TS (service, fournisseur, programme
//   en cours et suivant, tables DVB EIT).
// - Network › History : la frise 1 h / 6 h / 24 h (image, son, AV, réseau, PTP), les courbes, le
//   journal et son export CSV.
// - Audio › Spectrum : la phase (goniomètre, corrélation) et le spectre en tiers d'octave.
// - Ancillary › Data : les données lues par l'analyse (timecode ATC, CEA-608, AFD, SCTE 104, EIT).
// En DEMO (la maquette) : les mêmes cases, vides.
import { useContext, useState, type ReactNode } from 'react';
import { usePoll } from '../poll';
import { EpgCard, Phase, Spectrum, enc, epgTime, fmt, sgn, type History, type Source, type State } from '../probe/parts';
import { HistoryTab, durLong } from '../probe/health';
import { LiveContext } from './live/context';
import type { Service } from './demo';
import '../core.css';
import '../probe.css';
import './legacy.css';

/** La source et l'analyse de Probe derrière un service (en DEMO : une source sans mesure). */
function useSource(svc: Service): { src: Source; st: State | null; live: boolean } {
  const ctx = useContext(LiveContext);
  if (ctx && ctx.mode === 'live') return { src: ctx.src, st: ctx.st, live: !!ctx.src.key };
  return { src: ctx?.src ?? { key: '', label: svc.name, kind: '2110', way: 'in', video: svc.video ? 'v' : null, audio: svc.audio ? ['a'] : [] }, st: null, live: false };
}

type Tone = 'warn' | 'bad' | undefined;
type Item = [string, string | null, Tone?, string?];

/** Un compteur : les cinq dernières minutes, le total à côté ; en couleur tant que le défaut dure. */
const count = (label: string, recent: number | null | undefined, total: number | null | undefined, tone?: Tone): Item => [label, (recent ?? 0).toLocaleString(), tone, total ? `/ ${total.toLocaleString()}` : undefined];

function Grid({ items }: { items: Item[] }) {
  return (
    <div className="vb-meas vb-st-meas">
      {items.map(([label, v, tone, total]) => (
        <div key={label}>
          <label>{label}</label>
          <div className={`v${tone ? ` ${tone}` : ''}`}>
            {v ?? '–'}
            {total && (
              <span className="dim" title="Total">
                {total}
              </span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

const unit = (v: number | null | undefined, u: string, d = 1) => (v == null || !Number.isFinite(v) ? null : `${fmt(v, d)} ${u}`);

/** Status › Signal (image, son) et Input (réception) : ce que mesure l'analyse de Probe. */
export function SignalSections({ svc }: { svc: Service }) {
  const { src, st } = useSource(svc);
  const v = st?.video;
  const lo = st?.audio?.loudness;
  const lip = st?.lipsync;
  const missing: Tone = st?.alarms?.some((a) => a.code === 'missing') ? 'bad' : undefined;
  const sig: Item[] = [];
  if (src.video) {
    sig.push(
      ['Format', st?.format ?? null],
      ['Luma', unit(v?.luma, '%')],
      ['Out of gamut', unit(v?.gamut, '%')],
      ['Frozen', st?.video ? (st.frozen ? durLong(st.frozen) : 'No') : null],
      ['Black', st?.video ? (v?.black ? 'Yes' : 'No') : null],
      st?.fluidity ? count('Empty pictures', st.fluidity.recent?.holes, st.fluidity.holes, missing) : ['Empty pictures', null],
    );
  }
  if (src.audio.length) {
    const silent = (st?.audio?.silent ?? []).flatMap((x, i) => (x ? [i + 1] : []));
    sig.push(
      ['Loudness I', unit(lo?.integrated, 'LUFS')],
      ['LRA', unit(lo?.lra, 'LU')],
      ['True peak', unit(lo?.truePeak, 'dBTP')],
      ['AV sync', lip?.detected && lip.offset != null ? `${sgn(lip.offset)} ms` : null],
      ['Silent channels', st?.soundless ? 'No sound' : st?.audio ? (silent.length ? silent.join(', ') : 'None') : null],
    );
  }
  const r = st?.receiver;
  const s = st?.stream;
  const input: Item[] = [];
  if (r) {
    input.push(['State', r.state], ['Format', r.format ?? null], ['Pictures/s', fmt(r.fps, 2)], ['Received', r.frames.toLocaleString()], count('Repeated', r.recent?.repeated, r.total?.repeated), ['Channels', r.channels ? String(r.channels) : null], ['Error', r.error ?? null, r.error ? 'bad' : undefined]);
  } else if (s) {
    input.push(
      ['State', s.state],
      ['Format', s.format ?? null],
      ['Pictures/s', fmt(s.fps, 2)],
      ['Received', s.frames.toLocaleString()],
      count('Repeated', s.recent?.repeated, s.total?.repeated),
      count('Dropped', s.recent?.dropped, s.total?.dropped),
      ['Buffer', `${s.bufferMs} ms`],
      ['Decoder', s.decoder ?? null],
      count('Restarts', s.recent?.restarts, s.total?.restarts, s.recent?.restarts ? 'warn' : undefined),
      ['Bitrate', unit(st?.ts?.mbps, 'Mb/s')],
      ['Error', s.error ?? null, s.error ? 'bad' : undefined],
    );
  } else if (src.kind !== '2110' && src.kind !== 'audio') {
    input.push(['State', null], ['Format', null], ['Pictures/s', null], ['Received', null]);
  }
  return (
    <>
      {sig.length > 0 && (
        <section data-section="signal">
          <h3>Signal</h3>
          <Grid items={sig} />
        </section>
      )}
      {input.length > 0 && (
        <section data-section="input">
          <h3>Input</h3>
          <Grid items={input} />
        </section>
      )}
      {src.kind === 'stream' && <EpgSection st={st} />}
    </>
  );
}

/** Status › EPG : le service d'un flux TS et son guide des programmes (DVB EIT, PID 0x12). */
export function EpgSection({ st }: { st: State | null }) {
  const s = st?.stream;
  const now = s?.epg?.now ?? null;
  const next = s?.epg?.next ?? null;
  const pct = now ? Math.min(100, Math.max(0, ((Date.now() / 1000 - now.start) / Math.max(1, now.duration)) * 100)) : 0;
  return (
    <section data-section="epg">
      <h3>
        EPG <span className="vb-count">EIT · PID 0x12</span>
      </h3>
      <table className="vb-tbl vb-st-epg">
        <tbody>
          <tr>
            <td className="nm">Service</td>
            <td>
              {s?.service ?? '–'}
              {s?.provider && <span className="dim"> {s.provider}</span>}
            </td>
          </tr>
          <tr data-epg="now">
            <td className="nm">Now</td>
            <td>
              {now ? (
                <span className="vb-epg">
                  <span className="num dim">{`${epgTime(now.start)}–${epgTime(now.start + now.duration)}`}</span>
                  <b>{now.name}</b>
                  <i className="vb-epg-bar">
                    <i style={{ width: `${pct}%` }} />
                  </i>
                </span>
              ) : (
                '–'
              )}
            </td>
          </tr>
          {now?.text && (
            <tr>
              <td />
              <td className="dim vb-epg-text">{now.text}</td>
            </tr>
          )}
          <tr data-epg="next">
            <td className="nm">Next</td>
            <td>
              {next ? (
                <span className="vb-epg">
                  <span className="num dim">{epgTime(next.start)}</span>
                  {next.name}
                </span>
              ) : (
                '–'
              )}
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  );
}

/** Network › History : la frise des défauts, les courbes et le journal de la source. */
export function HistoryView({ svc }: { svc: Service }) {
  const { src, live } = useSource(svc);
  const [range, setRange] = useState(3600);
  const hist = usePoll<History>(live ? `/api/analyze/history?source=${enc(src.key)}&range=${range}` : null, 10000);
  return (
    <Legacy>
      <HistoryTab src={src} hist={live ? hist : null} range={range} setRange={setRange} />
    </Legacy>
  );
}

/** Audio › Spectrum : phase (goniomètre, corrélation) et spectre en tiers d'octave. */
export function SpectrumView({ svc }: { svc: Service }) {
  const { st } = useSource(svc);
  return (
    <Legacy>
      <div className="pb-sig-row">
        <Phase st={st} />
        <Spectrum st={st} />
      </div>
    </Legacy>
  );
}

/** Ancillary › Data : ce que l'analyse lit dans les données de la source (toute source : SDI,
 *  NDI, flux TS…), avec le guide des programmes d'un flux TS. */
export function DataView({ svc }: { svc: Service }) {
  const { src, st } = useSource(svc);
  const d = st?.data;
  const rows: [string, string, string][] = [
    ['60h / 60h', 'Timecode ATC (ST 12-2)', d?.timecode ?? '–'],
    ['61h / 01h', 'Captions CEA-608 in CDP (ST 334-1)', d?.captions ? ((d.ccText ?? []).slice(-1)[0] ?? '…') : '–'],
    ['41h / 05h', 'AFD and bars (ST 2016-3)', d?.afd != null ? String(d.afd) : '–'],
    ['41h / 07h', 'SCTE 104', d?.scte104 ?? '–'],
  ];
  if (src.kind === 'stream') rows.push(['PID 0x12', 'Programme guide (DVB EIT)', st?.stream?.epg?.now?.name ?? '–']);
  return (
    <div className="vb-data">
      <table className="vb-tbl vb-data-tbl">
        <thead>
          <tr>
            <th>DID / SDID · PID</th>
            <th>Type</th>
            <th>Last value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r[0]} className={r[2] === '–' ? 'dim' : ''}>
              <td className="num">{r[0]}</td>
              <td>{r[1]}</td>
              <td className="num">{r[2]}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Legacy>
        <div className="pb-g3">
          <Card title="Captions · CC1">
            <div className="pb-ccbig st-dark">{d?.captions ? (d.ccText ?? []).map((l, i) => <span key={i}>{l}</span>) : <span className="st-muted">–</span>}</div>
          </Card>
          <Card title="Timecode">
            <div className="pb-bigtc">{d?.timecode ?? '--:--:--:--'}</div>
          </Card>
          <Card title="AFD">
            <div className="pb-afd st-dark">
              <i />
              {d?.afd != null ? `AFD ${d.afd}` : '–'}
            </div>
          </Card>
        </div>
        {st?.stream && <EpgCard stream={st.stream} />}
      </Legacy>
    </div>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="st-card">
      <header>
        <h2>{title}</h2>
      </header>
      <div className="st-card-body">{children}</div>
    </div>
  );
}

/** Les panneaux repris de l'ancienne sonde, aux couleurs de Strata (clair et sombre). */
export function Legacy({ children }: { children: ReactNode }) {
  return <div className="pr vb-legacy pb-pane">{children}</div>;
}
