// S-ADM (R20) : « pmd metadata », Data items | Serial ADM. Serial ADM : détails S-ADM, en-tête
// ST 2127-10, détails étendus ; le lit et les objets dynamiques ; la présentation choisie
// (programme : ID, nom, langue, libellés ; objets inutilisés grisés) et la vue des objets.
import { useState } from 'react';
import { AudioLines } from 'lucide-react';
import { Empty, Segmented } from '@strata/ui';
import type { Service } from '../demo';
import { useNow } from '../sim';
import { Card } from './InfoCard';
import { Grid, KvTable, type Row } from './Kv';
import { admOf, cutNow, pmdItems } from './demo-audio';
import { Objects3d } from './Objects3d';

const NB = '\u202f';
type Mode = 'items' | 'sadm';
const info = (label: string, lead: string, cur: () => string, expected?: string, range?: string) => ({
  label,
  render: () => <Card lead={lead} parts={[{ fact: { current: cur(), expected, range } }]} />,
});

export function SadmView({ svc }: { svc: Service }) {
  const now = useNow(500);
  const a = admOf(svc);
  const [mode, setMode] = useState<Mode>('sadm');
  const [pres, setPres] = useState(0);
  if (!a) return <Empty icon={AudioLines} text="No S-ADM" />;
  const cut = cutNow(svc, now);
  const fps = svc.video?.fps ?? 25;
  const p = a.presentations[Math.min(pres, a.presentations.length - 1)] ?? { id: '–', name: '–', language: '–', objects: [] as string[] };
  // LIVE : ce que la trame lue dit d'elle-même ; le reste « – ».
  const lv = svc.live ? (a as typeof a & { standard?: string; compressed?: boolean }) : null;
  const d = <T,>(v: T): T | null => (lv ? null : v);
  const xyz = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '–');
  const details: Row[] = [
    { label: 'Metadata status', value: cut ? 'Missing' : 'Valid', tone: cut ? 'bad' : 'ok', info: info('Metadata status', 'S-ADM frame received and parsed for the current audio frame.', () => (cut ? 'Missing' : 'Valid'), 'Valid') },
    { label: 'Metadata size', value: cut || (lv && !a.sizeKb) ? null : `${+a.sizeKb.toFixed(1)}${NB}KB`, info: info('Metadata size', 'Size of the decompressed S-ADM XML frame.', () => `${a.sizeKb} KB`) },
    { label: 'Profile rec.', value: d('ITU-R BS.[ADM-NGA-EMISSION]-X') },
    { label: 'Profile name', value: d('AdvSS Emission S-ADM Profile'), info: info('Profile name', 'Profile declared in the frame header.', () => 'AdvSS Emission S-ADM Profile') },
  ];
  const header: Row[] = [
    { label: 'Version', value: d('0'), info: info('Version', 'ST 2127-10 header version.', () => '0', '0') },
    { label: 'Format type', value: lv ? (lv.compressed === undefined ? null : lv.compressed ? 'gzip' : 'uncompressed') : 'gzip', info: info('Format type', 'Coding of the S-ADM payload.', () => 'gzip', 'gzip or uncompressed') },
  ];
  const ext: Row[] = [
    { label: 'S-ADM frame rec.', value: lv ? (lv.standard ?? null) : 'ITU-R BS.2125-1', info: info('S-ADM frame rec.', 'Serial ADM frame format.', () => 'ITU-R BS.2125-1') },
    { label: 'ADM rec.', value: d('ITU-R BS.2076-3') },
    { label: 'Flow ID', value: a.flowId },
    { label: 'Profile version', value: d('1.0.0'), info: info('Profile version', 'Version of the declared profile.', () => '1.0.0') },
    { label: 'Profile level', value: d('1'), info: info('Profile level', 'Level of the declared profile.', () => '1', '1 – 3') },
    { label: 'Frame rate', value: `${fps} fps`, info: info('Frame rate', 'S-ADM frames per second.', () => `${fps} fps`, `${fps} fps (video)`) },
  ];
  return (
    <div className="au-meta">
      <div className="au-meta-head">
        <h3>pmd metadata</h3>
        <Segmented<Mode>
          value={mode}
          onChange={setMode}
          options={[
            { value: 'items', label: 'Data items' },
            { value: 'sadm', label: 'Serial ADM' },
          ]}
        />
        <span />
      </div>
      {mode === 'items' ? (
        <Grid
          className="au-items"
          cols="5em minmax(0,1fr) auto"
          head={['Tag', 'Data item', 'Count']}
          rows={pmdItems(a).map((x) => ({ key: x.tag, cells: [x.tag, x.name, cut ? '–' : String(x.count)] }))}
        />
      ) : (
        <>
          <div className="au-cols2">
            <div>
              <KvTable title="S-ADM details" rows={details} />
              <KvTable title="ST 2127-10 header" rows={header} />
            </div>
            <KvTable title="Extended metadata details" rows={ext} />
          </div>
          <Grid
            cols="minmax(0,1.3fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) auto auto"
            head={['Bed ID and source chan IDs', 'Name', 'Language', 'Content Kind', 'Dialogue Type', 'Channel config', 'Gain']}
            rows={[{ key: 'bed', cells: [`${a.bed.id}  ${a.bed.chans}`, a.bed.name, a.bed.language, a.bed.kind, a.bed.dialogue, a.bed.config, `${a.bed.gain}${NB}dB`] }]}
          />
          <Grid
            cols="minmax(0,1.3fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) 3.4em 3.4em 3.4em auto"
            head={['Dynamic object and source chan ID', 'Name', 'Language', 'Content Kind', 'Dialogue Type', 'X', 'Y', 'Z', 'Gain']}
            rows={a.objects.map((o) => ({ key: o.id, cells: [`${o.id}  Ch ${o.ch}`, o.name, o.language, o.kind, o.dialogue, xyz(o.x), xyz(o.y), xyz(o.z), `${o.gain}${NB}dB`] }))}
          />
          <div className="au-pres-sel center">
            <Segmented<string> value={p.id} onChange={(v) => setPres(a.presentations.findIndex((x) => x.id === v))} options={a.presentations.map((x) => ({ value: x.id, label: x.name }))} />
          </div>
          <div className="au-cols2 au-pres">
            <section>
              <h4>Object visualization</h4>
              <Objects3d label="S-ADM objects" objects={a.objects.map((o) => ({ label: String(o.ch), x: Number.isFinite(o.x) ? (o.x + 1) / 2 : 0.5, y: Number.isFinite(o.y) ? (1 - o.y) / 2 : 0.5, z: Number.isFinite(o.z) ? Math.max(0, o.z) : 0, on: p.objects.includes(o.id) }))} />
            </section>
            <section>
              <KvTable
                title="Presentation (programme)"
                rows={[
                  { label: 'ID', value: p.id, info: info('ID', 'audioProgramme ID.', () => p.id) },
                  { label: 'Name', value: p.name, info: info('Name', 'audioProgrammeName.', () => p.name) },
                  { label: 'Language', value: p.language, info: info('Language', 'audioProgrammeLanguage.', () => p.language) },
                  { label: 'Labels', value: `${p.name} (${p.language})` },
                ]}
              />
              <Grid cols="minmax(0,1fr) auto auto" head={['Bed ID and source chan IDs', 'Channel config', 'Gain']} rows={[{ key: 'bed', cells: [`${a.bed.id}   ${a.bed.chans}`, a.bed.config, `${a.bed.gain}${NB}dB`] }]} />
              <Grid
                cols="minmax(0,1fr) 3.4em 3.4em 3.4em auto"
                head={['Dynamic object and source chan ID', 'X', 'Y', 'Z', 'Gain']}
                rows={a.objects.map((o) => {
                  const on = p.objects.includes(o.id);
                  return { key: o.id, dim: !on, cells: on ? [`${o.id}   Ch ${o.ch}`, xyz(o.x), xyz(o.y), xyz(o.z), `${o.gain}${NB}dB`] : [`${o.id}   Ch ${o.ch}`], span: on ? undefined : 'Unused in presentation' };
                })}
              />
            </section>
          </div>
        </>
      )}
    </div>
  );
}
