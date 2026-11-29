// Les autres vues de Probe : la mosaïque des sources suivies, l'historique d'une source et les
// réglages (seuils d'alarme, écoute, sources suivies, droits).
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Bell, Info, LayoutGrid, ShieldCheck, Volume2, Wrench, X } from 'lucide-react';
import { Badge, Card, Dot, Dropdown, Empty, SaveBar, Segmented, Switch, t, toast, type DropOption } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { usePoll } from './poll';
import { HistoryPanel, Journal, LED, dbPos, enc, flagText, fmt, sgn, sourceOptions, typeOf, useSound, type History, type Overview, type Source } from './probe/parts';
import { useLive } from './probe/live';
import type { Me } from './ProbeView';

export interface Settings {
  editors: string[];
  pinned: string[];
  /** Les sources suivies dont les alarmes ne vont pas au Core. */
  quiet: string[];
  silenceS: number;
  frozenS: number;
  blackS: number;
  lipsyncMs: number;
  loudness: 'r128' | 'a85';
  coreAlerts: boolean;
  dimDb: number;
}

const DEFAULTS: Settings = { editors: [], pinned: [], quiet: [], silenceS: 10, frozenS: 5, blackS: 5, lipsyncMs: 20, loudness: 'r128', coreAlerts: true, dimDb: -20 };

/** Les mosaïques : 2, 3 ou 4 colonnes, gardé dans ce navigateur. */
function useCols(): [string, (v: string) => void] {
  const [c, setC] = useState(() => {
    try {
      return localStorage.getItem('probe.cols') || '4';
    } catch {
      return '4';
    }
  });
  const set = (v: string) => {
    setC(v);
    try {
      localStorage.setItem('probe.cols', v);
    } catch {
      /* rien */
    }
  };
  return [c, set];
}

/** Au-delà, les vignettes n'ont plus d'image animée (seulement les mesures). */
const LIVE_TILES = 16;

export function MosaicView({ keys, current, onOpen, onSettings }: { keys: string[]; current: string; onOpen: (k: string) => void; onSettings: () => void }) {
  const over = usePoll<Overview>(keys.length ? `/api/analyze/overview?keys=${enc(keys.join(','))}` : null, 800);
  const [sound] = useSound();
  const [filter, setFilter] = useState<'all' | 'fault'>('all');
  const [cols, setCols] = useCols();
  const all = over?.sources ?? [];
  const faulty = all.filter((x) => x.alarms.some((a) => a.level !== 'info'));
  const shown = filter === 'all' ? all : faulty;
  return (
    <div className="pb-mosaic-page">
      <div className="pb-mbar">
        <span className="pb-mcount">
          {t('{n} sources', { n: all.length })}
          {faulty.length > 0 && <Badge tone="bad">{t('{n} at fault', { n: faulty.length })}</Badge>}
        </span>
        <span className="st-spacer" />
        <Segmented
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: t('All') },
            { value: 'fault', label: t('At fault') },
          ]}
        />
        <Segmented
          value={cols}
          onChange={setCols}
          options={['2', '3', '4'].map((c) => ({ value: c, label: t('{n} columns', { n: c }) }))}
        />
        <button type="button" className="st-btn small" onClick={onSettings} title={t('Choose the watched sources and the alarm thresholds')}>
          <Wrench size={13} /> {t('Settings')}
        </button>
      </div>
      {keys.length === 0 ? (
        <Empty icon={LayoutGrid} text={t('No watched source')}>
          <button type="button" className="st-btn small" onClick={onSettings}>
            {t('Choose the watched sources')}
          </button>
        </Empty>
      ) : !over ? (
        <p className="st-loading">{t('Loading…')}</p>
      ) : shown.length === 0 ? (
        <Empty icon={LayoutGrid} text={t('No source at fault')} />
      ) : (
        <div className="pb-mosaic" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {shown.map((x, i) => (
            <Tile key={x.source.key} x={x} live={i < LIVE_TILES || x.source.key === current} listening={x.source.key === current} sound={sound} onOpen={() => onOpen(x.source.key)} />
          ))}
        </div>
      )}
    </div>
  );
}

