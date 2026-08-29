/**
 * One topic, rendered.
 *
 * The only component the app has, because the app is one card. It used to come
 * in two sizes — this one, and a list row for the shelf and a person's page —
 * and when those pages went, so did the reason for a size flag.
 */

import { useState } from "react";
import { setMark } from "../lib/api";
import { ago } from "../lib/format";
import type { TopicCard as Card } from "../lib/types";
import "./TopicCard.css";

interface Props {
  card: Card;
  /** Told when a star lands, so the deck can update the copy it is holding. */
  onStar?: (ref: string, starred: boolean) => void;
  /** The same, for the used mark. */
  onUsed?: (ref: string, used: boolean) => void;
}

export default function TopicCard({ card, onStar, onUsed }: Props) {
  // Optimistic, because a star is a 200ms round trip and a control that waits
  // for one feels broken. `saving` blocks a double-tap from racing itself; a
  // failure puts the star back where it was and says so.
  const [starred, setStarred] = useState(card.starred);
  // Seeded from the stored date rather than from "did you tap it just now": a
  // topic with a used date IS marked used, and showing it unmarked would invite
  // a tap that writes today over the date the picker is actually resting on.
  const [used, setUsed] = useState(Boolean(card.usedAt));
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

  async function toggleUsed() {
    const next = !used;
    setUsed(next);
    setSaving(true);
    setFailed(false);
    try {
      await setMark(card.ref, { used: next });
      onUsed?.(card.ref, next);
    } catch {
      setUsed(!next);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <article className="topic" key={card.ref}>
      {/* Which pack this came from, and the two marks. One row, because a row of
          its own for either mark would be a row taken from the sentence. */}
      <div className="from">
        <span className="emoji" aria-hidden="true">
          {card.sourceEmoji ?? "📓"}
        </span>
        <span>{card.sourceTitle}</span>
        <span className="end">
          {/* "asked 3 weeks ago" is the single most useful thing on the card
              after the sentence itself: it is what stops you asking the same
              people the same question twice and looking like you weren't
              listening the first time. */}
          {card.usedAt ? <span className="faint">asked {ago(card.usedAt)}</span> : null}
          <button
            type="button"
            className={`used-btn${used ? " on" : ""}`}
            disabled={saving}
            aria-pressed={used}
            aria-label={used ? "Not asked after all" : "Used it"}
            title="Mark it used, so it won't come back for six weeks"
            onClick={toggleUsed}
          >
            {used ? "✓ Used" : "Used it"}
          </button>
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
