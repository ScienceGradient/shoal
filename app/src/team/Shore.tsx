import dawn from "./img/shore-day.jpg";
import dusk from "./img/shore-dusk.jpg";

/**
 * What lies under the site's pages: the shore of the site's community page (its picture of the sea, at dusk in the
 * dark theme), with waves washing up the sand. It shows while the pages are away, behind a dialog of the app's or
 * before they first appear, so that part of the window is never a blank.
 *
 * The picture is drawn in its own measure (1672 × 941, covering the place as CSS's `cover` does), and the waves on it
 * in the same measure, so they stay on its waterline at any size of the window.
 */
const W = 1672;
const H = 941;

/** Where the foam meets the sand in the picture: x at every tenth of its height */
const LINE = [705, 700, 705, 650, 615, 600, 615, 660, 760, 870, 905];

/** A smooth line through the waterline moved `dx` out to sea (Catmull-Rom, as cubic curves) */
function waterline(dx: number) {
  const p = LINE.map((x, i) => [x + dx, (i * H) / (LINE.length - 1)] as const);
  const at = (i: number) => p[Math.max(0, Math.min(p.length - 1, i))];
  let d = `M${p[0][0]},${-20} L${p[0][0]},${p[0][1]}`;
  for (let i = 0; i < p.length - 1; i++) {
    const [a, b, c, e] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const c1 = [b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6];
    const c2 = [c[0] - (e[0] - b[0]) / 6, c[1] - (e[1] - b[1]) / 6];
    d += ` C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${c[0]},${c[1].toFixed(1)}`;
  }
  return `${d} L${p[p.length - 1][0]},${H + 20}`;
}

/** Three waves, a third of the cycle apart; slower swells further out */
const WAVES = [0, 1, 2];
const SWELLS = [140, 230, 330];

/** `label`, when given, says what the place waits for (the pages loading), on a card over the water's edge */
export function Shore({ label }: { label?: string }) {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden bg-[#0c4b5c] dark:bg-[#0b2329]">
      <style>{`
        @keyframes shore-wash {
          0% { transform: translateX(70px); opacity: 0; }
          18% { opacity: .9; }
          55% { transform: translateX(-14px); opacity: .75; }
          100% { transform: translateX(30px); opacity: 0; }
        }
        @keyframes shore-swell {
          0% { transform: translateX(60px); opacity: 0; }
          40% { opacity: .55; }
          100% { transform: translateX(-60px); opacity: 0; }
        }
        .shore-wave { animation: shore-wash 7.5s cubic-bezier(.33, 0, .2, 1) infinite both; }
        .shore-swell { animation: shore-swell 9s ease-in-out infinite both; }
        @media (prefers-reduced-motion: reduce) { .shore-wave, .shore-swell { animation: none; opacity: .5; } }
      `}</style>
      <svg aria-hidden viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice" className="absolute inset-0 h-full w-full">
        <defs>
          <filter id="shore-haze" x="-10%" y="-5%" width="120%" height="110%">
            <feGaussianBlur stdDeviation="14" />
          </filter>
          <filter id="shore-soft" x="-5%" y="-5%" width="110%" height="110%">
            <feGaussianBlur stdDeviation="2" />
          </filter>
        </defs>
        <image href={dawn} width={W} height={H} preserveAspectRatio="none" className="dark:hidden" />
        <image href={dusk} width={W} height={H} preserveAspectRatio="none" className="hidden dark:block" />
        {SWELLS.map((dx, i) => (
          <path
            key={`s${dx}`}
            className="shore-swell"
            style={{ animationDelay: `${-i * 3}s` }}
            d={waterline(dx)}
            fill="none"
            stroke="#e6fbf6"
            strokeOpacity="0.3"
            strokeWidth="1.6"
            strokeDasharray="140 18 60 12 220 26"
            filter="url(#shore-soft)"
          />
        ))}
        {WAVES.map((i) => (
          <g key={i} className="shore-wave" style={{ animationDelay: `${-i * 2.5}s` }}>
            {/* the thin water a wave brings up the sand, just behind its foam */}
            <path d={waterline(46)} fill="none" stroke="#e9fffb" strokeOpacity="0.22" strokeWidth="92" filter="url(#shore-haze)" />
            <path
              d={waterline(0)}
              fill="none"
              stroke="#ffffff"
              strokeOpacity="0.85"
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeDasharray="120 5 46 3 180 8 30 4"
              filter="url(#shore-soft)"
            />
          </g>
        ))}
      </svg>
      {label && (
        <div role="status" className="absolute inset-0 grid place-items-center">
          <span className="flex items-center gap-2.5 rounded-full bg-white/75 px-4 py-2 text-[13px] text-[#0e2c33] shadow-sm backdrop-blur-md dark:bg-[#0e1e22]/70 dark:text-[#eef3f1]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#0c7a8a] dark:bg-[#7fd3cf]" />
            {label}
          </span>
        </div>
      )}
    </div>
  );
}
