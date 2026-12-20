// Video, Audio et Ancillary en LIVE. Video : les instruments de la maquette (Waveform, Vectorscope,
// Diamond, CIE, HDR) lisent l'image de la balise vidéo du moniteur (l'aperçu décodé par le
// navigateur, 8 bits) ; CC et AV Sync : les mesures de Probe ; le reste, désactivé avec sa raison.
// Audio : vumètres, sonie R128, phase et spectre mesurés par Probe. Ancillary : les données lues
// par Probe (timecode, sous-titres, AFD, SCTE-104).
import { useEffect, useMemo, useState, type RefObject } from 'react';
import { AudioLines } from 'lucide-react';
import { Empty, SubTabs } from '@strata/ui';
import { AncData } from '../../ProbeView';
import { AudioBlock } from '../../probe/health';
import { Phase, Spectrum, sgn, type History, type Source, type State } from '../../probe/parts';
import { keyOf } from '../sim';
import type { Service } from '../demo';
import { defaultView, type View } from '../Monitor';
import { VideoTab } from '../video/VideoTab';
import { provideFrames, type Frame } from '../video/frame';
import { capability, type Runtime } from './capability';
import type { Mode } from './feed';
import { DASH, Unavailable } from './parts';
import '../audio/audio.css';

let scratch: HTMLCanvasElement | null = null;
/** L'image affichée par la balise vidéo, en R'G'B' 0 à 1 (8 bits), ou null sans image. */
export function grabVideo(v: HTMLVideoElement | null, w: number): Frame | null {
  if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
  const h = Math.max(1, Math.round((w * v.videoHeight) / v.videoWidth));
  scratch ??= document.createElement('canvas');
  if (scratch.width !== w || scratch.height !== h) {
    scratch.width = w;
    scratch.height = h;
  }
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(v, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const px = new Float32Array(d.length);
    for (let i = 0; i < d.length; i++) px[i] = d[i] / 255;
    return { w, h, px, cut: false, bits: 8 };
  } catch {
    return null;
  }
}

/** Le service de la maquette qui porte une source LIVE (ses instruments n'en lisent que l'id et le format). */
export function liveService(src: Source, st: State | null): Service {
  const m = /^(\d+)([ip])([\d.]+)/.exec(st?.format ?? '');
  const h = m ? Number(m[1]) : 1080;
  return {
    id: `live:${src.key}`,
    key: keyOf(src.key),
    name: src.label,
    redundant: false,
    video: src.video ? { w: Math.round((h * 16) / 9), h, scan: m?.[2] === 'i' ? 'i' : 'p', fps: m ? Number(m[3]) : 25, transfer: 'sdr', gamut: '709', scene: 1, cc: [] } : undefined,
    audio: undefined,
    anc: false,
    flows: [],
  };
}

export function LiveVideo({ src, st, video, mode, runtime }: { src: Source; st: State | null; video: RefObject<HTMLVideoElement | null>; mode: Mode; runtime: Runtime | null }) {
  const svc = useMemo(() => liveService(src, st), [src, st?.format]);
  const [view, setView] = useState<View>(defaultView);
  useEffect(() => provideFrames(svc.id, (w) => grabVideo(video.current, w)), [svc.id, video]);
  const scopes = capability('video.scopes', mode, runtime);
  if (scopes.status !== 'available') return <Unavailable cap={scopes} />;
  const cc = st?.data;
  const lip = st?.lipsync;
  return (
    <VideoTab
      svc={svc}
      path="Auto"
      view={view}
      setView={setView}
      bar={<span className="vb-prov-note">8-bit</span>}
      override={{
        cc: (
          <div className="vbv-fill vb-live-cc">
            <div className="pb-ccbig st-dark">{cc?.captions ? (cc.ccText ?? []).map((l, i) => <span key={i}>{l}</span>) : <span className="st-muted">{DASH}</span>}</div>
          </div>
        ),
        jxs: <Unavailable cap={capability('video.jxs', mode, runtime)} />,
        avsync: (
          <div className="vbv-fill vb-live-av">
            <table className="vb-tbl">
              <thead>
                <tr>
                  <th>Channel</th>
                  <th className="r">Markers (ms)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Programme</td>
                  <td className="r num">{lip?.detected ? sgn(lip.offset) : DASH}</td>
                </tr>
                {(lip?.channels ?? []).map((c, i) => (
                  <tr key={i}>
                    <td>Ch {i + 1}</td>
                    <td className="r num">{c == null ? DASH : sgn(c)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ),
        canvas: <Unavailable cap={capability('video.canvas', mode, runtime)} />,
      }}
    />
  );
}

type ASub = 'meters' | 'ed2' | 'sadm';
const ASUBS: [ASub, string][] = [
  ['meters', 'Meters'],
  ['ed2', 'Dolby ED2'],
  ['sadm', 'S-ADM'],
];

export function LiveAudio(p: { src: Source; st: State | null; h5: History | null; levels: { peak: number; rms?: number }[]; solo: number[]; onSolo: (c: number) => void; loud: string; setLoud: (v: string) => void; mode: Mode }) {
  const [sub, setSub] = useState<ASub>('meters');
  return (
    <>
      <div className="vb-subhead">
        <SubTabs<ASub> items={ASUBS.map(([id, label]) => ({ id, label }))} value={sub} onChange={setSub} />
      </div>
      <div className="vb-scroll au-scroll">
        {!p.src.audio.length ? (
          <Empty icon={AudioLines} text="No audio" />
        ) : sub === 'meters' ? (
          <div className="pb-sig vb-live-audio">
            <AudioBlock {...p} />
            {!p.st?.soundless && (
              <div className="pb-sig-row">
                <Phase st={p.st} />
                <Spectrum st={p.st} />
              </div>
            )}
          </div>
        ) : (
          <Unavailable cap={capability(sub === 'ed2' ? 'audio.ed2' : 'audio.sadm', p.mode)} />
        )}
      </div>
    </>
  );
}

type NSub = 'packets' | 'srlive' | 'widgets';
const NSUBS: [NSub, string][] = [
  ['packets', 'Packets'],
  ['srlive', 'SR Live'],
  ['widgets', 'Widgets'],
];

export function LiveAnc({ st, mode }: { st: State | null; mode: Mode }) {
  const [sub, setSub] = useState<NSub>('packets');
  return (
    <>
      <div className="vb-subhead">
        <SubTabs<NSub> items={NSUBS.map(([id, label]) => ({ id, label }))} value={sub} onChange={setSub} />
      </div>
      <div className="vb-scroll au-scroll">{sub === 'packets' ? <div className="vb-live-anc">{st ? <AncData st={st} /> : DASH}</div> : <Unavailable cap={capability(sub === 'srlive' ? 'anc.srlive' : 'anc.widgets', mode)} />}</div>
    </>
  );
}
