/**
 * One topic, rendered.
 *
 * The only component the app has, because the app is one card. It used to come
 * in two sizes — this one, and a list row for the shelf and a person's page —
 * and when those pages went, so did the reason for a size flag.
 *
 * One mark, too. There was a second — "Used it", which rested a topic for six
 * weeks — and it is gone along with the cooldown it drove. What is left is the
 * star, whose whole job is to make a topic come up more often.
 */

import { useState } from "react";
import { setMark } from "../lib/api";
import type { TopicCard as Card } from "../lib/types";
import "./TopicCard.css";

interface Props {
  card: Card;
  /** Told when a star lands, so the deck can update the copy it is holding. */
  onStar?: (ref: string, starred: boolean) => void;
}

export default function TopicCard({ card, onStar }: Props) {
  // Optimistic, because a star is a 200ms round trip and a control that waits
  // for one feels broken. `saving` blocks a double-tap from racing itself; a
  // failure puts the star back where it was and says so.
  const [starred, setStarred] = useState(card.starred);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  async function toggleStar() {
    const next = !starred;
    setStarred(next);
    setSaving(true);
    setFailed(false);
    try {
      await setMark(card.ref, { starred: next });
      onStar?.(card.ref, next);
    } catch {
      setStarred(!next);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <article className="topic" key={card.ref}>
      {/* Which pack this came from, and the star. One row, because a row of its
          own for the mark would be a row taken from the sentence. */}
      <div className="from">
        <span className="emoji" aria-hidden="true">
          {card.sourceEmoji ?? "📓"}
        </span>
        <span>{card.sourceTitle}</span>
        <span className="end">
          <button
            type="button"
            className={`star-btn${starred ? " on" : ""}`}
            disabled={saving}
            aria-pressed={starred}
            aria-label={starred ? "Remove star" : "Star this topic"}
            title={starred ? "Starred — comes up more often" : "Star it"}
            onClick={toggleStar}
          >
            {starred ? "★" : "☆"}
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

      {failed ? <div className="err">Couldn&rsquo;t save that star.</div> : null}
    </article>
  );
}
