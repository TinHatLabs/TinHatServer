// TimelineSkeleton.tsx — UI audit ws02: placeholder rows at the top of the timeline while older history exists (the
// desktop's TimelineSkeleton.qml, same geometry and tokens). They stand where the next page lands, so a reader who
// reaches the top sees rows-to-come instead of a hard stop and a spinner; when the page lands the rows take their place
// (the anchor holds the reader's own rows still). Avatar, name line and a bubble of one or two bars per row, painted with
// bubble.other.* (the bubble) and bubble.image.loading.bg (the "still loading" wash), so every theme draws them in its
// own colours. They breathe while a page loads (`loading`) and stay still under the motion switch (reduce motion,
// unfocused: tokens.css :root:not([data-animate])). Not read out: the "Loading older messages" busy mark carries the
// screen-reader name. Never a [data-row-id] child, so the anchor's row probe walks past it.
import s from "./TimelineSkeleton.module.css";

/** Bubble width share and the bars inside (fixed per row, like the desktop's `shape`). */
const SHAPES: number[][] = [
  [0.46, 0.3],
  [0.62, 0.44, 0.24],
  [0.38, 0.52],
];

export function TimelineSkeleton({ loading }: { loading: boolean }) {
  return (
    <div className={s.skel} data-skeleton="" data-loading={loading ? "" : undefined} aria-hidden="true">
      {SHAPES.map((shape, i) => (
        <div key={i} className={s.row}>
          <div className={s.avatar} />
          <div className={s.name} />
          <div className={s.bubble} style={{ width: `max(108px, calc((100% - 44px) * ${0.74 * shape[0]}))` }}>
            {shape.slice(1, 3).map((_, k) => (
              <div key={k} className={s.bar} style={{ width: `max(54px, calc((100% - 6px) * ${k === 0 ? 0.9 : 0.6}))` }} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
