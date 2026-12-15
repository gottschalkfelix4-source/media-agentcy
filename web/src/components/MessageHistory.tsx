import { useState } from 'react';
import type { Overview } from '../api';
import { Card, fmtNum, Select } from './ui';

export function MessageHistory({ data }: { data: Overview['messages']['byDay'] }) {
  const [days, setDays] = useState(14);
  const [active, setActive] = useState<number>();
  const today = Date.now();
  const series = Array.from({length:days}, (_, i) => {
    const date = new Date(today - (days - i - 1) * 86400000);
    const key = date.toISOString().slice(0,10);
    const record = data.find(d => d.day === key);
    return {
      day: date.toLocaleDateString('de-DE',{ day:'2-digit', month:'2-digit', timeZone:'UTC' }),
      incoming: record?.incoming ?? 0,
      outgoing: record?.outgoing ?? 0,
    };
  });
  const max = Math.max(4,...series.flatMap(d => [d.incoming, d.outgoing]));
  const step = Math.ceil(max / 4);
  const incoming = series.reduce((n,d)=>n+d.incoming,0);
  const outgoing = series.reduce((n,d)=>n+d.outgoing,0);
  const day = active === undefined ? undefined : series[active];
  return <Card title="Nachrichtenverlauf" actions={
    <Select aria-label="Zeitraum" value={days} className="!h-8 !py-1 !text-xs" onChange={e=>{setDays(Number(e.target.value)); setActive(undefined)}}>
      {[7,14,30].map(n=><option key={n} value={n}>{n} Tage</option>)}
    </Select>
  }>
    <div className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-xs text-fg-2">
      <span className="flex items-center gap-1.5"><i className="size-2.5 rounded-xs bg-[var(--plot)]"/>Eingang <strong>{fmtNum(incoming)}</strong></span>
      <span className="flex items-center gap-1.5"><i className="size-2.5 rounded-xs bg-[var(--plot-alt)]"/>Ausgang <strong>{fmtNum(outgoing)}</strong></span>
    </div>
    <div className="relative mr-1 ml-8 h-40 mb-7 text-[11px] text-fg-3 tabular-nums">
      {[0,1,2,3,4].map(n=><div key={n} className="absolute inset-x-0 border-t border-line" style={{bottom:n*25+'%'}}>
        <span className="absolute -left-9 w-7 -translate-y-1/2 text-right">{fmtNum(n*step)}</span>
      </div>)}
      <div className="absolute inset-0 flex" onPointerLeave={()=>setActive(undefined)}>
        {series.map((d,i)=>(
          <button key={i} type="button" className="group relative flex min-w-0 flex-1 items-end justify-center gap-[5%] hover:bg-surface-2/50"
            aria-label={d.day+' – Eingang '+d.incoming+', Ausgang '+d.outgoing}
            onPointerEnter={()=>setActive(i)} onClick={()=>setActive(i)} onFocus={()=>setActive(i)} onBlur={()=>setActive(undefined)}>
            <span className="w-[30%] max-w-5 rounded-t-[3px] bg-[var(--plot)]" style={{height:25*d.incoming/step+'%'}}/>
            <span className="w-[30%] max-w-5 rounded-t-[3px] bg-[var(--plot-alt)]" style={{height:25*d.outgoing/step+'%'}}/>
            {i % Math.ceil(days/7) === 0 && <span className={'absolute top-full mt-2 '+(i%Math.ceil(days/3.5) ? 'hidden sm:inline' : '')}>{d.day}</span>}
          </button>
        ))}
      </div>
      {!incoming && !outgoing && <span className="absolute inset-x-0 top-1/2 bg-surface py-1 text-center text-sm">Keine Nachrichten in diesem Zeitraum</span>}
      {day && active !== undefined && <div className="pointer-events-none absolute top-1 z-10 rounded-md border border-line-strong bg-surface px-3 py-2 text-xs text-fg shadow-sm"
        style={{left:'clamp(0px, '+(100*(active+.5)/days)+'%, calc(100% - 130px))'}}>
        <strong>{day.day} · UTC</strong><p>Eingang {day.incoming}</p><p>Ausgang {day.outgoing}</p>
      </div>}
    </div>
  </Card>;
}
