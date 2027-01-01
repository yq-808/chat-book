/**
 * One topic set directly on a full-screen sheet of warm writing paper.
 *
 * Pure Presentation Layer component: renders only the spoken opener, optional
 * follow-up questions, and text-free drag-feedback icon stamps (`👍` / `👎`)
 * driven via CSS custom properties (`--like-alpha`, `--pass-alpha`) from
 * `Pick.tsx` at 60fps with zero React re-renders.
 */

import type { TopicCard as Card } from "../lib/types";
import "./TopicCard.css";

interface Props {
  card: Card;
}

export default function TopicCard({ card }: Props) {
  return (
    <article className="topic" key={card.ref}>
      <div className="swipe-stamp like" aria-hidden="true">
        👍
      </div>
      <div className="swipe-stamp pass" aria-hidden="true">
        👎
      </div>

      <div className="topic-body">
        <p className="opener">{card.topic.opener}</p>

        {card.topic.followups && card.topic.followups.length > 0 ? (
          <ul className="next">
            {card.topic.followups.map((followup, idx) => (
              <li key={`${idx}:${followup}`}>{followup}</li>
            ))}
          </ul>
        ) : null}
      </div>
    </article>
  );
}
