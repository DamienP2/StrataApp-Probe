// Les autres vues de Probe : la mosaïque des sources suivies, l'historique d'une source et les
// réglages (qui peut changer les générateurs, les sources de la barre du bas).
import { useEffect, useState } from 'react';
import { Card, Dropdown, Field, t, toast } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { usePoll } from './poll';
import { HistoryPanel, Journal, Mosaic, enc, sourceOptions, useSound, type History, type Overview, type Source } from './probe/parts';
import type { Me } from './ProbeView';

export interface Settings {
  editors: string[];
  pinned: string[];
}

export function MosaicView({ keys, current, onOpen }: { keys: string[]; current: string; onOpen: (k: string) => void }) {
  const over = usePoll<Overview>(`/api/analyze/overview?keys=${enc(keys.join(','))}`, 800);
  const [sound] = useSound();
  return (
    <div className="pb-mosaic">
      <Mosaic over={over} current={current} sound={sound} onOpen={onOpen} />
    </div>
  );
}

export function HistoryView({ src, sources, onPick }: { src: Source; sources: Source[]; onPick: (k: string) => void }) {
  const hist = usePoll<History>(`/api/analyze/history?source=${enc(src.key)}`, 2000);
  const [cursor, setCursor] = useState<number | null>(null);
  return (
    <div className="pb-page">
      <div className="pb-toolbar">
        <h1>{t('History')}</h1>
        <Dropdown className="pb-hsrc" value={src.key} options={sourceOptions(sources, [])} onChange={onPick} title={t('Source')} />
      </div>
      <HistoryPanel hist={hist} big cursor={cursor} setCursor={setCursor} />
      <Journal src={src} hist={hist} cursor={cursor} setCursor={setCursor} big />
    </div>
  );
}

export function SettingsView({ me, sources, settings }: { me: Me | null; sources: Source[]; settings: Settings | null }) {
  const [draft, setDraft] = useState<Settings>({ editors: [], pinned: [] });
  const [editors, setEditors] = useState('');
  useEffect(() => {
    if (settings) {
      setDraft(settings);
      setEditors(settings.editors.join(', '));
    }
  }, [settings]);
  const admin = !!me?.user.admin;
  const save = async (next: Settings) => {
    try {
      const v = await api<Settings>('PUT', '/api/settings', next);
      setDraft(v);
      toast(t('Saved'));
    } catch (e) {
      toast(friendly(e), 'error');
    }
  };
  const move = (i: number, d: number) => {
    const p = [...draft.pinned];
    const j = i + d;
    if (j < 0 || j >= p.length) return;
    [p[i], p[j]] = [p[j], p[i]];
    void save({ ...draft, pinned: p });
  };
  const label = (k: string) => sources.find((s) => s.key === k)?.label ?? k;
  return (
    <div className="pb-page">
      <h1>{t('Settings')}</h1>
      {!admin && <p className="st-muted">{t('Only the server administrators change these settings.')}</p>}
      <div className="pb-form">
        <Card title={t('Rights')}>
          <Field label={t('Groups that can change the test patterns')} hint={t('Group identifiers, separated by commas. The server administrators always can.')}>
            <input value={editors} disabled={!admin} onChange={(e) => setEditors(e.target.value)} onBlur={() => void save({ ...draft, editors: editors.split(',').map((x) => x.trim()).filter(Boolean) })} />
          </Field>
          {me && <p className="st-muted">{t('Your groups: {g}', { g: me.user.groups.join(', ') || '—' })}</p>}
        </Card>
        <Card title={t('Watched sources')}>
          <p className="st-muted">{t('The sources of the bar at the bottom of the probe, in this order.')}</p>
          <table className="st-table">
            <tbody>
              {draft.pinned.map((k, i) => (
                <tr key={k}>
                  <td>{label(k)}</td>
                  <td className="r">
                    <button type="button" className="st-icon-btn ghost" disabled={!admin} onClick={() => move(i, -1)} aria-label={t('Up')}>
                      ↑
                    </button>
                    <button type="button" className="st-icon-btn ghost" disabled={!admin} onClick={() => move(i, 1)} aria-label={t('Down')}>
                      ↓
                    </button>
                    <button type="button" className="st-icon-btn ghost" disabled={!admin} onClick={() => void save({ ...draft, pinned: draft.pinned.filter((x) => x !== k) })} aria-label={t('Remove')}>
                      ×
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {admin && <Dropdown value="" options={sourceOptions(sources.filter((s) => !draft.pinned.includes(s.key)), [])} onChange={(k) => void save({ ...draft, pinned: [...draft.pinned, k] })} placeholder={t('Add a source')} />}
        </Card>
        <Card title={t('About')}>
          <p className="st-muted">Strata Probe {me?.version}</p>
        </Card>
      </div>
    </div>
  );
}
