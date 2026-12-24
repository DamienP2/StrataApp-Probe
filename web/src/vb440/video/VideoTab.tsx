// L'onglet Video : les instruments en sous-onglets (Waveform, Vectorscope, Diamond, CIE
// Chromaticity comme R09–R11, puis HDR, CC, JPEG XS, AV Sync, Canvas). Tous lisent la même trame
// source que le moniteur (frame.ts) ; la courbe et la matrice sont celles du moniteur (Auto : celles
// du flux), et les choisir ici les change aussi là-bas.
import { useSub } from '../useSub';
import { useState, type ReactNode } from 'react';
import { MonitorOff } from 'lucide-react';
import { Empty, NumberField, Segmented, SubTabs, Switch } from '@strata/ui';
import { Bar, EyeBtn, Gain, GamutSeg } from './controls';
import type { Gamut, Path, Service } from '../demo';
import { SERVICES } from '../demo';
import type { View } from '../Monitor';
import { WaveformCanvas, type WfMode, type WfScale } from './Waveform';
import { VectorCanvas } from './Vectorscope';
import { DiamondCanvas } from './Diamond';
import { CieCanvas } from './Cie';
import { HdrView } from './Hdr';
import { CcView } from './Captions';
import { JpegXsView } from './JpegXs';
import { AvSyncView } from './AvSync';
import { AvSyncLive } from './AvSyncLive';
import { CanvasView } from './Canvas';
import { grab } from './frame';
import './video.css';

export type VSub = 'waveform' | 'vectorscope' | 'diamond' | 'cie' | 'hdr' | 'cc' | 'jxs' | 'avsync' | 'canvas';
const SUBS: [VSub, string][] = [
  ['waveform', 'Waveform'],
  ['vectorscope', 'Vectorscope'],
  ['diamond', 'Diamond'],
  ['cie', 'CIE Chromaticity'],
  ['hdr', 'HDR'],
  ['cc', 'CC'],
  ['jxs', 'JPEG XS'],
  ['avsync', 'AV Sync'],
  ['canvas', 'Canvas'],
];
const q = new URLSearchParams(location.search);
// ?debug : la trame mesurée, pour les tests (signaux connus).
if (q.has('debug')) Object.assign(window, { vbVideo: { grab } });
const IDS = SUBS.map(([id]) => id);

