/**
 * One topic, rendered.
 *
 * The only component the app has, because the app is one card. It used to come
 * in two sizes — this one, and a list row for the shelf and a person's page —
 * and when those pages went, so did the reason for a size flag.
 *
 * One mark, too. There was a second — "Used it", which rested a topic for six
 * weeks — and it is gone along with the cooldown it drove. What is left is the
 * like, whose whole job is to make a topic come up more often.
 */

import { useState } from "react";
import { setMark } from "../lib/api";
import type { TopicCard as Card } from "../lib/types";
import "./TopicCard.css";

interface Props {
  card: Card;
  /** Told when a like lands, so the deck can update the copy it is holding. */
  onLike?: (ref: string, liked: boolean) => void;
}

export default function TopicCard({ card, onLike }: Props) {
  // Optimistic, because a like is a 200ms round trip and a control that waits
  // for one feels broken. `saving` blocks a double-tap from racing itself; a
  // failure puts the like back where it was and says so.
  const [liked, setLiked] = useState(card.liked);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  async function toggleLike() {
    const next = !liked;
    setLiked(next);
    setSaving(true);
    setFailed(false);
    try {
      await setMark(card.ref, { liked: next });
      onLike?.(card.ref, next);
    } catch {
      setLiked(!next);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  const isAiCard = card.ref.startsWith("ai:");

  return (
    <article className={`topic${isAiCard ? " from-ai" : ""}`} key={card.ref}>
      {/* Which pack this came from, and the like. One row, because a row of its
          own for the mark would be a row taken from the sentence. */}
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
          ) : (
            <button
              type="button"
              className={`like-btn${liked ? " on" : ""}`}
              disabled={saving}
              aria-pressed={liked}
              aria-label={liked ? "Remove like" : "Like this topic"}
              title={liked ? "Liked — comes up more often" : "Like it"}
              onClick={toggleLike}
            >
              {/* One glyph for both states: 👍 has no hollow form to switch to,
                  so the state is carried by colour instead — see `.like-btn` in
                  `TopicCard.css`. */}
              👍
            </button>
          )}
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

      {failed ? <div className="err">Couldn&rsquo;t save that like.</div> : null}
    </article>
  );
}
