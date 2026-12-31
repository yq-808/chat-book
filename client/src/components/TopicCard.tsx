/**
 * One topic, rendered.
 *
 * Pure Presentation Layer component: never calls `api.ts` or `fetch` directly.
 * Both `👍` and `👎` buttons delegate synchronously to `onFeedback` on the
 * Data Layer store, and work identically on notebook cards and ambient AI cards.
 */

import type { FeedbackKind } from "../data/types";
import type { TopicCard as Card } from "../lib/types";
import "./TopicCard.css";

interface Props {
  card: Card;
  onFeedback: (card: Card, kind: FeedbackKind) => void;
}

export default function TopicCard({ card, onFeedback }: Props) {
  const liked = Boolean(card.liked);
  const disliked = Boolean(card.disliked);
  const isAiCard = card.sourceId === "ai-listen" || card.ref.startsWith("ai:");

  return (
    <article className={`topic${isAiCard ? " from-ai" : ""}`} key={card.ref}>
      <div className="from">
        <span className="emoji" aria-hidden="true">
          {card.sourceEmoji ?? "📓"}
        </span>
        <span className="source">{card.sourceTitle}</span>
        <span className="end">
          {isAiCard ? (
            <span className="ai-tag" aria-label="Suggested from your conversation">
              {card.topic.note ?? "AI"}
            </span>
          ) : null}
          <button
            type="button"
            className={`like-btn${liked ? " on" : ""}`}
            aria-pressed={liked}
            aria-label={liked ? "Remove like" : "Like this topic"}
            title={liked ? "Liked — comes up more often" : "Like this topic"}
            onClick={() => onFeedback(card, "like")}
          >
            👍
          </button>
          <button
            type="button"
            className={`dislike-btn${disliked ? " on" : ""}`}
            aria-pressed={disliked}
            aria-label={disliked ? "Undo dislike" : "See fewer like this"}
            title={disliked ? "Disliked — tap to undo" : "See fewer like this"}
            onClick={() => onFeedback(card, "dislike")}
          >
            👎
          </button>
        </span>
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