/** `off` : les instruments ne reçoivent pas d'image (LIVE sans aperçu) : la raison au survol. */
export function VideoTab({ svc, path, view, setView, override, bar, off }: { svc: Service; path: Path; view: View; setView: (v: View) => void; override?: Partial<Record<VSub, ReactNode>>; bar?: ReactNode; off?: string }) {
  const [sub, setSub] = useSub('video', IDS);
  const [wf, setWf] = useState({ scale: 'ire' as WfScale, mode: 'y' as WfMode, gain: 1, lineOn: false, line: 540 });
  const [vec, setVec] = useState({ graticule: true, zoom: 1 as 1 | 2 | 5, cx: 0, cy: 0, gain: 1 });
  const [dia, setDia] = useState({ graticule: true, gain: 1 });
  const [cie, setCie] = useState({ graticule: true, gain: 1 });
  const v = svc.video;
  const gamut = view.gamut ?? v?.gamut ?? '709';
  const transfer = view.transfer ?? v?.transfer ?? 'sdr';
  const setGamut = (g: Gamut) => setView({ ...view, gamut: g });
  const scope = sub === 'waveform' || sub === 'vectorscope' || sub === 'diamond' || sub === 'cie' || sub === 'hdr';
  let body: ReactNode = null;
  if (scope && !v)
    body = (
      <div className="vbv-fill">
        <Empty icon={MonitorOff} text="No video" />
      </div>
    );
  else if (override?.[sub] !== undefined) body = override[sub];
  else if (sub === 'waveform')
    body = (
      <>
        <div className="vbv-stage">
          <WaveformCanvas svc={svc} path={path} o={{ scale: wf.scale, mode: wf.mode, gamut, transfer, gain: wf.gain, line: wf.lineOn ? wf.line : null }} />
        </div>
        <Bar
          end={
            <>
              <Switch checked={wf.lineOn} onChange={(on) => setWf({ ...wf, lineOn: on })} label="Line" />
              <NumberField className="vbv-line" value={wf.line} min={1} max={v?.h ?? 1080} step={1} precision={0} disabled={!wf.lineOn} title="Line" onChange={(n) => setWf({ ...wf, line: Math.round(n) })} />
              <Gain v={wf.gain} set={(g) => setWf({ ...wf, gain: g })} />
            </>
          }
        >
          <Segmented<WfScale>
            className="vbv-seg"
            value={wf.scale}
            onChange={(s) => setWf({ ...wf, scale: s })}
            options={[
              { value: 'ire', label: 'IRE' },
              { value: 'value', label: 'Value' },
              { value: 'nits', label: 'Nits' },
            ]}
          />
          <Segmented<WfMode>
            className="vbv-seg"
            value={wf.mode}
            onChange={(m) => setWf({ ...wf, mode: m })}
            options={[
              { value: 'y', label: 'Y' },
              { value: 'cbcr', label: 'CbCr' },
              { value: 'ycbcr', label: 'YCbCr' },
              { value: 'rgb', label: 'RGB' },
            ]}
          />
        </Bar>
      </>
    );
  else if (sub === 'vectorscope')
    body = (
      <>
        <div className="vbv-stage">
          <VectorCanvas
            svc={svc}
            path={path}
            o={{ gamut, graticule: vec.graticule, zoom: vec.zoom, cx: vec.cx, cy: vec.cy, gain: vec.gain }}
            onPick={(cx, cy) => setVec(cx === 0 && cy === 0 ? { ...vec, zoom: 1, cx: 0, cy: 0 } : { ...vec, cx, cy, zoom: vec.zoom === 1 ? 2 : vec.zoom })}
          />
        </div>
        <Bar
          end={
            <>
              <Segmented<'1' | '2' | '5'>
                className="vbv-seg"
                value={String(vec.zoom) as '1' | '2' | '5'}
                onChange={(z) => setVec({ ...vec, zoom: Number(z) as 1 | 2 | 5 })}
                options={[
                  { value: '1', label: '1×', title: 'Zoom' },
                  { value: '2', label: '2×', title: 'Zoom' },
                  { value: '5', label: '5×', title: 'Zoom' },
                ]}
              />
              <Gain v={vec.gain} set={(g) => setVec({ ...vec, gain: g })} />
            </>
          }
        >
          <GamutSeg v={gamut} set={setGamut} />
          <EyeBtn on={vec.graticule} set={(g) => setVec({ ...vec, graticule: g })} />
        </Bar>
      </>
    );
  else if (sub === 'diamond')
    body = (
      <>
        <div className="vbv-stage">
          <DiamondCanvas svc={svc} path={path} o={{ graticule: dia.graticule, gain: dia.gain }} />
        </div>
        <Bar end={<Gain v={dia.gain} set={(g) => setDia({ ...dia, gain: g })} />}>
          <EyeBtn on={dia.graticule} set={(g) => setDia({ ...dia, graticule: g })} />
        </Bar>
      </>
    );
  else if (sub === 'cie')
    body = (
      <>
        <div className="vbv-stage">
          <CieCanvas svc={svc} path={path} o={{ gamut, transfer, graticule: cie.graticule, gain: cie.gain }} />
        </div>
        <Bar end={<Gain v={cie.gain} set={(g) => setCie({ ...cie, gain: g })} />}>
          <GamutSeg v={gamut} set={setGamut} />
          <EyeBtn on={cie.graticule} set={(g) => setCie({ ...cie, graticule: g })} />
        </Bar>
      </>
    );
  else if (sub === 'hdr') body = <HdrView svc={svc} path={path} transfer={transfer} gamut={gamut} view={view} setView={setView} />;
  else if (sub === 'cc') body = <CcView svc={svc} view={view} setView={setView} />;
  else if (sub === 'jxs') body = <JpegXsView svc={svc} />;
  else if (sub === 'avsync') body = svc.live ? <AvSyncLive key={svc.id} svc={svc} /> : <AvSyncView svc={svc} path={path} />;
  else body = <CanvasView svc={svc} services={svc.live ? [svc] : SERVICES} />;
  return (
    <>
      <div className="vb-subhead vbv-subhead">
        <SubTabs<VSub> items={SUBS.map(([id, label]) => ({ id, label }))} value={sub} onChange={setSub} />
        {bar}
      </div>
      <div className={`vbv vbv-s-${sub}`} title={off} data-off={off ? '1' : undefined}>
        {body}
      </div>
    </>
  );
}