function Tile({ x, live, listening, sound, onOpen }: { x: Overview['sources'][number]; live: boolean; listening: boolean; sound: { muted: boolean; volume: number }; onOpen: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const hasVideo = !!x.source.video;
  const quiet = useMemo(() => ({ muted: true, volume: 0 }), []);
  // La source écoutée garde son son dans la mosaïque ; les autres, l'image seule.
  const url = listening ? `/api/analyze/live.mp4?source=${enc(x.source.key)}&w=480` : hasVideo && live ? `/api/analyze/live.mp4?source=${enc(x.source.key)}&w=480&audio=0` : null;
  const lv = useLive(video, url, listening ? sound : quiet);
  const bad = x.alarms.find((a) => a.level === 'error');
  const warn = x.alarms.find((a) => a.level === 'warn');
  const alarm = bad ?? warn;
  return (
    <button type="button" className={`pb-tile ${bad ? 'bad' : warn ? 'warn' : ''} ${listening ? 'on' : ''}`} onClick={onOpen} aria-label={`${x.source.label}${alarm ? `, ${t('at fault')}` : ''}`}>
      <div className="img st-dark">
        <div className="pic">
          <video ref={video} playsInline muted={!listening} className={hasVideo ? '' : 'pr-hidden'} />
          {!hasVideo && <span className="msg">{t('Sound only')}</span>}
          {hasVideo && lv.state !== 'playing' && <span className="msg">{live ? t('Connecting…') : t('Live picture off (too many tiles)')}</span>}
          {x.timecode && <span className="tc">{x.timecode}</span>}
          {alarm && <span className={`flag ${bad ? 'r' : 'a'}`}>{flagText(alarm)}</span>}
          {listening && (
            <span className="ear" title={t('Listened')}>
              <Volume2 size={12} />
            </span>
          )}
        </div>
        {x.levels.length > 0 && (
          <div className="vu" aria-hidden="true">
            {x.levels.slice(0, 16).map((db, i) => (
              <i key={i} style={{ background: LED }}>
                <b style={{ height: `${(1 - dbPos(db)) * 100}%` }} />
              </i>
            ))}
          </div>
        )}
      </div>
      <footer>
        <Dot tone={bad ? 'bad' : warn ? 'warn' : 'ok'} />
        <b>{x.source.label}</b>
        {x.format && <Badge>{x.format}</Badge>}
        <Badge>{typeOf(x.source)}</Badge>
      </footer>
      <div className="m">
        <span title={t('Integrated loudness')}>
          I <b>{fmt(x.integrated)}</b> LUFS
        </span>
        {x.lipsync != null && (
          <span title={t('Lip sync')}>
            AV <b>{sgn(x.lipsync)}</b> ms
          </span>
        )}
      </div>
    </button>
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

/** Les choix d'un réglage, avec sa valeur actuelle si elle n'y est pas. */
function choices(list: number[], cur: number, label: (n: number) => string): DropOption[] {
  const all = list.includes(cur) ? list : [...list, cur].sort((a, b) => a - b);
  return all.map((n) => ({ value: String(n), label: label(n) }));
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="pb-line">
      <label>{label}</label>
      <div className="pb-ctl">{children}</div>
    </div>
  );
}

export function SettingsView({ me, sources, settings }: { me: Me | null; sources: Source[]; settings: Settings | null }) {
  const saved = useMemo<Settings>(() => ({ ...DEFAULTS, ...(settings ?? {}) }), [settings]);
  const [draft, setDraft] = useState<Settings>(saved);
  const [saving, setSaving] = useState(false);
  const groups = usePoll<{ groups: { id: string; name: string }[] }>('/api/groups', 30000);
  const [ids, setIds] = useState('');
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  useEffect(() => {
    if (!dirty) {
      setDraft(saved);
      setIds(saved.editors.join(', '));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);
  const admin = !!me?.user.admin;
  const set = (p: Partial<Settings>) => setDraft((d) => ({ ...d, ...p }));
  const save = async () => {
    setSaving(true);
    try {
      const v = await api<Settings>('PUT', '/api/settings', draft);
      setDraft({ ...DEFAULTS, ...v });
      toast(t('Saved'));
    } catch (e) {
      toast(friendly(e), 'error');
    } finally {
      setSaving(false);
    }
  };
  const move = (i: number, d: number) => {
    const p = [...draft.pinned];
    const j = i + d;
    if (j < 0 || j >= p.length) return;
    [p[i], p[j]] = [p[j], p[i]];
    set({ pinned: p });
  };
  const src = (k: string) => sources.find((s) => s.key === k);
  const gl = groups?.groups ?? [];
  const gname = (id: string) => gl.find((g) => g.id === id)?.name ?? id;
  const toggleEditor = (id: string, on: boolean) => set({ editors: on ? [...draft.editors, id] : draft.editors.filter((x) => x !== id) });
  const n = (v: string) => Number(v);
  return (
    <div className="pb-page">
      <div className="pb-toolbar">
        <h1>{t('Settings')}</h1>
        {!admin && <span className="st-muted">{t('Only the server administrators change these settings.')}</span>}
      </div>
      <div className="pb-form">
        <div className="pb-col">
          <Card icon={<Bell size={15} />} title={t('Alarm thresholds')}>
            <Line label={t('Silence')}>
              <Dropdown disabled={!admin} value={String(draft.silenceS)} options={choices([5, 10, 20, 30, 60], draft.silenceS, (v) => t('after {n} s under −60 dBFS', { n: v }))} onChange={(v) => set({ silenceS: n(v) })} />
            </Line>
            <Line label={t('Frozen picture')}>
              <Dropdown disabled={!admin} value={String(draft.frozenS)} options={choices([2, 5, 10, 20, 30], draft.frozenS, (v) => t('after {n} s', { n: v }))} onChange={(v) => set({ frozenS: n(v) })} />
            </Line>
            <Line label={t('Black picture')}>
              <Dropdown disabled={!admin} value={String(draft.blackS)} options={choices([2, 5, 10, 20, 30], draft.blackS, (v) => t('after {n} s', { n: v }))} onChange={(v) => set({ blackS: n(v) })} />
            </Line>
            <Line label={t('Lip sync')}>
              <Dropdown disabled={!admin} value={String(draft.lipsyncMs)} options={choices([10, 20, 40, 80], draft.lipsyncMs, (v) => t('beyond ±{n} ms', { n: v }))} onChange={(v) => set({ lipsyncMs: n(v) })} />
            </Line>
            <Line label={t('Loudness')}>
              <Dropdown
                disabled={!admin}
                value={draft.loudness}
                options={[
                  { value: 'r128', label: 'EBU R128 : −23 ±1 LU' },
                  { value: 'a85', label: 'ATSC A/85 : −24 ±2 LU' },
                ]}
                onChange={(v) => set({ loudness: v as Settings['loudness'] })}
              />
            </Line>
            <Line label={t('Core alerts')}>
              <Switch disabled={!admin} checked={draft.coreAlerts} onChange={(v) => set({ coreAlerts: v })} label={t('Send the alarms of the watched sources to the Core (e-mail, webhook, SNMP)')} />
            </Line>
            <p className="pb-note">
              <Info size={13} /> {t('The watched sources are analysed all the time: their alarms are raised even when nobody is looking.')}
            </p>
          </Card>
          <Card icon={<Volume2 size={15} />} title={t('Listening')}>
            <Line label={t('DIM attenuation')}>
              <Dropdown disabled={!admin} value={String(draft.dimDb)} options={choices([-6, -10, -12, -20, -30, -40], draft.dimDb, (v) => `${v < 0 ? '−' : ''}${Math.abs(v)} dB`)} onChange={(v) => set({ dimDb: n(v) })} />
            </Line>
          </Card>
          <Card icon={<ShieldCheck size={15} />} title={t('Rights')}>
            <Line label={t('Test patterns')}>
              <span className="st-muted">{t('Groups that can change the test patterns. The server administrators always can.')}</span>
            </Line>
            {gl.length > 0 ? (
              <div className="pb-groups">
                {gl.map((g) => (
                  <Switch key={g.id} disabled={!admin} checked={draft.editors.includes(g.id)} onChange={(v) => toggleEditor(g.id, v)} label={g.name} />
                ))}
                {draft.editors
                  .filter((id) => !gl.some((g) => g.id === id))
                  .map((id) => (
                    <Switch key={id} disabled={!admin} checked onChange={() => toggleEditor(id, false)} label={t('{g} (no longer in the Core)', { g: id })} />
                  ))}
              </div>
            ) : (
              <Line label={t('Groups')}>
                <input
                  value={ids}
                  disabled={!admin}
                  placeholder={t('Group identifiers, separated by commas')}
                  onChange={(e) => {
                    setIds(e.target.value);
                    set({ editors: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) });
                  }}
                />
              </Line>
            )}
            {me && !me.user.admin && <p className="pb-note">{t('Your groups: {g}', { g: me.user.groups.map(gname).join(', ') || '—' })}</p>}
          </Card>
        </div>
        <div className="pb-col">
          <Card
            icon={<LayoutGrid size={15} />}
            title={t('Watched sources')}
            actions={
              admin && (
                <Dropdown
                  className="pb-addsrc"
                  value=""
                  options={sourceOptions(
                    sources.filter((s) => !draft.pinned.includes(s.key)),
                    [],
                  )}
                  onChange={(k) => set({ pinned: [...draft.pinned, k] })}
                  placeholder={t('+ Add')}
                />
              )
            }
          >
            <p className="pb-note">{t('The bar at the bottom of the probe and the mosaic show them, in this order.')}</p>
            {draft.pinned.length === 0 ? (
              <p className="st-muted">{t('No watched source: the bar shows the first sources of the Core.')}</p>
            ) : (
              <table className="st-table pb-pinned">
                <thead>
                  <tr>
                    <th>{t('Source')}</th>
                    <th>{t('Type')}</th>
                    <th>{t('Alarms')}</th>
                    <th className="r" />
                  </tr>
                </thead>
                <tbody>
                  {draft.pinned.map((k, i) => {
                    const s = src(k);
                    return (
                      <tr key={k} className={s ? '' : 'dim'}>
                        <td>
                          <b>{s?.label ?? k}</b>
                          {!s && <small className="st-muted"> · {t('absent')}</small>}
                        </td>
                        <td>{s && <Badge>{typeOf(s)}</Badge>}</td>
                        <td>
                          <Switch disabled={!admin || !draft.coreAlerts} checked={!draft.quiet.includes(k)} onChange={(v) => set({ quiet: v ? draft.quiet.filter((x) => x !== k) : [...draft.quiet, k] })} title={t('Send its alarms to the Core')} />
                        </td>
                        <td className="r">
                          <button type="button" className="st-icon-btn ghost" disabled={!admin || i === 0} onClick={() => move(i, -1)} title={t('Up')} aria-label={t('Up')}>
                            <ArrowUp size={14} />
                          </button>
                          <button type="button" className="st-icon-btn ghost" disabled={!admin || i === draft.pinned.length - 1} onClick={() => move(i, 1)} title={t('Down')} aria-label={t('Down')}>
                            <ArrowDown size={14} />
                          </button>
                          <button type="button" className="st-icon-btn ghost" disabled={!admin} onClick={() => set({ pinned: draft.pinned.filter((x) => x !== k), quiet: draft.quiet.filter((x) => x !== k) })} title={t('Remove')} aria-label={t('Remove')}>
                            <X size={14} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Card>
          <Card icon={<Info size={15} />} title={t('About')}>
            <Line label={t('Version')}>
              <span className="st-mono">Strata Probe {me?.version}</span>
            </Line>
          </Card>
        </div>
      </div>
      <SaveBar dirty={dirty && admin} saving={saving} onSave={() => void save()} onDiscard={() => setDraft(saved)} />
    </div>
  );
}
