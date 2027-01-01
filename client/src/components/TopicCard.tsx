/**
 * One topic, rendered as a clean, calm, tactile paper card.
 *
 * Pure Presentation Layer component: never calls `api.ts` or `fetch` directly,
 * and contains zero cramped interactive controls. Drag-feedback stamp overlays
 * (`👍 Like` / `👎 Pass`) are driven via CSS custom properties (`--like-alpha`,
 * `--pass-alpha`) from `Pick.tsx` at 60fps with zero React re-renders.
 */

import type { TopicCard as Card } from "../lib/types";
import "./TopicCard.css";

interface Props {
  card: Card;
}

export default function TopicCard({ card }: Props) {
  const liked = Boolean(card.liked);
  const disliked = Boolean(card.disliked);
  const isAiCard = card.sourceId === "ai-listen" || card.ref.startsWith("ai:");

  return (
    <article
      className={`topic${isAiCard ? " from-ai" : ""}${liked ? " is-liked" : ""}${disliked ? " is-disliked" : ""}`}
      key={card.ref}
    >
      <div className="swipe-stamp like" aria-hidden="true">
        👍 Like
      </div>
      <div className="swipe-stamp pass" aria-hidden="true">
        👎 Pass
      </div>

      <div className="from">
        <span className="emoji" aria-hidden="true">
          {card.sourceEmoji ?? "📓"}
        </span>
        <span className="source">{card.sourceTitle}</span>
        {liked || disliked || isAiCard ? (
          <span className="end">
            {liked ? (
              <span className="status-pill liked">Liked</span>
            ) : disliked ? (
              <span className="status-pill passed">Passed</span>
            ) : null}
            {isAiCard ? (
              <span className="ai-tag" aria-label="Suggested from your conversation">
                ✨ {card.topic.note ?? "Live"}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      <p className="opener">{card.topic.opener}</p>

      {card.topic.followups && card.topic.followups.length > 0 ? (
        <ul className="next">
          {card.topic.followups.map((followup) => (
            <li key={followup}>{followup}</li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}
