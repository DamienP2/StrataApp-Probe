// Audio › Meters (R22) : en haut, le cadre des bargraphes du service ; dessous, le titre du groupe
// choisi avec l'écoute (casque), et le panneau Room | sonie (R17, R18), repliable.
import { useEffect, useState } from 'react';
import { ChevronUp, Headphones, HeadphoneOff } from 'lucide-react';
import type { Service } from '../demo';
import { Bargraphs } from './Bargraphs';
import { groupsOf, sessionOf } from './demo-audio';
import { can } from '../../rights';
import { groupOf, listen, listenTo, useListen } from './listen';
import { Loudness, defaultLoud, type LoudCfg } from './Loudness';
import { Room, RoomHead, type RoomMode, type RoomView } from './Room';

const cfgs: Record<string, LoudCfg> = {};
const rooms: Record<string, { mode: RoomMode; view: RoomView }> = {};

export function MetersView({ svc }: { svc: Service }) {
  const ls = useListen();
  const groups = groupsOf(svc);
  const gi = groupOf(svc);
  const g = groups[gi];
  const key = `${svc.id}/${gi}`;
  const [, bump] = useState(0);
  const [open, setOpen] = useState(true);
  const cfg = cfgs[key] ?? (cfgs[key] = defaultLoud());
  const room = rooms[key] ?? (rooms[key] = { mode: 'rms', view: g && g.names.length <= 2 ? [0, 1] : null });
  const set = (p: Partial<LoudCfg>) => {
    cfgs[key] = { ...cfg, ...p };
    bump((n) => n + 1);
  };
  const setRoom = (p: Partial<typeof room>) => {
    rooms[key] = { ...room, ...p };
    bump((n) => n + 1);
  };
  useEffect(() => {
    sessionOf(svc);
    listenTo(svc);
  }, [svc]);
  if (!g) return null;
  const range = `${g.first + 1}–${g.first + g.names.length}`;
  return (
    <div className="au-meters">
      <div className="au-top">
        <Bargraphs svc={svc} groups={groups} />
      </div>
      <div className="au-sec">
        <h3>
          {svc.name}
          <span className="au-sec-g">
            {range} ({g.name})
          </span>
        </h3>
        <button type="button" disabled={!can('probe.listen')} className={`st-icon-btn ghost au-hp${ls.on ? ' on' : ''}`} aria-pressed={ls.on} title={ls.on ? 'Stop listening' : 'Listen'} aria-label={ls.on ? 'Stop listening' : 'Listen'} onClick={() => listen.set({ on: !ls.on })}>
          {ls.on ? <Headphones size={17} /> : <HeadphoneOff size={17} />}
        </button>
        <span className="au-sec-fill" />
        <button type="button" className="st-icon-btn ghost" aria-expanded={open} title={open ? 'Collapse' : 'Expand'} aria-label={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(!open)}>
          <ChevronUp size={17} style={{ transform: open ? undefined : 'rotate(180deg)' }} />
        </button>
      </div>
      {open && (
        <div className="au-panel" key={key}>
          <div className="au-room">
            <RoomHead g={g} mode={room.mode} view={room.view} setMode={(m) => setRoom({ mode: m })} setView={(v) => setRoom({ view: v })} />
            <Room svc={svc} g={g} gi={gi} mode={room.mode} view={room.view} />
          </div>
          <Loudness svc={svc} gi={gi} cfg={cfg} set={set} />
        </div>
      )}
    </div>
  );
}
